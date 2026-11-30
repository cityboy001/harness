import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { browserTest } from '../server/browser-runner.mjs';
import { openBrowserSession } from '../server/browser-tester.mjs';
import { buildWebsite } from '../server/generation.mjs';
import { imageSize } from 'image-size';

const executablePath = process.env.BUILDER_TEST_CHROMIUM;

function launchTestPlaywright(files, context, signal) {
  const child = spawn(process.execPath, ['server/browser-runner.mjs'], {
    env: { ...process.env, BUILDER_TEST_CHROMIUM: executablePath }, stdio: ['pipe', 'pipe', 'inherit']
  });
  return openBrowserSession(child, { files, ...context }, signal);
}

test('Playwright scripts share a candidate session, return measurements and images, and reset for a new candidate', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 25000
}, async () => {
  const website = {
    'index.html': '<label>备注<input></label><button>确认</button>' +
      '<div style="height:1000px"></div><section id="panel" style="width:180px;height:75px">待检查区域</section>' +
      '<script>document.querySelector("button").onclick = (event) => { event.target.textContent = "已确认"; };</script>',
    'server.js': 'function handle() { return {status: 200, body: []}; }'
  };
  const events = [];
  const sessions = [];
  let formalRuns = 0;
  const call = (id, name, args) => ({ message: { tool_calls: [
    { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
  ] } });
  const result = await buildWebsite({ platform: true, model: 'deepseek-flash' }, '检查候选页面', website,
    async (_config, messages, _budget, options) => {
      assert.ok(options.tools.some(({ function: tool }) => tool.name === 'run_playwright'));
      const outputs = messages.filter(({ role }) => role === 'tool');
      const last = outputs.at(-1);
      const value = last && JSON.parse(typeof last.content === 'string' ? last.content : last.content[0].text);
      switch (outputs.length) {
        case 0: return call('stage', 'stage_changes', { edits: [
          { path: 'index.html', before: '待检查区域', after: '第一版' }
        ] });
        case 1: return call('batch', 'run_playwright', { candidate: value.candidate, source: `
          await frame.getByRole('textbox').fill('保留这条备注');
          await frame.getByRole('button', { name: '确认' }).click();
          return { label: await frame.getByRole('button').innerText() };`
        });
        case 2:
          assert.deepEqual(value, { status: 'passed', value: { label: '已确认' }, reused: false, candidate: 'candidate-1' });
          return call('measure', 'run_playwright', { source: `
            await page.setViewportSize({ width: 375, height: 812 });
            const { width } = await frame.locator('#panel').boundingBox();
            await screenshot('#panel');
            return { width, note: await frame.getByRole('textbox').inputValue() };`
          });
        case 3: {
          assert.equal(value.reused, true);
          assert.deepEqual(value.value, { width: 180, note: '保留这条备注' });
          assert.equal(value.screenshots[0].height, 75);
          const { width, height } = imageSize(Buffer.from(last.content[1].image_url.url.split(',')[1], 'base64'));
          assert.deepEqual({ width, height }, { width: 180, height: 75 });
          return call('next', 'stage_changes', { base: 'candidate-1', edits: [
            { path: 'index.html', before: '第一版', after: '第二版' }
          ] });
        }
        case 4: return call('reset', 'run_playwright', {
          source: "return { note: await frame.getByRole('textbox').inputValue(), panel: await frame.locator('#panel').textContent() };"
        });
        case 5:
          assert.deepEqual(value, { status: 'passed', value: { note: '', panel: '第二版' }, reused: false, candidate: 'candidate-2' });
          return call('accept', 'run_playwright', {
            candidate: 'candidate-2', summary: '候选检查完成',
            checks: [{ actions: [{ action: 'assert_text', selector: '#panel', value: '第二版' }] }]
          });
        default: assert.fail('Passing acceptance must deliver without another model call');
      }
    }, { maxTokens: 32000, react: true, onToolEvent: event => events.push(event),
      openPlaywright(files, context, signal) {
        const session = launchTestPlaywright(files, context, signal);
        sessions.push(session);
        return session;
      },
      testBrowser(files, actions, _signal, launch) {
        formalRuns++;
        return browserTest({ files, actions, ...launch }, { executablePath });
      }
    });
  assert.match(result.summary, /^候选检查完成\n浏览器验证通过/);
  assert.match(result.files['index.html'], /第二版/);
  assert.equal(formalRuns, 1);
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every(session => session.closed));
  const measured = events.find(event => event.state === 'complete' && event.result.includes('screenshots'));
  assert.ok(measured);
  assert.doesNotMatch(measured.result, /_modelImages|base64|"data":/);
});

test('agent receives viewport and post-interaction screenshots while traces only contain metadata', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 20000
}, async () => {
  const website = {
    'index.html': '<button>打开</button><div style="height:1000px"></div>' +
      '<div id="panel" hidden style="width:180px;height:75px">已打开</div>' +
      '<div id="below-fold" style="width:180px;height:75px">首屏以下</div>' +
      '<script>document.querySelector("button").onclick = () => { document.querySelector("#panel").hidden = false; };</script>',
    'server.js': 'function handle() { return {status: 200, body: []}; }'
  };
  const viewport = { width: 640, height: 480 };
  const events = [];
  const call = (id, name, args) => ({ message: { tool_calls: [
    { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
  ] } });
  const result = await buildWebsite({ platform: true, model: 'deepseek-flash' }, '检查页面截图', website,
    async (_config, messages, _budget, options) => {
      const outputs = messages.filter(({ role }) => role === 'tool');
      if (!outputs.length) {
        assert.ok(!options.tools.some(({ function: tool }) => ['test_preview', 'capture_preview'].includes(tool.name)));
        return call('before', 'run_playwright', { viewport, source: 'await screenshot();' });
      }
      for (const [index, message] of outputs.entries()) {
        const [evidence, image] = message.content;
        const metadata = JSON.parse(evidence.text);
        assert.equal(metadata.status, 'passed');
        assert.equal(image.type, 'image_url');
        const bytes = Buffer.from(image.image_url.url.split(',')[1], 'base64');
        const { width, height } = imageSize(bytes);
        assert.deepEqual({ width, height }, index === 0 ? viewport : { width: 180, height: 75 });
        assert.equal(metadata.screenshots[0].width, width);
        assert.equal(metadata.screenshots[0].height, height);
      }
      if (outputs.length === 1) return call('below-fold', 'run_playwright', { source: 'await screenshot("#below-fold");' });
      if (outputs.length === 2) return call('after', 'run_playwright', { source: `
        await frame.getByRole('button', { name: '打开' }).click();
        await frame.locator('#panel').waitFor({ state: 'visible' });
        await screenshot('#panel');
      ` });
      return '{"answer":"截图检查完成"}';
    }, { maxTokens: 32000, react: true, onToolEvent: (event) => events.push(event),
      openPlaywright: launchTestPlaywright
    });
  assert.equal(result.summary, '截图检查完成');
  const completed = events.filter(({ state }) => state === 'complete');
  assert.equal(completed.length, 3);
  for (const event of completed) {
    const evidence = JSON.parse(event.result);
    assert.equal(evidence.screenshots.length, 1);
    assert.doesNotMatch(event.result, /_modelImages|base64|"data":/);
  }
});
const files = {
  'index.html': '<form id="herb-form"><input id="name" name="name" required><button>保存</button></form><ul id="list"></ul><script src="app.js"></script>',
  'app.js': `
async function api(options) {
  const res = await fetch('/api/herbs', options);
  const payload = await res.json();
  return payload.body;
}
const form = document.querySelector('#herb-form');
const nameField = document.querySelector('#name');
const list = document.querySelector('#list');
let editing;
async function render() {
  const herbs = await api() ?? [];
  list.replaceChildren(...herbs.map((herb) => {
    const row = document.createElement('li');
    const edit = document.createElement('button');
    edit.textContent = '编辑';
    edit.addEventListener('click', () => { editing = herb.id; nameField.value = herb.name; });
    row.append(herb.name, edit);
    return row;
  }));
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  await api({ method: 'POST', body: JSON.stringify({ id: editing, name: nameField.value }) });
  await render();
});
render();
`,
  'server.js': `
function handle({ method, body }) {
  if (method === 'GET') return { status: 200, body: db.list('herbs') };
  const herb = { name: body.name };
  return { status: 200, body: body.id ? db.update('herbs', body.id, herb) : db.insert('herbs', herb) };
}
`
};
const actions = [
  { action: 'fill', selector: '#name', value: '测试药材' }, { action: 'click', selector: '#herb-form button' },
  { action: 'assert_text', selector: '#list', value: '测试药材' }, { action: 'click', selector: '#list button' },
  { action: 'fill', selector: '#name', value: '修改后的药材' }, { action: 'click', selector: '#herb-form button' },
  { action: 'assert_text', selector: '#list', value: '修改后的药材' },
  { action: 'assert_count', selector: '#list li:only-child', minCount: 1 }
];

test('a visible-text assertion can find a visible match after a hidden duplicate', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable',
  timeout: 12000
}, async () => {
  const page = '<p hidden>当归片</p><p>当归片</p><!--';
  const html = page + ' '.repeat(24735 - Buffer.byteLength(page) - 3) + '-->';
  const result = await browserTest({
    files: { 'index.html': html, 'server.js': files['server.js'] },
    actions: [{ action: 'assert_text', value: '当归片' }]
  }, { executablePath });
  assert.equal(result.status, 'passed', JSON.stringify(result.steps));
});

test('real preview inspects repeated card footers and continues to a scoped interaction', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 12000
}, async () => {
  const cards = Array.from({ length: 8 }, (_, i) =>
    `<article class="dish-card"><footer class="dish-foot"><button id="add-${i}">加购菜品 ${i}</button></footer></article>`).join('');
  const result = await browserTest({
    files: { 'index.html': cards, 'server.js': files['server.js'] },
    actions: [
      { action: 'inspect', selector: '.dish-card .dish-foot' },
      { action: 'click', selector: '#add-0' },
      { action: 'assert_count', selector: '.dish-card .dish-foot', minCount: 8 }
    ]
  }, { executablePath });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.steps[0].matchCount, 8);
  assert.match(result.steps[0].dom, /加购菜品 0/);
  assert.match(result.steps[0].dom, /加购菜品 3/);
  assert.doesNotMatch(result.steps[0].dom, /加购菜品 4/);
  assert.equal(result.steps[0].controls.length, 8);
});

test('real preview accepts a rewritten static navigation selector after scoped interactions', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 12000
}, async () => {
  const website = { ...files, 'index.html': '<button class="add" id="first">加购 A</button><button class="add">加购 B</button><a href="admin.html">后台</a>',
    'admin.html': '<h1>后台管理</h1>' };
  const ambiguous = await browserTest({ files: website, actions: [{ action: 'click', selector: '.add' }] }, { executablePath });
  assert.match(ambiguous.steps[0].error, /\.add 匹配到 2 个元素/);
  assert.deepEqual(ambiguous.steps[0].controls.filter(({ class: className }) => className === 'add')
    .map(({ label }) => label), ['加购 A', '加购 B']);
  const fixed = await browserTest({ files: website, actions: [
    { action: 'click', selector: '#first' }, { action: 'click', selector: 'a[href="admin.html"]' },
    { action: 'assert_text', value: '后台管理' }
  ] }, { executablePath });
  assert.equal(fixed.status, 'passed', JSON.stringify(fixed));
});

test('the acceptance runner supports long suites and selects a native option by value', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 12000
}, async () => {
  const website = { ...files, 'index.html': `<select id="sort"><option value="asc">升序</option><option value="desc">降序</option></select>
    <p id="result">第一项</p><script>document.querySelector('#sort').onchange = () => {
      document.querySelector('#result').textContent = '最后一项';
    };</script>` };
  const tests = Array.from({ length: 22 }, () => ({ action: 'assert_count', selector: '#sort', minCount: 1 }));
  tests.push({ action: 'select', selector: '#sort', value: 'desc' },
    { action: 'assert_text', selector: '#result', value: '最后一项', exact: true });
  const result = await browserTest({ files: website, actions: tests }, { executablePath });
  assert.equal(result.status, 'passed', JSON.stringify(result.steps.at(-1)));
  assert.equal(result.steps.length, 24);
});

test('real Chromium can open the requested page directly at a phone viewport', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 12000
}, async () => {
  const website = { ...files, 'index.html': '<h1>概览</h1>', 'calendar.html':
    '<style>.phone{display:none;opacity:0}@media(max-width:400px){.phone{display:block}}</style>' +
    '<main><p class="phone">手机日历</p></main><script>setTimeout(() => document.querySelector(".phone").style.opacity=1, 350)</script>' };
  const result = await browserTest({ files: website, page: 'calendar.html', viewport: { width: 375, height: 812 },
    actions: [{ action: 'assert_layout', selector: '.phone', scope: 'main', metric: 'rightInset', comparison: 'min', limit: 0 },
      { action: 'assert_text', value: '手机日历' }] }, { executablePath });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.steps[0].measurement.width, 375);
  assert.equal(result.steps[0].measurement.page, 'calendar.html');
});

test('layout waits for calendar cells rendered after a click and supports structural selectors', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 12000
}, async () => {
  const website = { ...files, 'index.html': `<h1>2026 年 11 月</h1><button id="load">显示日历</button>
    <section id="calendar"><header>星期日</header></section><script>
    document.querySelector('#load').onclick = () => setTimeout(() => {
      document.querySelector('#calendar').insertAdjacentHTML('beforeend', '<div class="day">1</div><div class="day">2</div>');
    }, 250);
    </script>` };
  const result = await browserTest({ files: website, actions: [
    { action: 'click', selector: '#load' },
    { action: 'assert_layout', scope: '#calendar', selector: '.day:nth-child(2 of .day)',
      reference: '.day:nth-child(2)', metric: 'verticalGap', comparison: 'min', limit: 0 },
    { action: 'assert_layout', scope: '#calendar', selector: '.day:nth-child(1)',
      metric: 'rightInset', comparison: 'min', limit: 0 }
  ] }, { executablePath });
  assert.equal(result.steps[1]?.ok, true, JSON.stringify(result));
  assert.match(result.steps[2]?.error, /容器内目标 \.day:nth-child\(1\) 匹配到 0 个元素/);
  assert.equal(result.status, 'failed');
  const textMismatch = await browserTest({ files: website, actions: [
    { action: 'assert_text', selector: 'h1', value: '2026年11月', exact: true }
  ] }, { executablePath });
  assert.match(textMismatch.steps[0]?.error, /2026年11月.*2026 年 11 月/);
});

test('scoped assertions match rendered lines and explain a genuine layout failure', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 12000
}, async () => {
  const website = { ...files, 'index.html': '<main><section id="entry" style="margin-left: 12px">' +
    '<div>2026-11-13</div><div>中期分红</div><span hidden>隐藏文本</span></section></main>' };
  const result = await browserTest({ files: website, actions: [
    { action: 'assert_text', selector: '#entry', value: '2026-11-13 中期分红', exact: true },
    { action: 'assert_layout', selector: '#entry', scope: 'main', metric: 'leftInset', comparison: 'max', limit: 0 }
  ] }, { executablePath });
  assert.equal(result.status, 'failed');
  assert.equal(result.steps[0].ok, true, JSON.stringify(result.steps[0]));
  assert.match(result.steps[1].error, /index\.html.*#entry.*leftInset.*main.*实测 12 px.*至多为 0 px/);
});

test('layout checks the signed width difference between two cards', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 12000
}, async () => {
  const website = { ...files, 'index.html': '<main style="display:flex"><section id="primary" style="width:200px">' +
    '主卡片</section><section id="secondary" style="width:120px">次卡片</section></main>' };
  const width = { action: 'assert_layout', scope: 'main', selector: '#primary', reference: '#secondary',
    metric: 'widthDifference', comparison: 'min', limit: 1 };
  const result = await browserTest({ files: website, actions: [
    { action: 'assert_layout', scope: 'main', selector: '#primary', reference: 'main',
      metric: 'leftInset', comparison: 'equals', limit: 0 },
    width,
    { ...width, selector: '#secondary', reference: '#primary' }
  ] }, { executablePath });
  assert.equal(result.steps[0]?.ok, true, JSON.stringify(result));
  assert.equal(result.steps[1]?.ok, true, JSON.stringify(result));
  assert.equal(result.steps[1].measurement.value, 80);
  assert.equal(result.steps[2]?.ok, false);
  assert.equal(result.steps[2].measurement.value, -80);
});

test('a page shortcut can press a letter without an element selector', {
  skip: !executablePath && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 12000
}, async () => {
  const website = { ...files, 'index.html': '<h1>Overview</h1><script>' +
    'document.addEventListener("keydown", event => { if (event.key === "n") previewLocation.navigate("entry.html"); });</script>',
    'entry.html': '<h1>New entry</h1>' };
  const result = await browserTest({ files: website, actions: [
    { action: 'press', value: 'n' }, { action: 'assert_text', value: 'New entry' }
  ] }, { executablePath });
  assert.equal(result.status, 'passed', JSON.stringify(result));
});
