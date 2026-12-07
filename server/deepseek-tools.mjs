import { parseWebToolJson } from './tool-json.mjs';

const unsupportedBounds = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'];
const sourceChangesDescription = '用数组提交整文件修改。每项的 path 是项目内路径，content 是完整内容，删除时 content 填 null。';
const strictToolInstruction = '\n严格工具调用使用标准 JSON。Schema 中允许为 null 的可选参数在未使用时填 null。';

function strictObject(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

function dictionaryValues(schema) {
  return schema.type === 'object' && typeof schema.additionalProperties === 'object' && schema.additionalProperties;
}

function strictSchema(schema) {
  const definition = { ...schema };
  for (const key of unsupportedBounds) delete definition[key];
  const values = dictionaryValues(schema);
  if (values) {
    // DeepSeek strict objects cannot have user-defined property names.
    return {
      type: 'array', description: sourceChangesDescription,
      items: strictObject({ path: { type: 'string' }, content: strictSchema(values) }),
    };
  }
  if (schema.type === 'object') {
    const required = new Set(schema.required);
    const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, field]) => {
      const child = strictSchema(field);
      return [key, required.has(key) ? child : { anyOf: [child, { type: 'null' }] }];
    }));
    return { ...definition, ...strictObject(properties) };
  }
  if (schema.items) definition.items = strictSchema(schema.items);
  if (schema.anyOf) definition.anyOf = schema.anyOf.map(strictSchema);
  return definition;
}

function commandRequestSchema({ properties }) {
  const mode = (verification, fields, required, description) => strictSchema({
    type: 'object', description, required: ['verification', ...required],
    properties: { verification: { type: 'string', enum: [verification] }, ...fields },
  });
  const { command, timeoutMs, regression, checks, deliverSummary } = properties;
  return strictObject({ request: { anyOf: [
    mode('shell', { command, timeoutMs }, ['command'], '下载素材、处理临时文件等普通 Shell 操作。'),
    mode('backend', { regression }, ['regression'], '检查项目后端 API。首次提供回归脚本，修改后复用。'),
    mode('browser', { checks, deliverSummary }, ['checks'], '用独立浏览器执行正式页面验收。'),
  ] } });
}

function workspaceRequestSchema({ properties }) {
  const { paths, search, reads, refresh, changes, edits, transfers, downloads, read, view } = properties;
  const mode = (operation, fields, required = []) => strictSchema({ type: 'object', required: ['operation', ...required],
    properties: { operation: { type: 'string', enum: [operation] }, ...fields } });
  return strictObject({ request: { anyOf: [
    mode('read', { paths, search, reads, refresh }),
    mode('write', { changes, edits, transfers, downloads, read, view }),
    mode('view', { paths }, ['paths']),
  ] } });
}

export function deepSeekStrictTools(tools) {
  return tools.map(tool => {
    const { name, parameters } = tool.function;
    const schema = ['browser_operate', 'complete_plan_step'].includes(name)
      ? strictObject({ request: { anyOf: parameters.anyOf.map(strictSchema) } })
      : name === 'run_command' ? commandRequestSchema(parameters)
      : name === 'workspace_files' ? workspaceRequestSchema(parameters) : strictSchema(parameters);
    return { ...tool, function: { ...tool.function, strict: true, parameters: schema } };
  });
}

export function deepSeekStrictMessages(messages, tools) {
  const note = strictToolInstruction + (tools.some(tool => tool.function.name === 'workspace_files')
    ? '\nworkspace_files 的参数整体放进 request。before、after 和 content 用双引号围住的标准 JSON 字符串，源码换行写 \\n。下载候选并在同一次调用看图：{"request":{"operation":"write","downloads":[{"url":"https://example.com/bg.webp","path":"images/candidate.webp"}],"view":["images/candidate.webp"],"changes":null,"edits":null,"transfers":null,"read":null}}。选定后用 transfers 移动、edits 更新引用、changes 删除其他候选。changes 是 [{"path":"images/rejected.webp","content":null}] 一类数组。write.read 可查询更新后的文件；未使用的可选字段填 null。不要把同一路径同时填成删除目标和传送目标。'
    : '') + (tools.some(tool => tool.function.name === 'run_command')
    ? '\n严格模式下，run_command 的参数整体放进 request。普通 Shell 示例 {"request":{"verification":"shell","command":"pwd","timeoutMs":null}}。后端首次用 {"request":{"verification":"backend","regression":{"script":"Node.js 断言脚本"}}}，仅在已有回归脚本时用 script:null 复用。浏览器验收使用 request.verification=browser、request.checks 和可选的 request.deliverSummary。'
    : '');
  const browserNote = tools.some(tool => tool.function.name === 'browser_operate')
    ? '\\n严格模式下 browser_operate 参数放进 request，例如 {"request":{"operation":"list"}}。'
    : '';
  const planNote = tools.some(tool => tool.function.name === 'complete_plan_step')
    ? '\n严格模式下 complete_plan_step 参数放进 request。批量只传 request.steps。'
    : '';
  const [first, ...rest] = messages;
  if (first?.role !== 'system' || typeof first.content !== 'string') {
    return [{ role: 'system', content: (note + browserNote + planNote).trim() }, ...messages];
  }
  return [{ ...first, content: first.content + note + browserNote + planNote }, ...rest];
}

function decodeArguments(schema, value) {
  if (!schema || value == null) return value;
  if (Array.isArray(value)) {
    if (dictionaryValues(schema)) {
      const entries = new Map();
      for (const entry of value) {
        if (typeof entry?.path !== 'string' || !Object.hasOwn(entry, 'content') || entries.has(entry.path)) return value;
        entries.set(entry.path, entry.content);
      }
      return Object.fromEntries(entries);
    }
    return schema.items ? value.map(item => decodeArguments(schema.items, item)) : value;
  }
  if (schema.anyOf && typeof value === 'object') {
    const keys = Object.keys(value);
    const branch = schema.anyOf.find(option => option.properties &&
      (option.required ?? []).every(key => Object.hasOwn(value, key) && value[key] !== null) &&
      keys.every(key => Object.hasOwn(option.properties, key) &&
        (value[key] === null || !option.properties[key].enum || option.properties[key].enum.includes(value[key]))));
    if (branch) return decodeArguments(branch, value);
  }
  if (schema.type !== 'object' || typeof value !== 'object' || dictionaryValues(schema)) return value;
  const required = new Set(schema.required);
  const properties = schema.properties ?? {};
  return Object.fromEntries(Object.entries(value).flatMap(([key, field]) => {
    if (!Object.hasOwn(properties, key)) return [[key, field]];
    return field === null && !required.has(key) ? [] : [[key, decodeArguments(properties[key], field)]];
  }));
}

export function decodeDeepSeekWorkspaceRequest(input, schema) {
  if (!input?.request || typeof input.request !== 'object' || Array.isArray(input.request) ||
      Object.keys(input).length !== 1) return input;
  return decodeArguments(schema, input.request);
}

export function decodeDeepSeekStrictCalls(calls, tools) {
  const schemas = new Map(tools.map(tool => [tool.function.name, tool.function.parameters]));
  return calls.map(call => {
    const schema = schemas.get(call.function?.name);
    if (!schema || call.argumentOverflow) return call;
    let input, argumentRepair;
    try {
      ({ input, argumentRepair } = parseWebToolJson(call.function.arguments, call.function.name));
    } catch {
      return call;
    }
    if (call.function.name === 'workspace_files' && input && Object.hasOwn(input, 'request')) {
      input = decodeDeepSeekWorkspaceRequest(input, schema);
    } else if (['run_command', 'browser_operate', 'complete_plan_step'].includes(call.function.name) && input && Object.hasOwn(input, 'request') &&
        Object.keys(input).length === 1 && input.request && typeof input.request === 'object' && !Array.isArray(input.request)) {
      input = { ...input.request };
      if (call.function.name === 'run_command' && input.verification === 'shell') delete input.verification;
    }
    return { ...call, providerArguments: call.function.arguments,
      ...(argumentRepair && { argumentRepair, originalArguments: call.function.arguments }),
      function: { ...call.function, arguments: JSON.stringify(decodeArguments(schema, input)) } };
  });
}
