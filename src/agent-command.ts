import type { AgentEvent, AgentToolCall } from './api';

type Activity = Extract<AgentEvent, { kind: 'activity' }>;
type CommandState = AgentToolCall['state'];

export interface AgentArtifact { id: string; path: string; url: string; image: boolean }

export interface CommandLog {
  title: string;
  tool?: string;
  command?: string;
  patch?: string;
  parameters?: string;
  parametersLabel?: string;
  outputLabel?: string;
  output?: string;
  error?: string;
  state?: CommandState;
  exitCode?: number;
  truncated?: boolean;
  artifacts?: AgentArtifact[];
}

function parseObject(raw?: string | null): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(raw || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Some older progress details contain a partial JSON record. */ }
}

function artifactsFromResult(result: Record<string, unknown> | undefined, base?: string): AgentArtifact[] {
  if (!base || !Array.isArray(result?.artifacts)) return [];
  return result.artifacts.flatMap(artifact => {
    const { id, path, mime } = artifact ?? {};
    return typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && typeof path === 'string'
      ? [{ id, path, url: base + id, image: typeof mime === 'string' && /^image\/(?:png|jpeg|webp|gif)$/.test(mime) }]
      : [];
  });
}

export function toolArtifacts(result: string | null, base: string): AgentArtifact[] {
  return artifactsFromResult(parseObject(result), base);
}

function pretty(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; }
}

function commandLog(args: string, result?: string | null, error?: string | null, state?: CommandState,
  browserOperation = false, artifactBase?: string): CommandLog {
  const input = parseObject(args);
  const command = typeof input?.command === 'string' && input.command.trim() ? input.command : undefined;
  const checks = input?.checks && typeof input.checks === 'object' && !Array.isArray(input.checks)
    ? input.checks as Record<string, unknown> : undefined;
  const browser = browserOperation || input?.verification === 'browser' || (input?.verification === undefined && checks !== undefined && !command);
  const backend = input?.verification === 'backend';
  const acceptance = Array.isArray(checks?.actions) && checks.actions.some(step => step &&
    ['assert_text', 'assert_value', 'assert_count', 'assert_layout', 'assert_visible'].includes(step.action));
  const parsed = result ? parseObject(result) : undefined;
  const artifacts = artifactsFromResult(parsed, artifactBase);
  const browserPage = parsed?.browserPage as {
    state?: string; start?: { id?: string }; current?: { id?: string; search?: string };
  } | undefined;
  const page = parsed?.page ?? checks?.page ?? input?.page;
  const viewport = (parsed?.viewport ?? checks?.viewport ?? input?.viewport) as { width?: number; height?: number } | undefined;
  const pageStatus = browserPage?.state === 'reused' ? '已复用'
    : browserPage?.state === 'opened' ? '新开页面'
    : browserPage?.state === 'reloaded' ? '已重新加载'
    : browserPage?.state === 'closed' ? '页面已关闭' : undefined;
  const pageLabel = typeof page === 'string' ? page + (browserPage?.current?.search ?? '')
    : acceptance ? 'index.html' : undefined;
  const navigated = browserPage?.start?.id && browserPage.current?.id && browserPage.start.id !== browserPage.current.id;
  const operations: Record<string, string> = { open: '打开页面', list: '列出页面', act: '操作页面', navigate: '跳转页面', close: '关闭页面' };
  const operation = browserOperation && typeof input?.operation === 'string' ? operations[input.operation] : undefined;
  const browserTitle = [browserOperation ? '浏览器操作' : acceptance ? '浏览器验收' : '浏览器诊断', operation, pageLabel,
    viewport?.width && viewport.height ? viewport.width + ' × ' + viewport.height : undefined, pageStatus, navigated && '已跳转']
    .filter(Boolean).join(' · ');
  const output = typeof parsed?.output === 'string' ? parsed.output : parsed ? JSON.stringify(parsed, null, 2) : result ?? undefined;
  const problem = error || (typeof parsed?.error === 'string' ? parsed.error : undefined);
  const summary = command?.trim();
  const firstLine = summary?.split(/\r?\n/, 1)[0];
  const parameters = input ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'command')) : undefined;
  return {
    title: browser ? browserTitle : backend ? '后端验收' : firstLine ? firstLine + (summary?.includes('\n') ? ' …' : '') : '调用参数',
    command,
    parameters: parameters ? (Object.keys(parameters).length ? JSON.stringify(parameters, null, 2) : undefined) : args || undefined,
    parametersLabel: browser ? '浏览器参数' : backend ? '验收参数' : '调用参数',
    outputLabel: browser && !command ? '浏览器结果' : backend && !command ? '后端结果' : '输出',
    output,
    error: problem === output ? undefined : problem,
    state: state === 'complete' && (parsed?.status === 'failed' || parsed?.status === 'unavailable') ? 'failed' : state,
    exitCode: typeof parsed?.exitCode === 'number' ? parsed.exitCode : undefined,
    truncated: parsed?.truncated === true,
    ...(artifacts.length && { artifacts })
  };
}

export function toolCommand(call: AgentToolCall, artifactBase?: string): CommandLog {
  const state = call.failed && call.state === 'complete' ? 'failed' : call.state;
  if (isCommandTool(call.name) && call.name !== 'apply_patch') {
    return { ...commandLog(call.arguments, call.result, call.error, state, call.name === 'browser_operate', artifactBase), tool: call.name };
  }
  const args = call.name === 'apply_patch' ? parseObject(call.arguments) : undefined;
  const request = args?.request;
  const input = args?.input ?? (request && typeof request === 'object' && 'input' in request ? request.input : undefined);
  const patch = typeof input === 'string' && input.trim() ? input : undefined;
  return {
    title: patch ? '补丁修改' : call.name, tool: call.name, state, patch,
    parameters: patch ? undefined : pretty(call.arguments), parametersLabel: '调用参数',
    output: pretty(call.result), outputLabel: '工具结果', error: call.error ?? undefined,
    artifacts: artifactsFromResult(parseObject(call.result), artifactBase)
  };
}

export function isCommandTool(name: string) {
  return name === 'run_command' || name === 'browser_operate' || name === 'apply_patch';
}

function loggedActivity(event: Activity) {
  const record = event.details?.match(/^工具：([^\n]+)\n状态：(running|complete|failed|stopped|interrupted)\n(?:耗时：[^\n]*\n)?输入：([\s\S]*?)(?:\n(结果|错误)：([\s\S]*))?$/);
  const name = record?.[1] ?? event.detail.split(' · ').at(-1) ?? '';
  if (!record && !event.toolCallId && !isCommandTool(name)) return;
  return {
    id: event.toolCallId ?? '', name,
    arguments: record?.[3] ?? event.decision ?? '',
    result: record?.[4] === '结果' ? record[5] : null,
    error: record?.[4] === '错误' ? record[5] : null,
    state: (record?.[2] ?? 'running') as CommandState,
    startedAt: 0, elapsedMs: null
  };
}

export function activityCommands(events: AgentEvent[], tools: AgentToolCall[], runStartedAt?: number, artifactBase?: string) {
  const commands = new Map<AgentEvent, CommandLog>();
  const calls = tools.filter(call => !call.agent);
  const callsById = new Map(calls.map(call => [call.id, call]));

  // Legacy events kept only an argument prefix. The trace also includes tools from earlier attempts.
  const currentCalls = runStartedAt === undefined ? [] : calls.filter(call => call.startedAt >= runStartedAt);
  let next = 0;
  for (const event of events) {
    if (event.kind !== 'activity') continue;
    const fallback = loggedActivity(event);
    if (!fallback) continue;
    let call = event.toolCallId ? callsById.get(event.toolCallId) : undefined;
    if (!event.toolCallId && event.decision) {
      const index = currentCalls.findIndex((candidate, i) => i >= next && candidate.name === fallback.name && candidate.arguments.slice(0, 600) === event.decision);
      if (index >= 0) {
        call = currentCalls[index];
        next = index + 1;
      }
    }
    const log = toolCommand(call ?? fallback, artifactBase);
    if (!isCommandTool(fallback.name)) log.title = event.detail;
    commands.set(event, log);
  }
  return commands;
}
