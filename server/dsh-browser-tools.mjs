import { CommandArgumentError, ensureObject } from './web-command.mjs';
import { webSourcePath } from './workspace-source.mjs';

const prefix = 'mcp__playwright-mcp__browser_';
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer' };
const choice = (...values) => ({ ...string, enum: values });
const target = { ...string, description: '最近一次页面快照中的元素引用（如 e4），或唯一的 Playwright 选择器。' };
const element = { ...string, description: '便于理解的元素描述。' };
const url = { ...string, description: '项目预览 URL，例如 http://project.local/index.html，也可用项目内 HTML 路径。' };
const definitions = {
  navigate: ['在当前标签页打开项目预览。', { url }, ['url']],
  snapshot: ['读取当前页面的可访问性快照和元素引用。', { target, depth: integer, boxes: boolean }],
  click: ['点击页面上的元素。', {
    target, element, doubleClick: boolean, button: choice('left', 'right', 'middle'),
    modifiers: { type: 'array', items: choice('Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift') }
  }, ['target']],
  type: ['在可编辑元素中输入文本。', { target, element, text: string, submit: boolean, slowly: boolean }, ['target', 'text']],
  take_screenshot: ['截取当前页面或指定元素，作为任务附件返回。', { target, element, fullPage: boolean, scale: choice('css', 'device') }],
  tabs: ['列出、打开、关闭或切换标签页。', { action: choice('list', 'new', 'close', 'select'), index: integer, url }, ['action']],
  resize: ['调整当前标签页的预览视口。', { width: integer, height: integer }, ['width', 'height']]
};

export const dshBrowserTools = Object.entries(definitions).map(([name, [description, properties, required = []]]) => ({
  type: 'function',
  function: { name: prefix + name, description, parameters: { type: 'object', properties, required, additionalProperties: false } }
}));

export const dshBrowserInstructions = [
  '浏览器工具使用 mcp__playwright-mcp__browser_ 前缀。先用 navigate 打开 http://project.local/index.html，再用 snapshot 观察当前标签页，用 click 或 type 的 target 传快照里的元素引用。页面跳转、源码变动或切换标签页后，先更新快照。用 take_screenshot 检查外观，用 resize 调整视口。',
  '浏览器只访问当前项目预览。用快照中的引用执行用户关心的操作，再根据页面变化确认结果。布局用目标视口的截图或 snapshot 的 boxes 查看。标签页崩溃后用 navigate 重开，再观察实际状态。'
].join('\n');

function previewLocation(value) {
  let resolved, page;
  try {
    resolved = new URL(value, 'http://project.local/');
    page = decodeURIComponent(resolved.pathname.slice(1)) || 'index.html';
  } catch { /* Report a project path error below. */ }
  if (resolved?.origin !== 'http://project.local' || resolved.username || resolved.password ||
      !page?.endsWith('.html') || !webSourcePath.test(page) || value.length > 2048) {
    throw new CommandArgumentError('url 必须指向项目内的 HTML，例如 http://project.local/index.html。');
  }
  return { page, search: resolved.search, hash: resolved.hash };
}

export function validateDshBrowserCall(toolName, input) {
  const name = toolName.slice(prefix.length);
  const [, fields, required = []] = definitions[name];
  ensureObject(input, fields, toolName);
  for (const key of required) {
    if (!Object.hasOwn(input, key)) throw new CommandArgumentError('缺少参数 ' + key + '。');
  }
  const matches = (value, field) => {
    if (field.enum) return field.enum.includes(value);
    if (field.type === 'integer') return Number.isSafeInteger(value) && value >= 0;
    if (field.type === 'array') return Array.isArray(value) && value.length <= 5 && value.every(item => matches(item, field.items));
    return typeof value === field.type;
  };
  for (const [key, value] of Object.entries(input)) {
    if (!matches(value, fields[key])) throw new CommandArgumentError(key + ' 格式无效。');
  }
  if (input.target !== undefined && (!input.target.trim() || input.target.length > 240)) {
    throw new CommandArgumentError('target 必须是有效的元素引用或选择器。');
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
