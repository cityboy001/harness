import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPlan } from '../server/agent-plan.mjs';
import { runKnowledgeAgent } from '../server/knowledge-agent.mjs';
import { runWordTurn } from '../server/word.mjs';
import { runPptTurn } from '../server/ppt.mjs';
import { runResearchTurn } from '../server/research.mjs';
import { buildWebsite } from '../server/generation.mjs';

const call = (id, name, args) => ({ message: { tool_calls: [{ id, type: 'function',
  function: { name, arguments: JSON.stringify(args) } }] } });

test('replans preserve completed steps and share a three-update budget', () => {
  for (const trigger of ['stalled', 'scope_mismatch', 'tool_failure']) {
    const plan = createPlan();
    assert.ok(plan.update({ steps: ['only'] }, 0).error);
    assert.equal(plan.update({ steps: ['inspect', 'verify'] }, 0).status, 'ok');
    plan.observe('inspect1', false);
    assert.ok(plan.complete({ stepIndex: 2, evidence: 'skip' }).error);
    assert.ok(plan.complete({ stepIndex: 1, evidence: 'done', callIds: ['unknown'] }).error);
    assert.equal(plan.complete({ stepIndex: 1, evidence: 'read', callIds: ['inspect1'] }).next, 2);
    assert.ok(plan.update({ steps: ['repair'], reason: trigger, evidence: 'check2' }, 0).error);
    plan.observe('check2', trigger === 'tool_failure');
    assert.equal(plan.update({ steps: ['repair'], reason: trigger, evidence: 'check2' }, trigger === 'stalled' ? 2 : 0).status, 'ok');
    plan.observe('repair1', true);
    assert.equal(plan.update({ steps: ['retry'], reason: 'tool_failure', evidence: 'repair1 failed' }, 0).status, 'ok');
    plan.observe('retry1', true);
    assert.ok(plan.update({ steps: ['again'], reason: 'tool_failure', evidence: 'retry failed' }, 0).error);
    assert.match(plan.context(0), /2\/2：retry/);
  }
});

const website = options => buildWebsite({ platform: true }, options.prompt, undefined,
  (_, ...args) => options.completion(...args), { ...options, react: true });
for (const run of [website, runWordTurn, runPptTurn, runKnowledgeAgent, runResearchTurn]) {
  for (const hybrid of [false, true]) {
    test(run.name + ' routes once and enforces its mode: ' + hybrid, async () => {
      let turns = 0, initialBudget;
      const events = [];
      const output = await run({ prompt: '解释已有资料', signal: new AbortController().signal,
        maxTokens: 16000, autoRoute: true, onToolEvent: event => events.push(event),
        async completion(messages, tokens, options) {
          if (turns++ === 0) {
            assert.equal(tokens, 512);
            assert.equal(options.tools, undefined);
            return { message: { content: hybrid ? '{"mode":"hybrid","reason":"compare then summarize"}' : 'malformed' },
              usage: { completion_tokens: 25 } };
          }
          initialBudget ??= tokens;
          assert.equal(options.tools.some(t => t.function.name === 'update_plan'), hybrid);
          if (hybrid && turns === 2) return '{"answer":"premature"}';
          if (hybrid && turns === 3) return call('plan', 'update_plan', { steps: ['identify facts', 'compare facts'] });
          if (hybrid && turns <= 5) return call('step' + turns, 'complete_plan_step',
            { stepIndex: turns - 3, evidence: 'Used provided text' });
          return '{"answer":"completed"}';
        } });
      assert.equal(initialBudget, (run === runKnowledgeAgent ? 12000 : 16000) - 25);
      assert.match(JSON.stringify(output), /completed/);
      assert.equal(turns, hybrid ? 6 : 2);
    });
  }
}
test('a pre-plan mutation in the same batch never executes', async () => {
  let saved = 0, turn = 0;
  const response = await website({ prompt: 'inspect', autoRoute: true, maxTokens: 10000,
    signal: new AbortController().signal, onCandidate: () => saved++,
    completion: async (messages, tokens, options) => {
      if (!options.stream) return '{"mode":"hybrid","reason":"two steps"}';
      if (++turn === 1) return { message: { tool_calls: [
        ...call('premature', 'stage_changes', { files: { 'index.html': '<h1>wrong</h1>' } }).message.tool_calls,
        ...call('plan', 'update_plan', { steps: ['review', 'summarize'] }).message.tool_calls
      ] } };
      if (turn === 2) {
        assert.ok(JSON.parse(messages.find(m => m.tool_call_id === 'premature').content).error);
        return call('done1', 'complete_plan_step', { stepIndex: 1, evidence: 'Reviewed request' });
      }
      if (turn === 3) return call('done2', 'complete_plan_step', { stepIndex: 2, evidence: 'Summary prepared' });
      return '{"answer":"done"}';
    } });
  assert.equal(saved, 0);
  assert.equal(response.summary, 'done');
});
test('plan display follows completion, replanning and restoration', () => {
  const events = [];
  let saved;
  const activity = (detail, decision, execution) => events.push(execution);
  const plan = createPlan(activity, undefined, value => { saved = value; });
  plan.update({ steps: ['读取页面', '修改并验证'] }, 0);
  assert.deepEqual(events.at(-1), { mode: 'hybrid', steps: ['读取页面', '修改并验证'], completed: 0 });
  plan.complete({ stepIndex: 1, evidence: '已查看上下文' });
  assert.equal(events.at(-1).completed, 1);
  plan.observe('failure', true);
  plan.update({ steps: ['修复并重新验证'], reason: 'tool_failure', evidence: 'failure' }, 0);
  assert.deepEqual(events.at(-1).steps, ['读取页面', '修复并重新验证']);
  createPlan(activity, saved);
  assert.equal(events.at(-1).completed, 1);
  plan.complete({ stepIndex: 2, evidence: '验证完成' });
  assert.equal(events.at(-1).completed, 2);
  plan.reopen();
  assert.equal(events.at(-1).completed, 1);
});
