const projectSourceRead = /readFile(?:Sync)?\s*\(\s*['"]((?:[\w.-]+\/){0,3}[\w.-]+\.(?:html|css|js|json|svg|png|jpe?g|webp|gif))['"]/i;

// node 读取项目源码应走 inspect_source，避免用正则扫描整份文件。
export function shellReadsProjectSource(command) {
  return typeof command === 'string' && projectSourceRead.test(command) && !/\b(?:PROJECT_URL|DATABASE)\b|\bfetch\s*\(/.test(command);
}

// Recognize only literal, read-only commands whose inputs are already in the source context.
export function cachedShellSourcePaths(command, knownSources) {
  const token = /[ \t\r]+|\r?\n|&&|;|\||'[^'\r\n]*'|"(?:\\[^\r\n]|[^"\\\r\n])*"|[\w./:,+=-]+/gy;
  const paths = new Set();
  let words = [];
  let piped = false;
  let end = 0;

  function stage() {
    const [program, ...args] = words;
    words = [];
    if (!program) return false;
    let operands;
    switch (program) {
      case 'cat':
        operands = args.filter(arg => arg !== '/dev/null' && !/^-[nbA]+$/.test(arg));
        if (!operands.length && args.includes('/dev/null')) return true;
        break;
      case 'nl':
        operands = args.filter(arg => !/^(?:-ba|-v\d+)$/.test(arg));
        break;
      case 'wc':
        operands = args.filter(arg => !/^-[lwc]+$/.test(arg));
        break;
      case 'cut':
        if (!/^-c\d+(?:-\d*)?$/.test(args[0])) return false;
        operands = args.slice(1);
        break;
      case 'tail':
      case 'head': {
        const index = args[0] === '-n' && /^[+-]?\d+$/.test(args[1]) ? 2 : /^-\d+$/.test(args[0]) ? 1 : 0;
        operands = args.slice(index);
        break;
      }
      case 'sed':
        if (piped && args.length === 1 && args[0] === 's/^/ /') return true;
        if (args[0] !== '-n' || !/^(?:\d+|\$)(?:,(?:\d+|\$))?p$/.test(args[1])) return false;
        operands = args.slice(2);
        break;
      case 'awk':
        if (!/^F?NR\s*[<>=]+\s*\d+(?:\s*&&\s*F?NR\s*[<>=]+\s*\d+)?$/.test(args[0])) return false;
        operands = args.slice(1);
        break;
      case 'grep': {
        const values = [];
        for (let i = 0; i < args.length; i++) {
          const arg = args[i];
          if (arg === '--') { values.push(...args.slice(i + 1)); break; }
          if (/^-[ABC]$/.test(arg) && /^\d+$/.test(args[i + 1])) i++;
          else if (/^-[inEFwvx]+$/.test(arg) || /^-[ABC]\d+$/.test(arg)) continue;
          else if (arg.startsWith('-')) return false;
          else values.push(arg);
        }
        if (!values.length) return false;
        operands = values.slice(1);
        break;
      }
      case 'echo':
        return !piped && args.length === 1 && /^[-=]+$/.test(args[0]);
      default:
        return false;
    }
    if (!operands.length && !piped) return false;
    for (const name of operands) {
      const path = name.replace(/^\.\//, '');
      if (typeof knownSources.get(path) !== 'string') return false;
      paths.add(path);
    }
    return true;
  }

  for (const match of command.matchAll(token)) {
    const value = match[0];
    end = match.index + value.length;
    if (/^[ \t\r]+$/.test(value)) continue;
    if (value === '|' || value === ';' || value === '&&' || /\n/.test(value)) {
      if (!words.length && /\n/.test(value) && !piped) continue;
      if (!stage()) return [];
      piped = value === '|';
      continue;
    }
    if (value.startsWith('"') && /[$`]/.test(value)) return [];
    const before = command[match.index - 1];
    if (before && !/\s|[|;&]/.test(before)) return [];
    words.push(value[0] === '"' || value[0] === "'" ? value.slice(1, -1) : value);
  }
  if (end !== command.length || (words.length ? !stage() : piped)) return [];
  return [...paths];
}
