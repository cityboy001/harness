import type { AgentEvent, AgentToolCall } from './api';

type Activity = Extract<AgentEvent, { kind: 'activity' }>;
type CommandState = AgentToolCall['state'];

export interface AgentArtifact { id: string; path: string; url: string; image: boolean }

export interface CommandLog {
  title: string;
  command?: string;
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
  return commandLog(call.arguments, call.result, call.error, call.failed && call.state === 'complete' ? 'failed' : call.state,
    call.name === 'browser_operate', artifactBase);
}

export function isCommandTool(name: string) {
  return name === 'run_command' || name === 'browser_operate';
}

function isCommandActivity(event: AgentEvent): event is Activity {
  return event.kind === 'activity' && isCommandTool(event.detail.split(' · ').at(-1) ?? '');
}

function activityCommand(event: Activity, artifactBase?: string): CommandLog {
  const details = event.details?.match(/\n输入：([\s\S]*?)(?:\n(结果|错误)：([\s\S]*))?$/);
  const state = event.details?.match(/\n状态：(running|complete|failed|stopped|interrupted)\n/)?.[1] as CommandState | undefined;
  const result = details?.[2] === '结果' ? details[3] : undefined;
  const error = details?.[2] === '错误' ? details[3] : undefined;
  return commandLog(details?.[1] ?? event.decision ?? '', result, error, state, event.detail.endsWith('browser_operate'), artifactBase);
}

export function activityCommands(events: AgentEvent[], tools: AgentToolCall[], runStartedAt?: number, artifactBase?: string) {
  const commands = new Map<AgentEvent, CommandLog>();
  const calls = tools.filter(call => isCommandTool(call.name) && !call.agent);
  const callsById = new Map(calls.map(call => [call.id, call]));

  // Legacy events kept only an argument prefix. The trace also includes tools from earlier attempts.
  const currentCalls = runStartedAt === undefined ? [] : calls.filter(call => call.startedAt >= runStartedAt);
  let next = 0;
  for (const event of events.filter(isCommandActivity)) {
    let call = event.toolCallId ? callsById.get(event.toolCallId) : undefined;
    if (!event.toolCallId && event.decision) {
      const index = currentCalls.findIndex((candidate, i) => i >= next && candidate.arguments.slice(0, 600) === event.decision);
      if (index >= 0) {
        call = currentCalls[index];
        next = index + 1;
      }
    }
    commands.set(event, call ? toolCommand(call, artifactBase) : activityCommand(event, artifactBase));
  }
  return commands;
}
