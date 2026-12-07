import { posix } from 'node:path';
import { build } from 'esbuild';
import { init, parse } from 'es-module-lexer';
import { PublicError } from './models.mjs';
import { maxWorkspaceFileBytes, maxWorkspaceFiles, projectFilePath } from './project-files.mjs';

await init();

const textModule = /\.(?:txt|md|csv|wiki)$/i;
const backendModule = /\.(?:m?js|json|txt|md|csv|wiki)$/i;

export async function buildProjectBackend(readFile, previous) {
  const inputs = new Map();
  async function read(path) {
    if (!inputs.has(path)) inputs.set(path, await readFile(path));
    return inputs.get(path);
  }
  const entry = await read('server.js');
  if (typeof entry !== 'string' || !entry.trim()) throw new PublicError(422, '缺少可用的 server.js。');
  if (previous?.inputs.get('server.js') === entry) {
    let unchanged = true;
    for (const [path, text] of previous.inputs) {
      if (await read(path).catch(() => undefined) !== text) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return previous;
  }
  let exports, moduleSyntax;
  try {
    [, exports, , moduleSyntax] = parse(entry, 'server.js');
  } catch {
    // Let the QuickJS loader report existing script syntax errors.
    return { source: entry, inputs: new Map([['server.js', entry]]) };
  }
  if (!moduleSyntax) return { source: entry, inputs: new Map([['server.js', entry]]) };
  if (!exports.some(item => item.name === 'handle')) {
    throw new PublicError(422, '分文件后端需要在 server.js 中命名导出同步 handle()。');
  }

  const usedInputs = new Map();
  let sourceBytes = 0;
  try {
    const bundle = await build({
      entryPoints: ['server.js'],
      bundle: true,
      write: false,
      platform: 'neutral',
      format: 'iife',
      charset: 'utf8',
      globalName: '__projectBackend',
      footer: { js: 'var handle = __projectBackend.handle, setup = __projectBackend.setup;' },
      logLevel: 'silent',
      plugins: [{
        name: 'project-backend',
        setup(builder) {
          // Resolve against the selected project snapshot without filesystem or package resolution.
          builder.onResolve({ filter: /.*/ }, ({ kind, path, importer }) => {
            if (kind === 'entry-point') return { path: 'server.js', namespace: 'project' };
            const target = posix.normalize(posix.join(posix.dirname(importer), path));
            if (kind === 'import-statement' && /^\.\.?\//.test(path) &&
                target.startsWith('backend/') && projectFilePath.test(target) && backendModule.test(target)) {
              return { path: target, namespace: 'project' };
            }
            return { errors: [{ text: `${importer}：仅支持静态导入 backend/ 内的 JavaScript、JSON 和文本资料，请检查 ${path}。` }] };
          });
          builder.onLoad({ filter: /.*/, namespace: 'project' }, async ({ path }) => {
            const contents = await read(path);
            if (typeof contents !== 'string') return { errors: [{ text: '找不到后端模块 ' + path + '。' }] };
            sourceBytes += Buffer.byteLength(contents);
            if (usedInputs.size >= maxWorkspaceFiles || sourceBytes > maxWorkspaceFileBytes) {
              return { errors: [{ text: '后端模块超过工作区的文件数量或大小限制。' }] };
            }
            const loader = textModule.test(path) ? 'text' : /\.json$/i.test(path) ? 'json' : 'js';
            if (loader === 'js' && parse(contents, path)[0].some(item => item.type === 'dynamic')) {
              return { errors: [{ text: path + '：后端仅支持静态 import。' }] };
            }
            usedInputs.set(path, contents);
            return { contents, loader };
          });
        },
      }],
    });
    return { source: bundle.outputFiles[0].text, inputs: usedInputs };
  } catch (error) {
    const details = error.errors?.slice(0, 3).map(({ text, location }) =>
      location ? `${location.file}:${location.line} ${text}` : text).join('；');
    throw new PublicError(422, '后端打包失败。' + (details ?? '请检查 server.js 和 backend/ 中的源码。'));
  }
}
