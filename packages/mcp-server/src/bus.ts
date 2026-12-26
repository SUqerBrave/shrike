import type { ToolDefinition } from '@shrike/router';
import type { ModelRole } from '@shrike/schema';
import { PolicyToolDeniedError, assertToolAllowed, getAllowedTools } from './policy';
import { createBuiltinTools, type RegisteredTool, type ToolContext } from './tools';

export class ToolBus {
  private readonly tools: Record<string, RegisteredTool>;
  private readonly customToolNames: Set<string>;

  constructor(customTools?: Record<string, RegisteredTool>) {
    this.customToolNames = new Set(Object.keys(customTools ?? {}));
    this.tools = { ...createBuiltinTools(), ...(customTools ?? {}) };
  }

  getToolDefinitions(role: ModelRole, isRoot = false): ToolDefinition[] {
    const allowed = new Set(getAllowedTools(role, { isRoot }));
    const hasAstGrep = Boolean(Bun.which('ast-grep') ?? Bun.which('sg'));
    const defs: ToolDefinition[] = [];
    for (const [name, tool] of Object.entries(this.tools)) {
      if (name === 'ast_query' && !hasAstGrep && !this.customToolNames.has('ast_query')) {
        continue;
      }
      if (allowed.has(name)) {
        defs.push(tool.definition);
      }
    }
    return defs;
  }

  async invoke(
    ctx: ToolContext,
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      assertToolAllowed(ctx.role, toolName, { isRoot: ctx.isRoot });
    } catch (err) {
      if (err instanceof PolicyToolDeniedError) {
        return {
          success: false,
          error: err.message,
          deniedByPolicy: true,
        };
      }
      throw err;
    }

    const tool = this.tools[toolName];
    if (!tool) {
      return {
        success: false,
        error: `Tool "${toolName}" is not implemented in this runtime stage`,
      };
    }

    try {
      return await tool.handler(ctx, rawArgs);
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
