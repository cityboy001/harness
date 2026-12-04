import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { isPublicAddress, PublicError } from './models.mjs';

export function webUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Invalid URLs are handled by the caller. */ }
}

const certificateReasons = new Map([
  ['ERR_TLS_CERT_ALTNAME_INVALID', '证书与域名不匹配'],
  ['CERT_HAS_EXPIRED', '证书已过期'],
  ['CERT_NOT_YET_VALID', '证书尚未生效'],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', '网站使用自签名证书'],
  ['SELF_SIGNED_CERT_IN_CHAIN', '证书链含不受信任的自签名证书'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', '无法验证证书链'],
  ['UNABLE_TO_GET_ISSUER_CERT', '无法找到证书签发机构'],
  ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', '无法验证证书签发机构'],
  ['CERT_UNTRUSTED', '证书不受信任']
]);

class PageCertificateError extends PublicError {
  constructor(url, address, reason) {
    super(502, '网站的 HTTPS 证书无法通过验证（' + reason + '）。');
    this.url = url;
    this.address = address;
  }
}

export async function resolvePublicPageAddresses(url, signal) {
  signal.throwIfAborted();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.port || (!host.includes('.') && !isIP(host))) {
    throw new PublicError(400, '仅支持公开 HTTPS 地址（默认端口）。');
  }
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    lookup(host, { all: true }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new PublicError(403, '仅支持解析到公网 IP 的地址，已阻止读取。');
  }
  return addresses;
}

async function requestPage(url, { method, maxBytes, signal, approvedAddress }) {
  const addresses = await resolvePublicPageAddresses(url, signal);
  const pinned = approvedAddress
    ? addresses.find(({ address }) => address === approvedAddress)
    : addresses.find(({ family }) => family === 4) ?? addresses[0];
  if (!pinned) throw new PublicError(409, '网站地址已变化，请重新发起读取。');
  return new Promise((resolve, reject) => {
    const call = request(url, {
      method, signal, agent: false, rejectUnauthorized: !approvedAddress,
      headers: { 'Accept-Encoding': 'identity', 'User-Agent': 'ResearchWorkbench/1.0' },
      // Connect to the validated IP while retaining the original hostname for HTTP and TLS.
      lookup(_host, options, callback) {
        if (options.all) callback(null, [pinned]);
        else callback(null, pinned.address, pinned.family);
      }
    }, async (response) => {
      try {
        const status = response.statusCode;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          return resolve({ redirect: response.headers.location });
        }
        const contentType = response.headers['content-type'] ?? '';
        let size = 0;
        let truncated = false;
        const chunks = [];
        for await (const chunk of response) {
          const remaining = maxBytes - size;
          if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining));
            truncated = true;
            break;
          }
          size += chunk.length;
          chunks.push(chunk);
        }
        const encoding = contentType.match(/charset\s*=\s*"?([\w-]+)/i)?.[1] ?? 'utf-8';
        let decoder;
        try { decoder = new TextDecoder(encoding); } catch { decoder = new TextDecoder(); }
        resolve({ url: url.href, status, contentType, body: decoder.decode(Buffer.concat(chunks)), truncated });
      } catch (error) {
        reject(error);
      } finally {
        response.destroy();
      }
    });
    call.on('error', error => {
      const reason = certificateReasons.get(error.code);
      reject(reason ? new PageCertificateError(url.href, pinned.address, reason) : error);
    });
    call.end();
  });
}

export async function fetchPublicPage(value, { method = 'GET', maxBytes = 1500000, signal: jobSignal, approveCertificate }) {
  if (!['GET', 'HEAD'].includes(method)) throw new Error('仅支持 GET 和 HEAD 请求。');
  let timeout = AbortSignal.timeout(10000);
  async function requestHop(url, approvedAddress) {
    const signal = jobSignal ? AbortSignal.any([jobSignal, timeout]) : timeout;
    signal.throwIfAborted();
    try {
      return await requestPage(url, { method, maxBytes, signal, approvedAddress });
    } catch (error) {
      jobSignal?.throwIfAborted();
      timeout.throwIfAborted();
      throw error;
    }
  }
  let url = webUrl(value);
  if (!url) throw new PublicError(400, '网址无效，或网址中包含登录凭据。');
  for (let hop = 0; url && hop < 4; hop++) {
    url.hash = '';
    let page;
    try {
      page = await requestHop(url);
    } catch (error) {
      if (!(error instanceof PageCertificateError) || !approveCertificate) throw error;
      await approveCertificate({ url: error.url, reason: error.message }, jobSignal);
      jobSignal?.throwIfAborted();
      timeout = AbortSignal.timeout(10000);
      // The confirmation authorizes only one request to this URL and already-checked IP.
      page = await requestHop(url, error.address);
    }
    if (!page.redirect) return page;
    try { url = webUrl(new URL(page.redirect, url).href); } catch { url = undefined; }
    if (!url) throw new PublicError(502, '网站返回了无效或不受支持的重定向地址。');
  }
  throw new PublicError(502, '网页重定向次数过多。');
}
