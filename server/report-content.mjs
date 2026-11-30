import sanitizeHtml from 'sanitize-html';
import { readFileSync } from 'node:fs';
import { PublicError } from './models.mjs';
import { webUrl } from './research-network.mjs';
import { removeTableCharts, showReportCharts } from './report-charts.mjs';

const maxReportBytes = 120000;
const reportStyles = readFileSync(new URL('../src/report-content.css', import.meta.url), 'utf8');
const reportTags = [
  'header', 'section', 'figure', 'figcaption', 'meter', 'h1', 'h2', 'h3', 'h4', 'p', 'div', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'a',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'
];
const reportClasses = {
  header: ['report-cover'], section: ['report-metrics', 'report-sources'], figure: ['report-chart', 'report-table-chart'],
  div: ['report-metric', 'report-bar'], p: ['report-lead'], ol: ['report-timeline']
};
const reportAttributes = Object.fromEntries(Object.keys(reportClasses).map(tag => [tag, ['class']]));

export function cleanReport(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxReportBytes) {
    throw new PublicError(422, '报告内容无效或超过大小上限。');
  }
  const html = removeTableCharts(sanitizeHtml(value.trim().replace(/^```(?:html)?\s*|\s*```$/gi, ''), {
    allowedTags: reportTags,
    allowedAttributes: { ...reportAttributes, section: ['class', 'aria-label'], a: ['href', 'rel', 'target'], th: ['colspan', 'rowspan'],
      td: ['colspan', 'rowspan'], meter: ['min', 'max', 'value', 'aria-label'] },
    allowedClasses: reportClasses,
    nonTextTags: ['head', 'script', 'style', 'textarea', 'option', 'xmp', 'iframe', 'svg', 'math', 'noscript', 'template'],
    transformTags: {
      a: (_tag, attributes) => {
        const url = webUrl(attributes.href);
        return url
          ? { tagName: 'a', attribs: { href: url.href, rel: 'noopener noreferrer', target: '_blank' } }
          : { tagName: 'span', attribs: {} };
      }
    }
  }));
  if (Buffer.byteLength(html) > maxReportBytes || !html.replace(/<[^>]+>|&nbsp;/g, '').trim()) {
    throw new PublicError(422, '报告正文为空或超过大小上限。');
  }
  return html;
}

export function reportDocument(html) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>调研报告</title>
<style>
${reportStyles}
body { margin: 0; padding: clamp(.75rem, 4vw, 3rem); background: #eef2f4; }
.report-sheet { container-type: inline-size; max-width: 48rem; margin: auto; padding: clamp(1.15rem, 5vw, 3.5rem); background: #fff; border: 1px solid #dbe4e7; border-radius: 11px; box-shadow: 0 12px 32px #243c4d0e; }
@page { margin: 17mm; }
@media print { body { padding: 0; background: #fff; } .report-sheet { max-width: none; padding: 0; border: 0; box-shadow: none; } }
</style>
</head>
<body><main class="report-sheet"><article class="report-content">${showReportCharts(html)}</article></main></body>
</html>`;
}
