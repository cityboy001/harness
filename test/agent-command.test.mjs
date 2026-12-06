import assert from 'node:assert/strict';
import test from 'node:test';
import { activityCommands, toolCommand } from '../src/agent-command.ts';

const tool = (args, result) => ({
  id: 'call-1', name: 'run_command', state: 'complete', startedAt: 1, elapsedMs: 100,
  arguments: JSON.stringify(args), result: JSON.stringify(result), error: null
});
const viewport = { width: 390, height: 844 };

test('checks-only progress shows browser diagnostics and preserves its actual parameters', () => {
  const checks = { page: 'index.html', viewport, actions: [{ action: 'screenshot' }] };
  const call = tool({ checks }, { status: 'passed', steps: [{ action: 'screenshot', ok: true }] });
  const event = { kind: 'activity', detail: '在容器中执行命令 · run_command', toolCallId: call.id };
  const log = activityCommands([event], [call]).get(event);
  assert.equal(log.title, '浏览器诊断 · index.html · 390 × 844');
  assert.equal(log.command, undefined);
  assert.deepEqual(JSON.parse(log.parameters), { checks });
  assert.equal(log.outputLabel, '浏览器结果');
});

test('shell scripts and browser acceptance parameters are shown separately', () => {
  const command = 'node --check app.js\nprintf "checked"';
  const checks = { actions: [{ action: 'assert_text', value: '分类' }] };
  const shell = toolCommand(tool({ command }, { status: 'passed', output: 'checked', exitCode: 0 }));
  assert.equal(shell.command, command);
  assert.equal(shell.parameters, undefined);
  assert.equal(shell.output, 'checked');
  assert.equal(shell.exitCode, 0);
  const mixed = toolCommand(tool({ command, verification: 'browser', checks }, { status: 'passed' }));
  assert.match(mixed.title, /^浏览器验收/);
  assert.equal(mixed.command, command);
  assert.deepEqual(JSON.parse(mixed.parameters), { verification: 'browser', checks });
});

test('apply_patch shows original diff text in the trace and timeline, including failed calls', () => {
  const input = '*** Begin Patch\n*** Update File: app.js\n@@\n-const title = "Home";\n+const title = "Calendar";\n*** End Patch';
  const call = { ...tool({ input }, { status: 'failed' }), name: 'apply_patch', state: 'failed', error: '上下文不匹配' };
  const log = toolCommand(call);
  assert.equal(log.patch, input);
  assert.equal(log.parameters, undefined);
  assert.equal(log.error, '上下文不匹配');
  assert.equal(log.state, 'failed');
  const event = { kind: 'activity', detail: '应用补丁 · apply_patch', toolCallId: call.id };
  assert.equal(activityCommands([event], [call]).get(event).patch, input);
  assert.equal(toolCommand({ ...call, arguments: JSON.stringify({ request: { input } }) }).patch, input);
  const partial = toolCommand({ ...call, arguments: '{"input":"*** Begin Patch' });
  assert.equal(partial.patch, undefined);
  assert.equal(partial.parameters, '{"input":"*** Begin Patch');
});

test('browser diagnostics show the actual destination and viewport after reusing a page', () => {
  const call = tool({ checks: { actions: [{ action: 'click', selector: 'a' }] } }, {
    status: 'passed', page: 'details.html', viewport,
    browserPage: { state: 'reused', start: { id: 'before' }, current: { id: 'after', search: '?tab=notes' } }
  });
  assert.equal(toolCommand(call).title, '浏览器诊断 · details.html?tab=notes · 390 × 844 · 已复用 · 已跳转');
});

test('browser operation traces show the current page and keep the tab parameters', () => {
  const input = { operation: 'act', tabId: 'tab-1', actions: [{ action: 'click', selector: 'a' }] };
  const call = { ...tool(input, { status: 'passed', page: 'details.html', viewport,
    browserPage: { state: 'reused', start: { id: 'before' }, current: { id: 'after', search: '?tab=notes' } } }),
  name: 'browser_operate' };
  const event = { kind: 'activity', detail: '操作浏览器 · browser_operate', toolCallId: call.id };
  const log = activityCommands([event], [call]).get(event);
  assert.equal(log.title, '浏览器操作 · 操作页面 · details.html?tab=notes · 390 × 844 · 已复用 · 已跳转');
  assert.deepEqual(JSON.parse(log.parameters), input);
});

test('browser screenshots are resolved to the owned artifact endpoint in both records and timeline', () => {
  const id = 'a'.repeat(32);
  const base = 'https://builder.test/api/projects/p/messages/m/artifacts/';
  const result = { status: 'passed', artifacts: [
    { id, path: 'shots/browser-1.jpg', mime: 'image/jpeg', url: 'https://other.test/screenshot' },
    { id: 'b'.repeat(32), path: 'shots/notes.txt', mime: 'text/plain' }
  ] };
  const call = { ...tool({ operation: 'open', actions: [{ action: 'screenshot' }] }, result), name: 'browser_operate' };
  const event = { kind: 'activity', detail: '操作浏览器 · browser_operate', toolCallId: call.id,
    details: '工具：browser_operate\n状态：complete\n输入：' + call.arguments + '\n结果：' + call.result };
  const log = toolCommand(call, base);
  assert.deepEqual(log.artifacts, [
    { id, path: 'shots/browser-1.jpg', url: base + id, image: true },
    { id: 'b'.repeat(32), path: 'shots/notes.txt', url: base + 'b'.repeat(32), image: false }
  ]);
  assert.deepEqual(activityCommands([event], [call], undefined, base).get(event).artifacts, log.artifacts);
  assert.deepEqual(activityCommands([event], [], undefined, base).get(event).artifacts, log.artifacts);
});

test('ordinary timeline tools use complete trace parameters and results and support legacy previews', () => {
  const input = { operation: 'read', search: 'save' };
  const output = { files: ['index.html'] };
  const call = { ...tool(input, output), name: 'workspace_files' };
  const event = { kind: 'activity', detail: '操作项目文件 · workspace_files', toolCallId: call.id,
    decision: '{"operation":' };
  const log = activityCommands([event], [call]).get(event);
  assert.equal(log.title, event.detail);
  assert.deepEqual(JSON.parse(log.parameters), input);
  assert.deepEqual(JSON.parse(log.output), output);

  const legacy = { kind: 'activity', detail: event.detail,
    details: `工具：workspace_files\n状态：complete\n耗时：100 ms\n输入：${call.arguments}\n结果：${call.result}` };
  assert.deepEqual(activityCommands([legacy], []).get(legacy), log);
});
