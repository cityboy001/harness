import {
  browserTool, maxAcceptanceActions, normalizeBrowserContext, previewActionError, previewActions, relativeLayout
} from './generation-browser.mjs';
import { PublicError } from './models.mjs';

export const webSourcePath = /^(?:[a-z0-9_-]{1,32}\/){0,3}[a-z0-9_-]{1,45}\.(?:html|css|js|json)$/i;

const browserExample = {
  verification: 'browser', checks: { page: 'index.html', actions: [
    { action: 'assert_text', selector: '#status', value: '待保存', exact: true },
    { action: 'click', selector: '#save' },
    { action: 'assert_text', selector: '#status', value: '已保存', exact: true }
  ] }
};

export const commandInstructions = [
  '用户明确说业务规则未决定时，先用 ask_user 问这个决定；用户已列出选项时沿用这些选项。页面或选择器不清楚时，用起始文件清单和相关源码定位。多个页面都符合描述时，只列符合的候选再询问。只读检查有足够证据后直接简答。',
  'run_command 有三种用法：普通 shell 只传 command，用它完成源文件修改。后端检查传 verification:"backend"，平台先用真实 QuickJS 检查 server.js，再运行可选的 API 断言命令。断言失败应非零退出。验收命令不要修改项目文件，测试脚本可写到临时目录。页面正式验收传 verification:"browser" 和 checks，通常省略 command。工具已返回 exitCode；不要追加 echo $?, true 或成功命令来掩盖失败。',
  '检查后端 API 请用 node 的 fetch 请求 $PROJECT_URL，别用 require() 加载项目 server.js，也别添加 module.exports。例：node -e \'(async()=>{const r=await fetch(new URL("/api/health",process.env.PROJECT_URL)); const data=await r.json(); require("node:assert/strict").equal(r.status,200); require("node:assert/strict").equal(data.ok,true)})().catch(e=>{console.error(e);process.exitCode=1})\'。请替换成项目实际 API 和预期响应。',
  '离线 Linux 容器使用 /bin/sh，每次从项目根目录开始。可用 Git、Node.js、playwright-core 和 node:sqlite；不用猜 Python、rg、sqlite3。只查固定文本时，一次传入用户指定的全部文件：grep -nF -- "文本" 文件1 文件2 || [ "$?" -eq 1 ]。无匹配时可直接报告，无需读取全文或搜索变体。',
  '诊断浏览器用 node "$BROWSER_CTL" start，playwright-core 的 chromium.connectOverCDP(process.env.CDP) 接入现有标签页，项目内容在 #preview iframe。用户需要截图时，先保存到 "$SHOTS"，再按实际相对路径取回；已有验收结果足够时直接报告。',
  'Node 脚本用引用定界符的 heredoc，避免 shell 二次解析引号。平台数据都在 records(collection,id,value)。例如查 todos 数量：\nnode <<\'NODE\'\nconst {DatabaseSync} = require("node:sqlite");\nconst db = new DatabaseSync(process.env.DATABASE, {readOnly:true});\nconsole.log(db.prepare("SELECT count(*) AS total FROM records WHERE collection = ?").get("todos").total);\ndb.close();\nNODE\n$PROJECT_URL 已含页面名；API 请求用 fetch(new URL("/api/health", process.env.PROJECT_URL))，检查 HTTP 状态和 JSON。',
  '正式浏览器验收由服务端打开 page 指定的 HTML 文件，例如 index.html。无需 goto 或 wait_for；click 会等待控件可操作，assert_text 会等待文本。先断言初始状态，再执行交互，再断言结果。最小完整示例：' + JSON.stringify(browserExample),
  '样式改动优先检查规定的桌面/窄屏行为和布局关系。两元素间隔用 horizontalSpacing 或 verticalSpacing，不需要决定谁是左边或上边；两选择器在页面唯一时可省略 scope。Inset 仍要传 scope。日期页可能自动选中今天，动态标题先确认实际状态，再断言所需行为；只有需求给出明确文字或像素值时才写死。',
  '用 assert_value 验证 input、select 或 textarea 的实际值，例如 {"action":"assert_value","selector":"#date","value":"2026-11-15"}；可传空字符串验证空输入。金额文字按页面实际格式断言，包括正负号。每次正式验收从工作区测试数据库新建副本；上一次浏览器里新增的记录不会带入下一次。重试请保留本用例的准备动作和用户要求的断言。',
  '提交时使用成功验收的工具结果顶层 callId，通常只需最新一条浏览器证据。源码摘要、读写命令和失败调用的 ID 都不是交付证据。参数错时按返回的字段和示例修正；断言失败时检查返回的失败步骤和页面样本。命令超时或连接中断时，先核对实际写入再决定是否重试。'
];

const { page, viewport, actions } = browserTool.function.parameters.properties;
const actionProperties = { ...actions.items.properties };
actionProperties.precondition = { type: 'boolean', description: '可标记无验收项 ID 的 assert_text 或 assert_count 为初始状态检查。' };
actionProperties.comparison = { ...actionProperties.comparison, enum: ['min', 'max', 'equals'] };

export const runCommandTool = {
  type: 'function',
  function: {
    name: 'run_command',
    description: '普通 shell 用 command 修改或检查文件。后端测试用 verification:"backend"，可用 command 检查真实 API，验收时请勿改源码。浏览器验收用 verification:"browser" 和 checks。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        command: { type: 'string', description: 'Linux /bin/sh 命令。当前目录是项目根目录；每次调用独立执行。最多 16000 个 UTF-8 字节。' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 60000, description: '仅限制 shell 命令，单位毫秒，默认 20000。' },
        verification: { type: 'string', enum: ['browser', 'backend'] },
        checks: {
          type: 'object', additionalProperties: false, required: ['actions'],
          description: '只用于 browser。页面自动打开，动作必须用 action 字段，文本断言用 value 字段。',
          properties: {
            page, viewport,
            actions: { ...actions, maxItems: maxAcceptanceActions, items: { ...actions.items, properties: actionProperties, additionalProperties: false } }
          }
        }
      }
    }
  }
};

export class CommandArgumentError extends PublicError {
  constructor(message) {
    super(422, message);
    this.code = 'INVALID_COMMAND_ARGUMENTS';
  }
}

function ensureObject(value, allowed, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CommandArgumentError(field + ' 必须是对象。');
  const unknown = Object.keys(value).filter(key => !Object.hasOwn(allowed, key)).slice(0, 4);
  if (!unknown.length) return;
  const fixes = unknown.map(key => {
    const replacement = field.endsWith(' 步') && Object.hasOwn(actionAliases, key) ? actionAliases[key] : undefined;
    return JSON.stringify(key.slice(0, 60)) + (replacement ? ' 请改用 ' + replacement : '');
  });
  throw new CommandArgumentError(field + ' 不支持字段 ' + fixes.join('、') + '。可用字段：' + Object.keys(allowed).join('、') + '。');
}

const actionAliases = { type: 'action', text: 'value', count: 'minCount/maxCount', timeout: 'run_command 的 timeoutMs（仅限 shell）' };

export function validateCommand(args) {
  const properties = runCommandTool.function.parameters.properties;
  ensureObject(args, args?.verification === 'browser' ? { ...properties, page, viewport } : properties, 'run_command');
  const { command, timeoutMs, verification, checks: submittedChecks } = args;
  if (verification !== undefined && !properties.verification.enum.includes(verification)) {
    throw new CommandArgumentError('verification 只接受 "browser" 或 "backend"；普通 shell 命令省略该字段。');
  }
  if (command !== undefined && (typeof command !== 'string' || !command.trim() || Buffer.byteLength(command) > 16000)) {
    throw new CommandArgumentError('command 必须是非空 shell 字符串，最多 16000 个 UTF-8 字节。');
  }
  if (!command && verification === undefined) {
    throw new CommandArgumentError('请提供 command。若要正式验证页面，请传 verification:"browser" 和 checks。');
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000)) {
    throw new CommandArgumentError('timeoutMs 单位为毫秒，须为 100–60000 的整数。省略时 shell 默认 20000ms。');
  }
  if (timeoutMs !== undefined && !command) throw new CommandArgumentError('没有 shell 命令时请省略 timeoutMs。');
  if (verification !== 'browser') {
    if (submittedChecks !== undefined) throw new CommandArgumentError('checks 只用于 verification:"browser"。普通 shell 或后端测试只需 command。');
    return args;
  }
  ensureObject(submittedChecks, properties.checks.properties, 'checks');
  const checks = { ...submittedChecks };
  for (const field of ['page', 'viewport']) {
    if (args[field] === undefined) continue;
    if (field === 'viewport') ensureObject(args[field], viewport.properties, 'run_command.viewport');
    const nested = checks[field];
    const matches = field === 'page' ? nested === args[field] :
      nested?.width === args[field].width && nested?.height === args[field].height;
    if (nested !== undefined && !matches) throw new CommandArgumentError('run_command.' + field + ' 与 checks.' + field + ' 不一致。请保留一处。');
    checks[field] ??= args[field];
  }
  const targetPage = checks.page ?? 'index.html';
  if (typeof targetPage !== 'string' || !targetPage.endsWith('.html') || !webSourcePath.test(targetPage)) {
    throw new CommandArgumentError('checks.page 填项目内的 HTML 文件名，例如 "index.html"；首页可省略。');
  }
  if (checks.viewport !== undefined) ensureObject(checks.viewport, viewport.properties, 'checks.viewport');
  const launch = normalizeBrowserContext(checks, { [targetPage]: true });
  if (launch.error) throw new CommandArgumentError(launch.error);
  if (Array.isArray(checks.actions) && checks.actions.length <= maxAcceptanceActions) {
    for (const [index, step] of checks.actions.entries()) {
      ensureObject(step, actionProperties, '第 ' + (index + 1) + ' 步');
      if (step.action === 'goto' || step.action === 'wait_for' || step.action === 'wait_for_text') {
        throw new CommandArgumentError('第 ' + (index + 1) + ' 步不支持 ' + step.action +
          '。用 checks.page 打开页面，用 assert_text 的 value 等待可见文字。');
      }
    }
  }
  const problem = previewActionError(checks.actions, maxAcceptanceActions);
  if (problem) throw new CommandArgumentError('浏览器断言参数无效。' + problem);
  const steps = previewActions(checks.actions, maxAcceptanceActions);
  if (steps.some(relativeLayout)) throw new CommandArgumentError('assert_layout 请使用 min、max 或 equals 与明确阈值比较。');
  if (!steps.some(isBrowserAssertion)) throw new CommandArgumentError('至少需要一个 assert_text、assert_value、assert_count 或 assert_layout 页面断言。');
  return { command, timeoutMs, verification, launch, steps };
}

export function isBrowserAssertion(step) {
  return ['assert_text', 'assert_value', 'assert_count', 'assert_layout'].includes(step.action);
}

export function shellFailure(result) {
  if (result.timedOut || result.status === 'unavailable') return {
    ...result, errorCode: 'COMMAND_OUTCOME_UNKNOWN', retryHint: '检查命令可能已写入的文件或测试数据，核对后再决定是否重试。'
  };
  if (result.exitCode === 127) return {
    ...result, errorCode: 'COMMAND_NOT_FOUND', retryHint: '优先执行用户指定的回退步骤。若要查平台测试数据库，直接用 node:sqlite 打开 $DATABASE 查 records，无须再查目录或尝试其他 SQLite 命令。'
  };
  if (result.status === 'failed' && /syntax error: redirection unexpected/i.test(result.error ?? result.output ?? '')) {
    return { ...result, errorCode: 'SHELL_REDIRECTION_SYNTAX',
      retryHint: '先检查命令中前面的文件写入是否已生效。多行 JavaScript 或包含 HTML 引号的脚本用 node <<\'NODE\' heredoc，避免把它们嵌入 node -e 的 shell 单引号。' };
  }
  return result;
}
