import {
  alignmentMetrics, browserActionSchema, browserTool, insetMetrics, maxAcceptanceActions, normalizeBrowserContext, previewActionError, previewActions, relativeLayout
} from './generation-browser.mjs';
import { PublicError } from './models.mjs';
import { webSourcePath } from './workspace-source.mjs';

const browserExample = {
  verification: 'browser', checks: { page: 'index.html', actions: [
    { action: 'assert_text', selector: '#status', value: '待保存', exact: true },
    { action: 'click', selector: '#save' },
    { action: 'assert_text', selector: '#status', value: '已保存', exact: true }
  ] }
};
const hiddenFormExample = {
  checks: { page: 'index.html', viewport: { width: 390, height: 844 }, actions: [
    { action: 'click', selector: '#new-item' },
    { action: 'fill', selector: '#title', value: '示例标题' },
    { action: 'assert_value', selector: '#title', value: '示例标题' }
  ] }
};
const layoutExample = {
  checks: { page: 'index.html', viewport: { width: 390, height: 844 }, actions: [
    { action: 'assert_layout', selector: '.nav', scope: '.sidebar', metric: 'bottomInset', comparison: 'min', limit: 0 },
    { action: 'assert_layout', selector: '.search', reference: '.sidebar', metric: 'verticalSpacing', comparison: 'min', limit: 0 }
  ] }
};

const shellCompatibility = '命令由 Linux 容器的 /bin/sh 按 POSIX sh 语法执行。请避免 Bash 扩展，例如 <(...)、>(...)、[[ ... ]] 和数组。';

export const commandInstructions = [
  '用户明确说业务规则未决定时，先用 ask_user 问这个决定；用户已列出选项时沿用这些选项。页面或选择器不清楚时，用起始文件清单和相关源码定位。多个页面都符合描述时，只列符合的候选再询问。只读检查有足够证据后直接简答。',
  '每次 run_command 只选一种用途。普通 Shell 的 command 是交给 /bin/sh 的脚本，用于下载素材、处理临时文件或执行普通诊断，可加 timeoutMs。verification:"backend" 只用于检验当前项目的后端 API，平台先打包并在 QuickJS 中检查当前后端，然后执行 regression.script 中的 Node.js 断言。regression 是已保存的后端回归脚本的输入，首次填 script，修改后才用空对象复用，绝不能和 command 同传。verification:"browser" 用 checks 做正式页面验收，需要逐步观察或操作页面时用 browser_operate。文件读取使用 workspace_files read，搜索可用 rg，列目录可用 ls，文件查看类 Shell 命令会被拒绝。失败时保留实际退出码。',
  '修复后端问题时，用 {"verification":"backend","regression":{"script":"...Node.js 断言脚本..."}} 集中复现一次。用同一条测试记录验证入口、接口结果和后续状态；仅当接口与存储状态需要对照时，在同一个脚本中按测试 ID 查一次只读 SQLite。断言中同时报告预期值和实测值。拿到证据后直接修改。修改后传 {"verification":"backend","regression":{}} 复用原脚本。每次运行用唯一测试记录，避免残留数据影响结果。有页面交互时再用浏览器验收。无需另外创建、重写或查看临时脚本。',
  '检查后端 API 用 node 的 fetch 从 $PROJECT_URL 解析项目地址。Shell 调用 curl 时先从 $PROJECT_URL 取 origin，再拼 /api/ 路径。可用 head 或 tail 截取管道输出。别用 require() 加载项目 server.js，也别添加 module.exports。例：node -e \'(async()=>{const r=await fetch(new URL("/api/health",process.env.PROJECT_URL)); const data=await r.json(); require("node:assert/strict").equal(r.status,200); require("node:assert/strict").equal(data.ok,true)})().catch(e=>{console.error(e);process.exitCode=1})\'。请替换成项目实际 API 和预期响应。',
  shellCompatibility + '每次从项目根目录开始。读取项目文件调用 workspace_files read，搜索可用 rg，列目录可用 ls，修改、移动或删除可用 workspace_files write；用 Shell 运行程序、转换文件或执行诊断。Node 命令可用带引号的 heredoc。可用 curl、Git、Node.js、playwright-core 和 node:sqlite。',
  '公开素材优先用 workspace_files write.downloads 和 view。需要 Shell 下载时用 curl --fail --location --silent --show-error --max-time 20 --output images/candidate.jpg "图片网址"，失败后结束命令，避免后续成功命令掩盖失败。下载后立即用 workspace_files view 看候选。',
  '新项目可能还没有源码。检查排序时按业务规则构造对照数据，失败时打印实际顺序。后端 db.insert、db.get 和 db.list 返回扁平记录，例如 {id:"…", title:"示例"}。db.update 合并字段并返回更新后的扁平记录。只有使用 node:sqlite 直接查询底层 records 表时，才解析 value 字段。',
  'Node 脚本用引用定界符的 heredoc，避免 shell 二次解析引号。平台数据都在 records(collection,id,value)。例如查 todos 数量：\nnode <<\'NODE\'\nconst {DatabaseSync} = require("node:sqlite");\nconst db = new DatabaseSync(process.env.DATABASE, {readOnly:true});\nconsole.log(db.prepare("SELECT count(*) AS total FROM records WHERE collection = ?").get("todos").total);\ndb.close();\nNODE\n$PROJECT_URL 已含页面名；API 请求用 fetch(new URL("/api/health", process.env.PROJECT_URL))，检查 HTTP 状态和 JSON。',
  'run_command 浏览器验收每次用独立浏览器和新的测试数据库副本，从 checks.page 指定的 HTML 文件开始。每次至少有一个 assert_text、assert_value、assert_count 或 assert_layout。把准备数据、打开抽屉、填写等前置操作写进同一组 checks.actions。checks 只接受 page、viewport、actions。只有 checks 时可省略 verification。deliverSummary 与 checks 并列，写在 run_command 顶层。actions 里用 click 跟随页面链接、用 assert_text 等待文本。元素是否可见用 assert_count，minCount 至少为 1。支持 inspect、click、fill、select、press、scroll、scroll_until、wait_for、assert_text、assert_value、assert_count、assert_layout、screenshot。最小完整示例：' + JSON.stringify(browserExample),
  'click、fill、select 只能作用在当前视口里已经可见的控件上。编辑器、抽屉或对话框默认隐藏时，先 click 打开它的按钮，再 fill 里面的输入框。不要对 display:none 容器里的 input 直接填写，否则会在 2200 毫秒后超时。隐藏表单示例：' + JSON.stringify(hiddenFormExample),
  '移动端布局示例：' + JSON.stringify(layoutExample),
  '测量对齐用 {"action":"assert_layout","selector":".trash-link","reference":".nav","metric":"topAlignment","comparison":"equals","limit":0,"tolerance":2}。对齐指标可以省略 comparison 和 limit，分别默认为 equals 和 0。间距、Inset 和宽度差需要写出 min/max/equals 以及实际要求的阈值。截图在工具结果中直接返回，只有明确需要重新取回时才用已有 artifactId。',
  'Inset 用在目标元素位于容器内部的场景。四种 Inset 都用 selector 指目标、scope 指容器，省略 reference。例如检查 .nav 没有超出 .sidebar 的底边，用 bottomInset 与 min:0（comparison:"min",limit:0）。两个独立元素之间的间距用 verticalSpacing 或 horizontalSpacing，以 reference 指定另一个元素。若 .search 位于 .sidebar 外，应用 verticalSpacing。',
  '样式改动按用户要求在相关视口验收。先用 inspect 确认可见性及父子关系。仅在用户要求贴边时检查边距接近零。日期页可能自动选中今天，先看实际状态，再断言所需行为。',
  '用 assert_value 验证 input、select 或 textarea 的实际值，可以传空字符串。页面文字含图标、动态前缀时，只有需要完全相等才用 exact:true。正式验收的工作区数据库副本可能已有后端测试记录。需要新记录时在同一用例创建独特记录，再按其文字限定选择器。复测应保留本用例的准备动作和用户要求的断言。',
  '提交 deliver_changes 时，evidenceCallIds 只复制当前源码通过的正式浏览器验收结果里的 ID。多页面分别验收时，引用覆盖各页面的结果。源码摘要、workspace_files、普通 shell、后端检查和失败调用的 callId 都不是交付证据，追加后整次交付失败。参数错时按返回的字段和示例修正；断言失败时检查返回的失败步骤和页面样本。命令超时或连接中断时，先核对实际写入再决定是否重试。'
];

const { page, viewport, actions } = browserTool.function.parameters.properties;
const actionProperties = { ...actions.items.properties };
actionProperties.minCount = { ...actionProperties.minCount, minimum: 0 };
actionProperties.precondition = { type: 'boolean', description: '可标记无验收项 ID 的 assert_text 或 assert_count 为初始状态检查。' };
actionProperties.comparison = { ...actionProperties.comparison, enum: ['min', 'max', 'equals'],
  description: 'min、max 或 equals。对齐指标可省略，默认 equals，limit 默认为 0。间距和 Inset 需要显式指定。' };
actionProperties.scope = { ...actionProperties.scope, description: 'Inset 必填，填包含 selector 的容器。比较两个独立元素时可省略。' };
actionProperties.reference = { ...actionProperties.reference, description: 'Spacing、Gap、Alignment 或 widthDifference 的参照元素。Inset 应填 scope。' };

export const runCommandTool = {
  type: 'function',
  function: {
    name: 'run_command',
    description: '运行程序、后端测试或独立浏览器验收。读取项目文件使用 workspace_files read，搜索可用 rg，列目录可用 ls，Shell 文件查看命令会被拒绝。checks 至少需要一个 assert_text、assert_value、assert_count 或 assert_layout，每次新开页面。逐步浏览、点击、查看 DOM 或截图用 browser_operate。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        command: { type: 'string', description: shellCompatibility + '当前目录是项目根目录，每次调用独立执行。多行脚本可用带引号的 heredoc。' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 60000, description: '仅限制 shell 命令，单位毫秒，默认 20000。' },
        verification: { type: 'string', enum: ['browser', 'backend'] },
        regression: { type: 'object', additionalProperties: false, description: '仅用于后端检查。首次传 script，保存并运行；修改后传 {}，复用同一脚本。此时省略 command。',
          properties: { script: { type: 'string', description: '完整的 Node.js CommonJS 断言脚本。从 process.env.PROJECT_URL 请求隔离项目 API。断言失败需非零退出。' } } },
        page: { ...page, description: '浏览器调用使用，推荐写在 checks.page。' },
        viewport: { ...viewport, description: '浏览器调用使用，推荐写在 checks.viewport。' },
        deliverSummary: { type: 'string', description: '当前修改已完成时可与正式浏览器断言一起提交。断言通过后用这段摘要交付，失败时保留草稿。' },
        checks: {
          type: 'object', additionalProperties: false, required: ['actions'],
          description: '独立浏览器验收步骤。每次从新的页面和测试数据库副本开始。actions 必须至少有一个 assert_text、assert_value、assert_count 或 assert_layout。deliverSummary 写在 run_command 顶层。',
          properties: {
            page: { ...page, description: '项目内的 HTML 文件，默认 index.html。' },
            viewport: { ...viewport, description: '验收视口，默认 1050 × 730。' },
            actions: { ...actions, maxItems: maxAcceptanceActions, items: browserActionSchema(actionProperties, true) }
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

export function ensureObject(value, allowed, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CommandArgumentError(field + ' 必须是对象。');
  const unknown = Object.keys(value).filter(key => !Object.hasOwn(allowed, key)).slice(0, 4);
  if (!unknown.length) return;
  const fixes = unknown.map(key => {
    const replacement = field.endsWith(' 步') && Object.hasOwn(actionAliases, key) ? actionAliases[key] : undefined;
    return JSON.stringify(key.slice(0, 60)) + (replacement ? ' 请改用 ' + replacement : '');
  });
  throw new CommandArgumentError(field + ' 不支持字段 ' + fixes.join('、') + '。可用字段：' + Object.keys(allowed).join('、') + '。');
}

function rejectShellFileReads(script) {
  // Match command positions, including paths, wrappers and nested shells. This is
  // a tool-routing guard, not an isolation boundary for arbitrary programs.
  const fileCommand = /(?:^|[\n;&|()\x60]|\$\(|\b(?:sudo|env|command|exec|busybox)\s+|\b(?:bash|sh)\s+-c\s+["'])\s*(?:["']?(?:\/[\w.-]+)*\/)?["']?(?:cat(?!\s*(?:>{1,2}\s*[^\s;&|<>]+\s*)?<<)|tac|sed|awk|gawk|mawk|grep|egrep|fgrep|head|tail|less|more|find|tree|od|hexdump|xxd|strings)["']?(?=\s|$)/m;
  const fileApi = /\b(?:readFileSync|readFile|createReadStream|readTextFile|read_text|read_bytes)\s*\(|\b(?:open|io\.open)\s*\([^\n)]*\)\s*\.\s*(?:read|readline|readlines)\s*\(/;
  const pythonRead = /\bopen\s*\(\s*(['"])[^'"]+\1\s*(?:\)|,\s*['"]r[bt]?['"]\s*\))/;
  const inputFile = /(?:^|\s)<\s*(?!<)(?:["']|[./$]|[\w-]+\.[\w.-]+(?:\s|$))/m;
  const stdinLimiter = /(\|[ \t]*)(?:\/(?:[\w.-]+\/)*?)?(?:head|tail)(?:[ \t]+(?:-[0-9]+|-[cn][ \t]*[+-]?\d+|--(?:bytes|lines)(?:=|[ \t]+)[+-]?\d+|--))*(?:[ \t]+-)?[ \t]*(?=$|[\r\n;|&)]|>{1,2}[ \t]*[^\s<>;&|]+[ \t]*(?:$|[\r\n;|&)]))/gm;
  const directFileCommands = script.replace(stdinLimiter, '$1');
  if (fileCommand.test(directFileCommands) || fileApi.test(script) || pythonRead.test(script) || inputFile.test(script)) {
    throw new CommandArgumentError('此 Shell 文件查看方式已禁用，搜索可用 rg，列目录可用 ls。请使用 workspace_files：列出文件 {"operation":"read"}；读取全文 {"operation":"read","paths":["server.js"]}；搜索 {"operation":"read","search":{"terms":["handleTransactions"],"paths":["server.js"],"contextLines":2}}。已提供的源码直接使用，修改用 write。');
  }
}

const actionAliases = { type: 'action', text: 'value', count: 'minCount/maxCount', timeout: 'run_command 的 timeoutMs（仅限 shell）' };

export function validateCommand(args) {
  const properties = runCommandTool.function.parameters.properties;
  const impliedBrowser = args?.verification === undefined && args?.checks !== undefined &&
    (args?.command === undefined || args?.deliverSummary !== undefined);
  const verification = impliedBrowser ? 'browser' : args?.verification;
  ensureObject(args, properties, 'run_command');
  let { command, timeoutMs, checks: submittedChecks, deliverSummary, regression } = args;
  // 模型常把交付摘要写进 checks。它只属于 run_command 顶层，取出后再校验 checks。
  if (submittedChecks && typeof submittedChecks === 'object' && !Array.isArray(submittedChecks) &&
      Object.hasOwn(submittedChecks, 'deliverSummary')) {
    if (deliverSummary === undefined) deliverSummary = submittedChecks.deliverSummary;
    submittedChecks = { ...submittedChecks };
    delete submittedChecks.deliverSummary;
  }
  if (regression !== undefined) {
    if (verification !== 'backend' || command !== undefined) {
      throw new CommandArgumentError('regression 只用于 verification:"backend"，并且不能与 command 同传。下载和临时文件处理请选择普通 Shell，只提供 command。验证项目 API 时只提供 verification:"backend" 和 regression。');
    }
    ensureObject(regression, properties.regression.properties, 'regression');
    if (regression.script !== undefined && (typeof regression.script !== 'string' || !regression.script.trim())) {
      throw new CommandArgumentError('regression.script 须为非空 Node.js 脚本。复用上次脚本时传 regression:{}。');
    }
  }
  if (deliverSummary !== undefined && (verification !== 'browser' || typeof deliverSummary !== 'string' || !deliverSummary.trim())) {
    throw new CommandArgumentError('deliverSummary 需要正式浏览器验收和非空交付摘要。');
  }
  if (verification !== undefined && !properties.verification.enum.includes(verification)) {
    throw new CommandArgumentError('verification 只接受 "browser" 或 "backend"；普通 shell 命令省略该字段。');
  }
  if (command !== undefined && (typeof command !== 'string' || !command.trim())) {
    throw new CommandArgumentError('command 必须是非空 shell 字符串。');
  }
  if (command?.includes('[历史命令正文已省略')) throw new CommandArgumentError('这是已完成命令的历史摘要。请按当前源码编写本次需要执行的命令。');
  if (command) rejectShellFileReads(command);
  if (regression?.script) rejectShellFileReads(regression.script);
  if (!command && verification === undefined) {
    throw new CommandArgumentError('请提供 command。若要正式验证页面，请传 verification:"browser" 和 checks。');
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000)) {
    throw new CommandArgumentError('timeoutMs 单位为毫秒，须为 100–60000 的整数。省略时 shell 默认 20000ms。');
  }
  if (timeoutMs !== undefined && !command && regression === undefined) throw new CommandArgumentError('没有 shell 命令或回归脚本时请省略 timeoutMs。');
  if (verification !== 'browser') {
    const browserFields = ['checks', 'page', 'viewport'].filter(key => args[key] !== undefined);
    if (browserFields.length) throw new CommandArgumentError(browserFields.join('、') + ' 只用于 verification:"browser"。普通 shell 或后端测试使用 command。');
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
    const normalized = [];
    for (const [index, original] of checks.actions.entries()) {
      // 页面由 checks.page 打开，打开类步骤不是验收动作。
      if (original?.action === 'open' || original?.action === 'navigate') continue;
      ensureObject(original, actionProperties, '第 ' + (index + 1) + ' 步');
      const step = original.action === 'assert_visible'
        ? typeof original.value === 'string' && original.value.trim()
          ? { ...original, action: 'assert_text' }
          : { ...original, action: 'assert_count', minCount: original.minCount ?? 1 }
        : original;
      if (step.action === 'goto' || step.action === 'wait_for_text') {
        throw new CommandArgumentError('第 ' + (index + 1) + ' 步不支持 ' + step.action +
          '。用 checks.page 打开页面，用 assert_text 的 value 等待可见文字。');
      }
      if (step.action === 'assert_layout') {
        if (step.comparison === undefined && !alignmentMetrics.has(step.metric)) {
          throw new CommandArgumentError('第 ' + (index + 1) + ' 步的 ' + step.metric +
            ' 需要指定 comparison 和 limit。例如 ' +
            JSON.stringify({ action: 'assert_layout', selector: '.nav', scope: '.sidebar',
              metric: 'bottomInset', comparison: 'min', limit: 0 }) + '。');
        }
        const layout = { ...step, comparison: step.comparison === undefined ? 'equals' : step.comparison };
        if (insetMetrics.includes(layout.metric) && layout.scope === undefined && typeof layout.reference === 'string') {
          layout.scope = layout.reference;
          delete layout.reference;
        }
        normalized.push(layout);
      } else if (step.action === 'inspect' && step.precondition === true && step.acceptanceId === undefined) {
        const { precondition, ...diagnostic } = step;
        normalized.push(diagnostic);
      } else {
        normalized.push(step);
      }
    }
    checks.actions = normalized;
  }
  const problem = previewActionError(checks.actions, maxAcceptanceActions);
  if (problem) throw new CommandArgumentError('浏览器断言参数无效。' + problem);
  const steps = previewActions(checks.actions, maxAcceptanceActions);
  if (steps.some(relativeLayout)) throw new CommandArgumentError('assert_layout 请使用 min、max 或 equals 与明确阈值比较。');
  if (!steps.some(isBrowserAssertion)) {
    const prefix = deliverSummary === undefined ? '' : '交付需要通过正式浏览器验收。';
    throw new CommandArgumentError(prefix + '正式浏览器验收用 checks.page 指定页面，checks.actions 至少需要一个 assert_text、assert_value、assert_count 或 assert_layout。仅打开、点击或观察页面请用 browser_operate，例如 {"operation":"open","actions":[{"action":"inspect"}]}。');
  }
  return { command, timeoutMs, verification, launch, steps, deliverSummary };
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
  const shellSyntaxError = /^(?:\/bin\/sh|sh|\/[^:\r\n]+\/command\.sh): (?:line )?\d+: Syntax error:/im;
  if (result.status === 'failed' && result.exitCode === 2 &&
      [result.error, result.output].some(text => shellSyntaxError.test(text ?? ''))) {
    return { ...result, errorCode: 'SHELL_SYNTAX',
      retryHint: shellCompatibility + '如有前置写入，先核对是否已生效。将失败的语法改写成 POSIX sh 后再运行。比较输出可用临时文件，或通过带引号的 heredoc 运行 Node.js 断言。' };
  }
  return result;
}
