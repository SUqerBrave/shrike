import type { ShrikeConfig } from '@shrike/schema';
import { ProviderGovernor, ratePolicy, type Reservation, type RateSnapshot, type SlotRelease } from './provider-governor';
import { processProviderRequestLimiter } from './request-limiter';
import { randomUUID } from 'node:crypto';
import { spawn as spawnChild } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { scheduler } from 'node:timers/promises';
import {
  DAEMON_DISABLE_ENV,
  PROVIDER_SLOTS_KIND,
  PROVIDER_SLOTS_VERSION,
  SHRIKE_DAEMON_BUILD,
  SHRIKE_DAEMON_PROTOCOL_VERSION,
  daemonDir,
  daemonEndpoint,
  isBunTestRuntime,
} from './daemon-paths';
import { claimDaemonLaunch, readDaemonToken, readOrCreateDaemonToken } from './daemon-files';
import { JsonLineSocket, parseJsonRecord } from './json-line-socket';
import type {
  DaemonControlMessage,
  DaemonHello,
  DaemonOp,
  DaemonResponse,
  DaemonWelcome,
  ProviderSlotBroker,
  ProviderSlotBrokerStatus,
  ProviderSlotsListResult,
  ProviderSlotsOpenResult,
  ProviderSlotsUnitSnapshot,
} from './provider-slots-protocol';

const DIAL_TIMEOUT_MS = 250;
const START_TIMEOUT_MS = 10_000;
const DIAL_RETRY_MS = 50;
const RESPAWN_MS = 1_000;
const HELLO_TIMEOUT_MS = 10_000;
const ATTACH_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_MS = 60_000;

const daemonScriptPath = fileURLToPath(new URL('./provider-slots-daemon.ts', import.meta.url));

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted'));
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw abortReason(signal);
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => aborted.reject(abortReason(signal));
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function waitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error(label)), timeoutMs);
  try {
    return await raceAbort(Promise.race([promise, timeout.promise]), signal);
  } finally {
    clearTimeout(timer);
  }
}

async function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) throw abortReason(signal);
  try {
    await scheduler.wait(ms, { signal });
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal);
    throw error;
  }
}

function dialSocket(endpoint: string, signal: AbortSignal | undefined): Promise<Socket> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  const { promise, resolve, reject } = Promise.withResolvers<Socket>();
  const socket = createConnection(endpoint);
  let settled = false;
  const settle = (error?: Error): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (error) {
      socket.destroy();
      reject(error);
    } else {
      resolve(socket);
    }
  };
  const onAbort = (): void => settle(abortReason(signal!));
  const timer = setTimeout(() => settle(new Error('Daemon dial timed out')), DIAL_TIMEOUT_MS);
  signal?.addEventListener('abort', onAbort, { once: true });
  socket.once('connect', () => settle());
  socket.once('error', (error) => settle(error));
  return promise;
}

function launchDaemonProcess(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = {};
  const inheritedKeys = [
    'PATH',
    'HOME',
    'TMPDIR',
    'TEMP',
    'TMP',
    'XDG_RUNTIME_DIR',
    'SystemRoot',
    'ComSpec',
    'SHRIKE_DAEMON_DIR',
    'SHRIKE_DAEMON_IDLE_EXIT_GRACE_MS',
  ];
  for (const key of inheritedKeys) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.SHRIKE_DAEMON_DIR = dir;
  const child = spawnChild(process.execPath, [daemonScriptPath], {
    detached: true,
    stdio: 'ignore',
    cwd: dir,
    env,
    windowsHide: true,
  });
  child.on('error', () => undefined);
  child.unref();
}

function isWelcome(value: Record<string, unknown>): value is Record<string, unknown> & DaemonWelcome {
  const daemon = value.daemon;
  if (typeof value.v !== 'number' || typeof daemon !== 'object' || daemon === null) return false;
  const daemonRecord = daemon as Record<string, unknown>;
  if (typeof daemonRecord.pid !== 'number' || typeof daemonRecord.build !== 'string') return false;
  if (typeof daemonRecord.startedAt !== 'number') return false;
  const caps = value.caps;
  return typeof caps === 'object' && caps !== null;
}

async function authenticateSocket(
  socket: Socket,
  token: string,
  dir: string,
  welcome: boolean,
  signal?: AbortSignal,
): Promise<{ channel: JsonLineSocket; welcome?: DaemonWelcome }> {
  const channel = new JsonLineSocket(socket);
  const hello: DaemonHello = {
    v: SHRIKE_DAEMON_PROTOCOL_VERSION,
    token,
    client: { pid: process.pid, build: SHRIKE_DAEMON_BUILD },
  };
  if (!channel.send(hello)) throw new Error(`Daemon socket unavailable at ${daemonEndpoint(dir)}`);
  const line = await waitWithTimeout(channel.nextLine(), HELLO_TIMEOUT_MS, 'Daemon hello timed out', signal);
  const parsed = parseJsonRecord(line);
  if (!parsed) throw new Error('Malformed daemon welcome');
  if (typeof parsed.error === 'string') throw new Error(parsed.error);
  if (!welcome) return { channel };
  if (!isWelcome(parsed)) throw new Error('Malformed daemon welcome');
  if (parsed.v !== SHRIKE_DAEMON_PROTOCOL_VERSION) {
    throw new Error(
      `Daemon protocol ${parsed.v} does not match client protocol ${SHRIKE_DAEMON_PROTOCOL_VERSION}`,
    );
  }
  return { channel, welcome: parsed };
}

async function connectSocketWithDaemon(options: {
  dir: string;
  spawnDaemon: boolean;
  signal?: AbortSignal;
}): Promise<{ socket: Socket; token: string } | undefined> {
  const { dir, spawnDaemon, signal } = options;
  if (spawnDaemon) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const token = spawnDaemon ? await readOrCreateDaemonToken(dir) : await readDaemonToken(dir);
  if (!token) return undefined;

  const deadline = Date.now() + (spawnDaemon ? START_TIMEOUT_MS : DIAL_TIMEOUT_MS);
  let lastLaunchAt = 0;
  let lastError: Error | undefined;
  for (;;) {
    if (signal?.aborted) throw abortReason(signal);
    try {
      const socket = await dialSocket(daemonEndpoint(dir), signal);
      return { socket, token };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (!spawnDaemon) return undefined;
      if (Date.now() - lastLaunchAt >= RESPAWN_MS) {
        if (claimDaemonLaunch(dir)) {
          launchDaemonProcess(dir);
          lastLaunchAt = Date.now();
        } else {
          lastLaunchAt = Date.now() - RESPAWN_MS + 100;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Shrike daemon did not answer at ${daemonEndpoint(dir)} within ${START_TIMEOUT_MS / 1000}s: ${lastError.message}`,
        );
      }
      await sleepAbortable(DIAL_RETRY_MS, signal);
    }
  }
}

class DaemonControlConnection {
  readonly token: string;
  readonly welcome: DaemonWelcome;
  private readonly channel: JsonLineSocket;
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private readonly closeHandlers = new Set<() => void>();
  private closed = false;

  constructor(channel: JsonLineSocket, token: string, welcome: DaemonWelcome) {
    this.channel = channel;
    this.token = token;
    this.welcome = welcome;
    channel.onLine((line) => this.onLine(line));
    channel.onClose(() => this.handleChannelClose());
  }

  static async connect(options: {
    dir: string;
    spawnDaemon: boolean;
    signal?: AbortSignal;
  }): Promise<DaemonControlConnection | undefined> {
    const connected = await connectSocketWithDaemon(options);
    if (!connected) return undefined;
    try {
      const { channel, welcome } = await authenticateSocket(
        connected.socket,
        connected.token,
        options.dir,
        true,
        options.signal,
      );
      if (!welcome || welcome.caps[PROVIDER_SLOTS_KIND] !== PROVIDER_SLOTS_VERSION) {
        channel.destroy();
        throw new Error(`Daemon does not support ${PROVIDER_SLOTS_KIND} v${PROVIDER_SLOTS_VERSION}`);
      }
      return new DaemonControlConnection(channel, connected.token, welcome);
    } catch (error) {
      connected.socket.destroy();
      throw error;
    }
  }

  request(operation: DaemonOp, signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Daemon control connection is closed'));
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    const id = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      if (!this.pending.delete(id)) return;
      signal?.removeEventListener('abort', onAbort);
      reject(new Error(`Daemon ${operation.op} request timed out`));
    }, timeoutMs);
    const onAbort = (): void => {
      if (!this.pending.delete(id)) return;
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    this.pending.set(id, { resolve, reject, timer });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (!this.channel.send({ id, ...operation })) {
      this.pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Daemon control connection is closed'));
    }
    return promise.finally(() => signal?.removeEventListener('abort', onAbort));
  }

  onClose(handler: () => void): void {
    this.closeHandlers.add(handler);
  }

  /** Explicitly release the lease, then close this control connection. */
  finishWithRelease(lease: string): void {
    if (!this.closed) {
      this.channel.send({ id: randomUUID(), op: 'release', lease });
      this.channel.end();
    }
  }

  close(): void {
    this.channel.destroy();
  }

  private onLine(line: string): void {
    const message = parseJsonRecord(line) as DaemonControlMessage | undefined;
    if (!message || !('id' in message) || typeof message.id !== 'string') return;
    const response = message as DaemonResponse;
    const pending = this.pending.get(response.id);
    if (!pending) return;
    this.pending.delete(response.id);
    clearTimeout(pending.timer);
    if (response.ok) pending.resolve(response.result);
    else pending.reject(new Error(response.error));
  }

  private handleChannelClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Daemon control connection closed'));
    }
    this.pending.clear();
    for (const handler of this.closeHandlers) handler();
  }
}

async function openTunnel(
  dir: string,
  token: string,
  unitId: string,
  signal: AbortSignal,
): Promise<JsonLineSocket> {
  const socket = await dialSocket(daemonEndpoint(dir), signal);
  const { channel } = await authenticateSocket(socket, token, dir, false, signal);
  try {
    const id = randomUUID();
    if (!channel.send({ id, op: 'attach', unit: unitId })) {
      throw new Error('Daemon tunnel connection closed before attach');
    }
    const line = await waitWithTimeout(channel.nextLine(), ATTACH_TIMEOUT_MS, 'Daemon attach timed out', signal);
    const response = parseJsonRecord(line);
    if (!response) throw new Error('Malformed daemon attach response');
    if (response.id !== id) throw new Error('Unexpected daemon attach response');
    if (response.ok !== true) throw new Error(String(response.error ?? 'Daemon attach failed'));
    return channel;
  } catch (error) {
    channel.destroy();
    throw error;
  }
}

interface SlotRequest {
  readonly provider: string;
  readonly lane: string;
  limit: number;
  reservation?: Reservation;
  local?: SlotRelease;
  cancel?: () => void;
  dispatch?: () => void;
  running: boolean;
  grant?: () => void;
  fail?: (error: unknown) => void;
}

interface SlotsLink {
  readonly control: DaemonControlConnection;
  readonly tunnel: JsonLineSocket;
  readonly lease: string;
  readonly daemonPid: number;
}

export interface DaemonProviderSlotsOptions {
  readonly key: string | (() => string);
  readonly dir?: string;
  readonly retryMs?: number;
}

/**
 * OMP-equivalent provider-slot client: one lease-bound unit per config root,
 * one tunnel per active period, local limits remain authoritative when the
 * daemon is unreachable, and running requests are adopted after reattach.
 */
export class DaemonProviderSlots implements ProviderSlotBroker {
  private readonly key: () => string;
  private readonly dir: string;
  private readonly retryMs: number;
  private link?: SlotsLink;
  private attaching?: Promise<SlotsLink | undefined>;
  private retryAt = 0;
  private nextId = 0;
  private lastError?: string;
  private closed = false;
  private readonly fallback = new ProviderGovernor();
  private inspecting = false;

  async refreshRates(): Promise<void> {
    if (this.inspecting || this.closed || this.retryAt > Date.now()) return;
    this.inspecting = true;
    try {
      const daemon = await inspectProviderSlotsDaemon(this.dir);
      this.rates = daemon?.units.find(unit => unit.key === this.key())?.rates ?? [];
    } finally {
      this.inspecting = false;
    }
  }
  private rates: RateSnapshot[] = [];
  private readonly requests = new Map<number, SlotRequest>();

  constructor(options: DaemonProviderSlotsOptions) {
    this.key = typeof options.key === 'string' ? () => options.key as string : options.key;
    this.dir = options.dir ?? daemonDir();
    this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  }

  status(): ProviderSlotBrokerStatus {
    if (this.closed) return { state: 'disabled', detail: 'closed' };
    const active = [...this.requests.values()].filter((request) => request.running).length;
    const waiting = this.requests.size - active;
    if (this.link) {
      return {
        state: 'attached',
        rates: this.rates,
        daemonPid: this.link.daemonPid,
        active,
        waiting,
      };
    }
    if (this.attaching) return { state: 'attaching', active, waiting };
    if (this.retryAt > Date.now() || this.fallback.waiting) {
      return {
        state: 'unavailable',
        rates: this.fallback.snapshots(),
        active,
        waiting,
        retryAt: this.retryAt,
        detail: this.lastError,
      };
    }
    return { state: 'idle', active, waiting, rates: this.rates };
  }

  configure(config: ShrikeConfig): void {
    for (const provider of Object.keys(config.providers)) {
      const policy = ratePolicy(config, provider);
      const limit = config.requestLimits.maxInFlightRequests[provider] ?? Number.MAX_SAFE_INTEGER;
      this.link?.tunnel.send({ t: 'configure', provider, policy, limit });
      this.fallback.configure(this.key() + ':' + provider, limit, policy);
      for (const request of this.requests.values()) {
        if (request.provider !== provider || request.running) continue;
        request.limit = limit;
        if (request.reservation) request.reservation = policy ? { ...request.reservation, policy } : undefined;
      }
    }
  }

  async acquire(provider: string, limit: number, signal?: AbortSignal, reservation?: Reservation): Promise<SlotRelease> {
    if (this.closed) throw new Error('Provider slot broker is closed');
    signal?.throwIfAborted();
    const normalized = Math.max(1, Math.floor(limit));
    const lane = `${this.key()}:${provider}`;
    const id = ++this.nextId;
    const request: SlotRequest = { provider, lane, limit: normalized, running: false, reservation };
    this.requests.set(id, request);

    const release: SlotRelease = actualTokens => {
      if (!this.requests.delete(id)) return;
      request.cancel?.();
      request.local?.(actualTokens);
      const link = this.link;
      if (!link) return;
      link.tunnel.send({ t: 'release', id, actualTokens });
      if (this.requests.size === 0) {
        this.rates = this.rates.map(rate => ({ ...rate, active: 0, waiting: 0 }));
        this.drop(link);
      }
    };

    release.feedback = feedback => {
      if (!this.requests.has(id)) return;
      request.local?.feedback?.(feedback);
      this.link?.tunnel.send({ t: 'feedback', id, feedback });
    };
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    request.grant = () => {
      request.grant = undefined;
      request.fail = undefined;
      request.running = true;
      resolve();
    };
    request.fail = (error: unknown) => {
      if (!request.grant) return;
      request.grant = undefined;
      request.fail = undefined;
      reject(error);
    };
    const onAbort = (): void => request.fail?.(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });

    request.dispatch = () => {
      void this.attach().then(link => {
        if (!request.grant || request.cancel) return;
        if (link && this.link === link) {
          link.tunnel.send({ t: 'acquire', id, provider, lane, limit: request.limit, reservation: request.reservation });
        } else {
          request.cancel = this.fallback.enqueue(lane, request.limit, request.reservation, local => {
            request.local = local;
            request.grant?.();
          });
        }
      });
    };
    request.dispatch();

    try {
      await promise;
    } catch (error) {
      request.grant = undefined;
      request.fail = undefined;
      release();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return release;
  }

  private attach(): Promise<SlotsLink | undefined> {
    if (this.link) return Promise.resolve(this.link);
    if (this.attaching) return this.attaching;
    if (Date.now() < this.retryAt || this.fallback.waiting > 0) return Promise.resolve(undefined);
    const attaching = this.open()
      .catch((error: unknown) => {
        this.lastError = error instanceof Error ? error.message : String(error);
        return undefined;
      })
      .then((link) => {
        this.attaching = undefined;
        if (!link) {
          this.retryAt = Date.now() + this.retryMs;
          for (const request of this.requests.values()) {
            if (!request.running || request.local) continue;
            this.fallback.enqueue(request.lane, request.limit, request.reservation, release => {
              request.local = release;
            }, true);
          }
        } else if (this.requests.size === 0) {
          this.drop(link);
        }
        return link;
      });
    this.attaching = attaching;
    return attaching;
  }

  private async open(): Promise<SlotsLink> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('Daemon provider-slot attach timed out')),
      ATTACH_TIMEOUT_MS,
    );
    let control: DaemonControlConnection | undefined;
    try {
      const connected = await DaemonControlConnection.connect({
        dir: this.dir,
        spawnDaemon: true,
        signal: controller.signal,
      });
      if (!connected) throw new Error('Daemon control connection unavailable');
      control = connected;
      const opened = (await control.request(
        {
          op: 'open',
          kind: PROVIDER_SLOTS_KIND,
          scope: 'global',
          key: this.key(),
        },
        controller.signal,
      )) as ProviderSlotsOpenResult;
      if (!opened?.lease || !opened.unit?.id) throw new Error('Malformed daemon open result');
      const tunnel = await openTunnel(this.dir, control.token, opened.unit.id, controller.signal);
      const link: SlotsLink = {
        control,
        tunnel,
        lease: opened.lease,
        daemonPid: control.welcome.daemon.pid,
      };
      this.link = link;
      this.retryAt = 0;
      this.lastError = undefined;
      tunnel.onLine((line) => {
        if (this.link !== link) return;
        const message = parseJsonRecord(line);
        if (message?.t === 'rates' && Array.isArray(message.rates)) {
          this.rates = message.rates;
          return;
        }
        if (message?.t !== 'granted' || typeof message.id !== 'number') return;
        this.requests.get(message.id)?.grant?.();
      });
      tunnel.onClose(() => this.lost(link));
      control.onClose(() => this.lost(link));
      for (const [id, request] of this.requests) {
        if (!request.running) continue;
        tunnel.send({
          t: 'adopt',
          id,
          provider: request.provider,
          lane: request.lane,
          reservation: request.reservation,
        });
      }
      return link;
    } catch (error) {
      control?.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private lost(link: SlotsLink): void {
    if (this.link !== link) return;
    this.drop(link);
    if (this.requests.size > 0) {
      void this.attach();
      for (const request of this.requests.values()) {
        if (!request.running) request.dispatch?.();
      }
    }
  }

  private drop(link: SlotsLink): void {
    if (this.link !== link) return;
    this.link = undefined;
    link.tunnel.end();
    link.control.finishWithRelease(link.lease);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const link = this.link;
    if (link) {
      this.link = undefined;
      link.tunnel.destroy();
      link.control.finishWithRelease(link.lease);
    }
    for (const request of this.requests.values()) {
      request.cancel?.();
      request.local?.();
      request.fail?.(new Error('Provider slot broker closed'));
    }
    this.requests.clear();
  }
}

export interface ProviderSlotsDaemonInspection {
  readonly pid: number;
  readonly build: string;
  readonly startedAt: number;
  readonly units: readonly ProviderSlotsUnitSnapshot[];
}

export async function inspectProviderSlotsDaemon(dir = daemonDir()): Promise<ProviderSlotsDaemonInspection | undefined> {
  try {
    const control = await DaemonControlConnection.connect({ dir, spawnDaemon: false });
    if (!control) return undefined;
    try {
      const list = (await control.request({ op: 'list' })) as ProviderSlotsListResult;
      return {
        pid: control.welcome.daemon.pid,
        build: control.welcome.daemon.build,
        startedAt: control.welcome.daemon.startedAt,
        units: list.units,
      };
    } finally {
      control.close();
    }
  } catch {
    return undefined;
  }
}

export async function shutdownProviderSlotsDaemon(dir = daemonDir()): Promise<boolean> {
  try {
    const control = await DaemonControlConnection.connect({ dir, spawnDaemon: false });
    if (!control) return false;
    try {
      await control.request({ op: 'shutdown' });
      return true;
    } finally {
      control.close();
    }
  } catch {
    return false;
  }
}

const processBrokers = new Map<string, DaemonProviderSlots>();

export function getProcessProviderSlotBroker(key: string): ProviderSlotBroker | undefined {
  if (process.env[DAEMON_DISABLE_ENV] === '1' || isBunTestRuntime()) return undefined;
  let broker = processBrokers.get(key);
  if (!broker) {
    broker = new DaemonProviderSlots({ key });
    processBrokers.set(key, broker);
  }
  return broker;
}

export function refreshProcessProviderRates(key: string): void {
  // Reading a dashboard never starts a daemon.
  getProcessProviderSlotBroker(key);
  void processBrokers.get(key)?.refreshRates();
}

export function updateProcessProviderLimits(key: string, config: ShrikeConfig): void {
  processBrokers.get(key)?.configure(config);
  for (const provider of Object.keys(config.providers)) {
    processProviderRequestLimiter.governor.configure(provider,
      config.requestLimits.maxInFlightRequests[provider] ?? Number.MAX_SAFE_INTEGER, ratePolicy(config, provider));
  }
}

export function getProcessProviderSlotStatus(key: string): ProviderSlotBrokerStatus {
  if (process.env[DAEMON_DISABLE_ENV] === '1' || isBunTestRuntime()) {
    return { state: 'disabled', detail: 'test/disabled mode', rates: processProviderRequestLimiter.governor.snapshots() };
  }
  return processBrokers.get(key)?.status() ?? { state: 'idle' };
}

export async function closeProcessProviderSlotBrokers(): Promise<void> {
  const brokers = [...processBrokers.values()];
  processBrokers.clear();
  await Promise.all(brokers.map((broker) => broker.close()));
}
