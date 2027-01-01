import { describe, expect, test } from 'bun:test';
import type { AuditUnit, CodeLocation } from '../packages/schema/src';
import { normalizeAndCapAuditUnits } from '../packages/core/src/audit-inputs';

function makeLoc(file: string, line: number, symbol: string, role: CodeLocation['role'] = 'entry'): CodeLocation {
  return {
    file,
    startLine: line,
    endLine: line + 2,
    symbol,
    role,
    snippet: `${symbol} snippet`,
  };
}

function makeUnit(id: string, file: string, line: number, symbol: string, extraCallees = 0): AuditUnit {
  return {
    unitId: id,
    title: symbol,
    language: 'ts',
    entry: makeLoc(file, line, symbol, 'entry'),
    middlewares: [],
    callees: Array.from({ length: extraCallees }, (_, i) =>
      makeLoc('apps/server/src/shared.ts', i + 1, `callee_${i}`, 'control'),
    ),
    sinks: Array.from({ length: extraCallees }, (_, i) =>
      makeLoc('apps/server/src/db.ts', i + 1, `sink_${i}`, 'sink'),
    ),
    siblings: [],
    riskHints: ['http_route'],
  };
}

describe('normalizeAndCapAuditUnits', () => {
  test('uncapped batches keep every route and never merge distinct files', () => {
    const units = Array.from({ length: 81 }, (_, i) => makeUnit(`r${i}`, 'routes/a.ts', i + 1, `GET /a/${i}`));
    for (let i = 0; i < 30; i++) units.push(makeUnit(`b${i}`, `routes/b${i}.ts`, 1, `GET /b/${i}`));
    const result = normalizeAndCapAuditUnits(units, { maxUnits: null });
    expect(result.units).toHaveLength(33);
    expect(new Set(result.units.map(u => u.unitId)).size).toBe(33);
    const index = result.units.map(u => u.entry.snippet).join('\n');
    expect(index).not.toContain('more routes');
    expect(index.match(/GET \/[ab]\/\d+/g)).toHaveLength(units.length);
  });

  test('groups many route units by file and drops test units', () => {
    const units: AuditUnit[] = [];
    for (let i = 0; i < 50; i += 1) {
      units.push(makeUnit(`u-infra-${i}`, 'apps/server/src/api/routes/infra.ts', i * 10 + 1, `GET /api/infra/${i}`, 40));
    }
    for (let i = 0; i < 40; i += 1) {
      units.push(makeUnit(`u-agents-${i}`, 'apps/server/src/api/routes/agents.ts', i * 10 + 1, `GET /api/agents/${i}`, 40));
    }
    units.push(makeUnit('u-test', 'apps/server/test/api/routes.test.ts', 1, 'TEST routes', 5));

    const result = normalizeAndCapAuditUnits(units, { maxUnits: 24 });
    expect(result.grouped).toBe(true);
    expect(result.droppedTestUnits).toBe(1);
    expect(result.units.length).toBe(2);
    expect(result.units[0]!.title).toContain('infra.ts (50 entries)');
    expect(result.units[1]!.title).toContain('agents.ts (40 entries)');
    expect(result.units[0]!.callees.length).toBeLessThanOrEqual(24);
    expect(result.units[0]!.sinks.length).toBeLessThanOrEqual(24);
    expect(result.units[0]!.entry.snippet).toContain('GET /api/infra/0');
    expect(result.units[0]!.entry.snippet).toContain('(+10 more routes)');
  });

  test('merges upward by directory when unique files exceed maxUnits', () => {
    const units: AuditUnit[] = [];
    for (let i = 0; i < 30; i += 1) {
      units.push(makeUnit(`u-${i}`, `apps/server/src/routes/mod${i}.ts`, 1, `GET /mod/${i}`));
    }

    const result = normalizeAndCapAuditUnits(units, { maxUnits: 8 });
    expect(result.grouped).toBe(true);
    expect(result.units.length).toBeLessThanOrEqual(8);
  });

  test('compacts bloated locations even below maxUnits', () => {
    const units = [makeUnit('u-1', 'apps/server/src/api/server.ts', 1, 'GET /health', 60)];
    const result = normalizeAndCapAuditUnits(units, { maxUnits: 24 });
    expect(result.grouped).toBe(false);
    expect(result.units.length).toBe(1);
    expect(result.units[0]!.callees.length).toBe(24);
    expect(result.units[0]!.sinks.length).toBe(24);
  });

  test('preserves test units when explicitly requested', () => {
    const units = [
      makeUnit('u-1', 'apps/server/src/api/server.ts', 1, 'GET /health'),
      makeUnit('u-test', 'apps/server/test/api/routes.test.ts', 1, 'TEST routes'),
    ];
    const result = normalizeAndCapAuditUnits(units, { maxUnits: 24, preserveTestUnits: true });
    expect(result.droppedTestUnits).toBe(0);
    expect(result.units.length).toBe(2);
  });
});
