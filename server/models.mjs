import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import ipaddr from 'ipaddr.js';
import { decodeDeepSeekStrictCalls, deepSeekStrictMessages, deepSeekStrictTools } from './deepseek-tools.mjs';

export class PublicError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
  }
}

export class ModelOutputLimitError extends PublicError {
  constructor({ requestedTokens, usage } = {}) {
    super(502, '模型输出达到上限，请缩小这次改动范围。');
    this.requestedTokens = requestedTokens;
    const used = usage?.completion_tokens;
    if (Number.isSafeInteger(used) && used >= 0) this.completionTokens = used;
    const reasoning = usage?.completion_tokens_details?.reasoning_tokens;
    if (Number.isSafeInteger(reasoning) && reasoning > 0 && reasoning <= used) this.reasoningTokens = reasoning;
  }
}

export class TransientModelError extends PublicError {
  constructor(status, message, retryAfter = 0) {
    super(status, message);
    this.retryAfter = retryAfter;
  }
}

export class UnsupportedImageInputError extends PublicError {
  constructor() {
    super(422, '模型接口不接受图片输入。');
  }
}

export async function retryModelCompletion(completion, config, messages, maxTokens, options = {}, onRetry) {
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    let streamed = false;
    try {
      return await completion(config, messages, maxTokens, {
        ...options,
        ...(options.onReasoning && { onReasoning(chunk) {
          if (chunk) streamed = true;
          options.onReasoning(chunk);
        } })
      });
    } catch (error) {
      if (!(error instanceof TransientModelError) || attempt >= 2 || options.test || error.retryAfter > 15000) throw error;
      options.signal?.throwIfAborted();
      onRetry?.(attempt + 1, error.message);
      if (streamed) options.onReasoning('\n\n【模型连接中断，正在重新尝试这一轮】\n');
      await wait(Math.max(error.retryAfter, 350 * 2 ** attempt), undefined, { signal: options.signal });
    }
  }
}

const blockedNetworks = [
  '192.88.99.0/24', '198.18.0.0/15', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'
].map((range) => ipaddr.parseCIDR(range));
const globalIPv6 = ipaddr.parseCIDR('2000::/3');

export function isPublicAddress(value) {
  try {
    const address = ipaddr.process(value);
    if (address.range() !== 'unicast') return false;
    if (address.kind() === 'ipv6' && !address.match(globalIPv6)) return false;
    return !blockedNetworks.some((range) => range[0].kind() === address.kind() && address.match(range));
  } catch {
    return false;
  }
}

export function parseEndpoint(input) {
  let url;
  try {
    url = new URL(input);
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    const internalName = !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|test|invalid|onion)$/.test(host);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        (isIP(host) ? !isPublicAddress(host) : internalName)) throw new Error();
  } catch {
    throw new PublicError(400, '请输入公开的 HTTPS 接口地址，例如 https://api.example.com/v1。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
}

function assertModelStatus(status, retryAfter) {
  if ([401, 403].includes(status)) throw new PublicError(422, '模型服务拒绝了请求，请检查 API Key 和模型权限。');
  if (status === 402) throw new PublicError(429, '模型服务额度不足。');
  if ([408, 429, 500, 502, 503, 504, 529].includes(status)) {
    const delay = typeof retryAfter !== 'string' ? 0 : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000
      : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0;
    throw new TransientModelError(status === 429 ? 429 : 502, status === 429
      ? '模型服务请求过多，请稍后重试。' : '模型服务暂时异常（HTTP ' + status + '）。', delay);
  }
  if (status !== 200) throw new PublicError(502, '模型服务返回 HTTP ' + status + '，请检查接口和模型名。');
}

function decodeModelJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw new PublicError(502, '模型返回了无法识别的响应。');
  }
}

const maxToolArgumentBytes = 128 * 1024;
export function toolArgumentLimit(name) {
  if (name === 'stage_changes' || name === 'run_command' || name === 'edit_source' || name === 'workspace_files') return Infinity;
  if (name === 'submit_patch' || name === 'run_playwright' || name === 'inspect_source') return maxToolArgumentBytes;
  if (name === 'run_code' || name === 'upsert_slide' || name === 'upsert_section' || name === 'edit_document') return 64 * 1024;
  if (name === 'set_deck_theme' || name === 'set_doc_meta') return 16 * 1024;
  return 8 * 1024;
}

export async function readCompletionStream(response, onReasoning) {
  response.setEncoding?.('utf8');
  const message = { role: 'assistant', content: '', reasoning_content: '' };
  const calls = new Map();
  let finishReason;
  let usage;
  let bytes = 0;
  let buffer = '';
  let data = [];
  let done = false;

  function event() {
    if (data.length === 0) return;
    const payload = data.join('\n');
    data = [];
    if (payload === '[DONE]') {
      done = true;
      return;
    }
    const value = decodeModelJson(payload);
    if (value?.error) throw new TransientModelError(502, '模型服务中断了生成。');
    if (value?.usage) usage = value.usage;
    const choice = value?.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (typeof delta?.content === 'string') message.content += delta.content;
    if (typeof delta?.reasoning_content === 'string') {
      message.reasoning_content += delta.reasoning_content;
      onReasoning?.(delta.reasoning_content);
    }
    if (message.content.length + message.reasoning_content.length > 320000) {
      throw new PublicError(502, '模型响应超过大小上限。');
    }
    for (const part of delta?.tool_calls ?? []) {
      const index = part.index;
      if (!Number.isSafeInteger(index) || index < 0) throw new PublicError(502, '模型返回了无效的工具调用。');
      const call = calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (typeof part.id === 'string') call.id += part.id;
      if (typeof part.function?.name === 'string') call.function.name += part.function.name;
      if (typeof part.function?.arguments === 'string' && !call.argumentOverflow) {
        const args = call.function.arguments + part.function.arguments;
        // The name can arrive in fragments. The response has its own total size budget.
        if (!['stage_changes', 'run_command', 'edit_source', 'workspace_files'].some(name => name.startsWith(call.function.name)) &&
            Buffer.byteLength(args) > maxToolArgumentBytes) {
          call.argumentOverflow = true;
          call.function.arguments = '{}';
        } else {
          call.function.arguments = args;
        }
      }
      if (call.id.length > 256 || call.function.name.length > 80) {
        throw new PublicError(502, '模型返回了无效的工具调用。');
      }
      calls.set(index, call);
    }
  }

  for await (const chunk of response) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 16 * 1024 * 1024) throw new PublicError(502, '模型响应超过大小上限。');
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      else if (line === '') event();
    }
    if (buffer.length > 512000 || data.length > 64) throw new PublicError(502, '模型流式响应格式无效。');
    if (done) break;
  }
  if (!finishReason) throw new TransientModelError(502, '模型响应中断，请重试。');
  if (calls.size) message.tool_calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => {
    if (Buffer.byteLength(call.function.arguments) > toolArgumentLimit(call.function.name)) {
      call.argumentOverflow = true;
      call.function.arguments = '{}';
    }
    return call;
  });
  return { message, finishReason, usage };
}

async function readModelResponse(response, onReasoning, hasImages) {
  if (hasImages && [400, 415, 422].includes(response.statusCode) &&
      String(response.headers['content-type']).includes('json')) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 16000) break;
      chunks.push(chunk);
    }
    let error;
    try { error = JSON.parse(Buffer.concat(chunks).toString('utf8')).error; } catch {}
    if (/^(?:unsupported_image_input|image_input_not_supported)$/i.test(error?.code ?? '') ||
        /(?:does not support|doesn't support|not supported).*\b(?:images?|vision|multimodal|image_url)\b|\b(?:images?|vision|multimodal|image_url)\b.*(?:not supported|unsupported)|only supports text/i.test(error?.message ?? '')) {
      throw new UnsupportedImageInputError();
    }
  }
  assertModelStatus(response.statusCode, response.headers['retry-after']);
  if (String(response.headers['content-type']).includes('text/event-stream')) {
    return readCompletionStream(response, onReasoning);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > 1048576) throw new PublicError(502, '模型响应超过大小上限。');
    chunks.push(chunk);
  }
  const value = decodeModelJson(Buffer.concat(chunks).toString('utf8'));
  const choice = value?.choices?.[0];
  if (typeof choice?.message?.reasoning_content === 'string' && choice.message.reasoning_content) {
    onReasoning?.(choice.message.reasoning_content);
  }
  return { message: choice?.message, finishReason: choice?.finish_reason, usage: value?.usage };
}

export function isDeepSeek(config) {
  return config.platform || (config.baseUrl && new URL(config.baseUrl).hostname.toLowerCase().replace(/\.$/, '') === 'api.deepseek.com');
}

export function supportsImageInput(model, mode) {
  if (mode === 'native' || mode === 'ocr') return mode === 'native';
  const name = String(model ?? '').toLowerCase().split('/').at(-1);
  return /^(?:deepseek-(?:flash|v4-flash(?:-vision-exp)?)$|gpt-(?:4o|4\.1|5(?:\.\d+)?)(?:$|-)|o[34](?:$|-)|claude-(?![12](?:$|-))|gemini-[2-9]|qwen(?:2\.5-vl|3-vl|3\.[5-8]|4-max)(?:$|-)|glm-4(?:\.\d+)?v(?:$|-)|kimi-k2\.[567](?:$|-))/.test(name);
}

const builderDateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long'
});

function deepSeekChineseMessages(messages, contextDate) {
  const { year, month, day, weekday } = Object.fromEntries(builderDateFormat.formatToParts(contextDate).map(({ type, value }) => [type, value]));
  const reminder = { role: 'latest_reminder', content: `${year}-${month}-${day},${weekday},,Web,中文` };
  return messages.flatMap((message) => message.role === 'user' ? [reminder, message] : [message]);
}

export async function chatCompletion(config, messages, maxTokens, options = {}) {
  const endpoint = parseEndpoint(config.baseUrl);
  const host = endpoint.hostname.replace(/^\[|\]$/g, '');
  const officialDeepSeek = host.toLowerCase().replace(/\.$/, '') === 'api.deepseek.com';
  const strictTools = officialDeepSeek && options.strictTools && options.tools?.length
    ? deepSeekStrictTools(options.tools) : undefined;
  if (strictTools) {
    endpoint.pathname = '/beta/chat/completions';
    messages = deepSeekStrictMessages(messages, strictTools);
  } else if (!endpoint.pathname.endsWith('/chat/completions')) {
    endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/chat/completions';
  }
  let addresses;
  const timeout = AbortSignal.timeout(options.test ? 15000 : 120000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    signal.throwIfAborted();
    addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      lookup(host, { all: true }).then(resolve, reject);
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    if (signal.aborted || error?.code === 'EAI_AGAIN') throw new TransientModelError(502, '模型请求超时或 DNS 暂不可用。');
    throw new PublicError(502, '无法解析模型服务地址。');
  }
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new PublicError(400, '模型接口必须解析到公开 IP 地址。');
  }
  const pinned = addresses.find(({ family }) => family === 4) ?? addresses[0];
  const useChineseMetadata = options.thinking && officialDeepSeek &&
    ['deepseek-flash', 'deepseek-v4-pro'].includes(config.model);
  const payload = JSON.stringify({
    model: config.model,
    messages: useChineseMetadata ? deepSeekChineseMessages(messages, options.contextDate) : messages,
    max_tokens: maxTokens,
    ...(isDeepSeek(config) ? {
      thinking: { type: options.thinking ? 'enabled' : 'disabled' },
      ...(options.thinking ? { reasoning_effort: options.reasoningEffort ?? 'low' } : {})
    } : {}),
    ...(options.tools ? { tools: strictTools ?? options.tools } : {}),
    ...(options.toolChoice ? { tool_choice: options.toolChoice } : {}),
    ...(options.stream ? { stream: true, stream_options: { include_usage: true } } : {})
  });
  const hasImages = messages.some(message =>
    Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));
  const result = await new Promise((resolve, reject) => {
    const call = request(endpoint, {
      method: 'POST',
      agent: false,
      signal,
      lookup(_hostname, options, callback) {
        if (options.all) callback(null, [pinned]);
        else callback(null, pinned.address, pinned.family);
      },
      headers: {
        authorization: 'Bearer ' + config.key,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload)
      }
    }, (response) => {
      readModelResponse(response, options.onReasoning, hasImages).then(resolve, (error) => {
        reject(error);
        response.destroy();
      });
    });
    call.on('error', (error) => reject(new TransientModelError(502,
      error.name === 'AbortError' ? '模型请求超时，请重试。' : '与模型服务的连接中断。')));
    call.end(payload);
  }).catch((error) => {
    if (error instanceof PublicError) throw error;
    throw new TransientModelError(502, signal.aborted ? '模型请求超时，请重试。' : '模型响应中断，请重试。');
  });
  if (result.finishReason === 'length' && !options.test) {
    throw new ModelOutputLimitError({ requestedTokens: maxTokens, usage: result.usage });
  }
  if (result.finishReason === 'content_filter') throw new PublicError(422, '模型服务未完成这次请求，请检查需求后重试。');
  if (typeof result.message?.content !== 'string' && !result.message?.tool_calls?.length) {
    throw new PublicError(502, '模型没有返回文本内容。');
  }
  if (strictTools && Array.isArray(result.message?.tool_calls)) {
    result.message.tool_calls = decodeDeepSeekStrictCalls(result.message.tool_calls, options.tools);
  }
  return result;
}
