import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { browserOperationInstructions, validateBrowserOperation } from '../server/browser-operation.mjs';
import { playwrightInstructions } from '../server/browser-tool-guide.mjs';
import { playwrightTool, previewActionError } from '../server/generation-browser.mjs';
import { buildWebsite, commandTool } from '../server/generation.mjs';
import { validateCommand } from '../server/web-command.mjs';
import { workspaceFileRequest } from '../server/workspace-source.mjs';

const jsonExamples = guide => [...guide.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map(match => JSON.parse(match[1]));
const examples = jsonExamples(playwrightInstructions);

test('all browser manual examples match the actual tool schema and acceptance validator', async () => {
  assert.equal(examples.length, 5);
  assert.doesNotMatch(playwrightInstructions, /\{\{\w+\}\}/);
  const checks = new DynamicStructuredTool({ name: 'run_playwright', description: 'Validate manual examples',
    schema: playwrightTool.function.parameters, verboseParsingErrors: true, func: async () => 'valid' });
  const commands = new DynamicStructuredTool({ name: 'run_command', description: 'Validate command examples',
    schema: commandTool.function.parameters, verboseParsingErrors: true, func: async () => 'valid' });
  for (const example of examples) {
    assert.equal(await (example.command === undefined ? checks : commands).invoke(example), 'valid');
    if (example.command) assert.ok(Buffer.byteLength(example.command) <= 16000);
    for (const check of example.checks ?? []) {
      assert.equal(previewActionError(check.actions, undefined, { allowScreenshots: false }), null);
      assert.ok(check.actions.some(step => step.action.startsWith('assert_') && !step.precondition));
    }
  }
});

test('the web agent guide examples validate against the browser operation and assertion tools', () => {
  const examples = jsonExamples(browserOperationInstructions);
  assert.deepEqual(examples.map(example => example.operation ?? example.verification), ['open', 'act', 'navigate', 'list', 'close', 'act', 'write', 'write', 'browser']);
  for (const example of examples) {
    assert.doesNotThrow(() => {
      if (example.operation === 'write') return workspaceFileRequest(example);
      return example.checks ? validateCommand(example) : validateBrowserOperation(example);
    });
  }
  assert.equal(validateBrowserOperation({ operation: 'open', actions: [{ action: 'assert_text', value: 'Ready' }] }).actions[0].action,
    'assert_text');
  assert.throws(() => validateBrowserOperation({ operation: 'act', actions: [{ action: 'inspect' }] }), /需要 tabId/);
});

test('the full guide and browser failure evidence reach the model on every tool turn', async () => {
  let turns = 0;
  const output = await buildWebsite({ platform: true }, '查看页面', {
    'index.html': '<button id="show">展开定期账目</button>', 'server.js': 'function handle(){return {status:200,body:[]};}'
  }, async (_, messages) => {
    turns++;
    assert.ok(messages[0].content.includes(playwrightInstructions));
    if (turns === 1) return { message: { tool_calls: [{ id: 'failed-browser', type: 'function', function: {
      name: 'run_command', arguments: JSON.stringify({ command: 'browser-open' })
    } }] } };
    assert.equal(JSON.parse(messages.at(-1).content).error, 'Isolated Chromium could not start.');
    return '{"answer":"需要先展开定期账目"}';
  }, { maxTokens: 32000, react: true, openPlaywright: () => ({
    closed: false, close() {}, runCommand: async () => ({ status: 'unavailable', error: 'Isolated Chromium could not start.' })
  }) });
  assert.equal(output.summary, '需要先展开定期账目');
  assert.equal(turns, 2);
});
