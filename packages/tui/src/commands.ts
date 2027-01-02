export interface SlashCommandDef {
  readonly name: string;
  readonly args?: string;
  readonly description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { name: '/audit', args: '[path] [--verify auto|dynamic|static-only] [--deep]', description: '启动白盒代码审计（--deep 强制全量直入 auditor_deep）' },
  { name: '/login', args: '[provider] [account]', description: '登录或添加多账号 Provider 凭据（如 /login opencode_go acct2，额度用尽自动轮换）' },
  { name: '/logout', args: '[provider]', description: '注销已保存的 Provider 凭据' },
  { name: '/requests', description: '查看统计并调整 Provider 限流、重试与恢复策略（s 保存）' },
  { name: '/cancel', description: '取消当前审计，保留已记录的结果' },
  { name: '/pause', description: '保存并暂停会话视图（Ctrl+Z），后台任务继续运行' },
  { name: '/resume', args: '[ID]', description: '恢复会话视图或选择历史记录' },
  { name: '/continue', args: '[turns] [提示]', description: '从断点续跑当前选中的失败/未完成子 Agent（默认 +30 轮）' },
  { name: '/sessions', args: '[搜索词]', description: '浏览已保存的会话与运行日志' },
  { name: '/stats', description: '查看当前或历史 Run 的 Token 用量与预估成本明细' },
  { name: '/models', description: '打开 Model Hub 悬浮窗（7 角色 / Provider / 预设，快捷键 Ctrl+P）' },
  { name: '/discover', description: '实时从各 Provider /models 接口拉取真实可用模型列表' },
  { name: '/findings', description: '打开缺陷与前置条件确认窗（快捷键 Ctrl+O）' },
  { name: '/bench', args: '[run]', description: '打开评测中心或实跑 golden-appsec 基线（快捷键 Ctrl+B）' },
  { name: '/agents', description: '切换实时子 Agent 分屏拓扑与详情检查器（快捷键 Ctrl+G）' },
  { name: '/dashboard', description: '打开全屏任务进度与模块流 DAG 仪表盘（别名 /dag，Esc 关闭）' },
  { name: '/doctor', description: '在消息流中输出环境、Rust 引擎与 PolicyZone 体检报告' },
  { name: '/brief', args: '[path]', description: '生成离线静态测绘 AuditBrief 摘要' },
  { name: '/preset', args: '<name>', description: '一键切换预设（hybrid-byos | direct-api | max-quality | budget-saver）' },
  { name: '/set', args: '<role> <provider/model> [effort]', description: '修改角色主模型（严格校验同域 PolicyZone）' },
  { name: '/save', description: '校验 PolicyZone 并原子保存当前配置' },
  { name: '/clear', description: '清空当前消息流（保留 Welcome 卡片）' },
  { name: '/help', description: '显示全部命令与快捷键说明' },
  { name: '/quit', description: '退出 Shrike TUI 并恢复终端' },
];

export function matchSlashCommands(composerText: string): SlashCommandDef[] {
  if (!composerText.startsWith('/')) return [];
  const firstToken = composerText.split(/\s+/)[0]!.toLowerCase();
  // Once user already typed a space after a complete command, hide autocomplete
  if (composerText.includes(' ')) return [];
  if (firstToken === '/') return [...SLASH_COMMANDS];
  const prefix = firstToken.slice(1);
  const exact: SlashCommandDef[] = [];
  const startsWith: SlashCommandDef[] = [];
  const includes: SlashCommandDef[] = [];
  for (const c of SLASH_COMMANDS) {
    const bare = c.name.slice(1);
    if (bare === prefix) exact.push(c);
    else if (bare.startsWith(prefix)) startsWith.push(c);
    else if (bare.includes(prefix)) includes.push(c);
  }
  return [...exact, ...startsWith, ...includes];
}
