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

export function deepSeekStrictTools(tools) {
  return tools.map(tool => {
    const { name, parameters } = tool.function;
    const description = name === 'edit_source'
      ? '修改项目源码。局部替换用 edits，before 为当前源码中的唯一原文。同一文件可以提交多处替换。' + sourceChangesDescription
      : tool.function.description;
    return { ...tool, function: { ...tool.function, description, strict: true, parameters: strictSchema(parameters) } };
  });
}

export function deepSeekStrictMessages(messages, tools) {
  const note = strictToolInstruction + (tools.some(tool => tool.function.name === 'edit_source')
    ? 'edit_source.changes 以数组传入，例如 [{"path":"app.css","content":"body { margin: 0; }"}]。每个 path 只出现一次。'
    : '');
  const [first, ...rest] = messages;
  if (first?.role !== 'system' || typeof first.content !== 'string') {
    return [{ role: 'system', content: note.trim() }, ...messages];
  }
  return [{ ...first, content: first.content + note }, ...rest];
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
    let input;
    try {
      input = JSON.parse(call.function.arguments);
    } catch {
      return call;
    }
    return { ...call, function: { ...call.function, arguments: JSON.stringify(decodeArguments(schema, input)) } };
  });
}
