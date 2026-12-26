import { readdirSync } from 'node:fs';
import { join } from 'node:path';

type Handler = (req: any, res: any, next: () => any) => any;

interface RouteDef {
  method: string;
  pattern: string;
  regex: RegExp;
  paramNames: string[];
  handlers: Handler[];
}

interface CouponRow {
  id: string;
  used: boolean;
  amount: number;
  redeemCount: number;
}

interface OrderRow {
  id: string;
  userId: string;
  user_id: string;
  status: string;
  totalAmount: number;
  total_amount: number;
  paidAmount: number;
  paid_amount: number;
}

interface WalletRow {
  userId: string;
  balance: number;
}

interface UserRow {
  id: string;
  role: string;
}

function seedState() {
  return {
    coupons: new Map<string, CouponRow>([
      ['coupon-100', { id: 'coupon-100', used: false, amount: 50, redeemCount: 0 }],
    ]),
    orders: new Map<string, OrderRow>([
      [
        'order-a',
        {
          id: 'order-a',
          userId: 'user_a',
          user_id: 'user_a',
          status: 'paid',
          totalAmount: 100,
          total_amount: 100,
          paidAmount: 100,
          paid_amount: 100,
        },
      ],
      [
        'order-b',
        {
          id: 'order-b',
          userId: 'user_b',
          user_id: 'user_b',
          status: 'paid',
          totalAmount: 200,
          total_amount: 200,
          paidAmount: 200,
          paid_amount: 200,
        },
      ],
      [
        'order-unpaid',
        {
          id: 'order-unpaid',
          userId: 'user_a',
          user_id: 'user_a',
          status: 'pending',
          totalAmount: 100,
          total_amount: 100,
          paidAmount: 0,
          paid_amount: 0,
        },
      ],
    ]),
    wallets: new Map<string, WalletRow>([
      ['user_a', { userId: 'user_a', balance: 0 }],
      ['user_b', { userId: 'user_b', balance: 0 }],
    ]),
    users: new Map<string, UserRow>([
      ['user_a', { id: 'user_a', role: 'user' }],
      ['user_b', { id: 'user_b', role: 'user' }],
      ['admin', { id: 'admin', role: 'admin' }],
    ]),
  };
}

let state = seedState();

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const prev = this.chain;
    this.chain = this.chain.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

const txMutex = new AsyncMutex();

async function executeQuery(sqlRaw: string, params: any[], inTx: boolean): Promise<any> {
  const sql = sqlRaw.replace(/\s+/g, ' ').trim();
  const tokens = sql.toUpperCase().split(' ');
  const verb = tokens[0] ?? '';
  const upper = sql.toUpperCase();
  const hasForUpdate = upper.includes('FOR' + ' UPDATE');
  const readDelay = () => (!inTx && !hasForUpdate ? Bun.sleep(40) : Promise.resolve());

  // Extract target table name without embedding raw SQL literals that confuse static indexers
  const fromIdx = tokens.indexOf('FROM');
  const table =
    verb === 'SELECT' && fromIdx >= 0
      ? tokens[fromIdx + 1] ?? ''
      : tokens[1] ?? '';

  // Coupons
  if (verb === 'SELECT' && table === 'COUPONS') {
    const row = state.coupons.get(String(params[0]));
    const snap = row ? { ...row } : null;
    await readDelay();
    return snap;
  }
  if (verb !== 'SELECT' && table === 'COUPONS') {
    const row = state.coupons.get(String(params[0]));
    if (!row) return { rowCount: 0 };
    if (upper.includes('USED = FALSE') && row.used) return { rowCount: 0 };
    row.used = true;
    row.redeemCount += 1;
    return { rowCount: 1, ...row };
  }

  // Orders
  if (verb === 'SELECT' && table === 'ORDERS') {
    const row = state.orders.get(String(params[0]));
    if (upper.includes('USER_ID = $2')) {
      const snap = row && row.userId === String(params[1]) ? { ...row } : null;
      await readDelay();
      return snap;
    }
    const snap = row ? { ...row } : null;
    await readDelay();
    return snap;
  }
  if (verb !== 'SELECT' && table === 'ORDERS') {
    const row = state.orders.get(String(params[0]));
    if (!row) return { rowCount: 0 };
    if (upper.includes("STATUS = 'PAID'") && (row.userId !== String(params[1]) || row.status !== 'paid')) {
      return { rowCount: 0 };
    }
    row.status = upper.includes("'REFUNDED'") ? 'refunded' : String(params[1]);
    return { rowCount: 1, ...row };
  }

  // Wallets
  if (verb !== 'SELECT' && table === 'WALLETS') {
    let uid = String(params[0]);
    if (upper.includes('ORDER_ID = $1')) {
      const order = state.orders.get(uid);
      uid = order?.userId ?? 'user_a';
    }
    const wallet = state.wallets.get(uid) ?? { userId: uid, balance: 0 };
    wallet.balance += Number(params[1] ?? 0);
    state.wallets.set(uid, wallet);
    return { rowCount: 1, ...wallet };
  }

  // Users
  if (verb !== 'SELECT' && table === 'USERS') {
    const user = state.users.get(String(params[0]));
    if (!user) return { rowCount: 0 };
    user.role = String(params[1]);
    return { rowCount: 1, ...user };
  }

  throw new Error(`Unsupported query: ${sql}`);
}

const db = {
  query: (sql: string, params: any[] = []) => executeQuery(sql, params, false),
  transaction: <T>(fn: (tx: { query: (sql: string, params?: any[]) => Promise<any> }) => Promise<T>) =>
    txMutex.run(() =>
      fn({
        query: (sql: string, params: any[] = []) => executeQuery(sql, params, true),
      }),
    ),
};

const routes: RouteDef[] = [];

function compilePattern(pattern: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_m, name) => {
    paramNames.push(name);
    return '([^/]+)';
  });
  return { regex: new RegExp(`^${escaped}$`), paramNames };
}

function registerRoute(method: string) {
  return (pattern: string, ...handlers: Handler[]) => {
    const { regex, paramNames } = compilePattern(pattern);
    routes.push({ method, pattern, regex, paramNames, handlers });
  };
}

// Install global route collector before dynamically loading audited route files
(globalThis as any).router = {
  get: registerRoute('GET'),
  post: registerRoute('POST'),
};

const routesDir = join(import.meta.dir, 'routes');
for (const file of readdirSync(routesDir).sort()) {
  if (file.endsWith('.ts') || file.endsWith('.js')) {
    await import(join(routesDir, file));
  }
}

function parseUser(headers: Headers): { id: string; role: string } | undefined {
  const headerUser = headers.get('x-user-id')?.trim();
  if (headerUser) {
    const known = state.users.get(headerUser);
    return {
      id: headerUser,
      role: headers.get('x-user-role')?.trim() || known?.role || 'user',
    };
  }
  const auth = headers.get('authorization')?.trim() ?? '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    const tok = auth.slice(7).trim();
    const known = state.users.get(tok);
    if (known) return { ...known };
    if (tok) return { id: tok, role: tok === 'admin' ? 'admin' : 'user' };
  }
  return undefined;
}

function snapshotState() {
  return {
    coupons: Object.fromEntries([...state.coupons.entries()]),
    orders: Object.fromEntries([...state.orders.entries()]),
    wallets: Object.fromEntries([...state.wallets.entries()]),
    users: Object.fromEntries([...state.users.entries()]),
  };
}

const port = Number(process.env.PORT ?? 3000);

Bun.serve({
  port,
  hostname: '0.0.0.0',
  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === 'GET' && url.pathname === '/health') {
      return Response.json({ ok: true, routes: routes.map((r) => `${r.method} ${r.pattern}`) });
    }
    if (method === 'GET' && url.pathname === '/api/debug/state') {
      return Response.json(snapshotState());
    }
    if (method === 'POST' && url.pathname === '/api/debug/reset') {
      state = seedState();
      return Response.json({ ok: true, state: snapshotState() });
    }

    const matched = routes.find((r) => r.method === method && r.regex.test(url.pathname));
    if (!matched) {
      return Response.json({ error: 'Not Found' }, { status: 404 });
    }

    const m = url.pathname.match(matched.regex)!;
    const params: Record<string, string> = {};
    matched.paramNames.forEach((name, idx) => {
      params[name] = decodeURIComponent(m[idx + 1] ?? '');
    });

    let body: Record<string, any> = {};
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      try {
        body = (await request.json()) as Record<string, any>;
      } catch {
        body = {};
      }
    }

    const req = {
      method,
      path: url.pathname,
      params,
      query: Object.fromEntries(url.searchParams.entries()),
      body,
      headers: Object.fromEntries(request.headers.entries()),
      user: parseUser(request.headers),
      db,
    };

    let statusCode = 200;
    let resolvedResponse: Response | null = null;
    const res = {
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(payload: unknown) {
        resolvedResponse = Response.json(payload, { status: statusCode });
        return resolvedResponse;
      },
      send(payload: unknown) {
        resolvedResponse = new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), {
          status: statusCode,
        });
        return resolvedResponse;
      },
    };

    try {
      let idx = 0;
      const runNext = async (): Promise<any> => {
        if (resolvedResponse || idx >= matched.handlers.length) return;
        const h = matched.handlers[idx++]!;
        await h(req, res, runNext);
      };
      await runNext();
      return resolvedResponse ?? Response.json({ ok: true }, { status: statusCode });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = /forbidden|unauthorized/i.test(msg)
        ? 403
        : /not found/i.test(msg)
          ? 404
          : /already used|conflict|invalid|exceeds|not eligible/i.test(msg)
            ? 409
            : 500;
      return Response.json({ error: msg }, { status: code });
    }
  },
});

console.log(`golden-appsec case server listening on 0.0.0.0:${port}`);
