import { readFileSync } from 'node:fs';
import { browserActionSchema, browserDestination, browserTool, normalizeBrowserContext, previewActionError, previewActions } from './generation-browser.mjs';
import { CommandArgumentError, ensureObject } from './web-command.mjs';

export const browserOperationInstructions = readFileSync(new URL('./browser-operation.md', import.meta.url), 'utf8').trim();

const { page, viewport, actions } = browserTool.function.parameters.properties;
const actionNames = ['inspect', 'screenshot', 'click', 'fill', 'select', 'press', 'scroll', 'scroll_until', 'wait_for'];
const actionFields = {
  action: { type: 'string', enum: actionNames },
  selector: actions.items.properties.selector,
  value: actions.items.properties.value,
  timeoutMs: actions.items.properties.timeoutMs,
  match: actions.items.properties.match,
};
const operations = {
  open: ['page', 'viewport', 'actions'],
  list: [],
  act: ['tabId', 'documentId', 'actions'],
  navigate: ['tabId', 'page', 'actions'],
  close: ['tabId']
};
const properties = {
  operation: { type: 'string', enum: Object.keys(operations), description: 'open 启动 Chromium 或新开页面，list 查看标签页，act 在已有页执行步骤，navigate 切换项目 HTML，close 关闭指定标签页或整个 Chromium。' },
  tabId: { type: 'string', description: 'act 和 navigate 必填。close 省略时关闭任务的 Chromium，下一次 open 可重新启动。复制 open 结果的 browserPage.current.tabId 或 list 结果的 pages[].tabId。' },
  documentId: { type: 'string', description: '仅 act 可用，按需复制 browserPage.current.id 或 pages[].id。文档已跳转或待刷新时跳过本次所有步骤。' },
  page: { ...page, description: '仅用于 open、navigate。项目内的 HTML 路径，可带查询参数和锚点，例如 herb.html?id=shigao。open 默认为 index.html，navigate 必填。' },
  viewport: { ...viewport, description: '仅用于 open。默认 1050 × 730，宽 280–1920，高 240–1600。' },
  actions: { ...actions, minItems: 0, description: 'open、navigate 只打开页面时可省略，空数组等同省略。act 需要至少一个操作，例如 [{"action":"inspect"}]。正式断言用 run_command 的 checks。',
    items: browserActionSchema(actionFields) }
};

const requiredFields = { open: [], list: [], act: ['tabId', 'actions'], navigate: ['tabId', 'page'], close: [] };
const operationSchemas = Object.entries(operations).map(([operation, fields]) => ({
  type: 'object',
  properties: {
    operation: { ...properties.operation, enum: [operation] },
    ...Object.fromEntries(fields.map(field => [field, field === 'actions' && operation === 'act'
      ? { ...properties.actions, minItems: 1 } : properties[field]]))
  },
  required: ['operation', ...requiredFields[operation]],
  additionalProperties: false
}));

export const browserOperationTool = {
  type: 'function',
  function: {
    name: 'browser_operate',
    description: '打开、列出、导航、关闭项目预览标签页，在同一 tabId 上逐步点击、填写、读 DOM 或截图。每次调用后根据结果决定下一步。正式断言和交付验收用 run_command 的 checks。',
    parameters: { type: 'object', properties, required: ['operation'], additionalProperties: false, anyOf: operationSchemas }
  }
};

export function validateBrowserOperation(input) {
  ensureObject(input, properties, 'browser_operate');
  const { operation, tabId, documentId, page: target, viewport: size, actions: steps } = input;
  if (typeof operation !== 'string' || !Object.hasOwn(operations, operation)) {
    throw new CommandArgumentError('operation 必须是 open、list、act、navigate 或 close。');
  }
  const allowed = operations[operation];
  const unexpected = Object.keys(input).filter(key => key !== 'operation' && !allowed.includes(key));
  if (unexpected.length) {
    throw new CommandArgumentError(operation + ' 不支持 ' + unexpected.join('、') +
      '。可用字段：' + ['operation', ...allowed].join('、') + '。');
  }
  if ((operation === 'act' || operation === 'navigate' || tabId !== undefined) &&
      (typeof tabId !== 'string' || !tabId.trim())) {
    throw new CommandArgumentError(operation + ' 需要 tabId。请复制 open 结果的 browserPage.current.tabId 或 list 结果的 pages[].tabId。');
  }
  if (documentId !== undefined && (typeof documentId !== 'string' || !documentId.trim())) {
    throw new CommandArgumentError('documentId 请复制 browserPage.current.id 或 pages[].id。');
  }
  let destination;
  if (target !== undefined || operation === 'navigate') {
    destination = browserDestination(target);
    if (!destination) {
      throw new CommandArgumentError('page 必须是项目内的 HTML 路径，可带查询参数，例如 "herb.html?id=shigao"。');
    }
  }
  if (size !== undefined) {
    ensureObject(size, viewport.properties, 'viewport');
    const launch = normalizeBrowserContext({ viewport: size }, { 'index.html': true });
    if (launch.error) throw new CommandArgumentError(launch.error);
  }
  if (steps == null || (Array.isArray(steps) && !steps.length)) {
    if (operation === 'act') {
      throw new CommandArgumentError('act 至少需要一个 actions 步骤，例如 [{"action":"inspect"}]。只打开或切换页面请使用 open 或 navigate。');
    }
    const { actions: _emptyActions, ...navigation } = input;
    return { ...navigation, ...destination };
  }
  if (Array.isArray(steps)) {
    for (const [index, step] of steps.entries()) {
      if (!actionNames.includes(step?.action)) {
        throw new CommandArgumentError('第 ' + (index + 1) + ' 步只支持 ' + actionNames.join('、') + '。断言用 run_command 的 checks。');
      }
      ensureObject(step, actionFields, '第 ' + (index + 1) + ' 步');
    }
  }
  const error = previewActionError(steps);
  if (error) throw new CommandArgumentError('actions 无效。' + error.replace(/^tests/u, 'actions'));
  return { ...input, ...destination, actions: previewActions(steps) };
}
