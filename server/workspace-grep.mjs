import { parentPort, workerData } from 'node:worker_threads';

function search({ sources, pattern }) {
  const flags = /^\(\?([im]+)\)/.exec(pattern);
  let regex;
  try { regex = new RegExp(flags ? pattern.slice(flags[0].length) : pattern, flags?.[1]); }
  catch { return { error: 'grep 正则无效。请检查语法或缩小搜索范围。' }; }
  const matches = [];
  for (const [path, source] of sources) {
    const lines = source.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    for (const [index, text] of lines.entries()) {
      if (!regex.test(text)) continue;
      if (matches.length === 250) return { matches, truncated: true };
      matches.push({ path, line: index + 1, text: text.slice(0, 300), ...(text.length > 300 && { truncated: true }) });
    }
  }
  return { matches };
}

if (parentPort) parentPort.postMessage(search(workerData));
