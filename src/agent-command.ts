import type { AgentEvent, AgentToolCall } from './api';

type Activity = Extract<AgentEvent, { kind: 'activity' }>;
type CommandState = AgentToolCall['state'];

export interface CommandLog {
  title: string;
  command?: string;
  output?: string;
  error?: string;
  state?: CommandState;
  exitCode?: number;
  truncated?: boolean;
}

function parseObject(raw?: string | null): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(raw || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Some older progress details contain a partial JSON record. */ }
}

function commandLog(args: string, result?: string | null, error?: string | null, state?: CommandState): CommandLog {
  const input = parseObject(args);
  const command = typeof input?.command === 'string' ? input.command : undefined;
  const checks = input?.checks && typeof input.checks === 'object' ? input.checks as { page?: unknown } : undefined;
  const acceptance = input?.verification === 'browser';
  const parsed = result ? parseObject(result) : undefined;
  const output = typeof parsed?.output === 'string' ? parsed.output : parsed ? JSON.stringify(parsed, null, 2) : result ?? undefined;
  const problem = error || (typeof parsed?.error === 'string' ? parsed.error : undefined);
  const summary = command?.trim();
  const firstLine = summary?.split(/\r?\n/, 1)[0];
  return {
    title: firstLine ? firstLine + (summary?.includes('\n') ? ' …' : '')
      : acceptance ? '浏览器验收 · ' + (typeof checks?.page === 'string' ? checks.page : 'index.html')
        : 'Shell 命令',
    command: command ?? (checks ? JSON.stringify(checks, null, 2) : args || undefined),
    output,
    error: problem === output ? undefined : problem,
    state: state === 'complete' && (parsed?.status === 'failed' || parsed?.status === 'unavailable') ? 'failed' : state,
    exitCode: typeof parsed?.exitCode === 'number' ? parsed.exitCode : undefined,
    truncated: parsed?.truncated === true
  };
}

export function toolCommand(call: AgentToolCall): CommandLog {
  return commandLog(call.arguments, call.result, call.error, call.failed && call.state === 'complete' ? 'failed' : call.state);
}

function isCommandActivity(event: AgentEvent): event is Activity {
  return event.kind === 'activity' && (event.detail === 'run_command' || event.detail.endsWith(' · run_command'));
}

function activityCommand(event: Activity): CommandLog {
  const details = event.details?.match(/\n输入：([\s\S]*?)(?:\n(结果|错误)：([\s\S]*))?$/);
  const state = event.details?.match(/\n状态：(running|complete|failed|stopped|interrupted)\n/)?.[1] as CommandState | undefined;
  const result = details?.[2] === '结果' ? details[3] : undefined;
  const error = details?.[2] === '错误' ? details[3] : undefined;
  return commandLog(details?.[1] ?? event.decision ?? '', result, error, state);
}

export function activityCommands(events: AgentEvent[], tools: AgentToolCall[], runStartedAt?: number) {
  const commands = new Map<AgentEvent, CommandLog>();
  const calls = tools.filter(call => call.name === 'run_command' && !call.agent);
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
    commands.set(event, call ? toolCommand(call) : activityCommand(event));
  }
  return commands;
}
