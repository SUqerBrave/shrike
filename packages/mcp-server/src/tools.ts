import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { runNativeComplianceGuard, runNativeFactGuard } from '@shrike/native';
import type { ModelRouter, ToolDefinition } from '@shrike/router';
import type { SandboxSession, ShrikeProxyClient } from '@shrike/sandbox';
import type { WorktreeCheckResult, WorktreeSession } from '@shrike/worktree';
import {
  AuditBriefSchema,
  CodeLocationSchema,
  CoverageOutcomeSchema,
  CoverageRiskAreaSchema,
  DependencyMetadataSchema,
  FindingCategorySchema,
  FindingSeveritySchema,
  PatchReviewSchema,
  VerificationHintSchema,
  VerificationResultSchema,
  type AuditUnit,
  type DependencyVulnerability,
  type Finding,
  type ModelRole,
  type PatchReview,
  type Precondition,
  type StaticSignal,
  type VerificationTicket,
} from '@shrike/schema';
import type { RunStore } from '@shrike/store';
import { checkDependencyDuplicate, checkFindingDuplicate } from './dedupe';

export interface RaceRequestInput {
  readonly host: string;
  readonly port: number;
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly rawHttpRequest?: string;
}

/**
 * Normalizes a structured or raw HTTP/1.1 request for Rust shrike-proxy's Last-Byte Sync engine.
 * Fixes common LLM pitfalls that trigger HTTP 505/400/hangs (double-escaped CRLF, LF-only headers,
 * stale Content-Length, missing Host, or keep-alive connections).
 */
export function buildNormalizedRaceRequest(input: RaceRequestInput): string {
  const defaultHostHeader =
    input.port === 80 || input.port === 443 ? input.host : `${input.host}:${input.port}`;

  // Structured input wins when method + path are given, or rawHttpRequest is absent
  if ((input.method && input.path) || !input.rawHttpRequest?.trim()) {
    const method = (input.method ?? 'GET').trim().toUpperCase();
    const rawPath = (input.path ?? '/').trim();
    const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const body = input.body ?? '';
    const hdrMap = new Map<string, [string, string]>();

    for (const [k, v] of Object.entries(input.headers ?? {})) {
      const key = k.trim();
      if (!key) continue;
      hdrMap.set(key.toLowerCase(), [key, String(v)]);
    }
    if (!hdrMap.has('host')) hdrMap.set('host', ['Host', defaultHostHeader]);
    hdrMap.set('connection', ['Connection', 'close']);
    if (body.length > 0) {
      hdrMap.set('content-length', ['Content-Length', String(Buffer.byteLength(body, 'utf8'))]);
    }
    const headerLines = [...hdrMap.values()].map(([k, v]) => `${k}: ${v}`);
    return `${method} ${path} HTTP/1.1\r\n${headerLines.join('\r\n')}\r\n\r\n${body}`;
  }

  // Raw HTTP request normalization
  let raw = input.rawHttpRequest;
  if (!raw.includes('\n') && (raw.includes('\\r\\n') || raw.includes('\\n'))) {
    raw = raw.replace(/\\r\\n/g, '\r\n').replace(/\\n/g, '\n');
  }

  let headerPart = raw;
  let bodyPart = '';
  const crlfSplit = raw.indexOf('\r\n\r\n');
  const lfSplit = raw.indexOf('\n\n');
  if (crlfSplit >= 0 && (lfSplit < 0 || crlfSplit <= lfSplit)) {
    headerPart = raw.slice(0, crlfSplit);
    bodyPart = raw.slice(crlfSplit + 4);
  } else if (lfSplit >= 0) {
    headerPart = raw.slice(0, lfSplit);
    bodyPart = raw.slice(lfSplit + 2);
  }

  const lines = headerPart
    .split(/\r?\n/)
    .map((l) => l.replace(/\r$/, ''))
    .filter((l, idx) => idx === 0 || l.trim().length > 0);

  let reqLine = (lines[0] ?? 'GET / HTTP/1.1').trim();
  if (!/\sHTTP\/\d\.\d$/i.test(reqLine)) {
    const parts = reqLine.split(/\s+/);
    if (parts.length >= 2) {
      reqLine = `${parts[0]!.toUpperCase()} ${parts[1]!} HTTP/1.1`;
    } else {
      reqLine = `${reqLine} / HTTP/1.1`;
    }
  } else {
    reqLine = reqLine.replace(/\sHTTP\/\d\.\d$/i, ' HTTP/1.1');
  }

  const hdrMap = new Map<string, [string, string]>();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    hdrMap.set(key.toLowerCase(), [key, val]);
  }
  if (!hdrMap.has('host')) hdrMap.set('host', ['Host', defaultHostHeader]);
  hdrMap.set('connection', ['Connection', 'close']);
  if (bodyPart.length > 0) {
    hdrMap.set('content-length', ['Content-Length', String(Buffer.byteLength(bodyPart, 'utf8'))]);
  }

  const headerLines = [...hdrMap.values()].map(([k, v]) => `${k}: ${v}`);
  return `${reqLine}\r\n${headerLines.join('\r\n')}\r\n\r\n${bodyPart}`;
}

export interface AgentGraphReader {
  renderGraph(): string;
}

export interface ToolContext {
  readonly repoRoot: string;
  readonly runStore: RunStore;
  readonly units: readonly AuditUnit[];
  readonly signals?: readonly StaticSignal[];
  readonly dependencies?: readonly DependencyVulnerability[];
  readonly agentId: string;
  readonly agentName: string;
  readonly role: ModelRole;
  readonly isRoot: boolean;
  readonly router?: ModelRouter;
  readonly coordinator?: AgentGraphReader;
  readonly sandboxSession?: SandboxSession;
  readonly proxyClient?: ShrikeProxyClient;
  readonly maxRaceConcurrency?: number;
  readonly verificationTicket?: VerificationTicket;
  readonly worktreeSession?: WorktreeSession;
  readonly patchChecks?: WorktreeCheckResult[];
  readonly expectedDiffSha256?: string;
  readonly reviewerModel?: string;
  readonly onEscalate?: (req: {
    reason: string;
    suspectedCategories: string[];
    focusFiles: string[];
  }) => void;
}

export interface RegisteredTool {
  readonly definition: ToolDefinition;
  readonly handler: (ctx: ToolContext, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

function resolveSafePath(repoRoot: string, relPath: string): string {
  if (!relPath || relPath.startsWith('/') || relPath.includes('..')) {
    throw new Error(`Unsafe relative path rejected: "${relPath}"`);
  }
  const absRoot = resolve(repoRoot);
  const absTarget = resolve(absRoot, relPath);
  if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${sep}`)) {
    throw new Error(`Path escapes repository root: "${relPath}"`);
  }
  return absTarget;
}

function walkRepoFiles(root: string, dir: string, out: string[]): void {
  const skip = new Set(['.git', 'node_modules', 'dist', 'target', '.shrike', '__pycache__', '.venv']);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) walkRepoFiles(root, join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
}

function fallbackTextSearch(
  repoRoot: string,
  query: string,
  isRegex: boolean,
  maxResults: number,
): Array<{ file: string; line: number; text: string }> {
  const absRoot = resolve(repoRoot);
  const files: string[] = [];
  walkRepoFiles(absRoot, absRoot, files);
  const re = isRegex ? new RegExp(query, 'i') : null;
  const lowerQuery = query.toLowerCase();
  const hits: Array<{ file: string; line: number; text: string }> = [];

  for (const file of files) {
    if (hits.length >= maxResults) break;
    let content: string;
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!;
      const matched = re ? re.test(text) : text.toLowerCase().includes(lowerQuery);
      if (matched) {
        hits.push({
          file: relative(absRoot, file).replace(/\\/g, '/'),
          line: i + 1,
          text: text.trim().slice(0, 240),
        });
        if (hits.length >= maxResults) break;
      }
    }
  }
  return hits;
}

const AmendBriefArgsSchema = z.object({
  section: z.enum(['rolesAndPermissions', 'trustBoundaries', 'knownProtections', 'moduleOverview']),
  previousClaim: z.string().optional(),
  correction: z.string().min(1),
  evidenceLocation: z.string().min(1),
});

const SubmitFindingArgsSchema = z.object({
  title: z.string().min(1),
  severity: FindingSeveritySchema,
  category: FindingCategorySchema,
  callChain: z.array(CodeLocationSchema).min(1),
  rootCause: z.string().min(1),
  counterevidenceChecked: z.string().min(1),
  preconditionsToVerify: z.array(z.string()).default([]),
  businessImpact: z.string().min(1),
  remediationAdvice: z.string().min(1),
  suggestedPatchSnippet: z.string().optional(),
  verificationHint: VerificationHintSchema.optional(),
});

const SubmitDependencyFindingArgsSchema = z.object({
  title: z.string().min(1),
  severity: FindingSeveritySchema,
  dependencyMetadata: DependencyMetadataSchema,
  rootCause: z.string().min(1),
  businessImpact: z.string().min(1),
  remediationAdvice: z.string().min(1),
});

const UpdateFindingArgsSchema = z.object({
  findingId: z.string().min(1),
  title: z.string().min(1).optional(),
  severity: FindingSeveritySchema.optional(),
  rootCause: z.string().min(1).optional(),
  counterevidenceChecked: z.string().min(1).optional(),
  remediationAdvice: z.string().min(1).optional(),
  suggestedPatchSnippet: z.string().optional(),
});

const RegisterPreconditionArgsSchema = z.object({
  statement: z.string().min(1),
  relatedFindingIds: z.array(z.string()).default([]),
  relatedSurface: z.string().min(1),
  defaultAssumption: z.enum(['unprotected', 'protected', 'unknown']).default('unknown'),
});

const RecordCoverageArgsSchema = z.object({
  surface: z.string().min(1),
  riskArea: CoverageRiskAreaSchema,
  outcome: CoverageOutcomeSchema,
  evidence: z.string().default(''),
});

const UpdateCoverageArgsSchema = z.object({
  entryId: z.string().min(1),
  outcome: CoverageOutcomeSchema,
  evidence: z.string().default(''),
});

function formatBriefMarkdown(brief: z.infer<typeof AuditBriefSchema>): string {
  const lines: string[] = [
    '# AuditBrief',
    '',
    '## 1. 业务背景与安全假设',
    `- **模块功能**：${brief.moduleOverview}`,
    '- **角色与权限**：',
    ...brief.rolesAndPermissions.map(
      (r) => `  - \`${r.role}\` [${r.certainty}]：${r.allowedActions.join(', ')}（约束：${r.scopeConstraint}）`,
    ),
    '- **信任边界**：',
    ...brief.trustBoundaries.map(
      (b) => `  - \`${b.source}\` -> \`${b.trustLevel}\` [${b.certainty}]（防护：${b.enforcement}）`,
    ),
    '- **已知前置防护**：',
    ...brief.knownProtections.map(
      (p) => `  - \`${p.category}\` [${p.certainty}]：${p.description}`,
    ),
    '',
  ];
  return lines.join('\n');
}

export function createBuiltinTools(): Record<string, RegisteredTool> {
  return {
    get_audit_brief: {
      definition: {
        name: 'get_audit_brief',
        description: 'Read the current run AuditBrief and any append-only amendments.',
        parameters: { type: 'object', properties: {} },
      },
      handler: async (ctx) => ({
        success: true,
        brief: ctx.runStore.loadAuditBrief(),
        amendments: ctx.runStore.listAuditBriefAmendments(),
      }),
    },

    save_audit_brief: {
      definition: {
        name: 'save_audit_brief',
        description: 'Save the initial structured AuditBrief (Prompt 2 §1).',
        parameters: {
          type: 'object',
          properties: {
            moduleOverview: { type: 'string' },
            rolesAndPermissions: { type: 'array', items: { type: 'object' } },
            trustBoundaries: { type: 'array', items: { type: 'object' } },
            knownProtections: { type: 'array', items: { type: 'object' } },
            mermaidDiagram: { type: 'string' },
          },
          required: ['moduleOverview', 'rolesAndPermissions', 'trustBoundaries', 'knownProtections'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const brief = AuditBriefSchema.parse({
          ...rawArgs,
          updatedAt: new Date().toISOString(),
        });
        ctx.runStore.saveAuditBrief(brief, formatBriefMarkdown(brief));
        return { success: true, message: 'AuditBrief saved' };
      },
    },

    amend_audit_brief: {
      definition: {
        name: 'amend_audit_brief',
        description: 'Append a factual correction to the shared AuditBrief without overwriting it.',
        parameters: {
          type: 'object',
          properties: {
            section: {
              type: 'string',
              enum: ['rolesAndPermissions', 'trustBoundaries', 'knownProtections', 'moduleOverview'],
            },
            previousClaim: { type: 'string' },
            correction: { type: 'string' },
            evidenceLocation: { type: 'string' },
          },
          required: ['section', 'correction', 'evidenceLocation'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = AmendBriefArgsSchema.parse(rawArgs);
        const amendment = {
          id: `amd-${crypto.randomUUID().slice(0, 6)}`,
          ...args,
          authorAgent: ctx.agentName,
          createdAt: new Date().toISOString(),
        };
        ctx.runStore.appendAuditBriefAmendment(amendment);
        return { success: true, amendment };
      },
    },

    read_file: {
      definition: {
        name: 'read_file',
        description: 'Read a line-numbered slice of a file inside the target repository.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            startLine: { type: 'integer' },
            endLine: { type: 'integer' },
          },
          required: ['path'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const path = String(rawArgs.path ?? '');
        const abs = resolveSafePath(ctx.repoRoot, path);
        if (!existsSync(abs)) {
          return { success: false, error: `File not found: ${path}` };
        }
        const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
        const start = Math.max(1, Number(rawArgs.startLine ?? 1));
        const end = Math.min(lines.length, Number(rawArgs.endLine ?? Math.min(lines.length, start + 200)));
        const numbered = lines
          .slice(start - 1, end)
          .map((l, idx) => `${start + idx}: ${l}`)
          .join('\n');
        return {
          success: true,
          path,
          startLine: start,
          endLine: end,
          totalLines: lines.length,
          content: numbered,
        };
      },
    },

    rg_search: {
      definition: {
        name: 'rg_search',
        description: 'Search text or regex inside the target repository.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            isRegex: { type: 'boolean' },
            maxResults: { type: 'integer' },
          },
          required: ['query'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const query = String(rawArgs.query ?? '');
        const isRegex = Boolean(rawArgs.isRegex ?? false);
        const maxResults = Math.min(100, Math.max(1, Number(rawArgs.maxResults ?? 30)));
        if (!query) return { success: false, error: 'query cannot be empty' };

        const rgBin = Bun.which('rg');
        if (rgBin) {
          const args = ['-n', '--no-heading', '--max-count', String(maxResults)];
          if (!isRegex) args.push('-F');
          args.push('-e', query, ctx.repoRoot);
          const proc = Bun.spawn([rgBin, ...args], { stdout: 'pipe', stderr: 'pipe' });
          const stdout = await new Response(proc.stdout).text();
          await proc.exited;
          const matches = stdout
            .split('\n')
            .filter(Boolean)
            .slice(0, maxResults)
            .map((line) => {
              const firstColon = line.indexOf(':');
              const secondColon = line.indexOf(':', firstColon + 1);
              return {
                file: relative(ctx.repoRoot, line.slice(0, firstColon)).replace(/\\/g, '/'),
                line: Number(line.slice(firstColon + 1, secondColon)) || 1,
                text: line.slice(secondColon + 1).trim(),
              };
            });
          return { success: true, engine: 'rg', matches };
        }

        const matches = fallbackTextSearch(ctx.repoRoot, query, isRegex, maxResults);
        return { success: true, engine: 'bun_fallback', matches };
      },
    },

    ast_query: {
      definition: {
        name: 'ast_query',
        description: 'Run a structural ast-grep query if ast-grep is installed.',
        parameters: {
          type: 'object',
          properties: {
            language: { type: 'string' },
            pattern: { type: 'string' },
          },
          required: ['pattern'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const bin = Bun.which('ast-grep') ?? Bun.which('sg');
        if (!bin) {
          return {
            success: false,
            error: 'ast-grep is not installed on this host; use rg_search or get_call_chain instead.',
          };
        }
        const args = ['run', '--json', '--pattern', String(rawArgs.pattern ?? '')];
        if (rawArgs.language) args.push('--lang', String(rawArgs.language));
        args.push(ctx.repoRoot);
        const proc = Bun.spawn([bin, ...args], { stdout: 'pipe', stderr: 'pipe' });
        const stdout = await new Response(proc.stdout).text();
        await proc.exited;
        return { success: true, raw: stdout.slice(0, 8000) };
      },
    },

    get_call_chain: {
      definition: {
        name: 'get_call_chain',
        description: 'Return an indexed AuditUnit call chain by unitId or entry route substring.',
        parameters: {
          type: 'object',
          properties: {
            entrySpec: { type: 'string' },
          },
          required: ['entrySpec'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const needle = String(rawArgs.entrySpec ?? '').trim().toLowerCase();
        const matched = ctx.units.filter(
          (u) =>
            u.unitId.toLowerCase() === needle ||
            u.entry.symbol.toLowerCase().includes(needle) ||
            u.entry.file.toLowerCase().includes(needle),
        );
        return { success: true, count: matched.length, units: matched };
      },
    },

    find_sibling_writers: {
      definition: {
        name: 'find_sibling_writers',
        description: 'Find all write paths touching the same table/resource across the repository.',
        parameters: {
          type: 'object',
          properties: {
            targetTableOrState: { type: 'string' },
            excludeFile: { type: 'string' },
          },
          required: ['targetTableOrState'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const resource = String(rawArgs.targetTableOrState ?? '').trim().toLowerCase();
        const excludeFile = typeof rawArgs.excludeFile === 'string' ? rawArgs.excludeFile : undefined;
        const hits: Array<{ file: string; line: number; symbol: string; operation: string; resource: string }> = [];
        const seen = new Set<string>();

        for (const u of ctx.units) {
          for (const s of u.siblings) {
            if (s.resource.toLowerCase().includes(resource) && s.file !== excludeFile) {
              const key = `${s.file}:${s.line}`;
              if (!seen.has(key)) {
                seen.add(key);
                hits.push(s);
              }
            }
          }
          for (const sink of u.sinks) {
            if (sink.snippet.toLowerCase().includes(resource) && sink.file !== excludeFile) {
              const key = `${sink.file}:${sink.startLine}`;
              if (!seen.has(key)) {
                seen.add(key);
                hits.push({
                  file: sink.file,
                  line: sink.startLine,
                  symbol: sink.symbol,
                  operation: 'WRITE',
                  resource,
                });
              }
            }
          }
        }
        return { success: true, resource, writers: hits };
      },
    },

    record_coverage: {
      definition: {
        name: 'record_coverage',
        description: 'Record that a surface was reviewed and how it closed (unique per surface + riskArea).',
        parameters: {
          type: 'object',
          properties: {
            surface: { type: 'string' },
            riskArea: { type: 'string', enum: ['business_logic', 'authnz', 'race_condition', 'injection', 'other'] },
            outcome: {
              type: 'string',
              enum: ['reported', 'no_issue_found', 'ruled_out', 'not_applicable', 'needs_follow_up'],
            },
            evidence: { type: 'string' },
          },
          required: ['surface', 'riskArea', 'outcome'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = RecordCoverageArgsSchema.parse(rawArgs);
        const res = ctx.runStore.recordCoverage({
          ...args,
          agentName: ctx.agentName,
        });
        return { ...res };
      },
    },

    update_coverage: {
      definition: {
        name: 'update_coverage',
        description: 'Update an existing coverage entry outcome while preserving history.',
        parameters: {
          type: 'object',
          properties: {
            entryId: { type: 'string' },
            outcome: {
              type: 'string',
              enum: ['reported', 'no_issue_found', 'ruled_out', 'not_applicable', 'needs_follow_up'],
            },
            evidence: { type: 'string' },
          },
          required: ['entryId', 'outcome'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = UpdateCoverageArgsSchema.parse(rawArgs);
        const res = ctx.runStore.updateCoverage({
          ...args,
          agentName: ctx.agentName,
        });
        return { ...res };
      },
    },

    list_coverage: {
      definition: {
        name: 'list_coverage',
        description: 'List coverage ledger entries for this run.',
        parameters: {
          type: 'object',
          properties: {
            outcome: { type: 'string' },
          },
        },
      },
      handler: async (ctx, rawArgs) => {
        const filter = typeof rawArgs.outcome === 'string' ? rawArgs.outcome : undefined;
        const entries = ctx.runStore
          .listCoverage()
          .filter((e) => !filter || e.outcome === filter);
        return { success: true, count: entries.length, entries };
      },
    },

    register_precondition: {
      definition: {
        name: 'register_precondition',
        description: 'Register an external precondition requiring human confirmation.',
        parameters: {
          type: 'object',
          properties: {
            statement: { type: 'string' },
            relatedFindingIds: { type: 'array', items: { type: 'string' } },
            relatedSurface: { type: 'string' },
            defaultAssumption: { type: 'string', enum: ['unprotected', 'protected', 'unknown'] },
          },
          required: ['statement', 'relatedSurface'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = RegisterPreconditionArgsSchema.parse(rawArgs);
        const existing = ctx.runStore
          .listPreconditions()
          .find((p) => p.statement.trim().toLowerCase() === args.statement.trim().toLowerCase());
        const now = new Date().toISOString();
        if (existing) {
          const mergedIds = [...new Set([...existing.relatedFindingIds, ...args.relatedFindingIds])];
          const updated: Precondition = {
            ...existing,
            relatedFindingIds: mergedIds,
            updatedAt: now,
          };
          ctx.runStore.savePrecondition(updated);
          return { success: true, deduplicated: true, precondition: updated };
        }
        const nextNum = ctx.runStore.listPreconditions().length + 1;
        const item: Precondition = {
          id: `pre-${String(nextNum).padStart(3, '0')}`,
          statement: args.statement,
          relatedFindingIds: args.relatedFindingIds,
          relatedSurface: args.relatedSurface,
          status: 'pending',
          defaultAssumption: args.defaultAssumption,
          updatedAt: now,
        };
        ctx.runStore.savePrecondition(item);
        return { success: true, precondition: item };
      },
    },

    submit_finding: {
      definition: {
        name: 'submit_finding',
        description:
          'Submit a validated defensive finding. Automatically runs Rust Fact Guard (file:line & snippet), Compliance Guard (no exploit payloads, secret redaction), and semantic deduplication.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            severity: { type: 'string', enum: ['high', 'medium'] },
            category: {
              type: 'string',
              enum: [
                'business_logic',
                'authnz',
                'race_condition',
                'injection',
                'ssrf',
                'path_traversal',
                'deserialization',
                'dependency_cve',
              ],
            },
            callChain: {
              type: 'array',
              minItems: 1,
              description: 'Ordered cross-file call chain verified from real source lines.',
              items: {
                type: 'object',
                properties: {
                  file: { type: 'string', description: 'Relative POSIX path inside repository (no leading slash or ..).' },
                  startLine: { type: 'integer', minimum: 1, description: '1-indexed start line number.' },
                  endLine: { type: 'integer', minimum: 1, description: '1-indexed end line number.' },
                  symbol: { type: 'string', description: 'Function, route, or method name.' },
                  role: {
                    type: 'string',
                    enum: ['entry', 'middleware', 'control', 'sink', 'schema'],
                    description: 'Node role in the call chain.',
                  },
                  snippet: { type: 'string', description: 'Exact source text from startLine..endLine.' },
                },
                required: ['file', 'startLine', 'endLine', 'symbol', 'role', 'snippet'],
              },
            },
            rootCause: { type: 'string' },
            counterevidenceChecked: { type: 'string' },
            preconditionsToVerify: { type: 'array', items: { type: 'string' } },
            businessImpact: { type: 'string' },
            remediationAdvice: { type: 'string' },
            suggestedPatchSnippet: { type: 'string' },
            verificationHint: {
              type: 'object',
              properties: {
                hypothesisAssertion: { type: 'string' },
                expectedInvariant: { type: 'string' },
                entryHint: {
                  type: 'object',
                  properties: {
                    method: { type: 'string' },
                    path: { type: 'string' },
                  },
                  required: ['method', 'path'],
                },
              },
              required: ['hypothesisAssertion', 'expectedInvariant'],
            },
          },
          required: [
            'title',
            'severity',
            'category',
            'callChain',
            'rootCause',
            'counterevidenceChecked',
            'businessImpact',
            'remediationAdvice',
          ],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = SubmitFindingArgsSchema.parse(rawArgs);

        // 1. Rust Fact Guard (zero hallucinated file:line / snippets)
        const fact = await runNativeFactGuard(ctx.repoRoot, args.callChain);
        if (!fact.ok) {
          return {
            success: false,
            stage: 'fact_guard',
            error: 'Fact Guard rejected one or more code locations. Verify real file paths, line numbers, and snippets with read_file before re-submitting.',
            guardErrors: fact.issues,
          };
        }

        // 2. Rust Compliance Guard (defensive-only, secret redaction)
        const complianceFields: Record<string, string> = {
          rootCause: args.rootCause,
          businessImpact: args.businessImpact,
          remediationAdvice: args.remediationAdvice,
          ...(args.suggestedPatchSnippet ? { suggestedPatchSnippet: args.suggestedPatchSnippet } : {}),
        };
        const comp = await runNativeComplianceGuard(complianceFields);
        if (!comp.ok) {
          return {
            success: false,
            stage: 'compliance_guard',
            error: 'Compliance Guard blocked offensive/exploit content. Re-submit strictly in defensive analysis terms without exploit payloads.',
            blockedPatterns: comp.blockedPatterns,
          };
        }

        // 3. Semantic & deterministic deduplication
        const existing = ctx.runStore.listFindings();
        const dedupe = await checkFindingDuplicate(
          {
            title: args.title,
            category: args.category,
            callChain: args.callChain,
            rootCause: comp.redactedFields.rootCause ?? args.rootCause,
          },
          existing,
          { router: ctx.router },
        );
        if (dedupe.isDuplicate) {
          return {
            success: true,
            duplicate: true,
            duplicateId: dedupe.duplicateId,
            reason: dedupe.reason,
            method: dedupe.method,
          };
        }

        const id = `vuln-${String(existing.length + 1).padStart(4, '0')}`;
        const now = new Date().toISOString();
        const needsConfirm = args.preconditionsToVerify.length > 0;
        const finding: Finding = {
          id,
          title: args.title,
          severity: args.severity,
          category: args.category,
          state: needsConfirm ? 'NeedsConfirmation' : 'StaticConfirmed',
          confidence: needsConfirm ? 'low' : 'medium',
          callChain: args.callChain,
          rootCause: comp.redactedFields.rootCause ?? args.rootCause,
          counterevidenceChecked: args.counterevidenceChecked,
          preconditionsToVerify: args.preconditionsToVerify,
          businessImpact: comp.redactedFields.businessImpact ?? args.businessImpact,
          remediationAdvice: comp.redactedFields.remediationAdvice ?? args.remediationAdvice,
          suggestedPatchSnippet: comp.redactedFields.suggestedPatchSnippet ?? args.suggestedPatchSnippet,
          verificationHint: args.verificationHint,
          createdAt: now,
          updatedAt: now,
        };
        ctx.runStore.saveFinding(finding);

        // Register any preconditions linked to this finding
        const surface = args.callChain[0]
          ? `${args.callChain[0].file}:${args.callChain[0].symbol}`
          : args.title;
        for (const stmt of args.preconditionsToVerify) {
          const allPre = ctx.runStore.listPreconditions();
          const hit = allPre.find((p) => p.statement.trim().toLowerCase() === stmt.trim().toLowerCase());
          if (hit) {
            ctx.runStore.savePrecondition({
              ...hit,
              relatedFindingIds: [...new Set([...hit.relatedFindingIds, id])],
              updatedAt: now,
            });
          } else {
            ctx.runStore.savePrecondition({
              id: `pre-${String(allPre.length + 1).padStart(3, '0')}`,
              statement: stmt,
              relatedFindingIds: [id],
              relatedSurface: surface,
              status: 'pending',
              defaultAssumption: 'unknown',
              updatedAt: now,
            });
          }
        }

        // Record coverage as reported (if not already present)
        ctx.runStore.recordCoverage({
          surface,
          riskArea: args.category,
          outcome: 'reported',
          evidence: `Filed ${id} (${args.severity}): ${args.title}`,
          agentName: ctx.agentName,
        });

        return {
          success: true,
          duplicate: false,
          findingId: id,
          state: finding.state,
          secretsRedacted: comp.secretsFound.length,
        };
      },
    },

    list_static_signals: {
      definition: {
        name: 'list_static_signals',
        description: 'List normalized static scanner signals (opengrep, ast-grep, gitleaks, trivy, shrike-indexer) and dependency CVEs.',
        parameters: {
          type: 'object',
          properties: {
            scanner: { type: 'string' },
            fileContains: { type: 'string' },
            limit: { type: 'integer' },
          },
        },
      },
      handler: async (ctx, rawArgs) => {
        const scanner = typeof rawArgs.scanner === 'string' ? rawArgs.scanner.toLowerCase() : undefined;
        const fileContains = typeof rawArgs.fileContains === 'string' ? rawArgs.fileContains.toLowerCase() : undefined;
        const limit = Math.min(200, Math.max(1, Number(rawArgs.limit ?? 50)));
        const filtered = (ctx.signals ?? [])
          .filter((s) => (!scanner || s.scanner.toLowerCase() === scanner) && (!fileContains || s.file.toLowerCase().includes(fileContains)))
          .slice(0, limit);
        return {
          success: true,
          count: filtered.length,
          signals: filtered,
          dependencies: ctx.dependencies ?? [],
        };
      },
    },

    submit_dependency_finding: {
      definition: {
        name: 'submit_dependency_finding',
        description: 'Submit a contextualized SCA dependency CVE finding with reachability evidence (deduplicated by CVE + package + ecosystem + manifestPath).',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            severity: { type: 'string', enum: ['high', 'medium'] },
            dependencyMetadata: { type: 'object' },
            rootCause: { type: 'string' },
            businessImpact: { type: 'string' },
            remediationAdvice: { type: 'string' },
          },
          required: ['title', 'severity', 'dependencyMetadata', 'rootCause', 'businessImpact', 'remediationAdvice'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const parsed = SubmitDependencyFindingArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            error: `Invalid dependency finding: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          };
        }
        const args = parsed.data;
        const existing = ctx.runStore.listFindings();
        const dup = checkDependencyDuplicate(args.dependencyMetadata, existing);
        if (dup) {
          return {
            success: true,
            duplicate: true,
            duplicateId: dup.duplicateId,
            reason: dup.reason,
            method: dup.method,
          };
        }

        const id = `vuln-${String(existing.length + 1).padStart(4, '0')}`;
        const now = new Date().toISOString();
        const finding: Finding = {
          id,
          title: args.title,
          severity: args.severity,
          category: 'dependency_cve',
          state: 'StaticConfirmed',
          confidence: args.dependencyMetadata.reachable ? 'high' : 'medium',
          callChain: [
            {
              file: args.dependencyMetadata.manifestPath,
              startLine: 1,
              endLine: 1,
              symbol: `${args.dependencyMetadata.packageName}@${args.dependencyMetadata.installedVersion}`,
              role: 'schema',
              snippet: `${args.dependencyMetadata.cve}: ${args.dependencyMetadata.packageName}@${args.dependencyMetadata.installedVersion}`,
            },
          ],
          rootCause: args.rootCause,
          counterevidenceChecked: args.dependencyMetadata.reachabilityEvidence,
          preconditionsToVerify: [],
          businessImpact: args.businessImpact,
          remediationAdvice: args.remediationAdvice,
          dependencyMetadata: args.dependencyMetadata,
          createdAt: now,
          updatedAt: now,
        };
        ctx.runStore.saveFinding(finding);
        ctx.runStore.recordCoverage({
          surface: `${args.dependencyMetadata.manifestPath}:${args.dependencyMetadata.packageName}`,
          riskArea: 'dependency_cve',
          outcome: 'reported',
          evidence: `Filed ${id} (${args.dependencyMetadata.cve}, reachable=${args.dependencyMetadata.reachable})`,
          agentName: ctx.agentName,
        });
        return { success: true, duplicate: false, findingId: id, state: finding.state };
      },
    },

    update_finding: {
      definition: {
        name: 'update_finding',
        description: 'Update an existing finding by findingId.',
        parameters: {
          type: 'object',
          properties: {
            findingId: { type: 'string' },
            title: { type: 'string' },
            severity: { type: 'string', enum: ['high', 'medium'] },
            rootCause: { type: 'string' },
            counterevidenceChecked: { type: 'string' },
            remediationAdvice: { type: 'string' },
            suggestedPatchSnippet: { type: 'string' },
          },
          required: ['findingId'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = UpdateFindingArgsSchema.parse(rawArgs);
        const current = ctx.runStore.getFinding(args.findingId);
        if (!current) return { success: false, error: `Finding "${args.findingId}" not found` };
        const updated: Finding = {
          ...current,
          title: args.title ?? current.title,
          severity: args.severity ?? current.severity,
          rootCause: args.rootCause ?? current.rootCause,
          counterevidenceChecked: args.counterevidenceChecked ?? current.counterevidenceChecked,
          remediationAdvice: args.remediationAdvice ?? current.remediationAdvice,
          suggestedPatchSnippet: args.suggestedPatchSnippet ?? current.suggestedPatchSnippet,
          updatedAt: new Date().toISOString(),
        };
        ctx.runStore.saveFinding(updated);
        return { success: true, finding: updated };
      },
    },

    list_findings: {
      definition: {
        name: 'list_findings',
        description: 'List findings recorded in this run.',
        parameters: { type: 'object', properties: {} },
      },
      handler: async (ctx) => {
        const findings = ctx.runStore.listFindings();
        return { success: true, count: findings.length, findings };
      },
    },

    get_finding: {
      definition: {
        name: 'get_finding',
        description: 'Read a single finding by id.',
        parameters: {
          type: 'object',
          properties: { findingId: { type: 'string' } },
          required: ['findingId'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const finding = ctx.runStore.getFinding(String(rawArgs.findingId ?? ''));
        if (!finding) return { success: false, error: 'Finding not found' };
        return { success: true, finding };
      },
    },

    view_agent_graph: {
      definition: {
        name: 'view_agent_graph',
        description: 'View the multi-agent coordination tree.',
        parameters: { type: 'object', properties: {} },
      },
      handler: async (ctx) => ({
        success: true,
        graph: ctx.coordinator?.renderGraph() ?? '(single agent)',
      }),
    },

    agent_finish: {
      definition: {
        name: 'agent_finish',
        description: 'Finish this worker agent and submit its concise summary and open items.',
        parameters: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            openItems: { type: 'array', items: { type: 'string' } },
          },
          required: ['summary'],
        },
      },
      handler: async (_ctx, rawArgs) => ({
        success: true,
        completed: true,
        summary: String(rawArgs.summary ?? ''),
        openItems: Array.isArray(rawArgs.openItems) ? rawArgs.openItems : [],
      }),
    },

    finish_audit: {
      definition: {
        name: 'finish_audit',
        description: 'Complete the root audit run.',
        parameters: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
          },
          required: ['summary'],
        },
      },
      handler: async (_ctx, rawArgs) => ({
        success: true,
        completed: true,
        summary: String(rawArgs.summary ?? ''),
      }),
    },

    sandbox_exec: {
      definition: {
        name: 'sandbox_exec',
        description: 'Execute a verification command inside the isolated sandbox workdir (poc_verifier only).',
        parameters: {
          type: 'object',
          properties: {
            cmd: { type: 'string' },
            workdir: { type: 'string' },
            timeoutSec: { type: 'number' },
          },
          required: ['cmd'],
        },
      },
      handler: async (ctx, rawArgs) => {
        if (!ctx.sandboxSession) {
          return { success: false, error: 'No sandbox session attached to this context' };
        }
        const cmd = String(rawArgs.cmd ?? '');
        if (!cmd.trim()) return { success: false, error: 'cmd cannot be empty' };
        const res = await ctx.sandboxSession.exec(cmd, {
          workdir: typeof rawArgs.workdir === 'string' ? rawArgs.workdir : undefined,
          timeoutSec: typeof rawArgs.timeoutSec === 'number' ? rawArgs.timeoutSec : undefined,
        });
        return {
          success: res.exitCode === 0,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          stdout: res.stdout.slice(0, 16_000),
          stderr: res.stderr.slice(0, 8_000),
        };
      },
    },

    proxy_list_requests: {
      definition: {
        name: 'proxy_list_requests',
        description:
          'List compact summaries of HTTP exchanges recorded by shrike-proxy (default limit 20). Use proxy_view_request(exchangeId) for full headers and body.',
        parameters: {
          type: 'object',
          properties: {
            host: { type: 'string' },
            pathContains: { type: 'string' },
            method: { type: 'string' },
            limit: { type: 'integer' },
          },
        },
      },
      handler: async (ctx, rawArgs) => {
        if (!ctx.proxyClient) {
          return { success: false, error: 'shrike-proxy client not available' };
        }
        const rawLimit = typeof rawArgs.limit === 'number' ? Math.floor(rawArgs.limit) : 20;
        const limit = Math.max(1, Math.min(50, rawLimit));
        const items = await ctx.proxyClient.listExchanges({
          host: typeof rawArgs.host === 'string' ? rawArgs.host : undefined,
          pathContains: typeof rawArgs.pathContains === 'string' ? rawArgs.pathContains : undefined,
          method: typeof rawArgs.method === 'string' ? rawArgs.method : undefined,
          limit,
        });
        const compact = items.map((e) => ({
          exchangeId: e.exchangeId,
          method: e.method,
          url: e.url,
          host: e.host,
          status: e.status,
          durationMs: e.durationMs,
          responsePreview: (e.responseBodyPreview ?? '').slice(0, 180),
        }));
        return {
          success: true,
          count: compact.length,
          exchanges: compact,
          hint: 'Use proxy_view_request(exchangeId) to inspect full headers and body of a specific exchange.',
        };
      },
    },

    proxy_view_request: {
      definition: {
        name: 'proxy_view_request',
        description: 'View a single redacted HTTP exchange by exchangeId.',
        parameters: {
          type: 'object',
          properties: { exchangeId: { type: 'string' } },
          required: ['exchangeId'],
        },
      },
      handler: async (ctx, rawArgs) => {
        if (!ctx.proxyClient) {
          return { success: false, error: 'shrike-proxy client not available' };
        }
        const exchange = await ctx.proxyClient.viewExchange(String(rawArgs.exchangeId ?? ''));
        return { success: true, exchange };
      },
    },

    proxy_replay: {
      definition: {
        name: 'proxy_replay',
        description: 'Replay a recorded HTTP exchange with optional path/headers/body overrides.',
        parameters: {
          type: 'object',
          properties: {
            exchangeId: { type: 'string' },
            overrides: { type: 'object' },
          },
          required: ['exchangeId'],
        },
      },
      handler: async (ctx, rawArgs) => {
        if (!ctx.proxyClient) {
          return { success: false, error: 'shrike-proxy client not available' };
        }
        const overrides = rawArgs.overrides as { path?: string; headers?: Record<string, string>; body?: string } | undefined;
        const exchange = await ctx.proxyClient.replayExchange(String(rawArgs.exchangeId ?? ''), overrides);
        return { success: true, exchange };
      },
    },

    run_race_burst: {
      definition: {
        name: 'run_race_burst',
        description:
          'Fire a microsecond-synchronized HTTP/1.1 Last-Byte Sync concurrency burst via Rust shrike-proxy. Prefer structured fields (method, path, headers, body) or pass rawHttpRequest (CRLF/Content-Length/Connection: close are normalized automatically).',
        parameters: {
          type: 'object',
          properties: {
            host: { type: 'string' },
            port: { type: 'integer' },
            method: { type: 'string' },
            path: { type: 'string' },
            headers: { type: 'object' },
            body: { type: 'string' },
            rawHttpRequest: { type: 'string' },
            concurrency: { type: 'integer' },
          },
          required: ['host', 'port', 'concurrency'],
        },
      },
      handler: async (ctx, rawArgs) => {
        if (!ctx.proxyClient) {
          return { success: false, error: 'shrike-proxy client not available' };
        }
        const maxC = ctx.maxRaceConcurrency ?? 30;
        const concurrency = Math.max(2, Number(rawArgs.concurrency ?? 2));
        if (concurrency > maxC) {
          return { success: false, error: `Requested concurrency ${concurrency} exceeds maxRaceConcurrency=${maxC}` };
        }
        const host = String(rawArgs.host ?? '');
        const port = Number(rawArgs.port ?? 80);
        const normalizedReq = buildNormalizedRaceRequest({
          host,
          port,
          method: typeof rawArgs.method === 'string' ? rawArgs.method : undefined,
          path: typeof rawArgs.path === 'string' ? rawArgs.path : undefined,
          headers:
            rawArgs.headers && typeof rawArgs.headers === 'object' && !Array.isArray(rawArgs.headers)
              ? (rawArgs.headers as Record<string, string>)
              : undefined,
          body: typeof rawArgs.body === 'string' ? rawArgs.body : undefined,
          rawHttpRequest:
            typeof rawArgs.rawHttpRequest === 'string' ? rawArgs.rawHttpRequest : undefined,
        });
        const burst = await ctx.proxyClient.runRaceBurst({
          host,
          port,
          rawHttpRequest: normalizedReq,
          concurrency,
        });
        return { success: true, burst };
      },
    },

    submit_verification_result: {
      definition: {
        name: 'submit_verification_result',
        description: 'Submit the structured dynamic verification result for the assigned VerificationTicket.',
        parameters: {
          type: 'object',
          properties: {
            ticketId: { type: 'string' },
            findingId: { type: 'string' },
            outcome: { type: 'string', enum: ['verified_reproducible', 'blocked_by_control', 'env_blocked'] },
            modeUsed: { type: 'string', enum: ['live_target', 'container_boot', 'harness_test'] },
            exchangeIds: { type: 'array', items: { type: 'string' } },
            summaryForFrontier: { type: 'string' },
            controlObserved: { type: ['string', 'null'] },
            stateDiffSummary: { type: 'object' },
            regressionAssertion: { type: 'string' },
            artifactPaths: { type: 'array', items: { type: 'string' } },
          },
          required: ['ticketId', 'findingId', 'outcome', 'modeUsed', 'summaryForFrontier'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const result = VerificationResultSchema.parse({
          ...rawArgs,
          controlObserved: rawArgs.controlObserved ?? null,
          exchangeIds: Array.isArray(rawArgs.exchangeIds) ? rawArgs.exchangeIds : [],
          artifactPaths: Array.isArray(rawArgs.artifactPaths) ? rawArgs.artifactPaths : [],
        });

        // Verify cited exchange_ids truly exist in shrike-proxy to prevent fabricated evidence
        if (ctx.proxyClient && result.exchangeIds.length > 0) {
          const check = await ctx.proxyClient.verifyExchangeIds(result.exchangeIds);
          if (!check.ok) {
            return {
              success: false,
              error: `Unknown exchange_ids not present in shrike-proxy: ${check.missing.join(', ')}`,
            };
          }
        }

        ctx.runStore.saveVerificationResult(result);
        return {
          success: true,
          completed: true,
          result,
        };
      },
    },

    worktree_apply_patch: {
      definition: {
        name: 'worktree_apply_patch',
        description: 'Apply exact character-matched file edits inside the isolated Git Worktree (patch_author only).',
        parameters: {
          type: 'object',
          properties: {
            findingId: { type: 'string' },
            files: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  before: { type: 'string' },
                  after: { type: 'string' },
                },
                required: ['path', 'before', 'after'],
              },
            },
          },
          required: ['findingId', 'files'],
        },
      },
      handler: async (ctx, rawArgs) => {
        if (!ctx.worktreeSession) {
          return { success: false, error: 'No isolated worktree session attached' };
        }
        const files = rawArgs.files as Array<{ path: string; before: string; after: string }>;
        if (!Array.isArray(files) || files.length === 0) {
          return { success: false, error: 'files must be a non-empty array' };
        }
        const { applied } = ctx.worktreeSession.applyEdits(files);
        const { diff, sha256 } = await ctx.worktreeSession.exportDiff();
        return {
          success: true,
          applied,
          diffSha256: sha256,
          diffPreview: diff.slice(0, 8000),
        };
      },
    },

    worktree_run_checks: {
      definition: {
        name: 'worktree_run_checks',
        description: 'Run repository formatter/linter/typecheck/tests inside the isolated Git Worktree.',
        parameters: {
          type: 'object',
          properties: {
            findingId: { type: 'string' },
            commands: { type: 'array', items: { type: 'string' } },
          },
          required: ['findingId'],
        },
      },
      handler: async (ctx, rawArgs) => {
        if (!ctx.worktreeSession) {
          return { success: false, error: 'No isolated worktree session attached' };
        }
        const commands = Array.isArray(rawArgs.commands)
          ? rawArgs.commands.map((c) => String(c))
          : undefined;
        const checks = await ctx.worktreeSession.runChecks(commands);
        if (ctx.patchChecks) {
          ctx.patchChecks.push(...checks);
        }
        return {
          success: checks.every((c) => c.status !== 'failed'),
          checks,
        };
      },
    },

    submit_patch_review: {
      definition: {
        name: 'submit_patch_review',
        description: 'Submit the independent blind-review verdict for a candidate patch diff.',
        parameters: {
          type: 'object',
          properties: {
            findingId: { type: 'string' },
            diffSha256: { type: 'string' },
            decision: { type: 'string', enum: ['approve', 'withhold'] },
            reason: { type: 'string' },
            scope: { type: 'string' },
          },
          required: ['findingId', 'diffSha256', 'decision', 'reason', 'scope'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const diffSha256 = String(rawArgs.diffSha256 ?? '');
        if (ctx.expectedDiffSha256 && diffSha256 !== ctx.expectedDiffSha256) {
          return {
            success: false,
            error: `diffSha256 mismatch: expected "${ctx.expectedDiffSha256}", got "${diffSha256}". Review rejected to prevent stale/tampered diff approval.`,
          };
        }
        const review: PatchReview = PatchReviewSchema.parse({
          findingId: String(rawArgs.findingId ?? ''),
          diffSha256,
          decision: rawArgs.decision,
          reason: String(rawArgs.reason ?? ''),
          scope: String(rawArgs.scope ?? ''),
          reviewerModel: ctx.reviewerModel ?? ctx.agentName,
          checks: ctx.patchChecks ?? [],
          reviewedAt: new Date().toISOString(),
        });
        return {
          success: true,
          completed: true,
          review,
        };
      },
    },

    list_files: {
      definition: {
        name: 'list_files',
        description:
          'List repository files (sorted relative paths, skipping build/vendor directories) to inspect project layout without guessing filenames.',
        parameters: {
          type: 'object',
          properties: {
            dir: {
              type: 'string',
              description: 'Optional relative directory path (defaults to "." repository root).',
            },
            maxFiles: {
              type: 'integer',
              minimum: 1,
              maximum: 500,
              description: 'Maximum number of files to return (default 200, max 500).',
            },
          },
        },
      },
      handler: async (ctx, rawArgs) => {
        const rawDir = typeof rawArgs.dir === 'string' ? rawArgs.dir.trim() : '';
        const absRoot = resolve(ctx.repoRoot);
        const absDir =
          rawDir === '' || rawDir === '.' ? absRoot : resolveSafePath(absRoot, rawDir);
        if (!existsSync(absDir)) {
          return { success: false, error: `Directory not found: ${rawDir || '.'}` };
        }
        const rawMax = typeof rawArgs.maxFiles === 'number' ? Math.floor(rawArgs.maxFiles) : 200;
        const maxFiles = Math.max(1, Math.min(500, Number.isFinite(rawMax) ? rawMax : 200));
        const allPaths: string[] = [];
        walkRepoFiles(absRoot, absDir, allPaths);
        const relSorted = allPaths
          .map((p) => relative(absRoot, p).replace(/\\/g, '/'))
          .sort();
        return {
          success: true,
          dir: rawDir || '.',
          total: relSorted.length,
          truncated: relSorted.length > maxFiles,
          files: relSorted.slice(0, maxFiles),
        };
      },
    },

    escalate_to_deep: {
      definition: {
        name: 'escalate_to_deep',
        description:
          'Escalate the current AuditUnit from sast_triage to auditor_deep when subtle cross-file business logic, AuthN/AuthZ, or concurrency risks are detected.',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: 'Concrete code-based reason why deep frontier auditing is required.' },
            suspectedCategories: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional suspected vulnerability categories.',
            },
            focusFiles: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional relative file paths for deep auditor focus.',
            },
          },
          required: ['reason'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const reason = String(rawArgs.reason ?? '').trim();
        if (!reason) {
          return { success: false, error: 'reason is required for escalate_to_deep' };
        }
        const suspectedCategories = Array.isArray(rawArgs.suspectedCategories)
          ? rawArgs.suspectedCategories.map((s) => String(s))
          : [];
        const focusFiles = Array.isArray(rawArgs.focusFiles)
          ? rawArgs.focusFiles.map((s) => String(s))
          : [];
        ctx.onEscalate?.({ reason, suspectedCategories, focusFiles });
        return {
          success: true,
          completed: true,
          escalated: true,
          reason,
          suspectedCategories,
          focusFiles,
        };
      },
    },
  };
}
