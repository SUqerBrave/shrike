import { VerificationResultSchema } from '@shrike/schema';
import type { RegisteredTool } from './tools';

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

export function createSandboxTools(): Record<string, RegisteredTool> {
  return {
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
  };
}
