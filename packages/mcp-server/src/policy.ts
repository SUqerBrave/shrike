import type { ModelRole } from '@shrike/schema';

export class PolicyToolDeniedError extends Error {
  readonly role: ModelRole;
  readonly toolName: string;

  constructor(role: ModelRole, toolName: string, reason?: string) {
    super(
      reason ??
        `Tool "${toolName}" is denied for role "${role}" under Shrike MCP policy matrix`,
    );
    this.name = 'PolicyToolDeniedError';
    this.role = role;
    this.toolName = toolName;
  }
}

const STATIC_READ_TOOLS = [
  'list_files',
  'read_file',
  'rg_search',
  'ast_query',
  'get_call_chain',
  'find_sibling_writers',
] as const;

const SANDBOX_DYNAMIC_TOOLS = [
  'sandbox_exec',
  'proxy_list_requests',
  'proxy_view_request',
  'proxy_replay',
  'run_race_burst',
  'submit_verification_result',
] as const;

const WORKTREE_TOOLS = ['worktree_apply_patch', 'worktree_run_checks'] as const;

export function getAllowedTools(
  role: ModelRole,
  opts: { isRoot?: boolean } = {},
): readonly string[] {
  const isRoot = opts.isRoot ?? false;
  switch (role) {
    case 'brief_architect':
      return [
        'get_audit_brief',
        'save_audit_brief',
        'amend_audit_brief',
        ...STATIC_READ_TOOLS,
        'list_static_signals',
        'list_coverage',
        'register_precondition',
        'agent_finish',
      ];
    case 'sast_triage':
      return [
        'get_audit_brief',
        ...STATIC_READ_TOOLS,
        'list_static_signals',
        'record_coverage',
        'update_coverage',
        'list_coverage',
        'submit_finding',
        'submit_dependency_finding',
        'list_findings',
        'get_finding',
        'register_precondition',
        'escalate_to_deep',
        'request_investigation',
        'request_verification',
        'agent_finish',
      ];
    case 'auditor_deep':
      return [
        'get_audit_brief',
        'amend_audit_brief',
        ...STATIC_READ_TOOLS,
        'list_static_signals',
        'record_coverage',
        'update_coverage',
        'list_coverage',
        'submit_finding',
        'submit_dependency_finding',
        'update_finding',
        'list_findings',
        'get_finding',
        'register_precondition',
        'request_investigation',
        'request_verification',
        ...(isRoot
          ? ['spawn_agent', 'wait_agents', 'send_agent_msg', 'view_agent_graph', 'finish_audit']
          : ['agent_finish']),
      ];
    case 'poc_verifier':
      return [
        'get_audit_brief',
        'list_files',
        'read_file',
        'rg_search',
        'ast_query',
        'list_findings',
        'get_finding',
        'update_finding',
        'update_coverage',
        'request_investigation',
        ...SANDBOX_DYNAMIC_TOOLS,
        'agent_finish',
      ];
    case 'patch_author':
      return [
        'get_audit_brief',
        ...STATIC_READ_TOOLS,
        'list_findings',
        'get_finding',
        ...WORKTREE_TOOLS,
        'agent_finish',
      ];
    case 'patch_reviewer':
      return ['get_audit_brief', 'list_files', 'read_file', 'get_finding', 'submit_patch_review', 'agent_finish'];
    case 'smol':
      return [];
  }
}

export function isToolAllowed(
  role: ModelRole,
  toolName: string,
  opts: { isRoot?: boolean } = {},
): boolean {
  return getAllowedTools(role, opts).includes(toolName);
}

export function assertToolAllowed(
  role: ModelRole,
  toolName: string,
  opts: { isRoot?: boolean } = {},
): void {
  if (!isToolAllowed(role, toolName, opts)) {
    throw new PolicyToolDeniedError(role, toolName);
  }
}
