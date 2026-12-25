import { join } from 'node:path';
import type { Finding, Precondition } from '@shrike/schema';
import { atomicWriteJson, atomicWriteText, type RunStore } from '@shrike/store';
import { renderMarkdownReport, renderSarifReport } from './report';

export interface PreconditionDecision {
  readonly id: string;
  readonly status: 'protected' | 'unprotected';
  readonly evidence?: string;
}

export interface ConfirmReevalSummary {
  readonly updatedPreconditions: Precondition[];
  readonly movedToRuledOut: string[];
  readonly movedToStaticConfirmed: string[];
}

export function applyPreconditionDecisions(
  runStore: RunStore,
  runId: string,
  decisions: readonly PreconditionDecision[],
): ConfirmReevalSummary {
  const now = new Date().toISOString();
  const updatedPreconditions: Precondition[] = [];
  const affectedFindingIds = new Set<string>();

  for (const dec of decisions) {
    const existing = runStore.getPrecondition(dec.id);
    if (!existing) {
      throw new Error(`Precondition "${dec.id}" not found in run "${runId}"`);
    }
    const updated: Precondition = {
      ...existing,
      status: dec.status,
      evidence: dec.evidence ?? (dec.status === 'protected' ? 'Confirmed protected by operator' : 'Confirmed unprotected by operator'),
      updatedAt: now,
    };
    runStore.savePrecondition(updated);
    updatedPreconditions.push(updated);

    runStore.appendAuditBriefAmendment({
      id: `amd-${crypto.randomUUID().slice(0, 6)}`,
      section: 'knownProtections',
      previousClaim: existing.statement,
      correction: `[human_confirmed: ${dec.status}] ${updated.evidence}`,
      evidenceLocation: `precondition:${existing.id}`,
      authorAgent: 'operator',
      createdAt: now,
    });

    for (const fid of existing.relatedFindingIds) {
      affectedFindingIds.add(fid);
    }
  }

  const allPreconditions = runStore.listPreconditions();
  const movedToRuledOut: string[] = [];
  const movedToStaticConfirmed: string[] = [];

  for (const fid of affectedFindingIds) {
    const finding = runStore.getFinding(fid);
    if (!finding || finding.state !== 'NeedsConfirmation') continue;

    const linked = allPreconditions.filter((p) => p.relatedFindingIds.includes(fid));
    if (linked.length === 0) continue;

    const anyUnprotected = linked.some((p) => p.status === 'unprotected');
    const allProtected = linked.every((p) => p.status === 'protected');

    if (allProtected) {
      const evidenceText = linked
        .map((p) => `[${p.id}] ${p.evidence ?? 'protected'}`)
        .join('; ');
      const updatedFinding: Finding = {
        ...finding,
        state: 'RuledOut',
        confidence: 'high',
        counterevidenceChecked: `${finding.counterevidenceChecked}\n[人工确认防护] ${evidenceText}`,
        updatedAt: now,
      };
      runStore.saveFinding(updatedFinding);
      movedToRuledOut.push(fid);

      const surface = finding.callChain[0]
        ? `${finding.callChain[0].file}:${finding.callChain[0].symbol}`
        : finding.title;
      const existingCov = runStore
        .listCoverage()
        .find((c) => c.surface.toLowerCase() === surface.toLowerCase() && c.riskArea === finding.category);
      if (existingCov) {
        runStore.updateCoverage({
          entryId: existingCov.entryId,
          outcome: 'ruled_out',
          evidence: `Human confirmed all preconditions protected: ${evidenceText}`,
          agentName: 'operator',
        });
      }
    } else if (anyUnprotected) {
      const updatedFinding: Finding = {
        ...finding,
        state: 'StaticConfirmed',
        confidence: 'medium',
        updatedAt: now,
      };
      runStore.saveFinding(updatedFinding);
      movedToStaticConfirmed.push(fid);
    }
  }

  // Re-render report artifacts after re-evaluation
  const meta = runStore.getRunMetadata(runId);
  if (meta) {
    const findings = runStore.listFindings();
    const coverage = runStore.listCoverage();
    const brief = runStore.loadAuditBrief();
    const md = renderMarkdownReport({ meta, brief, findings, coverage, preconditions: allPreconditions });
    const sarif = renderSarifReport({ meta, findings });
    atomicWriteText(join(runStore.runDir, 'report.md'), md);
    atomicWriteJson(join(runStore.runDir, 'report.sarif'), sarif);
    atomicWriteJson(join(runStore.runDir, 'report.json'), { meta, findings, coverage, preconditions: allPreconditions });
  }

  return {
    updatedPreconditions,
    movedToRuledOut,
    movedToStaticConfirmed,
  };
}
