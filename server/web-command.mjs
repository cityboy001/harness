import { PublicError } from './models.mjs';
const shellCompatibility = '命令由 Linux 容器的 /bin/sh 按 POSIX sh 语法执行。请避免 Bash 扩展，例如 <(...)、>(...)、[[ ... ]] 和数组。';

export const commandInstructions = [
  '用户明确说业务规则未决定时，先用 ask_user 问这个决定；用户已列出选项时沿用这些选项。页面或选择器不清楚时，用起始文件清单和相关源码定位。多个页面都符合描述时，只列符合的候选再询问。只读检查有足够证据后直接简答。',
  '每次 run_command 只选一种用途。普通 Shell 的 command 是交给 /bin/sh 的脚本，用于下载素材、处理临时文件或执行普通诊断，可加 timeoutMs。verification:"backend" 只用于检验当前项目的后端 API，平台先检查 QuickJS 中的 server.js，然后执行 regression.script 中的 Node.js 断言。regression 是已保存的后端回归脚本的输入，首次填 script，修改后才用空对象复用，绝不能和 command 同传。页面交互和复查使用浏览器操作工具。源码可用文件工具读取和修改。失败时保留实际退出码。',
  '修复后端问题时，用 {"verification":"backend","regression":{"script":"...Node.js 断言脚本..."}} 集中复现一次。用同一条测试记录验证入口、接口结果和后续状态；仅当接口与存储状态需要对照时，在同一个脚本中按测试 ID 查一次只读 SQLite。断言中同时报告预期值和实测值。拿到证据后直接修改。修改后传 {"verification":"backend","regression":{}} 复用原脚本。每次运行用唯一测试记录，避免残留数据影响结果。有页面交互时用浏览器操作工具复查。无需另外创建、重写或查看临时脚本。',
  '检查后端 API 请用 node 的 fetch 请求 $PROJECT_URL，别用 require() 加载项目 server.js，也别添加 module.exports。例：node -e \'(async()=>{const r=await fetch(new URL("/api/health",process.env.PROJECT_URL)); const data=await r.json(); require("node:assert/strict").equal(r.status,200); require("node:assert/strict").equal(data.ok,true)})().catch(e=>{console.error(e);process.exitCode=1})\'。请替换成项目实际 API 和预期响应。',
  shellCompatibility + '每次从项目根目录开始。先用一次 get_project_files 看清结构，再尽量 apply_patch 完成文本的增删改；单处才用 edit，整文件才用 write。glob、grep、read 只在还缺定位时使用，能一次读完的文件不要分段反复读。用 Shell 运行程序、转换文件或执行诊断。Node 命令可用带引号的 heredoc。可用 curl、Git、Node.js、playwright-core 和 node:sqlite。',
  '下载公开素材用 curl --fail --location --silent --show-error --max-time 20 --output images/candidate.jpg "图片网址"，失败后结束命令，避免后续成功命令掩盖失败。下载后用 read 查看候选图。',
  '新项目可能还没有源码。检查排序时按业务规则构造对照数据，失败时打印实际顺序。后端 db.insert、db.get 和 db.list 返回扁平记录，例如 {id:"…", title:"示例"}。db.update 合并字段并返回更新后的扁平记录。只有使用 node:sqlite 直接查询底层 records 表时，才解析 value 字段。',
  'Node 脚本用引用定界符的 heredoc，避免 shell 二次解析引号。平台数据都在 records(collection,id,value)。例如查 todos 数量：\nnode <<\'NODE\'\nconst {DatabaseSync} = require("node:sqlite");\nconst db = new DatabaseSync(process.env.DATABASE, {readOnly:true});\nconsole.log(db.prepare("SELECT count(*) AS total FROM records WHERE collection = ?").get("todos").total);\ndb.close();\nNODE\n$PROJECT_URL 已含页面名；API 请求用 fetch(new URL("/api/health", process.env.PROJECT_URL))，检查 HTTP 状态和 JSON。',
];

export const runCommandTool = {
  type: 'function',
  function: {
    name: 'run_command',
    description: '运行 shell 或后端检查。Shell 与文件工具操作同一个项目目录。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        command: { type: 'string', description: shellCompatibility + '当前目录是项目根目录，每次调用独立执行。多行脚本可用带引号的 heredoc。' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 60000, description: '仅限制 shell 命令，单位毫秒，默认 20000。' },
        verification: { type: 'string', enum: ['backend'] },
        regression: { type: 'object', additionalProperties: false, description: '仅用于后端检查。首次传 script，保存并运行；修改后传 {}，复用同一脚本。此时省略 command。',
          properties: { script: { type: 'string', description: '完整的 Node.js CommonJS 断言脚本。从 process.env.PROJECT_URL 请求隔离项目 API。断言失败需非零退出。' } } },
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
  throw new CommandArgumentError(field + ' 不支持字段 ' + unknown.map(key => JSON.stringify(key.slice(0, 60))).join('、') +
    '。可用字段：' + Object.keys(allowed).join('、') + '。');
}

export function validateCommand(args) {
  const properties = runCommandTool.function.parameters.properties;
  if (args?.verification === 'browser' || args?.checks !== undefined) {
    throw new CommandArgumentError('请用 mcp__playwright-mcp__browser_navigate 打开页面，用 browser_snapshot、browser_click 或 browser_take_screenshot 复查实际结果。');
  }
  ensureObject(args, properties, 'run_command');
  const { command, timeoutMs, verification, regression } = args;
  if (regression !== undefined) {
    if (verification !== 'backend' || command !== undefined) {
      throw new CommandArgumentError('regression 只用于 verification:"backend"，并且不能与 command 同传。下载和临时文件处理请选择普通 Shell，只提供 command。验证项目 API 时只提供 verification:"backend" 和 regression。');
    }
    ensureObject(regression, properties.regression.properties, 'regression');
    if (regression.script !== undefined && (typeof regression.script !== 'string' || !regression.script.trim())) {
      throw new CommandArgumentError('regression.script 须为非空 Node.js 脚本。复用上次脚本时传 regression:{}。');
    }
  }
  if (verification !== undefined && !properties.verification.enum.includes(verification)) {
    throw new CommandArgumentError('verification 只接受 "backend"；普通 shell 命令省略该字段。');
  }
  if (command !== undefined && (typeof command !== 'string' || !command.trim())) {
    throw new CommandArgumentError('command 必须是非空 shell 字符串。');
  }
  if (command?.includes('[历史命令正文已省略')) throw new CommandArgumentError('这是已完成命令的历史摘要。请按当前源码编写本次需要执行的命令。');
  if (!command && verification === undefined) {
    throw new CommandArgumentError('请提供 command；验证后端时使用 verification:"backend"。');
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000)) {
    throw new CommandArgumentError('timeoutMs 单位为毫秒，须为 100–60000 的整数。省略时 shell 默认 20000ms。');
  }
  if (timeoutMs !== undefined && !command && regression === undefined) throw new CommandArgumentError('没有 shell 命令或回归脚本时请省略 timeoutMs。');
  return args;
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
