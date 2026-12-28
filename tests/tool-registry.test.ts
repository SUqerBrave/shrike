import { expect, test } from 'bun:test';
import { createBuiltinTools, ToolBus } from '../packages/mcp-server/src';

const EXPECTED_TOOLS = [
  'agent_finish',
  'amend_audit_brief',
  'ast_query',
  'escalate_to_deep',
  'find_sibling_writers',
  'finish_audit',
  'get_audit_brief',
  'get_call_chain',
  'get_finding',
  'list_coverage',
  'list_files',
  'list_findings',
  'list_static_signals',
  'proxy_list_requests',
  'proxy_replay',
  'proxy_view_request',
  'read_file',
  'record_coverage',
  'register_precondition',
  'request_investigation',
  'request_verification',
  'rg_search',
  'run_race_burst',
  'sandbox_exec',
  'save_audit_brief',
  'submit_dependency_finding',
  'submit_finding',
  'submit_patch_review',
  'submit_verification_result',
  'update_coverage',
  'update_finding',
  'view_agent_graph',
  'worktree_apply_patch',
  'worktree_run_checks',
].sort();

test('split MCP tool registry exposes the complete tool set and preserves role permissions', () => {
  const tools = createBuiltinTools();
  expect(Object.keys(tools).sort()).toEqual(EXPECTED_TOOLS);

  const bus = new ToolBus(tools);
  const deepTools = new Set(bus.getToolDefinitions('auditor_deep', false).map((t) => t.name));
  expect(deepTools.has('read_file')).toBe(true);
  expect(deepTools.has('submit_finding')).toBe(true);
  expect(deepTools.has('request_investigation')).toBe(true);
  expect(deepTools.has('request_verification')).toBe(true);
  expect(deepTools.has('sandbox_exec')).toBe(false);
  expect(deepTools.has('worktree_apply_patch')).toBe(false);

  const triageTools = new Set(bus.getToolDefinitions('sast_triage', false).map((t) => t.name));
  expect(triageTools.has('escalate_to_deep')).toBe(true);
  expect(triageTools.has('request_investigation')).toBe(true);
  expect(triageTools.has('request_verification')).toBe(true);
  expect(triageTools.has('sandbox_exec')).toBe(false);

  const verifierTools = new Set(bus.getToolDefinitions('poc_verifier', false).map((t) => t.name));
  expect(verifierTools.has('sandbox_exec')).toBe(true);
  expect(verifierTools.has('run_race_burst')).toBe(true);
  expect(verifierTools.has('request_investigation')).toBe(true);
  expect(verifierTools.has('request_verification')).toBe(false);
  expect(verifierTools.has('worktree_apply_patch')).toBe(false);

  const patcherTools = new Set(bus.getToolDefinitions('patch_author', false).map((t) => t.name));
  expect(patcherTools.has('worktree_apply_patch')).toBe(true);
  expect(patcherTools.has('worktree_run_checks')).toBe(true);
  expect(patcherTools.has('request_investigation')).toBe(false);
  expect(patcherTools.has('sandbox_exec')).toBe(false);
});
