import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedShellSourcePaths } from '../server/source-read-command.mjs';

const originals = new Map([['app.css', '.nav{}'], ['index.html', '<nav></nav>']]);

test('repeated read-only shell pipelines can use already loaded source', () => {
  for (const command of [
    'tail -80 app.css',
    "wc -l app.css; sed -n '180,227p' app.css",
    'wc -l app.css; echo ===; sed -n 180,227p app.css | cut -c1-160',
    "sed -n '181,227p' app.css; echo ---; cat -n app.css | sed -n '1,40p'",
    'grep -n "@media\\|sidebar" -A6 app.css | head -40',
    "awk 'NR>=200 && NR<=260' app.css",
    'cat app.css\n'
  ]) assert.deepEqual(cachedShellSourcePaths(command, originals), ['app.css'], command);
  assert.deepEqual(cachedShellSourcePaths('grep -n nav index.html app.css', originals), ['index.html', 'app.css']);
});

test('commands with writes, external inputs or unknown shell syntax still run in the workspace', () => {
  for (const command of [
    'cat app.css > /tmp/backup.css',
    'cat -n app.css | tee app.css',
    "sed -ni '1,40p' app.css",
    "awk 'BEGIN{system(\"pwd\")}' app.css",
    'cat app.css; cat /tmp/screenshot.png',
    'grep -f /tmp/patterns app.css',
    'cat "$(echo app.css)"',
    'cd /tmp && cat app.css'
  ]) assert.deepEqual(cachedShellSourcePaths(command, originals), [], command);
});
