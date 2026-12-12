import assert from 'node:assert/strict';
import test from 'node:test';
import { createCandidateWorkspace } from '../server/candidate-workspace.mjs';
import { browserTest, createBrowserOperations } from '../server/browser-runner.mjs';
import { validateDshBrowserCall } from '../server/dsh-browser-tools.mjs';
import { validateBrowserOperation } from '../server/browser-operation.mjs';
import { validateCommand } from '../server/web-command.mjs';

const executablePath = process.env.BUILDER_TEST_CHROMIUM;
const browserCall = (name, input) => validateDshBrowserCall('mcp__playwright-mcp__browser_' + name, input);

test('browser navigation can omit steps while interactions and formal checks still require them', () => {
  for (const actions of [undefined, null, []]) {
    assert.deepEqual(validateBrowserOperation({ operation: 'open', page: 'text.html?id=p001', actions }),
      { operation: 'open', page: 'text.html', search: '?id=p001' });
    assert.throws(() => validateBrowserOperation({ operation: 'act', tabId: 'tab1', actions }), /act 至少需要.*inspect/);
  }
  assert.throws(() => validateCommand({ checks: { page: 'text.html', actions: [] } }), /至少|数量应为/);
});

test('optional observation targets and screenshot scale accept null as omission', () => {
  for (const empty of [null, 'null', ' null ']) {
    assert.deepEqual(browserCall('snapshot', { target: empty, depth: 4 }), { dsh: 'snapshot', depth: 4 });
    assert.deepEqual(browserCall('take_screenshot', { target: empty, scale: empty, fullPage: true }),
      { dsh: 'take_screenshot', fullPage: true });
  }
  assert.deepEqual(browserCall('take_screenshot', {}), { dsh: 'take_screenshot' });
  for (const scale of ['css', 'device']) {
    assert.deepEqual(browserCall('take_screenshot', { target: '#receipt', scale }),
      { dsh: 'take_screenshot', target: '#receipt', scale });
  }
  assert.throws(() => browserCall('take_screenshot', { scale: 'auto' }), /scale 格式无效/);
  assert.deepEqual(browserCall('snapshot', { target: '#qaPanel' }), { dsh: 'snapshot', target: '#qaPanel' });
  assert.throws(() => browserCall('click', {}), /缺少参数 target/);
  assert.throws(() => browserCall('click', { target: null }), /target 格式无效/);
  assert.equal(browserCall('run_code_unsafe', { code: 'async page => page.title()', timeoutMs: 60000 }).timeoutMs, 60000);
  for (const timeoutMs of [99, 60001]) {
    assert.throws(() => browserCall('run_code_unsafe', { code: 'async page => page.title()', timeoutMs }), /100–60000/);
  }
});

test('interactive and formal assertions explain invalid selectors and values', () => {
  const malformed = { action: 'assert_value', selector: null, value: null };
  for (const validate of [
    () => validateBrowserOperation({ operation: 'open', actions: [{ action: 'inspect' }, malformed] }),
    () => validateCommand({ checks: { actions: [{ action: 'inspect' }, malformed] } }),
  ]) {
    assert.throws(validate, /第 2 步.*selector 实际为null.*value 实际为null.*""/);
  }
  assert.throws(() => validateBrowserOperation({ operation: 'open', actions: [
    { action: 'assert_layout', selector: '#editor', metric: 'rightInset', scope: '#workspace', comparison: 'not_increase' },
  ] }), /需要基线.*run_command/);
});

test('browser operations accept local query and hash while keeping click targets unique', {
  skip: !executablePath,
}, async t => {
  const files = {
    'index.html': '<button hidden class="row">Hidden</button><button class="row">Visible</button><button class="row">Another</button>' +
      '<input id="title"><output id="destination"></output><script>document.querySelector("#destination").textContent = location.search + location.hash</script>',
    'server.js': 'function handle() { return {status:200,body:{ok:true}} }',
  };
  const workspace = await createCandidateWorkspace({ files }, { executablePath });
  const browser = createBrowserOperations(workspace, { executablePath });
  t.after(async () => { await browser.close(); await workspace.close(); });
  const browse = input => browser.browse(validateBrowserOperation(input));
  assert.throws(() => validateBrowserOperation({ operation: 'open', page: 'https://example.com/index.html?q=x' }), /项目内/);
  const open = await browse({ operation: 'open', page: 'index.html?id=shigao#read',
    actions: [{ action: 'wait_for', selector: '.row' }, { action: 'inspect', selector: '.row' }] });
  assert.equal(open.status, 'passed', open.error);
  assert.equal(open.steps[1].matchCount, 3);
  assert.equal(open.browserPage.current.search, '?id=shigao');
  assert.equal(open.browserPage.current.hash, '#read');
  const tabId = open.browserPage.current.tabId;
  const filled = await browse({ operation: 'act', tabId, actions: [{ action: 'fill', selector: '#title', value: 'Saved' }] });
  assert.equal(filled.status, 'passed', filled.error);
  const instant = await browse({ operation: 'act', tabId, actions: [
    { action: 'assert_value', selector: '#title', value: 'Saved' },
    { action: 'assert_text', selector: '#destination', value: '?id=shigao#read' },
    { action: 'assert_count', selector: '.row', minCount: 2, maxCount: 2 },
    { action: 'assert_layout', selector: '#title', scope: 'body', metric: 'leftInset', comparison: 'min', limit: 0 },
  ] });
  assert.equal(instant.status, 'passed', JSON.stringify(instant.steps));
  assert.equal(instant.browserPage.current.tabId, tabId);
  assert.equal(instant.evidence, undefined);
  const mismatch = await browse({ operation: 'act', tabId, actions: [
    { action: 'assert_value', selector: '#title', value: 'Different' },
    { action: 'fill', selector: '#title', value: 'Unreachable' },
  ] });
  assert.equal(mismatch.status, 'failed');
  assert.equal(mismatch.steps.length, 1);
  const strictWait = await browse({ operation: 'act', tabId, actions: [{ action: 'wait_for', selector: '.row', match: 'unique' }] });
  assert.equal(strictWait.status, 'failed');
  assert.match(strictWait.steps[0].error, /匹配到 3 个元素/);
  const dshSnapshot = await browser.browse(browserCall('snapshot', {}));
  assert.equal(dshSnapshot.status, 'passed', dshSnapshot.error);
  assert.equal(dshSnapshot.browserPage.current.tabId, tabId);
  assert.match(dshSnapshot.dom, /Visible/);
  const wrong = await browse({ operation: 'act', tabId, actions: [{ action: 'click', selector: '.row' }] });
  assert.equal(wrong.status, 'failed');
  assert.match(wrong.error ?? wrong.steps[0].error, /匹配到/);
  const navigate = await browse({ operation: 'navigate', tabId, page: 'index.html?id=longgu', actions: [] });
  assert.equal(navigate.status, 'passed', navigate.error);
  assert.equal(navigate.browserPage.current.search, '?id=longgu');
  assert.equal(navigate.browserPage.current.hash, undefined);
  const openMobile = await browse({ operation: 'open', page: 'index.html?id=p001',
    viewport: { width: 390, height: 844 }, actions: [] });
  assert.equal(openMobile.status, 'passed', openMobile.error);
  assert.equal(openMobile.browserPage.current.search, '?id=p001');
  assert.deepEqual(openMobile.browserPage.current.viewport, { width: 390, height: 844 });
  const checks = validateCommand({ checks: { page: 'index.html?id=longgu#read', actions: [
    { action: 'wait_for', selector: '.row' }, { action: 'wait_for', selector: '.row', match: 'any' },
    { action: 'assert_text', value: 'Visible' },
    { action: 'assert_text', selector: '#destination', value: '?id=longgu#read', exact: true },
  ] } });
  assert.equal(checks.launch.search, '?id=longgu');
  assert.equal(checks.launch.hash, '#read');
  const acceptance = await browserTest({ ...checks.launch, files, actions: checks.steps }, { workspace, executablePath });
  assert.equal(acceptance.status, 'passed', acceptance.error);
});

test('DSH can fill a form and run a script on the selected tab without replacing it', {
  skip: !executablePath,
}, async t => {
  const files = {
    'index.html': '<label>标题<input id="title"></label><input id="done" type="checkbox">' +
      '<select id="kind"><option>工作</option><option>生活</option></select>' +
      '<input type="range" id="score"><button id="save" onclick="document.querySelector(\'output\').textContent=document.querySelector(\'#title\').value">保存</button><output></output>',
    'check.js': "async page => ({ title: await page.locator('#title').inputValue(), saved: await page.locator('output').textContent() })",
    'server.js': 'function handle() { return {status:200,body:{ok:true}} }',
  };
  const workspace = await createCandidateWorkspace({ files }, { executablePath });
  const browser = createBrowserOperations(workspace, { executablePath, allowScript: true });
  t.after(async () => { await browser.close(); await workspace.close(); });
  const browse = (name, input) => browser.browse(browserCall(name, input));
  assert.throws(() => browserCall('run_code_unsafe', { filename: '../check.js' }), /相对路径/);
  assert.throws(() => browserCall('fill_form', { fields: [] }), /格式无效/);
  const initial = await browser.browse(validateBrowserOperation({ operation: 'open', page: 'index.html?id=first' }));
  assert.equal(initial.status, 'passed', initial.error);
  const shared = await browse('run_code_unsafe', { code: 'async page => new URL(page.url()).search' });
  assert.equal(shared.status, 'passed', shared.error);
  assert.equal(shared.browserPage.current.tabId, initial.browserPage.current.tabId);
  assert.equal(shared.url, '/index.html?id=first');
  assert.equal(shared.output.trim(), '?id=first');
  const expired = await browse('run_code_unsafe', {
    code: 'async () => { await new Promise(resolve => setTimeout(resolve, 5000)); }',
    timeoutMs: 1000
  });
  assert.equal(expired.errorCode, 'BROWSER_SCRIPT_TIMEOUT');
  assert.match(expired.error, /1000 毫秒/);
  const sameTab = await browse('navigate', { url: '/index.html?id=next' });
  assert.equal(sameTab.status, 'passed', sameTab.error);
  assert.equal(sameTab.browserPage.current.tabId, initial.browserPage.current.tabId);
  assert.equal((await browse('tabs', { action: 'new', url: 'index.html' })).status, 'passed');
  const first = await browse('tabs', { action: 'select', index: 0 });
  const title = first.dom.match(/textbox "标题"[^\n]*\[ref=(e\d+)\]/)[1];
  const filled = await browse('fill_form', { fields: [
    { name: '标题', target: title, type: 'textbox', value: '测试标题' },
    { name: '完成', target: '#done', type: 'checkbox', value: 'true' },
    { name: '类型', target: '#kind', type: 'combobox', value: '生活' },
    { name: '分数', target: '#score', type: 'slider', value: '75' },
  ] });
  assert.equal(filled.status, 'passed', filled.error);
  const run = await browse('run_code_unsafe', { code: `async page => {
    await page.locator('#save').click();
    return [await page.locator('output').textContent(), await page.locator('#done').isChecked(),
      await page.locator('#kind').inputValue(), await page.locator('#score').inputValue()];
  }` });
  assert.equal(run.status, 'passed', run.error);
  assert.deepEqual(JSON.parse(run.output), ['测试标题', true, '生活', '75']);
  const saved = await browse('run_code_unsafe', { filename: 'check.js', code: 'invalid code should be ignored' });
  assert.equal(saved.status, 'passed', saved.error);
  assert.deepEqual(JSON.parse(saved.output), { title: '测试标题', saved: '测试标题' });
  assert.equal((await browse('tabs', { action: 'select', index: 1 })).status, 'passed');
  const other = await browse('run_code_unsafe', { filename: 'check.js' });
  assert.equal(other.status, 'passed', other.error);
  assert.deepEqual(JSON.parse(other.output), { title: '', saved: '' });
});

test('browser returns operation-specific results and retains refs across scoped observations', {
  skip: !executablePath,
}, async t => {
  const files = {
    'index.html': `<button id="open" onclick="document.querySelector('dialog').showModal()">Open editor</button>
      <button id="noop">No change</button><a href="other.html">Other page</a>
      ${Array.from({ length: 150 }, (_, index) => '<p>Background ' + index + ' ' + 'content '.repeat(16) + '</p>').join('')}
      <dialog><label>Name<input id="name"></label><button onclick="this.parentElement.close()">Close editor</button></dialog>`,
    'other.html': '<h1>Other page</h1>',
    'server.js': 'function handle() { return {status:200,body:{ok:true}} }',
  };
  const workspace = await createCandidateWorkspace({ files }, { executablePath });
  const browser = createBrowserOperations(workspace, { executablePath });
  t.after(async () => { await browser.close(); await workspace.close(); });
  const ref = (dom, name) => {
    const line = dom.split('\n').find(line => line.includes('"' + name + '"'));
    assert.ok(line, name + ' missing from ' + dom);
    return line.match(/\[ref=(e\d+)\]/)[1];
  };
  const opened = await browser.browse({ dsh: 'navigate', page: 'index.html' });
  assert.equal(opened.status, 'passed');
  const blocked = await browser.browse(browserCall('run_code_unsafe', { code: 'async page => page.title()' }));
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.error, /隔离建站任务容器/);
  const openRef = ref(opened.dom, 'Open editor');
  const noopRef = ref(opened.dom, 'No change');
  await browser.browse({ dsh: 'click', target: noopRef });
  const noChange = await browser.browse({ dsh: 'click', target: noopRef });
  assert.equal(noChange.status, 'passed');
  assert.equal(noChange.changed, false);
  assert.equal(noChange.dom, undefined);
  const clicked = await browser.browse({ dsh: 'click', target: openRef });
  assert.equal(clicked.status, 'passed');
  assert.equal(clicked.snapshotMode, 'changes');
  assert.ok(clicked.dom.length < 4000);
  assert.match(clicked.dom, /dialog/);
  assert.doesNotMatch(clicked.dom, /Other page/);
  const closeRef = ref(clicked.dom, 'Close editor');
  const inputRef = ref(clicked.dom, 'Name');
  const typed = await browser.browse({ dsh: 'type', target: inputRef, text: 'Alice' });
  assert.equal(typed.status, 'passed');
  assert.match(typed.dom, /Alice/);
  const full = await browser.browse(browserCall('snapshot', { target: 'null', depth: 4 }));
  assert.equal(full.status, 'passed', full.error);
  assert.equal(ref(full.dom, 'Open editor'), openRef);
  await browser.browse({ dsh: 'snapshot', target: '#name' });
  const resized = await browser.browse({ dsh: 'resize', width: 390, height: 844 });
  assert.equal(resized.dom, undefined);
  const shot = await browser.browse(browserCall('take_screenshot', { target: 'null', scale: 'null', fullPage: false }));
  assert.equal(shot.status, 'passed', JSON.stringify(shot));
  assert.equal(shot.dom, undefined);
  assert.ok(shot.screenshots.length);
  const closed = await browser.browse({ dsh: 'click', target: closeRef });
  assert.equal(closed.status, 'passed', JSON.stringify(closed));
  assert.equal((await browser.browse({ dsh: 'click', target: openRef })).status, 'passed');
  await workspace.applySource({ changes: { 'index.html': files['index.html'] + '<p>Source updated</p>' } });
  const refreshed = await browser.browse({ dsh: 'click', target: openRef });
  assert.equal(refreshed.status, 'failed');
  assert.match(refreshed.error, /引用已失效/);
  const freshSnapshot = await browser.browse({ dsh: 'snapshot' });
  const freshOpenRef = ref(freshSnapshot.dom, 'Open editor');
  assert.notEqual(freshOpenRef, openRef);
  assert.equal((await browser.browse({ dsh: 'click', target: freshOpenRef })).status, 'passed');
  await browser.browse({ dsh: 'navigate', page: 'other.html' });
  const stale = await browser.browse({ dsh: 'click', target: openRef });
  assert.equal(stale.status, 'failed');
  assert.match(stale.error, /引用已失效/);
  await browser.browse({ dsh: 'tabs', action: 'new', page: 'index.html' });
  const selected = await browser.browse({ dsh: 'tabs', action: 'select', index: 0 });
  assert.equal(selected.status, 'passed');
  assert.match(selected.dom, /Other page/);
});
