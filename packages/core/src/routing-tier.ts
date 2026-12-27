import type { AuditUnit, StaticSignal } from '@shrike/schema';

export type AuditUnitTier = 'triage' | 'deep';

export interface AuditUnitTierDecision {
  readonly tier: AuditUnitTier;
  readonly reasons: string[];
}

const HIGH_RISK_HINTS = new Set([
  'potential_unlocked_write',
  'shared_state_sibling_writers',
  'missing_or_unlinked_middleware',
  'fallback_server_surface',
]);

const SENSITIVE_SURFACE_RE =
  /(pay|payment|order|refund|coupon|wallet|balance|transfer|withdraw|checkout|admin|role|permission|auth|login|token|password|grant|privilege)/i;

const TRIVIAL_READONLY_SURFACE_RE =
  /^GET\s+\/(ping|health|healthz|ready|readyz|live|livez|metrics|status|favicon\.ico)?$/i;

export function classifyAuditUnitTier(
  unit: AuditUnit,
  relatedSignals: readonly StaticSignal[],
  opts?: { forceDeep?: boolean },
): AuditUnitTierDecision {
  if (opts?.forceDeep) {
    return { tier: 'deep', reasons: ['force_deep_enabled'] };
  }

  const hasHighSignal = relatedSignals.some(
    (s) => s.severity === 'critical' || s.severity === 'high',
  );
  if (
    TRIVIAL_READONLY_SURFACE_RE.test(unit.entry.symbol.trim()) &&
    unit.sinks.length === 0 &&
    unit.siblings.length === 0 &&
    !hasHighSignal
  ) {
    return { tier: 'triage', reasons: ['trivial_health_or_root_surface'] };
  }

  const reasons: string[] = [];

  for (const hint of unit.riskHints) {
    if (HIGH_RISK_HINTS.has(hint)) {
      reasons.push(`indexer_high_risk_hint:${hint}`);
    }
  }

  if (unit.siblings.length > 0) {
    reasons.push('shared_state_siblings');
  }

  if (unit.sinks.length > 0 && unit.callees.length >= 2) {
    reasons.push('deep_cross_file_mutation');
  }

  const surfaceText = [
    unit.entry.symbol,
    ...unit.sinks.map((s) => s.symbol),
  ].join(' ');
  if (SENSITIVE_SURFACE_RE.test(surfaceText)) {
    reasons.push('sensitive_business_or_auth_surface');
  }

  if (relatedSignals.some((s) => s.severity === 'critical' || s.severity === 'high')) {
    reasons.push('high_severity_static_signal');
  }

  if (reasons.length > 0) {
    return { tier: 'deep', reasons };
  }

  return { tier: 'triage', reasons: ['routine_surface_triage_first'] };
}
