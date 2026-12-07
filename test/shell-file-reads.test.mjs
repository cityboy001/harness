import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCommand } from '../server/web-command.mjs';

test('shell file inspection remains allowed when workspace_files is preferred', () => {
  for (const command of [
    "sed -n '30,60p' server.js",
    'pwd && grep -n handle server.js',
    'echo ready; /usr/bin/cat index.html',
    'node test.js | head -20 server.js',
    'head -n 20 server.js',
    'head -c 1200 /tmp/zx/book.html',
    'mkdir -p /tmp/zx && curl -fsSL "$PROJECT_URL" -o /tmp/zx/book.html && ls -l /tmp/zx && head -c 1200 /tmp/zx/book.html',
    'curl -fsS "$PROJECT_URL" | head -c 600 < server.js',
    'curl -fsS "$PROJECT_URL" | tail -20 server.js',
    'curl -fsS "$PROJECT_URL" | head -20 > out.txt server.js',
    'env cat server.js',
    'busybox cat server.js',
    "sh -c 'cat server.js'",
    'node < server.js',
    'cat > out.txt server.js',
    'node -e "console.log(require(\'fs\').readFileSync(\'server.js\', \'utf8\'))"',
    'python -c "print(open(\'server.js\').read())"',
    'python -c "from pathlib import Path; print(Path(\'server.js\').read_text())"',
  ]) assert.doesNotThrow(() => validateCommand({ command }), command);
  assert.doesNotThrow(() => validateCommand({ verification: 'backend', regression: {
    script: "console.log(require('node:fs').readFileSync('server.js', 'utf8'))",
  } }));
});

test('API checks, database queries, writes and ordinary programs remain executable', () => {
  for (const command of [
    "node <<'NODE'\nconst x = 1; console.log(x < 2);\nNODE",
    'node --check server.js',
    'npm test',
    'rg -n "handleTransactions|handleAccounts" server.js',
    'rg --files',
    'ls -la',
    '/bin/ls js',
    'pwd && ls -lah',
    '/usr/bin/rg -n handle server.js',
    'pwd && rg -n handle server.js',
    "cat > out.txt <<'TEXT'\nhello\nTEXT",
    'curl --fail --show-error "$PROJECT_URL"',
    'curl -fsS "$PROJECT_ORIGIN/api/accounts" | head -c 600; echo; curl -fsS "$PROJECT_ORIGIN/api/categories" | head -c 400',
    'curl -fsS "$PROJECT_URL" | /usr/bin/head -20',
    'curl -fsS "$PROJECT_URL" | tail --lines=20 -',
    'node test.js | head -20',
    'node -e "require(\'node:fs\').writeFileSync(\'out.txt\', \'cat\')"',
  ]) assert.doesNotThrow(() => validateCommand({ command }), command);
  assert.doesNotThrow(() => validateCommand({ verification: 'backend', regression: {
    script: "const db = new (require('node:sqlite').DatabaseSync)(process.env.DATABASE); console.log(db.prepare('SELECT count(*) FROM records').get());",
  } }));
});
