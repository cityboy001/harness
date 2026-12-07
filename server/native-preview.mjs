import { randomBytes } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import { isPrivateProjectPath, projectFileMime, projectFilePath } from './project-files.mjs';
import { previewInput } from './preview-requests.mjs';

const sourceTypes = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
};
const sessionAge = 60 * 60 * 1000;

export function previewFileType(path) {
  return sourceTypes[path.split('.').at(-1).toLowerCase()] ?? projectFileMime(path);
}

export function previewContentPolicy(parent, externalImages) {
  return "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:" + (externalImages ? ' https:' : '') +
    "; font-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; " +
    "frame-ancestors " + parent + "; sandbox allow-scripts allow-forms allow-same-origin";
}

function installPreviewRuntime(parentOrigin, allowReferences, candidate) {
  try { window.previewStorage = localStorage; }
  catch {
    const entries = new Map();
    window.previewStorage = {
      get length() { return entries.size; },
      key(index) { return [...entries.keys()][index] ?? null; },
      getItem(key) { return entries.get(String(key)) ?? null; },
      setItem(key, value) { entries.set(String(key), String(value)); },
      removeItem(key) { entries.delete(String(key)); },
      clear() { entries.clear(); },
    };
    Object.defineProperty(window, 'localStorage', { value: window.previewStorage });
  }
  window.previewLocation = {
    pathname: location.pathname,
    search: location.search,
    navigate(value) {
      const url = new URL(value, location.href);
      if (url.origin === location.origin && url.pathname.endsWith('.html')) location.assign(url.href);
    },
  };
  document.addEventListener('DOMContentLoaded', () => {
    document.documentElement.dataset.builderPreviewReady = 'true';
  }, { once: true });
  if (candidate) {
    window.builderPending = 0;
    const fetchFile = window.fetch.bind(window);
    window.fetch = async (...args) => {
      window.builderPending++;
      try { return await fetchFile(...args); }
      finally { window.builderPending--; }
    };
  }
  if (allowReferences) {
    document.addEventListener('DOMContentLoaded', () => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '引用到对话';
      button.style.cssText = 'display:none;position:fixed;z-index:2147483647;padding:6px 9px;background:#312e81;color:white;border:0;border-radius:6px';
      let text = '';
      document.body.append(button);
      document.addEventListener('selectionchange', () => {
        const selection = getSelection();
        text = selection?.toString().trim().slice(0, 12000) ?? '';
        button.style.display = text ? '' : 'none';
        if (text) {
          const rect = selection.getRangeAt(0).getBoundingClientRect();
          button.style.left = Math.max(0, Math.min(rect.left, innerWidth - button.offsetWidth)) + 'px';
          button.style.top = Math.max(0, Math.min(rect.bottom + 4, innerHeight - button.offsetHeight)) + 'px';
        }
      });
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', event => {
        if (event.isTrusted && text) window.parent.postMessage({ type: 'reference', page: location.pathname.slice(1), text }, parentOrigin);
      });
    }, { once: true });
  }
}

export function previewPage(html, parentOrigin, allowReferences = false, candidate = false) {
  const script = '<script>(' + installPreviewRuntime + ')(' +
    JSON.stringify(parentOrigin) + ',' + allowReferences + ',' + candidate + ')</script>';
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? html.slice(0, doctype[0].length) + script + html.slice(doctype[0].length) : '<!doctype html>' + script + html;
}

function shareHostLabel(token) {
  // Keep all token bytes in one DNS label using only lowercase letters and digits.
  const hex = Buffer.from(token, 'base64url').toString('hex');
  return 's-' + BigInt('0x' + hex).toString(36).padStart(50, '0');
}

function shareTokenFromHostLabel(label) {
  if (!/^s-[0-9a-z]{50}$/.test(label)) return undefined;
  let number = 0n;
  for (const digit of label.slice(2)) number = number * 36n + BigInt(parseInt(digit, 36));
  const hex = number.toString(16);
  if (hex.length > 64) return undefined;
  return Buffer.from(hex.padStart(64, '0'), 'hex').toString('base64url');
}

export function makeNativePreview(base, parentOrigin, openShare) {
  const domain = new URL(base);
  const parent = new URL(parentOrigin);
  if (!['https:', 'http:'].includes(domain.protocol) || domain.username || domain.password ||
      domain.pathname !== '/' || domain.hash || domain.search || domain.hostname === parent.hostname ||
      parent.hostname.endsWith('.' + domain.hostname) || (parent.protocol === 'https:' && domain.protocol !== 'https:')) {
    throw new Error('PREVIEW_ORIGIN must be a separate wildcard preview domain.');
  }
  const server = Fastify({ bodyLimit: 80000, logController: new LogController({ disableRequestLogging: true }) });
  const sessions = new Map();
  const timer = setInterval(() => {
    for (const [key, value] of sessions) if (value.expires <= Date.now()) sessions.delete(key);
  }, 60000);
  timer.unref();
  server.addHook('onClose', async () => clearInterval(timer));
  function previewUrl(key) {
    const url = new URL(domain);
    url.hostname = key + '.' + domain.hostname;
    url.pathname = '/index.html';
    return url.href;
  }
  server.route({
    method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
    url: '/*',
    async handler(request, reply) {
      const host = request.headers.host ?? '';
      const suffix = '.' + domain.host;
      const key = host.endsWith(suffix) ? host.slice(0, -suffix.length) : '';
      reply.headers({
        'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex, nofollow',
      });
      const path = request.params['*'] || 'index.html';
      try {
        const shareToken = shareTokenFromHostLabel(key);
        const session = shareToken ? openShare?.(shareToken) : sessions.get(key);
        if (!session || session.expires <= Date.now()) return reply.code(404).send('预览已过期。');
        reply.header('content-security-policy', previewContentPolicy(session.standalone ? "'none'" : parent.origin, true));
        const version = session.resolve();
        if (path.startsWith('api/')) {
          const expectedOrigin = domain.protocol + '//' + host;
          if (request.headers.origin && request.headers.origin !== expectedOrigin) return reply.code(403).send();
          const result = await session.request(previewInput({
            method: request.method, path: '/' + path, query: request.query, body: request.body,
          }));
          return reply.code(result.status).type('application/json').send(result.body === null ? 'null' : JSON.stringify(result.body));
        }
        if (!['GET', 'HEAD'].includes(request.method) || !projectFilePath.test(path) ||
            isPrivateProjectPath(path)) return reply.code(404).send();
        const asset = await version.file(path);
        if (asset == null) return reply.code(404).send();
        const content = /\.html$/i.test(path) ? previewPage(String(asset), parent.origin, session.references) : asset;
        return reply.type(previewFileType(path)).send(content);
      } catch (error) {
        return reply.code(error.statusCode || 500).send({ error: error.statusCode ? error.message : '预览服务暂时不可用。' });
      }
    },
  });
  return {
    server,
    shareUrl(token) { return previewUrl(shareHostLabel(token)); },
    open(session) {
      if (sessions.size >= 4096) sessions.delete(sessions.keys().next().value);
      const key = randomBytes(20).toString('hex');
      sessions.set(key, { ...session, expires: Date.now() + sessionAge });
      return previewUrl(key);
    },
  };
}
