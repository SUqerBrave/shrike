import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import {
  PROVIDER_SLOTS_KIND,
  PROVIDER_SLOTS_VERSION,
  SHRIKE_DAEMON_BUILD,
  SHRIKE_DAEMON_PROTOCOL_VERSION,
} from './daemon-paths';
import {
  acquireDaemonLock,
  readOrCreateDaemonToken,
  releaseDaemonLock,
} from './daemon-files';
import {
  daemonDir,
  daemonEndpoint,
  daemonIdleExitGraceMs,
} from './daemon-paths';
import { JsonLineSocket, parseJsonRecord } from './json-line-socket';
import type {
  DaemonOp,
  DaemonUnitRef,
  DaemonWelcome,
  ProviderSlotsUnitSnapshot,
} from './provider-slots-protocol';

interface PendingSlot {
  readonly connection: DaemonConnection;
  readonly running: Map<number, string>;
  readonly id: number;
  readonly lane: string;
  readonly limit: number;
}

interface TunnelState {
  readonly unit: ProviderSlotsUnit;
  readonly running: Map<number, string>;
}

class DaemonConnection {
  readonly channel: JsonLineSocket;
  readonly leases = new Map<string, ProviderSlotsUnit>();
  tunnel?: TunnelState;
  hello?: { pid: number; build: string };

  constructor(socket: Socket) {
    this.channel = new JsonLineSocket(socket);
  }
}

class ProviderSlotsUnit {
  readonly id = randomUUID();
  readonly key: string;
  readonly leases = new Set<string>();
  readonly tunnels = new Set<DaemonConnection>();
  readonly counts = new Map<string, number>();
  pending: PendingSlot[] = [];

  constructor(
    key: string,
    private readonly server: ProviderSlotsDaemon,
  ) {
    this.key = key;
  }

  addLease(leaseId: string): void {
    this.leases.add(leaseId);
  }

  removeLease(leaseId: string): void {
    if (!this.leases.delete(leaseId)) return;
    this.server.removeUnitIfIdle(this);
  }

  snapshot(): ProviderSlotsUnitSnapshot {
    let running = 0;
    for (const count of this.counts.values()) running += count;
    return {
      id: this.id,
      kind: PROVIDER_SLOTS_KIND,
      scope: 'global',
      key: this.key,
      leases: this.leases.size,
      tunnels: this.tunnels.size,
      running,
      pending: this.pending.length,
      lanes: Object.fromEntries(this.counts),
    };
  }

  attach(connection: DaemonConnection): ProviderSlotsUnitSnapshot {
    const state: TunnelState = { unit: this, running: new Map() };
    connection.tunnel = state;
    this.tunnels.add(connection);
    return this.snapshot();
  }

  handleLine(connection: DaemonConnection, line: string): void {
    const state = connection.tunnel;
    if (!state || state.unit !== this) return;
    const message = parseJsonRecord(line);
    if (!message || typeof message.id !== 'number') return;
    const id = message.id;
    if (message.t === 'release') {
      const lane = state.running.get(id);
      if (lane === undefined) {
        this.pending = this.pending.filter((request) => request.connection !== connection || request.id !== id);
        return;
      }
      state.running.delete(id);
      this.decrement(lane);
      this.grant();
      return;
    }

    const provider = typeof message.provider === 'string' && message.provider ? message.provider : undefined;
    const lane = typeof message.lane === 'string' && message.lane
      ? message.lane
      : provider
        ? `${this.key}:${provider}`
        : undefined;
    if (!lane) return;

    if (message.t === 'adopt') {
      const existing = state.running.get(id);
      if (existing === lane) return;
      if (existing !== undefined) this.decrement(existing);
      state.running.set(id, lane);
      this.counts.set(lane, (this.counts.get(lane) ?? 0) + 1);
      return;
    }

    if (
      message.t === 'acquire' &&
      typeof message.limit === 'number' &&
      Number.isFinite(message.limit) &&
      message.limit >= 1
    ) {
      this.pending.push({
        connection,
        running: state.running,
        id,
        lane,
        limit: Math.max(1, Math.floor(message.limit)),
      });
      this.grant();
    }
  }

  disconnect(connection: DaemonConnection): void {
    const state = connection.tunnel;
    if (!state || state.unit !== this) return;
    for (const lane of state.running.values()) this.decrement(lane);
    state.running.clear();
    connection.tunnel = undefined;
    this.tunnels.delete(connection);
    this.pending = this.pending.filter((request) => request.connection !== connection);
    this.grant();
    this.server.removeUnitIfIdle(this);
  }

  private decrement(lane: string): void {
    const count = (this.counts.get(lane) ?? 1) - 1;
    if (count > 0) this.counts.set(lane, count);
    else this.counts.delete(lane);
  }

  private grant(): void {
    const pending: PendingSlot[] = [];
    for (const request of this.pending) {
      if ((this.counts.get(request.lane) ?? 0) >= request.limit) {
        pending.push(request);
        continue;
      }
      request.running.set(request.id, request.lane);
      this.counts.set(request.lane, (this.counts.get(request.lane) ?? 0) + 1);
      request.connection.channel.send({ t: 'granted', id: request.id });
    }
    this.pending = pending;
  }
}

export class ProviderSlotsDaemon {
  private readonly connections = new Set<DaemonConnection>();
  private readonly units = new Map<string, ProviderSlotsUnit>();
  private server?: Server;
  private idleTimer?: NodeJS.Timeout;
  private closing = false;
  private readonly finishedPromise = Promise.withResolvers<void>();
  private shutdownPromise?: Promise<void>;
  readonly startedAt = Date.now();

  constructor(
    readonly dir: string,
    readonly token: string,
  ) {}

  get finished(): Promise<void> {
    return this.finishedPromise.promise;
  }

  async start(): Promise<void> {
    const endpoint = daemonEndpoint(this.dir);
    if (process.platform !== 'win32') rmSync(endpoint, { force: true });
    const listening = Promise.withResolvers<void>();
    const server = createServer((socket) => this.accept(socket));
    const onError = (error: Error): void => listening.reject(error);
    server.once('error', onError);
    server.listen(endpoint, () => {
      server.off('error', onError);
      server.on('error', () => undefined);
      this.server = server;
      listening.resolve();
    });
    await listening.promise;
    if (process.platform !== 'win32') {
      try {
        chmodSync(endpoint, 0o600);
      } catch {
        // The runtime directory is already private; endpoint chmod is defense in depth.
      }
    }
    this.scheduleIdleExit();
  }

  private accept(socket: Socket): void {
    if (this.closing) {
      socket.destroy();
      return;
    }
    this.clearIdleTimer();
    const connection = new DaemonConnection(socket);
    this.connections.add(connection);
    connection.channel.onLine((line) => this.onLine(connection, line));
    connection.channel.onClose(() => this.onClose(connection));
  }

  private onClose(connection: DaemonConnection): void {
    this.connections.delete(connection);
    connection.tunnel?.unit.disconnect(connection);
    for (const [leaseId, unit] of [...connection.leases]) unit.removeLease(leaseId);
    connection.leases.clear();
    this.scheduleIdleExit();
  }

  private onLine(connection: DaemonConnection, line: string): void {
    if (connection.tunnel) {
      connection.tunnel.unit.handleLine(connection, line);
      return;
    }
    if (!connection.hello) {
      this.handleHello(connection, line);
      return;
    }
    const request = parseJsonRecord(line);
    const id = typeof request?.id === 'string' ? request.id : 'unknown';
    if (this.closing) {
      connection.channel.send({ id, ok: false, error: 'Daemon is shutting down' });
      return;
    }
    try {
      if (!request || typeof request.op !== 'string') throw new Error('Malformed daemon request');
      const operation = request as unknown as DaemonOp;
      const result = this.dispatch(connection, operation);
      connection.channel.send({ id, ok: true, result });
    } catch (error) {
      connection.channel.send({
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleHello(connection: DaemonConnection, line: string): void {
    try {
      const message = parseJsonRecord(line);
      if (!message || typeof message.v !== 'number' || typeof message.token !== 'string') {
        throw new Error('Malformed daemon hello');
      }
      const client = message.client;
      if (typeof client !== 'object' || client === null) throw new Error('Malformed daemon hello client');
      const clientRecord = client as Record<string, unknown>;
      if (typeof clientRecord.pid !== 'number' || typeof clientRecord.build !== 'string') {
        throw new Error('Malformed daemon hello client');
      }
      if (message.v !== SHRIKE_DAEMON_PROTOCOL_VERSION) {
        throw new Error(
          `Daemon protocol ${SHRIKE_DAEMON_PROTOCOL_VERSION} does not match client protocol ${message.v}`,
        );
      }
      if (message.token !== this.token) throw new Error('Daemon authentication failed');
      if (this.closing) throw new Error('Daemon is shutting down');
      connection.hello = { pid: clientRecord.pid, build: clientRecord.build };
      const welcome: DaemonWelcome = {
        v: SHRIKE_DAEMON_PROTOCOL_VERSION,
        daemon: { pid: process.pid, build: SHRIKE_DAEMON_BUILD, startedAt: this.startedAt },
        caps: { [PROVIDER_SLOTS_KIND]: PROVIDER_SLOTS_VERSION },
      };
      connection.channel.send(welcome);
    } catch (error) {
      connection.channel.send({ error: error instanceof Error ? error.message : String(error) });
      connection.channel.end();
    }
  }

  private dispatch(connection: DaemonConnection, request: DaemonOp): unknown {
    switch (request.op) {
      case 'ping':
        return { pid: process.pid, build: SHRIKE_DAEMON_BUILD };
      case 'list':
        return {
          units: [...this.units.values()]
            .map((unit) => unit.snapshot())
            .sort((a, b) => a.key.localeCompare(b.key)),
        };
      case 'open': {
        if (request.kind !== PROVIDER_SLOTS_KIND) throw new Error(`Unknown daemon module: ${request.kind}`);
        if (request.scope !== 'global' || !request.key) throw new Error('Provider slot unit requires a global config-root key');
        let unit = [...this.units.values()].find((candidate) => candidate.key === request.key);
        const created = unit === undefined;
        if (!unit) {
          unit = new ProviderSlotsUnit(request.key, this);
          this.units.set(unit.id, unit);
        }
        const lease = randomUUID();
        unit.addLease(lease);
        connection.leases.set(lease, unit);
        return { unit: unit.snapshot(), lease, created };
      }
      case 'release': {
        const unit = connection.leases.get(request.lease);
        if (unit) {
          connection.leases.delete(request.lease);
          unit.removeLease(request.lease);
        }
        return {};
      }
      case 'attach': {
        const unit = this.resolveUnit(request.unit);
        if (!unit) throw new Error('Unknown daemon unit');
        return { unit: unit.attach(connection) };
      }
      case 'shutdown':
        this.closing = true;
        setTimeout(() => void this.shutdown(), 10);
        return {};
      default: {
        const unknown: { op?: unknown } = request;
        throw new Error(`Unknown daemon operation ${String(unknown.op)}`);
      }
    }
  }

  private resolveUnit(ref: DaemonUnitRef): ProviderSlotsUnit | undefined {
    if (typeof ref === 'string') return this.units.get(ref);
    if (ref && typeof ref === 'object') {
      return [...this.units.values()].find(
        (unit) => unit.key === ref.key && ref.kind === PROVIDER_SLOTS_KIND && ref.scope === 'global',
      );
    }
    return undefined;
  }

  removeUnitIfIdle(unit: ProviderSlotsUnit): void {
    if (unit.tunnels.size > 0 || unit.leases.size > 0 || unit.pending.length > 0) return;
    if (this.units.get(unit.id) === unit) this.units.delete(unit.id);
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private scheduleIdleExit(): void {
    if (this.closing || this.idleTimer || this.connections.size > 0) return;
    const graceMs = daemonIdleExitGraceMs();
    if (!Number.isFinite(graceMs)) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.connections.size === 0) void this.shutdown();
    }, Math.max(1, graceMs));
  }

  shutdown(): Promise<void> {
    this.shutdownPromise ??= (async () => {
      this.closing = true;
      this.clearIdleTimer();
      for (const connection of this.connections) connection.channel.destroy();
      this.connections.clear();
      this.units.clear();
      if (this.server) {
        const server = this.server;
        this.server = undefined;
        const closed = Promise.withResolvers<void>();
        server.close(() => closed.resolve());
        await closed.promise;
      }
      if (process.platform !== 'win32') {
        try {
          unlinkSync(daemonEndpoint(this.dir));
        } catch {
          // A daemon killed with SIGKILL leaves no cleanup; the next lock owner removes it.
        }
      }
      this.finishedPromise.resolve();
    })();
    return this.shutdownPromise;
  }
}

export async function startDaemonFromEnvironment(): Promise<void> {
  const dir = daemonDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Existing directories may have stricter or platform-specific permissions.
    }
  }
  const lockPath = acquireDaemonLock(dir);
  if (!lockPath) return;

  let daemon: ProviderSlotsDaemon | undefined;
  try {
    const token = await readOrCreateDaemonToken(dir);
    daemon = new ProviderSlotsDaemon(dir, token);
    const stop = (): void => {
      void daemon?.shutdown();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    await daemon.start();
    await daemon.finished;
  } finally {
    await daemon?.shutdown();
    releaseDaemonLock(lockPath);
  }
}

if (import.meta.main) {
  await startDaemonFromEnvironment();
}
