import { CommandArgumentError, ensureObject } from './web-command.mjs';
import { webSourcePath } from './workspace-source.mjs';
import { browserScriptDefaultTimeoutMs, browserScriptMaxTimeoutMs } from './generation-browser.mjs';

const prefix = 'mcp__playwright-mcp__browser_';
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer' };
const choice = (...values) => ({ ...string, enum: values });
const target = { ...string, description: '最近一次页面快照中的元素引用（如 e4），或唯一的 Playwright 选择器。' };
const element = { ...string, description: '便于理解的元素描述。' };
const url = { ...string, description: '当前项目内的 HTML 路径，可带查询和锚点，例如 text.html?id=p002。' };
const formField = {
  type: 'object',
  properties: { name: element, target, type: choice('textbox', 'checkbox', 'radio', 'combobox', 'slider'), value: string },
  required: ['name', 'target', 'type', 'value'], additionalProperties: false,
};
const definitions = {
  navigate: ['在当前标签页打开项目预览。', { url }, ['url']],
  snapshot: ['读取可访问性快照和元素引用。查看当前页面时传 {} 或只传 depth。查看单个元素时填写 target。', { target, depth: integer, boxes: boolean }],
  click: ['点击页面上的元素。', {
    target, element, doubleClick: boolean, button: choice('left', 'right', 'middle'),
    modifiers: { type: 'array', items: choice('Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift') }
  }, ['target']],
  type: ['在可编辑元素中输入文本。', { target, element, text: string, submit: boolean, slowly: boolean }, ['target', 'text']],
  fill_form: ['在当前页按顺序填写多个字段。checkbox 和 radio 的 value 传字符串 "true" 或 "false"，combobox 传选项文字。', {
    fields: { type: 'array', items: formField, minItems: 1, maxItems: 20 },
  }, ['fields']],
  run_code_unsafe: ['在当前标签页运行 Playwright 函数。新任务或续跑首次调用前，先用 browser_navigate 或 browser_operate open 打开页面。跨页优先用 browser_navigate。脚本中用 new URL(项目路径, page.url()).href 拼出地址。返回简短结果。', {
    code: { ...string, description: 'JavaScript 函数，如 async (page) => { return await page.title(); }。' },
    filename: { ...string, description: '项目工作区内的 JavaScript 文件相对路径。与 code 同传时使用文件。' },
    timeoutMs: { ...integer, minimum: 100, maximum: browserScriptMaxTimeoutMs,
      description: `脚本总时限，单位毫秒，默认 ${browserScriptDefaultTimeoutMs}，最多 ${browserScriptMaxTimeoutMs}。` },
  }],
  take_screenshot: ['普通截图直接传 {}，截取当前标签页的可见区域。按需填写 fullPage、target 或 scale。', {
    target, element,
    fullPage: { ...boolean, description: '设为 true 截取整个可滚动页面。省略时截取当前视口。' },
    scale: { ...choice('css', 'device'), description: 'css 按 CSS 像素输出，device 按设备像素输出。普通截图省略。' },
  }],
  tabs: ['列出、打开、关闭或切换标签页。', { action: choice('list', 'new', 'close', 'select'), index: integer, url }, ['action']],
  resize: ['调整当前标签页的预览视口。', { width: integer, height: integer }, ['width', 'height']]
};

export const dshBrowserTools = Object.entries(definitions).map(([name, [description, properties, required = []]]) => ({
  type: 'function',
  function: { name: prefix + name, description, parameters: { type: 'object', properties, required, additionalProperties: false } }
}));

export const dshBrowserInstructions = [
  '任务浏览器随本次任务运行。新任务和点击「继续任务」都会从空的浏览器会话开始，历史里记录的标签页、快照引用和预览地址已失效。第一次需要浏览器时，先用 browser_navigate 或 browser_operate open 打开目标页面，再执行脚本、填表或截图。同一次持续运行中可以复用刚打开的标签页。',
  'DSH 和 browser_operate 共用标签页。用任一工具打开项目页面后，可直接在同一页使用脚本或填表。一组操作优先使用同一套工具。',
  '切页优先用 browser_navigate，传 {"url":"text.html?id=p002"}。脚本确需切页时用 await page.goto(new URL("/text.html?id=p002", page.url()).href)。回包 url 是项目相对路径。脚本里沿用 page.url() 的实际来源，避免硬编码域名和端口。',
  '浏览器脚本默认总时限 20 秒。需要更长时可传 timeoutMs，例如 45000，最多 60000。多个页面按场景分组，给点击和导航单独设置超时，等待相关元素或 URL 就绪。',
  'page.evaluate 在当前文档中运行。若点击会跳转，在点击时等待已知的目标 URL，再等目标控件就绪后读取新页面。要读取旧页的状态，在跳转前捕获，或用 addInitScript 预先记录到跨导航可读的位置。遇到 Execution context was destroyed 时先观察实际页面，避免重放可能已成功的点击。',
  '写入源码后，旧 documentId 和元素引用可能失效。遇到 BROWSER_PAGE_MISMATCH，保留 tabId 并省略 documentId，先 act + inspect 获取新文档。脚本导航失败后先用 browser_navigate 恢复项目页，再核对实际状态。',
  'navigate、切换标签页和 snapshot 返回页面快照；click、type 仅返回页面变化片段及移除内容，changed:false 表示未观察到变化。resize 和 take_screenshot 不自动返回快照。当前文档中之前发出的元素引用继续有效，局部 snapshot 不会清空其他引用；导航或源码刷新后用新快照引用。需要更多上下文时主动调用 snapshot。',
  '优先用 mcp__playwright-mcp__browser_fill_form 一次填写多个字段。已知完整流程时，用 mcp__playwright-mcp__browser_run_code_unsafe 将点击、填写和结果断言放进一个 Playwright 函数，只返回简短结果。需要根据中间结果决定下一步时，再用逐步工具诊断。',
  '直接使用 navigate 返回的快照，以及 click、type 返回的变化片段。只有结果缺少决定下一步所需的信息时，再调用 snapshot，优先指定目标区域。布置截图参数时，可用 {} 截取当前视口。',
  '截图参数示例：当前视口用 {}，整个可滚动页面用 {"fullPage":true}，单个可见元素用 {"target":"#receipt"}。需要明确图片像素密度时加 {"scale":"css"}（按 CSS 像素）或 {"scale":"device"}（按设备像素）。target 与 fullPage:true 只能选一个。省略用不到的参数。',
  '浏览器只访问当前项目预览。没有已选标签页时，自动接续唯一打开的项目标签页。已有多个标签页时，用 tabs 的 list 查看、select 选中目标标签页，再继续操作。用快照中的引用执行用户关心的操作，再根据页面变化确认结果。布局用目标视口的截图或 snapshot 的 boxes 查看。标签页崩溃后用 navigate 重开，再观察实际状态。'
].join('\n');

function previewLocation(value) {
  let resolved, page;
  try {
    resolved = new URL(value, 'http://project.local/');
    page = decodeURIComponent(resolved.pathname.slice(1)) || 'index.html';
  } catch { /* Report a project path error below. */ }
  if (resolved?.origin !== 'http://project.local' || resolved.username || resolved.password ||
      !page?.endsWith('.html') || !webSourcePath.test(page) || value.length > 2048) {
    throw new CommandArgumentError('url 必须指向项目内的 HTML，例如 text.html?id=p002。');
  }
  return { page, search: resolved.search, hash: resolved.hash };
}

export function validateDshBrowserCall(toolName, input) {
  const name = toolName.slice(prefix.length);
  const [, fields, required = []] = definitions[name];
  ensureObject(input, fields, toolName);
  if (name === 'snapshot' || name === 'take_screenshot') {
    input = { ...input };
    const nullableFields = name === 'snapshot' ? ['target'] : ['target', 'scale'];
    for (const key of nullableFields) {
      const value = input[key];
      if (value === null || (typeof value === 'string' && value.trim() === 'null')) delete input[key];
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(input, key)) throw new CommandArgumentError('缺少参数 ' + key + '。');
  }
  const matches = (value, field) => {
    if (field.enum) return field.enum.includes(value);
    if (field.type === 'integer') return Number.isSafeInteger(value) && value >= 0;
    if (field.type === 'array') return Array.isArray(value) &&
      value.length >= (field.minItems ?? 0) && value.length <= (field.maxItems ?? 5) &&
      value.every(item => matches(item, field.items));
    if (field.type === 'object') return value && typeof value === 'object' && !Array.isArray(value) &&
      field.required.every(key => Object.hasOwn(value, key)) &&
      Object.entries(value).every(([key, item]) => Object.hasOwn(field.properties, key) && matches(item, field.properties[key]));
    return typeof value === field.type;
  };
  for (const [key, value] of Object.entries(input)) {
    if (!matches(value, fields[key])) throw new CommandArgumentError(key + ' 格式无效。');
  }
  const validTarget = value => value.trim() && value.length <= 240;
  if (input.target !== undefined && !validTarget(input.target)) {
    throw new CommandArgumentError('target 必须是有效的元素引用或选择器。');
  }
  if (name === 'fill_form' && input.fields.some(({ name, target, type, value }) => !name.trim() || !validTarget(target) ||
      value.length > 4000 || (['checkbox', 'radio'].includes(type) && !['true', 'false'].includes(value)))) {
    throw new CommandArgumentError('表单字段需提供有效的 name、target、type 和 value。复选框和单选框的值须为 "true" 或 "false"。');
  }
  if (name === 'run_code_unsafe' && (input.filename !== undefined
    ? !webSourcePath.test(input.filename) || !/\.[cm]?js$/i.test(input.filename)
    : !input.code?.trim())) {
    throw new CommandArgumentError('请提供 Playwright 函数 code，或工作区内的 JavaScript 文件相对路径 filename。');
  }
  if (input.timeoutMs !== undefined && (input.timeoutMs < 100 || input.timeoutMs > browserScriptMaxTimeoutMs)) {
    throw new CommandArgumentError(`timeoutMs 须为 100–${browserScriptMaxTimeoutMs} 的整数，单位毫秒。默认 ${browserScriptDefaultTimeoutMs}。`);
  }
  if (input.text?.length > 4000 || (input.slowly && input.text.length > 120)) {
    throw new CommandArgumentError('输入内容过长。长文本请关闭 slowly 或分段输入。');
  }
  if (input.target && input.fullPage) throw new CommandArgumentError('元素截图与 fullPage 只能选一个。');
  if (input.url !== undefined && (name === 'tabs' && input.action !== 'new' || !input.url.trim())) {
    throw new CommandArgumentError('请为 navigate 或 tabs 的 new 操作提供项目 URL。');
  }
  if (name === 'resize' && (input.width < 280 || input.width > 1920 || input.height < 240 || input.height > 1600)) {
    throw new CommandArgumentError('视口宽度需为 280–1920，高度需为 240–1600。');
  }
  const { url: location, ...args } = input;
  return { dsh: name, ...args, ...(location && previewLocation(location)) };
}
