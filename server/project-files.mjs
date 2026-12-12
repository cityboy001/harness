const projectDirectory = '[a-z0-9_-]{1,32}';
const projectFileName = '[a-z0-9_-][a-z0-9_.-]{0,78}\\.[a-z0-9]{1,12}';
const privateName = '[\\p{L}\\p{N}_-](?:[\\p{L}\\p{M}\\p{N}_. ()（）-]{0,126}[\\p{L}\\p{M}\\p{N}_()（）-])?';
const privateRoot = '(?:agent-materials|backend|上传文件)';
export const projectFilePath = new RegExp(`^(?:(?:${projectDirectory}/){0,3}${projectFileName}|${privateRoot}/(?:${privateName}/){0,2}${privateName})$`, 'iu');
export const projectDirectoryPath = new RegExp(`^(?:${projectDirectory}(?:/${projectDirectory}){0,2}|${privateRoot}(?:/${privateName}){0,2})$`, 'iu');
export const maxTextFileBytes = 3 * 1024 * 1024;
export const maxWorkspaceFileBytes = 12 * 1024 * 1024;
export const maxBackendBundleBytes = 360_000;
export const maxWorkspaceImagesPerCall = 3;
export const textProjectFile = /\.(?:html|css|js|mjs|json|svg|txt|md|csv|wiki)$/i;
export const legacyBitmapPath = /\.(?:png|jpe?g|webp|gif)$/i;
export const isBackendPath = path => path.toLowerCase() === 'server.js' || /^backend\//i.test(path);
export const isUploadedProjectPath = path => path.startsWith('上传文件/');
export const isAgentMaterialPath = path => /^agent-materials\//i.test(path) || isUploadedProjectPath(path);
export const isUploadedImage = name => /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(name);
export const isPrivateProjectPath = path => isBackendPath(path) || isAgentMaterialPath(path);

const assetTypes = new Map([
  ['avif', 'image/avif'], ['bmp', 'image/bmp'], ['gif', 'image/gif'], ['ico', 'image/x-icon'], ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp'],
  ['woff', 'font/woff'], ['woff2', 'font/woff2'], ['pdf', 'application/pdf'],
]);

export const isBinaryFile = value => Buffer.isBuffer(value);
export const projectFileSize = value => typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;
export const projectFileMime = path => assetTypes.get(path.slice(path.lastIndexOf('.') + 1).toLowerCase()) ?? 'application/octet-stream';
export const sameProjectFile = (before, after) => before === after ||
  isBinaryFile(before) && isBinaryFile(after) && before.equals(after);

export function workspaceSnapshotBytes(files) {
  const entries = Object.entries(files);
  const text = Object.fromEntries(entries.filter(([, value]) => typeof value === 'string'));
  const binaryBytes = entries.filter(([, value]) => isBinaryFile(value))
    .reduce((total, [, value]) => total + value.length, 0);
  return Buffer.byteLength(JSON.stringify(text)) + binaryBytes;
}

export class WorkspaceSizeError extends Error {
  constructor(bytes, { partial = false } = {}) {
    super(`工作区源码${partial ? '已扫描到至少 ' : '大小为 '}${bytes} 字节，超过 ${maxWorkspaceFileBytes} 字节上限。`);
    this.code = 'WORKSPACE_SIZE_LIMIT';
  }
}

// Older versions stored bitmap bytes in the text manifest and on disk as Base64.
export function legacyBitmapBytes(path, content) {
  if (!legacyBitmapPath.test(path) || typeof content !== 'string') return null;
  const encoded = content.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) return null;
  return Buffer.from(encoded, 'base64');
}

export function encodeProjectFiles(files) {
  const binaries = [];
  const manifest = Object.fromEntries(Object.entries(files).map(([path, content]) => {
    const bytes = isBinaryFile(content) ? content : legacyBitmapBytes(path, content);
    if (!bytes) return [path, content];
    binaries.push([path, bytes]);
    return [path, { bytes: bytes.length }];
  }));
  return { manifest: JSON.stringify(manifest), binaries };
}

export function decodeProjectFiles(manifest, readBinaries) {
  const files = JSON.parse(manifest);
  const binaries = Object.values(files).some(value => typeof value !== 'string') ? readBinaries() : new Map();
  return Object.fromEntries(Object.entries(files).map(([path, content]) => {
    if (typeof content === 'string') return [path, legacyBitmapBytes(path, content) ?? content];
    const bytes = binaries.get(path);
    if (!bytes || bytes.byteLength !== content?.bytes) throw new Error('项目二进制文件缺失：' + path);
    return [path, Buffer.from(bytes)];
  }));
}

export function describeProjectFiles(files, { includeBackend = false } = {}) {
  const text = [];
  const binary = [];
  for (const [path, content] of Object.entries(files)) {
    if (!includeBackend && isPrivateProjectPath(path)) continue;
    const bytes = isBinaryFile(content) ? content.length
      : typeof content === 'string' ? legacyBitmapBytes(path, content)?.length : content?.bytes;
    if (Number.isSafeInteger(bytes)) binary.push([path, { bytes, mime: projectFileMime(path) }]);
    else if (typeof content === 'string') text.push([path, content]);
  }
  return { files: Object.fromEntries(text), binaryFiles: Object.fromEntries(binary) };
}
