import { TurnRecovery, type ModelRouter } from '@shrike/router';
import type { CodeLocation, DependencyMetadata, Finding, FindingCategory } from '@shrike/schema';

export function checkDependencyDuplicate(
  candidate: Pick<DependencyMetadata, 'cve' | 'packageName' | 'ecosystem' | 'manifestPath'>,
  existing: readonly Finding[],
): DedupeVerdict | null {
  const cve = candidate.cve.trim().toUpperCase();
  const pkg = candidate.packageName.trim().toLowerCase();
  const eco = candidate.ecosystem.trim().toLowerCase();
  const manifest = candidate.manifestPath.trim().toLowerCase();

  for (const item of existing) {
    const dep = item.dependencyMetadata;
    if (!dep || item.state === 'RuledOut') continue;
    if (dep.cve.trim().toUpperCase() !== cve) continue;
    if (dep.packageName.trim().toLowerCase() !== pkg) continue;
    if (dep.ecosystem.trim().toLowerCase() !== eco) continue;
    // Same CVE/package in two distinct manifests represents two distinct findings (Strix pattern)
    if (dep.manifestPath.trim().toLowerCase() !== manifest) continue;
    return {
      isDuplicate: true,
      duplicateId: item.id,
      confidence: 1.0,
      reason: `Same dependency CVE identity (${cve} in ${eco}/${pkg} @ ${manifest})`,
      method: 'deterministic',
    };
  }
  return null;
}

export interface CandidateFindingForDedupe {
  readonly title: string;
  readonly category: FindingCategory;
  readonly callChain: readonly CodeLocation[];
  readonly rootCause: string;
}

export interface DedupeVerdict {
  readonly isDuplicate: boolean;
  readonly duplicateId: string;
  readonly confidence: number;
  readonly reason: string;
  readonly method: 'deterministic' | 'llm_smol' | 'none';
}

function locationKey(loc: CodeLocation | undefined): string {
  if (!loc) return '';
  return `${loc.file}:${loc.startLine}`;
}

export function checkDeterministicDuplicate(
  candidate: CandidateFindingForDedupe,
  existing: readonly Finding[],
): DedupeVerdict | null {
  if (existing.length === 0) return null;

  const candEntry = locationKey(candidate.callChain[0]);
  const candSink = locationKey(
    candidate.callChain.find((l) => l.role === 'sink') ??
      candidate.callChain[candidate.callChain.length - 1],
  );
  const candTitle = candidate.title.trim().toLowerCase();

  for (const item of existing) {
    if (item.state === 'RuledOut') continue;
    if (item.category !== candidate.category) continue;

    const exEntry = locationKey(item.callChain[0]);
    const exSink = locationKey(
      item.callChain.find((l) => l.role === 'sink') ??
        item.callChain[item.callChain.length - 1],
    );
    const sameEndpoints = candEntry !== '' && candEntry === exEntry && candSink === exSink;
    const sameTitleAndSink = candSink !== '' && candSink === exSink && item.title.trim().toLowerCase() === candTitle;

    if (sameEndpoints || sameTitleAndSink) {
      return {
        isDuplicate: true,
        duplicateId: item.id,
        confidence: 1.0,
        reason: `Same category (${candidate.category}) and matching call-chain anchor (${candEntry} -> ${candSink})`,
        method: 'deterministic',
      };
    }
  }

  return null;
}

export async function checkFindingDuplicate(
  candidate: CandidateFindingForDedupe,
  existing: readonly Finding[],
  opts?: { router?: ModelRouter; beforeAttempt?: () => boolean },
): Promise<DedupeVerdict> {
  if (existing.length === 0) {
    return {
      isDuplicate: false,
      duplicateId: '',
      confidence: 1.0,
      reason: 'No existing findings to compare against',
      method: 'none',
    };
  }

  const fastHit = checkDeterministicDuplicate(candidate, existing);
  if (fastHit) return fastHit;

  const sameCategory = existing.filter((f) => f.state !== 'RuledOut' && f.category === candidate.category);
  if (!opts?.router || sameCategory.length === 0) {
    return {
      isDuplicate: false,
      duplicateId: '',
      confidence: 1.0,
      reason: 'No overlapping root cause candidates in same category',
      method: 'deterministic',
    };
  }

  try {
    const session = await opts.router.spawnForRole('smol', {
      runId: 'dedupe',
      agentId: `dedupe-${Date.now()}`,
      systemPrompt:
        'You are a vulnerability finding deduplication judge. Reply with ONLY JSON: {"is_duplicate":boolean,"duplicate_id":string,"confidence":number,"reason":string}. Two findings are duplicates ONLY if they share the same root cause and would be fixed by the same code change.',
      allowedTools: [],
      workspacePath: process.cwd(),
      workspaceMode: 'readonly',
      maxOutputTokens: 512,
    });
    const prompt = JSON.stringify({
      candidate: {
        title: candidate.title,
        category: candidate.category,
        rootCause: candidate.rootCause,
        locations: candidate.callChain.map((l) => `${l.file}:${l.startLine}-${l.endLine} (${l.symbol})`),
      },
      existing: sameCategory.map((e) => ({
        id: e.id,
        title: e.title,
        rootCause: e.rootCause,
        locations: e.callChain.map((l) => `${l.file}:${l.startLine}-${l.endLine} (${l.symbol})`),
      })),
    });

    let text = '';
    try {
      const recovered = await new TurnRecovery({
        session,
        beforeAttempt: opts.beforeAttempt,
        retryConfig: () => opts.router!.config.retry,
      }).run({ role: 'user', content: prompt });
      if (recovered.error) throw new Error(recovered.error);
      text = recovered.text;
    } finally {
      await session.close();
    }

    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) {
      return { isDuplicate: false, duplicateId: '', confidence: 0, reason: 'Invalid JSON from smol dedupe', method: 'llm_smol' };
    }
    const parsed = JSON.parse(text.slice(start, end + 1)) as {
      is_duplicate?: unknown;
      duplicate_id?: unknown;
      confidence?: unknown;
      reason?: unknown;
    };
    const isDup = Boolean(parsed.is_duplicate);
    const dupId = typeof parsed.duplicate_id === 'string' ? parsed.duplicate_id : '';
    if (isDup && !sameCategory.some((e) => e.id === dupId)) {
      return {
        isDuplicate: false,
        duplicateId: '',
        confidence: 0,
        reason: `smol dedupe referenced unknown finding id "${dupId}"`,
        method: 'llm_smol',
      };
    }
    return {
      isDuplicate: isDup,
      duplicateId: isDup ? dupId : '',
      confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0,
      reason: typeof parsed.reason === 'string' ? parsed.reason : '',
      method: 'llm_smol',
    };
  } catch (err) {
    // Fail open on dedupe errors so valid findings are never dropped
    return {
      isDuplicate: false,
      duplicateId: '',
      confidence: 0,
      reason: `Dedupe check skipped on error: ${err instanceof Error ? err.message : String(err)}`,
      method: 'llm_smol',
    };
  }
}
