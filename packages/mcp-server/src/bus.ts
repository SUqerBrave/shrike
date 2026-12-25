import type { ToolDefinition } from '@shrike/router';
import type { ModelRole } from '@shrike/schema';
import { PolicyToolDeniedError, assertToolAllowed, getAllowedTools } from './policy';
import { createBuiltinTools, type RegisteredTool, type ToolContext } from './tools';

export class ToolBus {
  private readonly tools: Record<string, RegisteredTool>;

  constructor(customTools?: Record<string, RegisteredTool>) {
    this.tools = { ...createBuiltinTools(), ...(customTools ?? {}) };
  }

  getToolDefinitions(role: ModelRole, isRoot = false): ToolDefinition[] {
    const allowed = new Set(getAllowedTools(role, { isRoot }));
    const defs: ToolDefinition[] = [];
    for (const [name, tool] of Object.entries(this.tools)) {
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
