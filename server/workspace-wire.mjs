import { maxWorkspaceFileBytes, maxWorkspaceFiles, projectFilePath } from './project-files.mjs';

// Keep JSON control messages. Project files follow the metadata line as raw bytes.
export async function writeWorkspaceFrame(stream, message) {
  const manifest = [];
  const payload = [];
  const files = message.files && !Array.isArray(message.files) ? Object.fromEntries(
    Object.entries(message.files).flatMap(([path, value]) => {
      if (!Buffer.isBuffer(value)) return [[path, value]];
      manifest.push([path, value.length]);
      payload.push(value);
      return [];
    }),
  ) : message.files;
  const header = Buffer.from(JSON.stringify({ ...message, files, ...(manifest.length && { binaryFiles: manifest }) }) + '\n');
  await new Promise((resolve, reject) => {
    stream.write(payload.length ? Buffer.concat([header, ...payload]) : header, error => error ? reject(error) : resolve());
  });
}

export async function* readWorkspaceFrames(stream, limit) {
  let parts = [];
  let size = 0;
  let message;
  let manifest;
  let remaining = 0;
  function readHeader() {
    const { binaryFiles, ...value } = JSON.parse(Buffer.concat(parts, size).toString('utf8'));
    parts = [];
    if (binaryFiles === undefined) return value;
    const files = value.files;
    if (!files || typeof files !== 'object' || Array.isArray(files) || !Array.isArray(binaryFiles) ||
        !binaryFiles.length || binaryFiles.length + Object.keys(files).length > maxWorkspaceFiles) {
      throw new Error('隔离工作区文件清单无效。');
    }
    const seen = new Set(Object.keys(files));
    for (const item of binaryFiles) {
      if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || !projectFilePath.test(item[0]) ||
          seen.has(item[0]) || !Number.isSafeInteger(item[1]) || item[1] < 0) throw new Error('隔离工作区文件清单无效。');
      seen.add(item[0]);
      remaining += item[1];
    }
    if (remaining > maxWorkspaceFileBytes || size + remaining > limit()) throw new Error('隔离工作区文件超过大小限制。');
    manifest = binaryFiles;
    message = value;
    return undefined;
  }
  function readPayload() {
    const payload = Buffer.concat(parts);
    let offset = 0;
    for (const [path, bytes] of manifest) {
      message.files[path] = payload.subarray(offset, offset + bytes);
      offset += bytes;
    }
    const value = message;
    parts = [];
    message = undefined;
    size = 0;
    return value;
  }
  for await (const chunk of stream) {
    let offset = 0;
    while (offset < chunk.length) {
      if (message) {
        const end = Math.min(chunk.length, offset + remaining);
        parts.push(chunk.subarray(offset, end));
        remaining -= end - offset;
        offset = end;
        if (!remaining) yield readPayload();
        continue;
      }
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      size += end - offset;
      if (size > limit()) throw new Error('隔离工作区响应超过大小限制。');
      parts.push(chunk.subarray(offset, end));
      offset = end;
      if (newline === -1) continue;
      offset++;
      const value = readHeader();
      if (value) { size = 0; yield value; }
      else if (!remaining) yield readPayload();
    }
  }
  if (message) throw new Error('隔离工作区文件传输中断。');
  if (size) {
    const value = readHeader();
    if (!value) throw new Error('隔离工作区文件传输中断。');
    yield value;
  }
}
