import type { RateFeedback, RatePolicy, RateSnapshot, Reservation, SlotRelease } from './provider-governor';
import { PROVIDER_SLOTS_KIND } from './daemon-paths';

export interface DaemonHello {
  readonly v: number;
  readonly token: string;
  readonly client: {
    readonly pid: number;
    readonly build: string;
  };
}

export interface DaemonWelcome {
  readonly v: number;
  readonly daemon: {
    readonly pid: number;
    readonly build: string;
    readonly startedAt: number;
  };
  readonly caps: Readonly<Record<string, number>>;
}

export type DaemonUnitRef = string | { readonly kind: string; readonly scope: 'global'; readonly key: string };

export type DaemonOp =
  | { readonly op: 'ping' }
  | { readonly op: 'list' }
  | {
      readonly op: 'open';
      readonly kind: typeof PROVIDER_SLOTS_KIND;
      readonly scope: 'global';
      readonly key: string;
    }
  | { readonly op: 'release'; readonly lease: string }
  | { readonly op: 'attach'; readonly unit: DaemonUnitRef }
  | { readonly op: 'shutdown' };

export type DaemonRequest = { readonly id: string } & DaemonOp;

export type DaemonResponse =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: string };

export type DaemonControlMessage =
  | DaemonResponse
  | { readonly error: string };

export interface ProviderSlotsUnitSnapshot {
  readonly id: string;
  readonly kind: typeof PROVIDER_SLOTS_KIND;
  readonly scope: 'global';
  readonly key: string;
  readonly leases: number;
  readonly tunnels: number;
  readonly running: number;
  readonly pending: number;
  readonly rates?: RateSnapshot[];
  readonly lanes: Readonly<Record<string, number>>;
}

export interface ProviderSlotsOpenResult {
  readonly unit: ProviderSlotsUnitSnapshot;
  readonly lease: string;
  readonly created: boolean;
}

export interface ProviderSlotsListResult {
  readonly units: readonly ProviderSlotsUnitSnapshot[];
}

/**
 * Process -> unit tunnel messages. `lane` follows OMP v1: if absent, the unit
 * derives `<config root>:<provider>`; if present it names the shared lane.
 */
export type ProviderSlotsUp =
  | { readonly t: 'acquire'; readonly id: number; readonly provider: string; readonly lane?: string; readonly limit: number; readonly reservation?: Reservation }
  | { readonly t: 'adopt'; readonly id: number; readonly provider: string; readonly lane?: string; readonly reservation?: Reservation }
  | { readonly t: 'feedback'; readonly id: number; readonly feedback: RateFeedback }
  | { readonly t: 'configure'; readonly provider: string; readonly limit: number; readonly policy?: RatePolicy }
  | { readonly t: 'release'; readonly id: number; readonly actualTokens?: number };

export type ProviderSlotsDown = { readonly t: 'rates'; readonly rates: RateSnapshot[] } | { readonly t: 'granted'; readonly id: number };

export interface ProviderSlotBrokerStatus {
  readonly rates?: RateSnapshot[];
  readonly state: 'idle' | 'attaching' | 'attached' | 'unavailable' | 'disabled';
  readonly daemonPid?: number;
  readonly active?: number;
  readonly waiting?: number;
  readonly retryAt?: number;
  readonly detail?: string;
}

/** Cross-process slot broker; unreachable coordination must be best-effort and never block dispatch. */
export interface ProviderSlotBroker {
  acquire(provider: string, limit: number, signal?: AbortSignal, reservation?: Reservation): Promise<SlotRelease>;
  status?(): ProviderSlotBrokerStatus;
  close?(): Promise<void>;
}
