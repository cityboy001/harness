import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DomUtils, parseDocument } from 'htmlparser2';
import { installPreviewReference, installPreviewStorage, previewSiteBridge } from '../src/preview-document.js';
import { isPrivateProjectPath, projectFileMime, projectFilePath, textProjectFile } from './project-files.mjs';
import { PublicError } from './models.mjs';
import { previewFileType } from './native-preview.mjs';

// Opaque iframes do not send the workbench's SameSite cookie with subresource requests.
export function makePreviewAccess() {
  const secret = randomBytes(32);
  const sign = (project, revision, session) =>
    createHmac('sha256', secret).update(JSON.stringify([project, revision, session])).digest('base64url');
  return {
    issue(project, revision, session) {
      const encoded = Buffer.from(session, 'hex').toString('base64url');
      return encoded + '.' + sign(project, revision, encoded);
    },
    verify(project, revision, access) {
      if (!/^[a-zA-Z0-9_-]{43}\.[a-zA-Z0-9_-]{43}$/.test(access)) return null;
      const [session, signature] = access.split('.');
      return timingSafeEqual(Buffer.from(signature), Buffer.from(sign(project, revision, session)))
        ? Buffer.from(session, 'base64url').toString('hex') : null;
    },
  };
}

const scopedUrl = (value, root) => value.startsWith('/') && !value.startsWith('//') ? root + value.slice(1) : value;
const scopedCss = (value, root) => value.replace(
  /(url\(\s*['"]?|@import\s+['"])(\/(?![\/\\])[^"'()\s]+)/gi,
  (_, prefix, path) => prefix + scopedUrl(path, root),
);

function previewHtml(html, { root, path, origin, nonce, references }) {
  const document = parseDocument(html);
  for (const element of DomUtils.findAll(() => true, document.children)) {
    const { name, attribs } = element;
    if (['base', 'frame', 'iframe', 'object', 'embed'].includes(name) ||
        (name === 'meta' && Object.hasOwn(attribs, 'http-equiv'))) {
      DomUtils.removeElement(element);
      continue;
    }
    if (name === 'script' && !Object.hasOwn(attribs, 'src')) attribs.nonce = nonce;
    for (const attr of ['src', 'href', 'xlink:href', 'poster']) {
      if (attribs[attr]) attribs[attr] = scopedUrl(attribs[attr], root);
    }
    if (attribs.srcset) attribs.srcset = attribs.srcset.replace(/(^|,\s*)(data:[^\s]+|\/(?![\/\\])[^,\s]+)/gi,
      (_, separator, url) => separator + scopedUrl(url, root));
    if (attribs.style) attribs.style = scopedCss(attribs.style, root);
    if (name === 'style') {
      for (const child of element.children) {
        if (child.type === 'text') child.data = scopedCss(child.data, root);
      }
    }
    if (name === 'a' || name === 'area') {
      delete attribs.target;
      delete attribs.ping;
      delete attribs.download;
    }
  }
  const options = JSON.stringify({ root, path, origin, references }).replaceAll('<', '\\u003c');
  const script = parseDocument('<script nonce="' + nonce + '">(' + previewSiteBridge + ')(' +
    [options, installPreviewStorage, installPreviewReference].join(',') + ');</script>').children[0];
  const htmlElement = document.children.find(node => node.name === 'html');
  const container = htmlElement ?? document;
  const head = container.children.find(node => node.name === 'head');
  const first = (head ?? container).children.find(node => node.type !== 'directive');
  if (first) DomUtils.prepend(first, script);
  else DomUtils.appendChild(head ?? container, script);
  return DomUtils.getOuterHTML(document, { encodeEntities: 'utf8' });
}

export async function sendPreviewSiteFile(reply, store, version, { root, path, origin, references = false }) {
  if (!projectFilePath.test(path) || isPrivateProjectPath(path)) {
    throw new PublicError(404, '找不到该版本的文件。');
  }
  const file = await store.readPreviewFile(version, path);
  if (file === null) throw new PublicError(404, '找不到该版本的文件。');
  const extension = path.split('.').at(-1).toLowerCase();
  if (textProjectFile.test(path) && typeof file === 'string') {
    let content = file;
    if (extension === 'html') {
      const nonce = randomBytes(18).toString('hex');
      const assets = origin + root;
      // The response also needs the sandbox when the URL is opened directly.
      reply.header('Content-Security-Policy', [
        "sandbox allow-scripts allow-forms", "frame-ancestors 'self'", "default-src 'none'",
        "script-src 'nonce-" + nonce + "' " + assets, "style-src 'unsafe-inline' " + assets,
        'img-src data: https: blob: ' + assets, 'font-src data: blob: ' + assets,
        'connect-src ' + assets, "form-action 'none'", "base-uri 'none'",
      ].join('; '));
      content = previewHtml(content, { root, path, origin, nonce, references });
    } else if (extension === 'css') content = scopedCss(content, root);
    else if (extension === 'svg') {
      reply.header('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    }
    return reply.header('Access-Control-Allow-Origin', 'null').type(previewFileType(path)).send(content);
  }
  if (!Buffer.isBuffer(file)) throw new PublicError(404, '找不到该版本的文件。');
  const mime = projectFileMime(path);
  if (!/^(?:image|font)\//.test(mime)) reply.header('Content-Disposition', 'attachment');
  return reply.header('Access-Control-Allow-Origin', 'null').type(mime).send(file);
}
