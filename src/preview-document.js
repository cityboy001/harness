// Permit submit events in the opaque frame. The document CSP still blocks native form navigation.
export const previewSandbox = 'allow-scripts allow-forms';

// Validate navigation sent by the opaque frame before mounting another project page.
export function previewRoute(data, files) {
  if (data?.type !== 'navigate' || typeof data.page !== 'string' || !data.page.endsWith('.html') ||
      !Object.hasOwn(files, data.page) || typeof data.search !== 'string' ||
      data.search.length > 2048 || !/^(?:\?[^#\r\n]*)?$/.test(data.search)) return null;
  return { page: data.page, search: data.search };
}

export function previewStorageUpdate(storage, data) {
  if (typeof data.key !== 'string' || data.key.length > 100) return;
  if (data.value === null) delete storage[data.key];
  else if (typeof data.value === 'string' && data.value.length <= 24000 &&
      (Object.hasOwn(storage, data.key) || Object.keys(storage).length < 12)) storage[data.key] = data.value;
}

export async function loadPreviewAssets(binaryFiles, fetchFile) {
  const assets = Object.create(null);
  const paths = Object.keys(binaryFiles ?? {}).filter(path => /^(?:image|font)\//.test(binaryFiles[path].mime));
  for (let start = 0; start < paths.length; start += 6) {
    await Promise.all(paths.slice(start, start + 6).map(async path => {
      try {
        const response = await fetchFile(path);
        if (response.ok) assets[path] = await response.blob();
      } catch { /* Allow the page to open when a requested asset is unavailable. */ }
    }));
  }
  return assets;
}

export function installPreviewStorage(port, initial) {
  const storage = Object.assign(Object.create(null), initial);
  const previewStorage = Object.freeze({
    get length() { return Object.keys(storage).length; },
    key(index) { return Object.keys(storage)[Number(index) >>> 0] ?? null; },
    getItem(key) { return storage[String(key)] ?? null; },
    setItem(key, value) {
      key = String(key);
      value = String(value);
      if (key.length > 100 || value.length > 24000 ||
          (!Object.hasOwn(storage, key) && Object.keys(storage).length >= 12)) return;
      storage[key] = value;
      port.postMessage({ type: 'storage', key, value });
    },
    removeItem(key) {
      key = String(key);
      if (!Object.hasOwn(storage, key)) return;
      delete storage[key];
      port.postMessage({ type: 'storage', key, value: null });
    },
    clear() {
      for (const key of Object.keys(storage)) previewStorage.removeItem(key);
    }
  });
  window.previewStorage = previewStorage;
  // Install an own property before project scripts run. The native getter throws in an opaque frame.
  Object.defineProperty(window, 'localStorage', { value: previewStorage });
}

export function installPreviewReference(port) {
  const host = document.createElement('div');
  host.setAttribute('data-builder-reference', '');
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;display:none';
  const shadow = host.attachShadow({ mode: 'closed' });
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '引用到对话';
  button.style.cssText = 'font:600 13px system-ui;white-space:nowrap;padding:7px 10px;border:0;border-radius:6px;background:#5242a8;color:white;cursor:pointer;box-shadow:0 3px 12px #17232a30';
  shadow.append(button);
  document.body.append(host);
  let text = '';
  let frame = 0;
  function updateReference() {
    const selection = window.getSelection();
    text = selection && !selection.isCollapsed ? selection.toString().trim().slice(0, 12000) : '';
    const rect = text && selection.getRangeAt(0).getBoundingClientRect();
    if (!rect || !rect.width || rect.bottom < 0 || rect.top > innerHeight) {
      host.style.display = 'none';
      return;
    }
    host.style.display = 'block';
    host.style.left = Math.max(4, Math.min(rect.left, innerWidth - host.offsetWidth - 4)) + 'px';
    host.style.top = Math.max(4, Math.min(rect.bottom + 5, innerHeight - host.offsetHeight - 4)) + 'px';
  }
  function scheduleReference() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(updateReference);
  }
  host.addEventListener('mousedown', event => event.preventDefault());
  host.addEventListener('click', event => {
    if (!event.isTrusted || !text) return;
    port.postMessage({ type: 'reference', text });
    window.getSelection()?.removeAllRanges();
    host.style.display = 'none';
    text = '';
  });
  document.addEventListener('selectionchange', scheduleReference);
  window.addEventListener('scroll', scheduleReference, true);
  window.addEventListener('resize', scheduleReference);
}

// The opaque frame receives only public project files. Platform requests stay in the parent.
function frameHost(nonce, installPreviewStorage, installPreviewReference) {
  window.addEventListener('message', function init(event) {
    if (event.source !== window.parent || event.data?.type !== 'builder-preview' || !event.ports[0]) return;
    window.removeEventListener('message', init);
    const port = event.ports[0];
    const files = event.data.files;
    const assetFiles = event.data.images ?? {};
    const objectUrls = new Map();
    const activePage = event.data.page;
    const pathBase = 'https://preview.invalid/' + activePage + event.data.search;
    let sequence = 0;
    const pending = new Map();
    installPreviewStorage(port, event.data.storage);
    port.onmessage = ({ data }) => {
      const callback = pending.get(data.id);
      if (!callback) return;
      pending.delete(data.id);
      callback(new Response([204, 205, 304].includes(data.status) ? null : JSON.stringify(data.body), {
        status: data.status, headers: { 'content-type': 'application/json' }
      }));
    };
    window.fetch = async (input, options) => {
      const address = typeof input === 'string' || input instanceof URL ? input.toString() : input.url;
      const url = new URL(address, pathBase);
      if (url.origin !== 'https://preview.invalid' || !url.pathname.startsWith('/api/')) {
        throw new TypeError('预览只能请求本项目的 /api/ 接口');
      }
      const method = (options?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      let body = null;
      const raw = options?.body ?? (input instanceof Request && !['GET', 'HEAD'].includes(method) ? await input.text() : null);
      if (raw != null) {
        if (typeof raw !== 'string' || raw.length > 70000) throw new TypeError('接口请求必须是 JSON');
        body = JSON.parse(raw);
      }
      return new Promise((resolve) => {
        const id = ++sequence;
        pending.set(id, resolve);
        port.postMessage({ type: 'request', id, method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
      });
    };
    function asset(value, base = pathBase) {
      try {
        const url = new URL(value, base);
        return url.origin === 'https://preview.invalid' ? decodeURIComponent(url.pathname.slice(1)) : '';
      } catch {
        return '';
      }
    }
    function projectImage(value, base = pathBase) {
      const name = asset(value, base);
      if (Object.hasOwn(assetFiles, name) && assetFiles[name] instanceof Blob) {
        if (!objectUrls.has(name)) objectUrls.set(name, URL.createObjectURL(assetFiles[name]));
        return objectUrls.get(name);
      }
      const file = files[name];
      return /\.svg$/i.test(name) && typeof file === 'string' && /<svg[\s>]/i.test(file)
        ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(file) : '';
    }
    function rewriteCss(css, base = pathBase) {
      if (typeof css !== 'string') return css;
      return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, _quote, raw) => {
        const data = projectImage(raw, base);
        return data ? 'url("' + data + '")' : match;
      });
    }
    function projectPage(value) {
      const page = asset(value);
      if (!page.endsWith('.html') || !Object.hasOwn(files, page)) return null;
      const url = new URL(value, pathBase);
      return { page, search: url.search };
    }
    function navigate(value) {
      const route = projectPage(value);
      if (route) port.postMessage({ type: 'navigate', ...route });
    }
    window.previewLocation = Object.freeze({
      pathname: '/' + activePage, search: event.data.search, navigate
    });
    const documentData = new DOMParser().parseFromString(files[activePage] || '', 'text/html');
    const scripts = Array.from(documentData.querySelectorAll('script')).map((original) => {
      const path = original.getAttribute('src');
      return { text: path ? files[asset(path)] : original.textContent, type: original.getAttribute('type') };
    });
    for (const node of documentData.querySelectorAll('base, meta, script, iframe, frame, object, embed, video, audio, source:not(picture > source)')) node.remove();
    const styles = Array.from(documentData.querySelectorAll('style')).map((style) => rewriteCss(style.textContent));
    for (const node of documentData.querySelectorAll('style, link')) {
      if (node.tagName === 'LINK' && node.getAttribute('rel') === 'stylesheet') {
        const name = asset(node.getAttribute('href') || '');
        if (name && typeof files[name] === 'string') styles.push(rewriteCss(files[name], 'https://preview.invalid/' + name));
      }
      node.remove();
    }
    for (const node of documentData.querySelectorAll('img[src], source[src], image[href]')) {
      const attr = node.hasAttribute('src') ? 'src' : 'href';
      const original = node.getAttribute(attr);
      const data = projectImage(original);
      if (node.tagName === 'IMG') node.removeAttribute('data-preview-src');
      if (data) {
        node.setAttribute(attr, data);
        if (node.tagName === 'IMG') node.setAttribute('data-preview-src', asset(original));
      }
    }
    for (const node of documentData.querySelectorAll('[style]')) {
      node.setAttribute('style', rewriteCss(node.getAttribute('style')));
    }
    for (const node of documentData.querySelectorAll('a')) {
      const href = node.getAttribute('href') || '#';
      node.removeAttribute('target');
      node.removeAttribute('ping');
      node.removeAttribute('download');
      node.removeAttribute('href');
      node.removeAttribute('xlink:href');
      if (href.startsWith('#')) node.setAttribute('href', href);
      else if (projectPage(href)) {
        node.setAttribute('href', '#');
        node.setAttribute('data-preview-href', href);
      }
    }
    document.addEventListener('click', (event) => {
      const link = event.target?.closest?.('a');
      if (!link) return;
      const href = link.getAttribute('data-preview-href') || link.getAttribute('href');
      if (!href || (href.startsWith('#') && !link.hasAttribute('data-preview-href'))) return;
      event.preventDefault();
      navigate(href);
    }, true);
    document.addEventListener('submit', (event) => event.preventDefault());
    document.title = documentData.title;
    for (const attribute of documentData.documentElement.attributes) {
      if (['lang', 'dir', 'class'].includes(attribute.name)) document.documentElement.setAttribute(attribute.name, attribute.value);
    }
    for (const attribute of documentData.body.attributes) {
      if (['id', 'class', 'style'].includes(attribute.name) || attribute.name.startsWith('data-')) document.body.setAttribute(attribute.name, attribute.value);
    }
    for (const css of styles) {
      const style = document.createElement('style');
      style.textContent = css;
      document.head.append(style);
    }
    document.body.replaceChildren(...documentData.body.childNodes);
    if (event.data.references) installPreviewReference(port);
    for (const script of scripts) {
      if (typeof script.text !== 'string' || ![null, '', 'text/javascript', 'module'].includes(script.type)) continue;
      const element = document.createElement('script');
      element.nonce = nonce;
      if (script.type === 'module') element.type = 'module';
      element.textContent = script.text;
      document.body.append(element);
    }
    document.dispatchEvent(new Event('DOMContentLoaded'));
    document.documentElement.dataset.builderPreviewReady = 'true';
  });
}

export function createPreviewDocument({ allowExternalImages = false } = {}) {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(18)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const imageSources = allowExternalImages ? 'data: https: blob:' : 'data: blob:';
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="referrer" content="no-referrer">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-' + nonce +
    '\'; style-src \'unsafe-inline\'; img-src ' + imageSources + '; font-src data: blob:; form-action \'none\'; base-uri \'none\'">' +
    '<body><script nonce="' + nonce + '">(' + frameHost.toString() + ')(' + JSON.stringify(nonce) + ',' + installPreviewStorage + ',' + installPreviewReference + ');<\/script></body></html>';
}

export function previewSiteBridge({ root, path, origin, references }, installStorage, installReference) {
  let port;
  let pages;
  let painted = false;
  const pending = new Map();
  const bridge = { postMessage: data => port.postMessage(data) };
  function connect() {
    port?.close();
    const { port1, port2 } = new MessageChannel();
    port = port1;
    port.onmessage = ({ data }) => {
      if (data.type === 'manage-navigation') {
        pages = new Set(data.pages);
        if (painted) bridge.postMessage({ type: 'painted' });
        return;
      }
      const resolve = pending.get(data.id);
      if (!resolve) return;
      pending.delete(data.id);
      resolve(new Response([204, 205, 304].includes(data.status) ? null : JSON.stringify(data.body), {
        status: data.status, headers: { 'content-type': 'application/json' }
      }));
    };
    parent.postMessage({ type: 'builder-preview-site', root, page: path, href: location.href }, origin, [port2]);
  }
  connect();
  const settledStyles = new WeakSet();
  const pendingStyles = new Set();
  function markPainted() {
    document.removeEventListener('load', settleStyle, true);
    document.removeEventListener('error', settleStyle, true);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      painted = true;
      if (pages) bridge.postMessage({ type: 'painted' });
    }));
  }
  function settleStyle({ target }) {
    if (!(target instanceof HTMLLinkElement)) return;
    settledStyles.add(target);
    if (pendingStyles.delete(target) && !pendingStyles.size) markPainted();
  }
  document.addEventListener('load', settleStyle, true);
  document.addEventListener('error', settleStyle, true);
  document.addEventListener('DOMContentLoaded', () => {
    for (const link of document.querySelectorAll('link[rel~="stylesheet"][href]')) {
      if (!link.disabled && !link.relList.contains('alternate') && (!link.media || matchMedia(link.media).matches) &&
          !settledStyles.has(link)) pendingStyles.add(link);
    }
    if (!pendingStyles.size) markPainted();
  }, { once: true });
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      for (const resolve of pending.values()) resolve(new Response(null, { status: 409 }));
      pending.clear();
      connect();
    }
  });

  const saved = Object.create(null);
  try {
    const previous = window.name.length <= 2000000 && JSON.parse(window.name);
    if (previous?.root === root) {
      for (const [key, value] of Object.entries(previous.storage ?? {}).slice(0, 12)) {
        if (key.length <= 100 && typeof value === 'string' && value.length <= 24000) saved[key] = value;
      }
    }
  } catch { /* Direct navigation starts without saved state. */ }
  installStorage({ postMessage({ key, value }) {
    if (value === null) delete saved[key];
    else saved[key] = value;
    window.name = JSON.stringify({ root, storage: saved });
    bridge.postMessage({ type: 'storage', key, value });
  } }, saved);

  const site = new URL(root, origin);
  const projectUrl = (value) => {
    let url;
    try { url = new URL(value, location.href); } catch { return null; }
    if (url.origin !== origin) return null;
    if (url.pathname.startsWith(root)) return url;
    if (String(value).startsWith('/') && !String(value).startsWith('//')) {
      return new URL(root + url.pathname.slice(1) + url.search + url.hash, site);
    }
    return null;
  };
  function stageNavigation(url) {
    if (!pages || url.pathname + url.search === location.pathname + location.search) return false;
    let page;
    try { page = decodeURIComponent(url.pathname.slice(root.length)); } catch { return false; }
    if (!pages.has(page)) return false;
    bridge.postMessage({ type: 'navigate', href: url.href });
    return true;
  }
  function navigate(value) {
    const url = projectUrl(value);
    if (url && /\.html$/.test(url.pathname) && !stageNavigation(url)) location.assign(url.href);
  }
  window.previewLocation = Object.freeze({ pathname: '/' + path, search: location.search, navigate });
  document.addEventListener('click', event => {
    const link = event.target?.closest?.('a[href], area[href]');
    if (!link) return;
    const href = link.getAttribute('href');
    const url = projectUrl(href);
    if (!url) event.preventDefault();
    else if (new URL(href, location.href).href !== url.href) link.setAttribute('href', url.href);
  }, true);
  window.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const href = event.target?.closest?.('a[href], area[href]')?.getAttribute('href');
    const url = href && projectUrl(href);
    if (url && stageNavigation(url)) event.preventDefault();
  });
  document.addEventListener('submit', event => event.preventDefault());
  if (references) document.addEventListener('DOMContentLoaded', () => installReference(bridge), { once: true });

  const nativeFetch = window.fetch.bind(window);
  let sequence = 0;
  window.fetch = async (input, options) => {
    const address = input instanceof Request ? input.url : String(input);
    const url = projectUrl(address);
    if (!url) throw new TypeError('预览只能请求本项目的文件和接口');
    const pathname = '/' + url.pathname.slice(root.length);
    const method = (options?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (!pathname.startsWith('/api/')) {
      if (!['GET', 'HEAD'].includes(method)) throw new TypeError('预览文件只支持读取');
      return nativeFetch(url, { ...(input instanceof Request ? { signal: input.signal } : {}), ...options, method, credentials: 'omit' });
    }
    const raw = options?.body ?? (input instanceof Request && !['GET', 'HEAD'].includes(method) ? await input.text() : null);
    if (raw != null && (typeof raw !== 'string' || raw.length > 70000)) throw new TypeError('接口请求必须是 JSON');
    const body = raw == null ? null : JSON.parse(raw);
    return new Promise(resolve => {
      const id = ++sequence;
      pending.set(id, resolve);
      port.postMessage({ type: 'request', id, method, path: pathname, query: Object.fromEntries(url.searchParams), body });
    });
  };
}
