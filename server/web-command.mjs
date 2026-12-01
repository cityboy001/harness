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
  'run_command 有三种用法：普通 shell 只传 command。后端检查传 verification:"backend" 和会在断言失败时非零退出的 command。页面正式验收传 verification:"browser" 和 checks，通常省略 command。工具已返回 exitCode；不要追加 echo $?, true 或成功命令来掩盖失败。',
  '离线 Linux 容器使用 /bin/sh，每次从项目根目录开始。可用 Git、Node.js、playwright-core 和 node:sqlite；不用猜 Python、rg、sqlite3。只查固定文本时，一次传入用户指定的全部文件：grep -nF -- "文本" 文件1 文件2 || [ "$?" -eq 1 ]。无匹配时可直接报告，无需读取全文或搜索变体。',
  '诊断浏览器用 node "$BROWSER_CTL" start，playwright-core 的 chromium.connectOverCDP(process.env.CDP) 接入现有标签页，项目内容在 #preview iframe。用户需要截图时，先保存到 "$SHOTS"，再按实际相对路径取回；已有验收结果足够时直接报告。',
  'Node 脚本用引用定界符的 heredoc，避免 shell 二次解析引号。平台数据都在 records(collection,id,value)。例如查 todos 数量：\nnode <<\'NODE\'\nconst {DatabaseSync} = require("node:sqlite");\nconst db = new DatabaseSync(process.env.DATABASE, {readOnly:true});\nconsole.log(db.prepare("SELECT count(*) AS total FROM records WHERE collection = ?").get("todos").total);\ndb.close();\nNODE\n$PROJECT_URL 已含页面名；API 请求用 fetch(new URL("/api/health", process.env.PROJECT_URL))，检查 HTTP 状态和 JSON。',
  '正式浏览器验收由服务端打开 page 指定的 HTML 文件，例如 index.html。无需 goto 或 wait_for；click 会等待控件可操作，assert_text 会等待文本。先断言初始状态，再执行交互，再断言结果。最小完整示例：' + JSON.stringify(browserExample),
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
    description: '普通 shell 用 command；后端测试用 verification:"backend" 和 command；正式浏览器验收用 verification:"browser" 和 checks，可省略 command。',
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
  ensureObject(args, properties, 'run_command');
  const { command, timeoutMs, verification, checks } = args;
  if (verification !== undefined && !properties.verification.enum.includes(verification)) {
    throw new CommandArgumentError('verification 只接受 "browser" 或 "backend"；普通 shell 命令省略该字段。');
  }
  if (command !== undefined && (typeof command !== 'string' || !command.trim() || Buffer.byteLength(command) > 16000)) {
    throw new CommandArgumentError('command 必须是非空 shell 字符串，最多 16000 个 UTF-8 字节。');
  }
  if (!command && verification !== 'browser') {
    throw new CommandArgumentError('请提供 command。若要正式验证页面，请传 verification:"browser" 和 checks。');
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000)) {
    throw new CommandArgumentError('timeoutMs 单位为毫秒，须为 100–60000 的整数。省略时 shell 默认 20000ms。');
  }
  if (timeoutMs !== undefined && !command) throw new CommandArgumentError('没有 shell 命令时请省略 timeoutMs。');
  if (verification !== 'browser') {
    if (checks !== undefined) throw new CommandArgumentError('checks 只用于 verification:"browser"。普通 shell 或后端测试只需 command。');
    return args;
  }
  ensureObject(checks, properties.checks.properties, 'checks');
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
  if (!steps.some(isBrowserAssertion)) throw new CommandArgumentError('至少需要一个 assert_text、assert_count 或 assert_layout 页面断言。');
  return { ...args, launch, steps };
}

export function isBrowserAssertion(step) {
  return step.action === 'assert_text' || step.action === 'assert_count' || step.action === 'assert_layout';
}

export function shellFailure(result) {
  if (result.timedOut || result.status === 'unavailable') return {
    ...result, errorCode: 'COMMAND_OUTCOME_UNKNOWN', retryHint: '检查命令可能已写入的文件或测试数据，核对后再决定是否重试。'
  };
  if (result.exitCode === 127) return {
    ...result, errorCode: 'COMMAND_NOT_FOUND', retryHint: '优先执行用户指定的回退步骤。若要查平台测试数据库，直接用 node:sqlite 打开 $DATABASE 查 records，无须再查目录或尝试其他 SQLite 命令。'
  };
  return result;
}
