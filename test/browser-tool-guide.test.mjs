import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { playwrightInstructions } from '../server/browser-tool-guide.mjs';
import { playwrightTool, previewActionError } from '../server/generation-browser.mjs';
import { buildWebsite } from '../server/generation.mjs';

const examples = [...playwrightInstructions.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));

test('all browser manual examples match the actual tool schema and acceptance validator', async () => {
  assert.equal(examples.length, 7);
  assert.doesNotMatch(playwrightInstructions, /\{\{\w+\}\}/);
  const tool = new DynamicStructuredTool({ name: 'run_playwright', description: 'Validate manual examples',
    schema: playwrightTool.function.parameters, verboseParsingErrors: true, func: async () => 'valid' });
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  for (const [, source] of playwrightInstructions.matchAll(/```javascript\n([\s\S]*?)\n```/g)) {
    assert.doesNotThrow(() => new AsyncFunction('page', 'frame', 'screenshot', 'console', source));
  }
  for (const example of examples) {
    assert.equal(await tool.invoke(example), 'valid');
    if (example.source) {
      assert.ok(Buffer.byteLength(example.source) <= 16000);
      assert.doesNotThrow(() => new AsyncFunction('page', 'frame', 'screenshot', 'console', example.source));
    }
    for (const check of example.checks ?? []) {
      assert.equal(previewActionError(check.actions, undefined, { allowScreenshots: false }), null);
      assert.ok(check.actions.some(step => step.action.startsWith('assert_') && !step.precondition));
    }
  }
});

test('the full guide and browser failure evidence reach the model on every tool turn', async () => {
  const diagnostics = { preview: { page: 'index.html', mounted: true, ready: true },
    dom: '- button "展开定期账目"', controls: [{ id: 'show' }], pageErrors: [], api: [] };
  let turns = 0;
  const output = await buildWebsite({ platform: true }, '查看页面', {
    'index.html': '<button id="show">展开定期账目</button>', 'server.js': 'function handle(){return {status:200,body:[]};}'
  }, async (_, messages) => {
    turns++;
    assert.ok(messages[0].content.includes(playwrightInstructions));
    if (turns === 1) return { message: { tool_calls: [{ id: 'failed-browser', type: 'function', function: {
      name: 'run_playwright', arguments: JSON.stringify({ source: 'await frame.locator("#missing").waitFor();' })
    } }] } };
    assert.deepEqual(JSON.parse(messages.at(-1).content).diagnostics, diagnostics);
    return '{"answer":"需要先展开定期账目"}';
  }, { maxTokens: 32000, react: true, openPlaywright: () => ({
    closed: false, close() {}, run: async () => ({ status: 'failed', error: 'Timeout 2200ms exceeded.', diagnostics })
  }) });
  assert.equal(output.summary, '需要先展开定期账目');
  assert.equal(turns, 2);
});
