import { parseToolJson } from './tool-json.mjs';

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
  const { paths, search, reads, refresh, changes, edits, transfers, downloads } = properties;
  const mode = (operation, fields, required = []) => strictSchema({ type: 'object', required: ['operation', ...required],
    properties: { operation: { type: 'string', enum: [operation] }, ...fields } });
  return strictObject({ request: { anyOf: [
    mode('read', { paths, search, reads, refresh }),
    mode('write', { changes, edits, transfers, downloads }),
    mode('view', { paths }, ['paths']),
  ] } });
}

export function deepSeekStrictTools(tools) {
  return tools.map(tool => {
    const { name, parameters } = tool.function;
    const schema = name === 'browser_operate'
      ? strictObject({ request: { anyOf: parameters.anyOf.map(strictSchema) } })
      : name === 'run_command' ? commandRequestSchema(parameters)
      : name === 'workspace_files' ? workspaceRequestSchema(parameters) : strictSchema(parameters);
    return { ...tool, function: { ...tool.function, strict: true, parameters: schema } };
  });
}

export function deepSeekStrictMessages(messages, tools) {
  const note = strictToolInstruction + (tools.some(tool => tool.function.name === 'workspace_files')
    ? '\nworkspace_files 的参数整体放进 request。查图用 {"request":{"operation":"view","paths":["images/bg.jpg"]}}。write 用 downloads 提交 url 和 path，直接下载到项目。changes 是 [{"path":"app.css","content":"body { margin: 0; }"}] 一类数组；删除文件时 content 填 null。复制或移动用 transfers，未使用的写入字段填 null。'
    : '') + (tools.some(tool => tool.function.name === 'run_command')
    ? '\n严格模式下，run_command 的参数整体放进 request。普通 Shell 示例 {"request":{"verification":"shell","command":"pwd","timeoutMs":null}}。后端首次用 {"request":{"verification":"backend","regression":{"script":"Node.js 断言脚本"}}}，仅在已有回归脚本时用 script:null 复用。浏览器验收使用 request.verification=browser、request.checks 和可选的 request.deliverSummary。'
    : '');
  const browserNote = tools.some(tool => tool.function.name === 'browser_operate')
    ? '\\n严格模式下 browser_operate 参数放进 request，例如 {"request":{"operation":"list"}}。'
    : '';
  const [first, ...rest] = messages;
  if (first?.role !== 'system' || typeof first.content !== 'string') {
    return [{ role: 'system', content: (note + browserNote).trim() }, ...messages];
  }
  return [{ ...first, content: first.content + note + browserNote }, ...rest];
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
    const branch = schema.anyOf.find(option => Object.entries(option.properties ?? {}).some(
      ([key, field]) => field.enum?.length === 1 && field.enum[0] === value[key]));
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

export function decodeDeepSeekStrictCalls(calls, tools) {
  const schemas = new Map(tools.map(tool => [tool.function.name, tool.function.parameters]));
  return calls.map(call => {
    const schema = schemas.get(call.function?.name);
    if (!schema || call.argumentOverflow) return call;
    let input, argumentRepair;
    try {
      ({ input, argumentRepair } = parseToolJson(call.function.arguments, call.function.name === 'run_command'));
    } catch {
      return call;
    }
    if (['run_command', 'workspace_files', 'browser_operate'].includes(call.function.name) && input && Object.hasOwn(input, 'request') &&
        Object.keys(input).length === 1 && input.request && typeof input.request === 'object' && !Array.isArray(input.request)) {
      input = { ...input.request };
      if (call.function.name === 'run_command' && input.verification === 'shell') delete input.verification;
    }
    return { ...call, ...(argumentRepair && { argumentRepair, originalArguments: call.function.arguments }),
      function: { ...call.function, arguments: JSON.stringify(decodeArguments(schema, input)) } };
  });
}
