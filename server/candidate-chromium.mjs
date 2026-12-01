import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

async function listening(cdp) {
  try {
    return (await fetch(cdp + '/json/version', { signal: AbortSignal.timeout(300) })).ok;
  } catch { return false; }
}

export async function stopChromium(cdp) {
  if (!await listening(cdp)) return;
  const browser = await chromium.connectOverCDP(cdp, { timeout: 1500 });
  try {
    const client = await browser.newBrowserCDPSession();
    await client.send('Browser.close').catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }
  for (let i = 0; i < 30 && await listening(cdp); i++) await delay(100);
  if (await listening(cdp)) throw new Error('Chromium 未关闭。');
}

async function startChromium(env) {
  if (await listening(env.CDP)) return;
  const log = await open(join(env.HOME, 'chromium.log'), 'a');
  const child = spawn(env.CHROMIUM, ['--headless', '--no-sandbox', '--disable-dev-shm-usage',
    '--disable-gpu', '--no-first-run', '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + new URL(env.CDP).port, '--user-data-dir=' + join(env.HOME, 'profile'),
    env.PROJECT_URL], { detached: true, stdio: ['ignore', log.fd, log.fd], windowsHide: true });
  const started = new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  try { await started; } finally { await log.close(); }
  child.unref();
  for (let i = 0; i < 70 && child.exitCode === null; i++) {
    if (await listening(env.CDP)) return;
    await delay(100);
  }
  child.kill();
  throw new Error('Chromium 未能启动。请检查 HOME 中的 chromium.log。');
}

if (import.meta.main) {
  try {
    if (process.argv[2] === 'start') await startChromium(process.env);
    else if (process.argv[2] === 'stop') await stopChromium(process.env.CDP);
    else throw new Error('Usage: node "$BROWSER_CTL" start|stop');
    console.log(process.env.CDP);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
