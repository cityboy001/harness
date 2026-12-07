import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { chromium } from 'playwright-core';
import { createCandidateWorkspace } from './candidate-workspace.mjs';
import { browserScriptDefaultTimeoutMs, compareLayout, maxAcceptanceActions, maxScreenshotBytes, normalizeBrowserContext, previewActions, previewTestActions, relativeLayout } from './generation-browser.mjs';
import { workspaceSourceDigest } from './workspace-source.mjs';
import { readWorkspaceFrames, writeWorkspaceFrame } from './workspace-wire.mjs';

const actionTimeout = 2200;
const maxInspectSamples = 4;

async function snapshot(target) {
  const aria = await target.ariaSnapshot({ timeout: actionTimeout });
  return (aria.trim() ? aria : await target.evaluate((element) => (element.innerText ?? '').slice(0, 4500),
    undefined, { timeout: actionTimeout })).slice(0, 4500);
}

function locate(frame, selector) {
  return typeof selector === 'object'
    ? frame.getByRole(selector.role, { name: selector.name, exact: true })
    : frame.locator(selector || 'body');
}

const describeSelector = selector => typeof selector === 'object' ? JSON.stringify(selector) : selector;
const framePage = frame => decodeURIComponent(new URL(frame.url()).pathname.slice(1)) || 'index.html';

async function visibleControls(scope, { matches = false } = {}) {
  return scope.evaluateAll((roots, matches) => {
    const interactive = 'button, input, select, textarea, a, [role="button"]';
    const nodes = matches ? roots : [...new Set(roots.flatMap(root =>
      [...(root.matches(interactive) ? [root] : []), ...root.querySelectorAll(interactive)]))];
    return nodes.filter(node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible')
      .slice(0, 20).map(node => {
        const tag = node.tagName.toLowerCase();
        const candidates = node.id ? ['#' + CSS.escape(node.id)] : [];
        for (const attr of ['data-testid', 'data-date', 'aria-label', 'name', 'href']) {
          const value = node.getAttribute(attr);
          if (value && value.length <= 100) candidates.push(tag + '[' + attr + '="' + CSS.escape(value) + '"]');
        }
        const selector = candidates.find(candidate => candidate.length <= 240 && document.querySelectorAll(candidate).length === 1);
        return {
          tag, id: node.id.slice(0, 100), class: node.getAttribute('class')?.slice(0, 100),
          name: node.getAttribute('name')?.slice(0, 100),
          href: (node.getAttribute('data-preview-href') || node.getAttribute('href'))?.slice(0, 140),
          label: (node.getAttribute('aria-label') || node.textContent || '').trim().slice(0, 100),
          ...(selector && { selector }),
          ...(node.matches('input:not([type="password"]), textarea, select') && { value: node.value.slice(0, 300) })
        };
      });
  }, matches);
}

// Let Chromium use its own visibility rules, then require an unchanged rectangle over several frames.
async function waitForStableTarget(target, timeout) {
  return target.evaluate((element, duration) => new Promise((resolve, reject) => {
    let lastBox, stableSince, reason = '等待元素可见';
    let request;
    const timer = setTimeout(() => {
      cancelAnimationFrame(request);
      reject(new Error('等待目标超时。' + reason));
    }, duration);
    function check(now) {
      const { x, y, width, height } = element.getBoundingClientRect();
      const visible = element.isConnected && width > 0 && height > 0 &&
        (element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true);
      const box = visible && [x, y, width, height];
      if (!visible) {
        reason = '目标或祖先仍不可见，请检查 display、visibility 和 opacity。';
        stableSince = undefined;
      } else {
        reason = '目标位置或尺寸尚未稳定，请检查动画和过渡。';
        stableSince = lastBox && lastBox.every((value, index) => Math.abs(value - box[index]) < 0.25)
          ? stableSince ?? now : now;
        if (now - stableSince >= 120) {
          clearTimeout(timer);
          resolve();
          return;
        }
      }
      lastBox = box;
      request = requestAnimationFrame(check);
    }
    request = requestAnimationFrame(check);
  }), timeout, { timeout });
}

async function measureLayout(frame, step) {
  return frame.locator('html[data-builder-preview-ready]').evaluate(async (root, { scope, selector, reference, metric }) => {
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const unique = (parent, css, label, missingHint) => {
      const matches = parent.querySelectorAll(css);
      if (matches.length !== 1) throw new Error(`${label} ${css} 匹配到 ${matches.length} 个元素，需要唯一匹配。` +
        (!matches.length ? missingHint?.() ?? '' : ''));
      return matches[0];
    };
    const rect = (element, label) => {
      const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (![left, top, right, bottom, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
          style.visibility !== 'visible' || style.display === 'none' || style.opacity === '0' ||
          element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) {
        throw new Error(`${label}没有可测量的可见边界。`);
      }
      return { left, top, right, bottom, width, height };
    };
    const read = () => {
      const container = scope ? unique(root.ownerDocument, scope, '组件容器') : root;
      const inset = metric === 'leftInset' || metric === 'rightInset' || metric === 'topInset' || metric === 'bottomInset';
      const missingHint = inset && scope ? () => root.ownerDocument.querySelector(selector)
          ? '目标存在于页面，但不在 ' + scope + ' 内。比较两个独立元素的间距时，使用 verticalSpacing 或 horizontalSpacing，并将容器改填 reference。'
          : '' : undefined;
      const target = unique(container, selector, scope ? '容器内目标' : '页面内目标', missingHint);
      const other = reference ? unique(container, reference, scope ? '容器内参考元素' : '页面内参考元素') : null;
      if (target === other) throw new Error('目标与参考元素必须不同。');
      return [rect(container, '组件容器'), rect(target, '目标'), other ? rect(other, '参考元素') : null];
    };
    const deadline = performance.now() + 1800;
    let previous;
    let stable;
    let measurementError;
    while (performance.now() < deadline) {
      await nextFrame();
      try {
        const current = read();
        if (previous && JSON.stringify(current) === JSON.stringify(previous)) {
          stable = current;
          break;
        }
        previous = current;
        measurementError = undefined;
      } catch (error) {
        if (error.name === 'SyntaxError') throw error;
        measurementError = error;
        previous = undefined;
      }
    }
    if (!stable) throw measurementError ?? new Error('元素边界仍在变化，无法取得稳定的布局测量。');
    const [boundary, subject, referenceRect] = stable;
    const anchor = referenceRect ?? boundary;
    const values = {
      leftInset: subject.left - boundary.left, rightInset: boundary.right - subject.right,
      topInset: subject.top - boundary.top, bottomInset: boundary.bottom - subject.bottom,
      horizontalGap: subject.left - anchor.right, verticalGap: subject.top - anchor.bottom,
      horizontalSpacing: Math.max(subject.left - anchor.right, anchor.left - subject.right),
      verticalSpacing: Math.max(subject.top - anchor.bottom, anchor.top - subject.bottom),
      leftAlignment: Math.abs(subject.left - anchor.left), rightAlignment: Math.abs(subject.right - anchor.right),
      topAlignment: Math.abs(subject.top - anchor.top), bottomAlignment: Math.abs(subject.bottom - anchor.bottom),
      centerXAlignment: Math.abs((subject.left + subject.right - anchor.left - anchor.right) / 2),
      centerYAlignment: Math.abs((subject.top + subject.bottom - anchor.top - anchor.bottom) / 2),
      widthDifference: subject.width - anchor.width
    };
    return { value: values[metric], width: innerWidth, height: innerHeight, scrollX, scrollY,
      target: subject, scope: boundary, ...(referenceRect && { reference: anchor }) };
  }, step, { timeout: actionTimeout });
}

async function performAction(page, frame, step, { includeMarkup = false } = {}) {
  const target = locate(frame, step.selector);
  const selectorLabel = describeSelector(step.selector);
  const options = { timeout: actionTimeout };
  switch (step.action) {
    case 'inspect': {
      await target.first().waitFor({ ...options, state: 'attached' }).catch(error => {
        if (error.name !== 'TimeoutError') throw error;
      });
      const matchCount = await target.count();
      const sampleCount = Math.min(matchCount, maxInspectSamples);
      const samples = await Promise.all(Array.from({ length: sampleCount }, async (_, index) =>
        (await snapshot(target.nth(index))).slice(0, Math.floor(4500 / sampleCount))));
      const geometry = await target.evaluateAll((elements, limit) => elements.slice(0, limit).map(element => {
        const { x, y, width, height } = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const describe = node => (node.tagName.toLowerCase() + (node.id ? '#' + node.id : '')).slice(0, 100);
        let hiddenAncestor;
        for (let node = element.parentElement; node; node = node.parentElement) {
          const ancestor = getComputedStyle(node);
          if (ancestor.opacity === '0' || ancestor.display === 'none' || ancestor.contentVisibility === 'hidden') {
            hiddenAncestor = { element: describe(node), opacity: ancestor.opacity, display: ancestor.display,
              contentVisibility: ancestor.contentVisibility,
              ...(ancestor.transitionDuration !== '0s' && { transition: ancestor.transition }) };
            break;
          }
        }
        const left = Math.max(x, 0), right = Math.min(x + width, innerWidth);
        const top = Math.max(y, 0), bottom = Math.min(y + height, innerHeight);
        const hit = left < right && top < bottom && document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        const coveredBy = hit && !element.contains(hit) ? describe(hit) : undefined;
        const imageUrl = element instanceof HTMLImageElement && element.currentSrc && new URL(element.currentSrc);
        const image = element instanceof HTMLImageElement && {
          source: imageUrl && (imageUrl.origin === location.origin ? decodeURIComponent(imageUrl.pathname.slice(1))
            : imageUrl.protocol === 'https:' ? imageUrl.href.slice(0, 2048) : null) || null,
          complete: element.complete,
          loaded: element.complete && element.naturalWidth > 0, naturalWidth: element.naturalWidth, naturalHeight: element.naturalHeight
        };
        return { tag: element.tagName.toLowerCase(), id: element.id.slice(0, 100), x, y, width, height,
          display: style.display, visibility: style.visibility, opacity: style.opacity, pointerEvents: style.pointerEvents,
          ...(style.transitionDuration !== '0s' && { transition: style.transition }),
          ...(style.animationName !== 'none' && { animation: style.animationName }),
          ...(hiddenAncestor && { hiddenAncestor }), ...(coveredBy && { coveredBy }),
          writingMode: style.writingMode, whiteSpace: style.whiteSpace,
          clientWidth: element.clientWidth, scrollWidth: element.scrollWidth, ...(image && { image }) };
      }), maxInspectSamples);
      return {
        dom: samples.join('\n').slice(0, 4500),
        ...(includeMarkup && { html: await target.evaluateAll((elements, limit) => {
          const samples = elements.slice(0, limit);
          return samples.map(element => element.outerHTML.slice(0, Math.floor(4500 / samples.length))).join('\n');
        }, maxInspectSamples) }),
        matchCount,
        geometry,
        controls: await visibleControls(target)
      };
    }
    case 'wait_for':
      if (step.match !== 'unique') {
        await target.filter({ visible: true }).first().waitFor({ state: 'visible', timeout: step.timeoutMs ?? 3500 });
      } else await waitForStableTarget(target, step.timeoutMs ?? 3500);
      break;
    case 'click':
      await target.click(options);
      break;
    case 'fill':
      await target.fill(step.value, options);
      break;
    case 'select':
      await target.selectOption({ value: step.value }, options);
      break;
    case 'press': {
      if (step.selector && step.selector !== 'body') {
        await target.press(step.value, options);
        break;
      }
      // Keep an already focused control active when sending page shortcuts.
      const body = await target.elementHandle(options);
      let temporaryTabIndex = false;
      try {
        temporaryTabIndex = await body.evaluate((element) => {
          const doc = element.ownerDocument;
          if (doc.hasFocus() && doc.activeElement && doc.activeElement !== element) return false;
          const needsTabIndex = !element.hasAttribute('tabindex');
          if (needsTabIndex) element.setAttribute('tabindex', '-1');
          element.focus({ preventScroll: true });
          return needsTabIndex;
        });
        await page.keyboard.press(step.value);
      } finally {
        if (temporaryTabIndex) await body.evaluate((element) => {
          if (element.getAttribute('tabindex') === '-1') element.removeAttribute('tabindex');
        }).catch(() => {}); // The shortcut may have navigated to another page.
        await body.dispose().catch(() => {});
      }
      break;
    }
    case 'scroll':
      await target.evaluate((element, useContainer) => {
        const viewport = useContainer ? element : element.ownerDocument.scrollingElement;
        viewport.scrollTop = viewport.scrollHeight;
      }, Boolean(step.selector), options);
      break;
    case 'scroll_until': {
      const deadline = Date.now() + 8000;
      let scrolls = 0;
      do {
        if (await target.first().isVisible()) return {};
        await frame.locator('body').evaluate((body) => {
          const viewport = body.ownerDocument.scrollingElement;
          viewport.scrollTop = viewport.scrollHeight;
        }, undefined, options);
        scrolls++;
        await new Promise((resolve) => setTimeout(resolve, 300));
      } while (scrolls < 24 && Date.now() < deadline);
      if (await target.first().isVisible()) return {};
      throw new Error(`滚动了 ${scrolls} 次，目标 ${selectorLabel} 仍未显示。`);
    }
    case 'screenshot': {
      await frame.locator('html[data-builder-preview-ready]').waitFor({ state: 'attached', ...options });
      await page.waitForFunction(() => window.builderPending === 0, undefined, { timeout: 2300 }).catch(() => {});
      const viewport = page.viewportSize();
      let clip;
      if (step.selector) {
        const getClip = async () => {
          const box = await target.boundingBox(options);
          if (!box) throw new Error('截图目标没有可见边界。');
          const x = Math.max(0, Math.floor(box.x));
          const y = Math.max(0, Math.floor(box.y));
          const width = Math.min(viewport.width, Math.ceil(box.x + box.width)) - x;
          const height = Math.min(viewport.height, Math.ceil(box.y + box.height)) - y;
          return width > 0 && height > 0 ? { x, y, width, height } : undefined;
        };
        clip = await getClip();
        if (!clip) {
          await target.scrollIntoViewIfNeeded(options);
          clip = await getClip();
        }
        if (!clip) throw new Error('自动滚动后，截图目标仍在视口外。');
      }
      const backgroundError = await (step.selector ? target : frame.locator('html')).evaluate(async (root, { allowExternal, timeout }) => {
        const elements = [root, ...root.querySelectorAll('*')];
        const urls = new Set();
        for (const element of elements) {
          const box = element.getBoundingClientRect();
          if (!box.width || !box.height || box.bottom <= 0 || box.top >= innerHeight ||
              box.right <= 0 || box.left >= innerWidth || getComputedStyle(element).visibility !== 'visible') continue;
          for (const pseudo of [null, '::before', '::after']) {
            const css = getComputedStyle(element, pseudo).backgroundImage;
            for (const [, value] of css.matchAll(/url\("([^"]+)"\)/g)) {
              const url = new URL(value, location.href);
              if (url.origin === location.origin || ['data:', 'blob:'].includes(url.protocol) ||
                  (allowExternal && url.protocol === 'https:')) urls.add(url.href);
            }
          }
        }
        if (!urls.size) return null;
        let timer;
        try {
          return await Promise.race([
            Promise.all([...urls].map(async url => {
              const image = new Image();
              image.src = url;
              try { await image.decode(); }
              catch { return '截图前无法解码背景图：' + (url.startsWith('data:') ? '内联图片' : url.slice(0, 300)); }
              return null;
            })).then(results => results.find(Boolean) ?? null),
            new Promise(resolve => { timer = setTimeout(() => resolve('截图前等待背景图解码超时。'), timeout); }),
          ]);
        } finally { clearTimeout(timer); }
      }, { allowExternal: includeMarkup, timeout: 3500 });
      if (backgroundError) throw new Error(backgroundError);
      const image = await page.screenshot({ type: 'jpeg', quality: 75, timeout: actionTimeout, clip,
        fullPage: step.fullPage, scale: step.scale });
      if (image.length > maxScreenshotBytes) throw new Error('截图超过 1 MB 上限，请缩小视口或截取具体元素。');
      return {
        screenshot: {
          data: image.toString('base64'), mimeType: 'image/jpeg',
          width: !step.fullPage && step.scale !== 'device' ? (clip ?? viewport).width : undefined,
          height: !step.fullPage && step.scale !== 'device' ? (clip ?? viewport).height : undefined,
          page: framePage(frame),
          ...(step.selector ? { selector: step.selector } : {})
        }
      };
    }
    case 'assert_text': {
      const descendant = target.getByText(step.value, { exact: step.exact ?? false }).filter({ visible: true }).first();
      if (!step.selector) {
        await descendant.waitFor({ ...options, state: 'visible' });
        break;
      }
      const deadline = Date.now() + actionTimeout;
      let sample = '';
      do {
        const result = await target.evaluateAll((nodes, { value, exact }) => {
          const normalize = (text) => text.replace(/\s+/gu, ' ').trim();
          const expected = normalize(value);
          const visible = nodes.filter((node) => node.getClientRects().length && getComputedStyle(node).visibility === 'visible');
          const texts = visible.map((node) => normalize(node.innerText ?? ''));
          return { matched: texts.some((text) => exact ? text === expected : text.toLowerCase().includes(expected.toLowerCase())),
            control: visible.length === 1 && visible[0].matches('input:not([type="button"],[type="submit"],[type="reset"]), select, textarea'),
            sample: texts[0]?.slice(0, 250) };
        }, { value: step.value, exact: step.exact });
        if (result.matched || (step.exact && await descendant.isVisible())) return {};
        if (result.control) throw new Error(`${selectorLabel} 是表单控件。检查实际值请用 assert_value。`);
        sample = result.sample ?? '';
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      throw new Error(`在 ${selectorLabel} 未找到匹配的可见文字 ${JSON.stringify(step.value)}。` +
        (sample ? ` 目标可见文字样本 ${JSON.stringify(sample)}。` : ''));
    }
    case 'assert_value': {
      const deadline = Date.now() + actionTimeout;
      let actual;
      do {
        const values = await target.evaluateAll(nodes => nodes.filter(node =>
          node.matches('input, select, textarea') && node.getClientRects().length &&
          getComputedStyle(node).visibility === 'visible').map(node => node.value.slice(0, 301)));
        if (values.length > 1) throw new Error(`${selectorLabel} 匹配到多个可见表单控件，请缩小选择器范围。`);
        actual = values[0];
        if (actual === step.value) return {};
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      throw new Error(actual === undefined ? `${selectorLabel} 未匹配到可见的 input、select 或 textarea。`
        : `${selectorLabel} 预期值 ${JSON.stringify(step.value)}，实际值 ${JSON.stringify(actual)}。`);
    }
    case 'assert_count': {
      const deadline = Date.now() + actionTimeout;
      let count;
      do {
        count = await target.evaluateAll((nodes) => nodes.filter((node) => node.getClientRects().length &&
          getComputedStyle(node).visibility === 'visible').length);
        if (count >= (step.minCount ?? 0) && count <= (step.maxCount ?? Infinity)) return { count };
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      const expected = [step.minCount !== undefined && `至少 ${step.minCount}`,
        step.maxCount !== undefined && `最多 ${step.maxCount}`].filter(Boolean).join('、');
      throw new Error(`预期${expected}个可见元素，实际匹配到 ${count} 个。`);
    }
    default:
      throw new Error('Unsupported action');
  }
  return {};
}

async function actionError(frame, step, error) {
  const [headline, ...callLog] = String(error.message).split('\n');
  const message = headline.slice(0, 300);
  if (step.action === 'assert_layout' || step.action === 'scroll_until') return message;
  if (step.action === 'wait_for' && !message.includes('strict mode violation')) return message;
  const target = locate(frame, step.selector);
  const selectorLabel = describeSelector(step.selector);
  const count = await target.count().catch(() => undefined);
  if (count === 0 && step.selector && step.action !== 'assert_count') return `当前预览页找不到 ${selectorLabel}。`;
  if (count > 1 && message.includes('strict mode violation')) {
    if (step.action === 'wait_for') {
      return `${selectorLabel} 匹配到 ${count} 个元素。要等任意一项可见，省略 match 或用 match:"any"。要等待唯一元素稳定，请缩小选择器范围。`;
    }
    return `${selectorLabel} 匹配到 ${count} 个元素。请结合控件样本缩小范围，使选择器只匹配一个元素。`;
  }
  if (['click', 'fill', 'select'].includes(step.action) && count > 0 && /Timeout \d+ms exceeded/.test(message)) {
    if (count > 1) return selectorLabel + ' 匹配到 ' + count + ' 个元素。' + step.action + ' 需要唯一且当前可见的控件。';
    const visible = await target.first().isVisible().catch(() => false);
    if (!visible) return selectorLabel + ' 在 DOM 中但当前不可见。先 click 打开它所在的编辑器、抽屉或对话框，再执行 ' + step.action + '。';
    if (step.action === 'click') {
      const lines = callLog.map(line => line.replace(/\x1b\[[0-9;]*m/g, '').trim());
      const blocker = lines.findLast(line => line.includes('intercepts pointer events'));
      const lastReason = lines.findLast(line => /element is (?:not stable|not enabled|outside of the viewport)|element was detached/.test(line));
      const detail = (blocker ?? lastReason)?.replace(/^-\s*/, '').slice(0, 220);
      return selectorLabel + ' 点击超时。' + (detail ?? message) +
        (detail?.includes('not stable') ? ' 先用 wait_for 的 match:"unique" 等待该元素可见且稳定。' : '');
    }
    if (step.action === 'fill') return selectorLabel + ' 已经可见，但在时限内无法填写。它必须是启用的 input、textarea 或 contenteditable，且没有被其他元素挡住。';
  }
  if (step.action === 'assert_text' && error.name === 'TimeoutError') {
    const actual = await target.filter({ visible: true }).evaluateAll((elements) => elements.slice(0, 3)
      .map((element) => (element.innerText ?? '').trim().slice(0, 180))).catch(() => []);
    const sample = actual.length ? `目标可见文字样本 ${actual.map((value) => JSON.stringify(value)).join('、')}。` : '目标没有可见文字样本。';
    return `在 ${step.selector || '页面'} 未找到${step.exact ? '完全' : ''}匹配的可见文字 ${JSON.stringify(step.value)}。${sample}`;
  }
  return message;
}

async function withBrowserPreview(input, { executablePath, workspace: existing }, run) {
  const launch = normalizeBrowserContext(input, input.files);
  if (launch.error) return { status: 'failed', error: launch.error };
  let workspace = existing, browser;
  try {
    if (!workspace) workspace = await createCandidateWorkspace(input, { executablePath });
    try {
      browser = await chromium.launch({ executablePath, headless: true, timeout: 7500, args: ['--disable-dev-shm-usage'] });
    } catch (error) {
      process.stderr.write(String(error.message).slice(0, 1000) + '\n');
      return { status: 'unavailable', error: 'Isolated Chromium could not start.' };
    }
    const context = await browser.newContext({ viewport: launch.viewport });
    const page = await context.newPage();
    page.on('pageerror', error => {
      if (workspace.errors.length < 5) workspace.errors.push(error.message.slice(0, 300));
    });
    await page.goto(workspace.url + '/' + launch.page + (launch.search ?? '') + (launch.hash ?? ''), { waitUntil: 'domcontentloaded', timeout: 5000 });
    const frame = page.mainFrame();
    await frame.locator('html[data-builder-preview-ready]').waitFor({ state: 'attached', timeout: 3500 });
    return await run({ page, frame, errors: workspace.errors, api: workspace.api });
  } catch (error) {
    return { status: 'failed', ...(error.code === 'BACKEND_START_FAILED' && { errorCode: error.code }),
      error: String(error.message).split('\n')[0].slice(0, 420) };
  } finally {
    await browser?.close().catch(() => {});
    if (!existing) await workspace?.close();
  }
}

async function runBrowserActions(page, frame, actions, errors, settleNavigation) {
  const steps = [];
  const screenshots = [];
  for (const step of actions) {
    let actionApplied = false;
    try {
      if (step.action === 'assert_layout') {
        const location = () => frame.evaluate(() => ({
          page: decodeURIComponent(window.location.pathname.slice(1)) || 'index.html',
          search: window.location.search
        }));
        const before = await location();
        const geometry = await measureLayout(frame, step);
        const after = await location();
        if (before.page !== after.page || before.search !== after.search) throw new Error('测量时页面发生了跳转。');
        const measurement = { ...geometry, ...after };
        const verdict = relativeLayout(step) ? null : compareLayout(step, measurement);
        steps.push({ action: step.action, page: after.page, ok: !verdict || verdict.status === 'passed', measurement,
          ...(verdict?.status === 'failed' && { error: verdict.detail }) });
        if (verdict && verdict.status !== 'passed') break;
        continue;
      }
      const outcome = await performAction(page, frame, step, { includeMarkup: Boolean(settleNavigation) });
      if (outcome.screenshot) {
        screenshots.push({ step: steps.length + 1, ...outcome.screenshot });
        delete outcome.screenshot;
      }
      if (settleNavigation && ['click', 'fill', 'select', 'press', 'scroll', 'scroll_until'].includes(step.action)) {
        actionApplied = true;
        await settleNavigation();
      }
      steps.push({ action: step.action, ...(step.action.startsWith('assert_') && { page: framePage(frame) }), ok: true, ...outcome });
    } catch (error) {
      const message = String(error.message);
      const layoutSelector = step.action === 'assert_layout' &&
        message.match(/(?:组件容器|目标|参考元素) (.+) 匹配到 (\d+) 个元素/);
      const ambiguousSelector = (Number(layoutSelector?.[2]) > 1 && layoutSelector[1]) || (message.includes('strict mode violation') && step.selector);
      const matches = ambiguousSelector
        ? await visibleControls(locate(frame, ambiguousSelector), { matches: true }).catch(() => []) : [];
      const controls = matches.length ? matches : await visibleControls(frame.locator('body')).catch(() => []);
      const errorText = await actionError(frame, step, error);
      const classToken = step.action === 'assert_text' && /^[A-Za-z_][\w-]{0,39}$/.test(step.value) ? step.value : null;
      const classMatches = classToken && await locate(frame, step.selector).evaluateAll(
        (nodes, token) => nodes.some((node) => Array.from(node.getElementsByClassName(token)).some(
          (match) => match.getClientRects().length && getComputedStyle(match).visibility === 'visible'
        )), classToken
      ).catch(() => false);
      steps.push({ action: step.action, ok: false, error: errorText, controls,
        ...(actionApplied && { actionApplied }), classToken: classMatches ? classToken : undefined });
      break;
    }
  }
  await page.waitForFunction(() => window.builderPending === 0, undefined, { timeout: 2300 }).catch(() => {
    errors.push('A preview API request did not complete.');
  });
  await settleNavigation?.().catch(error => errors.push(String(error.message).split('\n')[0].slice(0, 300)));
  const dom = await snapshot(frame.locator('body')).catch(() => '');
  return { status: steps.every((step) => step.ok) && errors.length === 0 ? 'passed' : 'failed', steps, dom, errors,
    ...(screenshots.length ? { screenshots } : {}) };
}

export async function browserTest(input, options = {}) {
  const validated = previewActions(input.actions, maxAcceptanceActions);
  if (!validated) return { status: 'failed', error: '浏览器步骤不符合协议。', steps: [] };
  const actions = previewTestActions(validated);
  const result = await withBrowserPreview(input, options, ({ page, frame, errors, api }) =>
    runBrowserActions(page, frame, actions, errors).then(result => ({ ...result, api })));
  return { steps: [], ...result };
}

const dshRef = /^e\d+$/u;
const snapshotRef = /\[ref=((?:f\d+)?e\d+)\]/u;

function dshTarget(tab, target) {
  if (!target || !dshRef.test(target)) return target;
  const selector = tab.refs && tab.refs.documentId === tab.document?.id && tab.refs.targets.get(target);
  if (!selector) throw new Error('元素引用已失效。请先调用 browser_snapshot，再使用最新的 target。');
  return selector;
}

async function dshSnapshot(tab, nextRef, { target, depth, boxes, maxLength = 12000 } = {}) {
  // The pinned Playwright version provides the same native element refs used by Playwright MCP.
  const { full } = await tab.page._snapshotForAI({ timeout: actionTimeout });
  const lines = full.split('\n').map(text => ({ text, indent: text.search(/\S/u), ref: text.match(snapshotRef)?.[1] }));
  const frames = [];
  for (const line of lines) {
    while (frames.length && line.indent <= frames.at(-1).indent) frames.pop();
    if (!line.ref) continue;
    line.selector = (frames.at(-1)?.selector ?? '') + 'aria-ref=' + line.ref;
    if (/^\s*- iframe\b/u.test(line.text)) {
      frames.push({ indent: line.indent, selector: line.selector + ' >> internal:control=enter-frame >> ' });
    }
  }
  let start = 0, end = lines.length, indent = 0;
  if (target) {
    const selector = dshTarget(tab, target);
    if (dshRef.test(target)) {
      start = lines.findIndex(line => line.selector === selector);
    } else if (target !== 'body') {
      const locator = tab.frame.locator(selector);
      if (await locator.count() !== 1) throw new Error('快照 target 必须唯一匹配。');
      const candidates = lines.filter(line => line.selector?.startsWith('aria-ref=') && !line.selector.includes(' >> '));
      const matches = await Promise.all(candidates.slice(0, 150).map(line => locator.and(tab.frame.locator(line.selector)).count()));
      start = lines.indexOf(candidates[matches.indexOf(1)]);
      if (start === -1) {
        const plain = (await locator.ariaSnapshot({ timeout: actionTimeout })).slice(0, 12000);
        // ariaSnapshot's expectation mode clears Playwright's AI ref registry.
        await tab.page._snapshotForAI({ timeout: actionTimeout });
        return plain;
      }
    }
    if (start === -1) throw new Error('元素已不在页面中，请重新获取快照。');
    if (target !== 'body') {
      indent = lines[start].indent;
      end = lines.findIndex((line, index) => index > start && line.indent <= indent);
      if (end === -1) end = lines.length;
    }
  }
  const selected = lines.slice(start, end).filter(line => depth === undefined || line.indent <= indent + depth * 2);
  const existing = tab.refs?.documentId === tab.document?.id ? tab.refs?.targets : undefined;
  // Output filtering must never invalidate refs already issued in this document.
  const targets = new Map(existing ?? []);
  const refsBySelector = new Map([...(existing ?? [])].map(([ref, selector]) => [selector, ref]));
  const boxLines = boxes ? selected.filter(line => line.selector).slice(0, 40) : [];
  const bounds = new Map(await Promise.all(boxLines.map(async line => [
    line, await tab.frame.locator(line.selector).boundingBox({ timeout: 500 }).catch(() => null)
  ])));
  const output = [];
  let length = 0;
  for (const line of selected) {
    const box = bounds.get(line);
    const label = box ? ' [box=' + [box.x, box.y, box.width, box.height].map(Math.round).join(',') + ']' : '';
    const ref = line.selector && (refsBySelector.get(line.selector) ?? nextRef());
    const rendered = (ref ? line.text.replace(snapshotRef, '[ref=' + ref + ']') : line.text).slice(indent) + label;
    length += rendered.length + 1;
    if (ref) targets.set(ref, line.selector);
    if (length <= maxLength) output.push(rendered);
  }
  if (length > maxLength) output.push('…');
  tab.refs = { documentId: tab.document?.id, targets };
  return output.join('\n');
}

async function fillDshForm(tab, fields) {
  const documentId = tab.document?.id;
  for (const { name, target, type, value } of fields) {
    if (tab.document?.id !== documentId) throw new Error('填写表单时页面已跳转。请查看当前页后再继续。');
    const locator = tab.frame.locator(dshTarget(tab, target));
    const options = { timeout: actionTimeout };
    try {
      if (type === 'checkbox' || type === 'radio') await locator.setChecked(value === 'true', options);
      else if (type === 'combobox') await locator.selectOption({ label: value }, options);
      else if (type === 'slider') await locator.evaluate((slider, value) => {
        if (slider.tagName !== 'INPUT' || slider.type !== 'range' || !value.trim() || !Number.isFinite(Number(value)))
          throw new Error('滑块需要 input[type=range] 和数字值。');
        slider.value = value;
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
      }, value, options);
      else await locator.fill(value, options);
    } catch (error) {
      throw new Error('字段「' + name + '」填写失败：' + error.message);
    }
  }
}

async function runDshAction(tab, input, settleNavigation, nextRef, executeScript) {
  const { dsh, target } = input;
  const { page, frame } = tab;
  if (dsh === 'run_code_unsafe') {
    if (!executeScript) throw new Error('Playwright 脚本需要在隔离建站任务容器中运行。');
    return executeScript(tab, input);
  }
  if (dsh === 'fill_form') {
    await fillDshForm(tab, input.fields);
    await settleNavigation();
  }
  if (dsh === 'take_screenshot') {
    const { dom, ...result } = await runBrowserActions(page, frame, [{ action: 'screenshot', selector: dshTarget(tab, target),
      fullPage: input.fullPage, scale: input.scale }], [], settleNavigation);
    await dshSnapshot(tab, nextRef);
    return result;
  }
  if (dsh === 'click' || dsh === 'type') {
    const locator = frame.locator(dshTarget(tab, target));
    const options = { timeout: actionTimeout };
    if (dsh === 'click') {
      const click = input.doubleClick ? 'dblclick' : 'click';
      await locator[click]({ ...options, button: input.button, modifiers: input.modifiers });
    } else {
      await locator.fill(input.slowly ? '' : input.text, options);
      if (input.slowly) await locator.pressSequentially(input.text, { ...options, delay: 25 });
      if (input.submit) await locator.press('Enter', options);
    }
    await settleNavigation();
  }
  if (dsh === 'resize') {
    const viewport = { width: input.width, height: input.height };
    await page.setViewportSize(viewport);
    tab.document = { ...tab.document, viewport };
    return { status: 'passed', viewport };
  }
  const previous = tab.lastSnapshot?.documentId === tab.document?.id ? tab.lastSnapshot.dom : undefined;
  const dom = await dshSnapshot(tab, nextRef, dsh === 'snapshot' ? input : { maxLength: Infinity });
  // Explicit, possibly scoped snapshots do not replace the last full-page baseline.
  if (dsh === 'snapshot') {
    if (!input.target && input.depth === undefined) tab.lastSnapshot = { documentId: tab.document?.id, dom };
    return { status: 'passed', dom, snapshotMode: 'full' };
  }
  tab.lastSnapshot = { documentId: tab.document?.id, dom };
  if (previous === undefined || dsh === 'navigate' || dsh === 'tabs') return {
    status: 'passed', dom: dom.slice(0, 12000), snapshotMode: 'full', ...(dom.length > 12000 && { truncated: true }) };
  const before = new Set(previous.split('\n'));
  const after = new Set(dom.split('\n'));
  const added = dom.split('\n').filter(line => !before.has(line));
  const removed = previous.split('\n').filter(line => !after.has(line));
  const changes = added.join('\n');
  return { status: 'passed', ...(changes && { dom: changes.slice(0, 4000) }),
    snapshotMode: 'changes', changed: added.length > 0 || removed.length > 0,
    ...(removed.length && { removed: removed.slice(0, 10).map(line => line.trim().slice(0, 200)) }),
    ...(changes.length > 4000 && { truncated: true }) };
}

// This function is serialized into a separate Node process inside the task container.
async function runPlaywrightSnippet({ endpoint, targetId, projectOrigin, code }) {
  const { chromium } = require('playwright-core');
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 5000 });
  try {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        const session = await context.newCDPSession(page);
        const { targetInfo } = await session.send('Target.getTargetInfo');
        await session.detach();
        if (targetInfo.targetId !== targetId) continue;
        if (new URL(page.url()).origin !== projectOrigin) throw new Error('当前标签页已离开项目预览。');
        const execute = Function('require', 'return (' + code + '\n)')(require);
        const result = await execute(page);
        if (result !== undefined) console.log(typeof result === 'string' ? result : JSON.stringify(result));
        return;
      }
    }
    throw new Error('无法找到当前标签页。');
  } finally {
    await browser.close();
  }
}

const playwrightSnippetRunner = '(' + runPlaywrightSnippet + ')(JSON.parse(require("node:fs").readFileSync(0, "utf8")))' +
  '.catch(error => { console.error(error.message); process.exitCode = 1; });';

export function createBrowserOperations(workspace, { executablePath, allowScript = false } = {}) {
  const tabs = new Map();
  const crashedTabs = new Map();
  const maxTabs = 6;
  const crashError = '浏览器标签页已崩溃，旧 tabId 已失效。请用 open 重新打开该页并先检查当前状态；点击、填写和保存不会自动重放。';

  function forgetCrashedTab(tab) {
    if (tab.crashed) return;
    tab.crashed = true;
    if (tabs.delete(tab.tabId)) {
      crashedTabs.set(tab.tabId, tab.document);
      if (crashedTabs.size > maxTabs) crashedTabs.delete(crashedTabs.keys().next().value);
    }
    void tab.context.close().catch(() => {});
  }

  function crashedResult(previous, details = {}) {
    return { ...details, status: 'failed', errorCode: 'BROWSER_TAB_CRASHED', error: crashError,
      browserPage: { state: 'closed', reason: 'page_crashed', previous } };
  }
  let browser, activeTabId, scriptEndpoint;
  let lastRef = 0;
  const nextRef = () => 'e' + ++lastRef;

  async function close() {
    await browser?.close().catch(() => {});
    browser = undefined;
    tabs.clear();
    crashedTabs.clear();
    activeTabId = undefined;
  }

  async function newTab(viewport) {
    if (!browser?.isConnected()) {
      const args = ['--disable-dev-shm-usage'];
      if (allowScript) {
        const probe = createServer();
        await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
        const { port } = probe.address();
        await new Promise(resolve => probe.close(resolve));
        args.push('--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port);
        scriptEndpoint = 'http://127.0.0.1:' + port;
      }
      browser = await chromium.launch({ executablePath, headless: true, timeout: 7500, args });
      browser.once('disconnected', () => tabs.clear());
    }
    const context = await browser.newContext({ viewport });
    let page;
    try {
      page = await context.newPage();
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
    const tabId = randomUUID();
    const tab = { tabId, context, page, frame: page.mainFrame(), errors: [] };
    tabs.set(tabId, tab);
    page.once('crash', () => forgetCrashedTab(tab));
    page.once('close', () => {
      if (tabs.delete(tabId)) void context.close().catch(() => {});
    });
    page.on('pageerror', error => {
      if (tab.errors.length < 5) tab.errors.push(error.message.slice(0, 300));
    });
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      const url = new URL(frame.url());
      tab.document = url.origin === workspace.url ? {
        tabId, id: randomUUID(), page: decodeURIComponent(url.pathname.slice(1)) || 'index.html', search: url.search,
        ...(url.hash && { hash: url.hash }), viewport: page.viewportSize()
      } : undefined;
    });
    return tab;
  }

  async function closeTab(tab) {
    tabs.delete(tab.tabId);
    await tab.context.close().catch(() => {});
  }

  async function waitForDocument(tab) {
    await tab.page.waitForLoadState('domcontentloaded', { timeout: 5000 });
    await tab.frame.locator('html[data-builder-preview-ready]').waitFor({ state: 'attached', timeout: 3500 });
  }

  async function executeScript(tab, { code, filename, timeoutMs = browserScriptDefaultTimeoutMs }) {
    if (filename !== undefined) {
      const { files } = await workspace.readFiles([filename]);
      code = files[filename];
      if (Buffer.isBuffer(code)) code = code.toString('utf8');
      if (typeof code !== 'string') throw new Error('找不到工作区脚本 ' + filename + '。');
    }
    if (typeof code !== 'string' || !code.trim() || Buffer.byteLength(code) > 32000)
      throw new Error('Playwright 脚本必须是非空文本，最大 32 KB。');
    const cdp = await tab.context.newCDPSession(tab.page);
    const { targetInfo: { targetId } } = await cdp.send('Target.getTargetInfo').finally(() => cdp.detach());
    const result = await workspace.runBrowserScript(playwrightSnippetRunner,
      { endpoint: scriptEndpoint, targetId, projectOrigin: workspace.url, code }, timeoutMs);
    if (result.timedOut) return { ...result, errorCode: 'BROWSER_SCRIPT_TIMEOUT',
      error: `浏览器脚本达到 ${timeoutMs} 毫秒总时限，已停止执行。`,
      nextAction: '先检查实际页面和已执行的操作。把剩余检查按页面分组，并为单个动作设置超时。确实需要时可提高 timeoutMs，最多 60000 毫秒。' };
    if (result.status === 'failed' && /execution context was destroyed/i.test(result.error ?? '')) {
      return { ...result, errorCode: 'BROWSER_DOCUMENT_CHANGED',
        nextAction: '页面可能在脚本读取时发生导航。先用 browser_snapshot 或 browser_tabs 查看实际页面。点击会跳转时，等待目标 URL 和控件就绪后再读取。根据当前状态决定是否还需点击。' };
    }
    return result;
  }

  async function operate({ operation, tabId, documentId, actions = [], page, viewport, search, hash, dshInput }) {
    if (operation === 'list') {
      return { status: 'passed', pages: [...tabs.values()].map(tab => tab.document).filter(Boolean) };
    }
    if (operation === 'close' && tabId === undefined) {
      await close();
      return { status: 'passed', pages: [], browserPage: { state: 'closed', reason: 'browser_close_requested' } };
    }
    const opening = operation === 'open';
    let tab = tabs.get(tabId);
    if (!opening && !tab && crashedTabs.has(tabId)) return crashedResult(crashedTabs.get(tabId));
    if (!opening && !tab) return { status: 'failed', errorCode: 'BROWSER_TAB_NOT_FOUND',
      error: '找不到该标签页。用 browser_operate 的 list 查看当前标签页，或用 open 重新打开。' };
    if (operation === 'close') {
      const previous = tab.document;
      await closeTab(tab);
      return { status: 'passed', browserPage: { state: 'closed', reason: 'close_requested', previous } };
    }
    if (opening && tabs.size >= maxTabs) return { status: 'failed', errorCode: 'BROWSER_TAB_LIMIT',
      error: '最多同时打开 ' + maxTabs + ' 个标签页。用 list 查看，再用 close 关闭一个页面。' };
    const validated = actions.length ? previewActions(actions) : [];
    if (!validated || validated.some(step => step.action.startsWith('assert_'))) {
      return { status: 'failed', error: '浏览器操作只接受交互和观察。请观察操作后的页面状态。', steps: [] };
    }
    const snap = await workspace.snapshot();
    if (snap.status !== 'passed') return snap;
    const digest = workspaceSourceDigest(snap.files);
    const previous = tab?.document;
    let start;
    try {
      if (tab && operation === 'act' && !tab.document) {
        return { status: 'failed', errorCode: 'BROWSER_PREVIEW_NOT_OPEN',
          error: '当前标签页已离开项目预览，本次操作未执行。',
          nextAction: dshInput ? '用 browser_navigate 传项目相对路径，例如 {"url":"text.html?id=p002"}。确认页面后再继续。'
            : '用 browser_operate 的 navigate，传原 tabId 和项目相对 page，再检查页面。',
          steps: [] };
      }
      if (!opening && operation !== 'navigate') await waitForDocument(tab);
      const active = tab?.document;
      const targetPage = page ?? active?.page ?? 'index.html';
      const launch = normalizeBrowserContext({ page: targetPage, viewport: viewport ?? active?.viewport }, snap.files);
      const sourceChanged = Boolean(tab && tab.loadedDigest !== digest);
      if (documentId !== undefined && (documentId !== active?.id || sourceChanged)) {
        const change = sourceChanged ? '源码已变化，需要重新加载。' : '当前文档已切换。';
        return { status: 'failed', errorCode: 'BROWSER_PAGE_MISMATCH',
          error: change + '本次未执行步骤。',
          nextAction: sourceChanged
            ? '保留 tabId，省略旧 documentId，用 act 先执行 inspect。工具会加载当前源码。再用返回的新 documentId 操作。'
            : '先查看当前页面，再使用返回的 documentId。若要回到原页面，用 navigate 传原 tabId 和项目相对路径。',
          browserPage: { state: 'unchanged', reason: sourceChanged ? 'source_changed' : 'document_changed', previous, current: active },
          steps: [] };
      }
      if (launch.error) return { status: 'failed', error: '当前源码中找不到 ' + targetPage + '。可用页面：' +
        Object.keys(snap.files).filter(name => name.endsWith('.html')).join('、').slice(0, 650) + '。',
        browserPage: { state: 'unchanged', reason: 'page_missing', previous, current: active } };
      const navigating = operation === 'navigate';
      const state = opening ? 'opened' : navigating || sourceChanged ? 'reloaded' : 'reused';
      const reason = opening ? 'open_requested' : navigating ? 'navigate_requested'
        : sourceChanged ? 'source_changed' : previous?.id === active?.id ? 'same_document' : 'navigation_between_calls';
      if (opening) tab = await newTab(launch.viewport);
      const settleNavigation = () => waitForDocument(tab);
      if (state !== 'reused') {
        const query = search ?? (!navigating && targetPage === active?.page ? active.search : '');
        const fragment = hash ?? (!navigating && targetPage === active?.page ? active.hash ?? '' : '');
        await tab.page.goto(workspace.url + '/' + targetPage + query + fragment, { waitUntil: 'domcontentloaded', timeout: 5000 });
        await settleNavigation();
        tab.loadedDigest = digest;
      }
      start = tab.document;
      const result = dshInput ? await runDshAction(tab, dshInput, settleNavigation, nextRef, allowScript ? executeScript : undefined)
        : await runBrowserActions(tab.page, tab.frame, previewTestActions(validated), [], settleNavigation);
      if (tab.crashed) return crashedResult(tab.document ?? start ?? previous, result);
      const pageErrors = tab.errors.splice(0);
      if (dshInput) {
        if (pageErrors.length) result.consoleErrors = pageErrors;
      } else {
        result.errors.push(...pageErrors);
        if (result.errors.length) result.status = 'failed';
      }
      return { ...result, sourceDigest: digest, browserPage: { state, reason, previous, start, current: tab.document } };
    } catch (error) {
      if (tab && (tab.crashed || /target crashed|page crashed/i.test(String(error?.message)))) {
        forgetCrashedTab(tab);
        return crashedResult(tab.document ?? start ?? previous);
      }
      const pageAvailable = tab && tabs.has(tab.tabId) && !tab.page.isClosed();
      if (opening && tab && !start) await closeTab(tab);
      return { status: 'failed', error: String(error.message).slice(0, 1800),
        browserPage: { state: pageAvailable ? 'unchanged' : 'closed', reason: 'browser_error', previous, start,
          ...(pageAvailable && { current: tab.document }) } };
    }
  }
  const projectUrl = ({ page, search, hash }) => '/' + page.split('/').map(encodeURIComponent).join('/') + (search ?? '') + (hash ?? '');
  function listedTabs() {
    return [...tabs.values()].filter(tab => tab.document);
  }
  async function browse(input) {
    const { dsh, action, index, page, search, hash } = input;
    if (!dsh) {
      const result = await operate(input);
      if (result.browserPage?.current && ['open', 'navigate', 'act'].includes(input.operation)) {
        activeTabId = result.browserPage.current.tabId;
      }
      return result;
    }
    const available = listedTabs();
    if (!tabs.has(activeTabId) && available.length === 1) activeTabId = available[0].tabId;
    const current = tabs.get(activeTabId);
    const select = tab => { activeTabId = tab?.tabId; };
    const listed = () => ({ status: 'passed', pages: listedTabs().map(({ document, tabId }, index) => ({
      index, url: projectUrl(document), current: tabId === (activeTabId ?? current?.tabId)
    })) });
    if (dsh === 'tabs' && action === 'list') return listed();
    if (dsh === 'tabs' && (action === 'select' || action === 'close')) {
      const tab = index === undefined && action === 'close' ? current : available[index];
      if (!tab) return { status: 'failed', error: '标签页不存在。请先用 browser_tabs 的 list 查看。' };
      if (action === 'close') {
        await closeTab(tab);
        if (tab === current) select(listedTabs().at(-1));
      } else {
        select(tab);
        const result = await operate({ operation: 'act', tabId: tab.tabId, dshInput: { dsh: 'snapshot' } });
        return { ...listed(), ...result, ...(tab.document && { url: projectUrl(tab.document) }) };
      }
      return listed();
    }
    const navigating = dsh === 'navigate';
    const opening = (navigating && !current) || (dsh === 'tabs' && action === 'new');
    if (!opening && !current) {
      return { status: 'failed', errorCode: 'BROWSER_TAB_NOT_FOUND',
        error: available.length
          ? '已有多个预览标签页。请用 browser_tabs 的 list 查看，并用 select 选中目标标签页。'
          : '本次任务运行尚无活动标签页，操作未执行。',
        nextAction: '先调用 browser_navigate 打开目标页，例如 {"url":"index.html"}。页面打开后再执行脚本、填表或截图。' };
    }
    const result = await operate({ operation: opening ? 'open' : navigating ? 'navigate' : 'act',
      tabId: current?.tabId, page, search, hash, dshInput: input });
    const active = result.browserPage?.current;
    if (active) activeTabId = active.tabId;
    if (result.errorCode === 'BROWSER_TAB_CRASHED') {
      if (result.browserPage.previous?.tabId === activeTabId) select(undefined);
      result.error = '浏览器标签页已崩溃。请用 browser_navigate 重开并检查实际页面。';
    }
    if (active) result.url = projectUrl(active);
    if (dsh === 'run_code_unsafe' && result.status === 'failed' && /project\.local|ERR_NAME_NOT_RESOLVED/.test(result.error ?? '')) {
      result.nextAction = '先用 browser_navigate 传项目相对路径重新打开。脚本切页使用 new URL("/text.html?id=p002", page.url()).href。';
    }
    return result;
  }
  return { browse, close };
}

if (import.meta.main) {
  const reader = readWorkspaceFrames(process.stdin, () => 48 * 1024 * 1024);
  const respond = result => writeWorkspaceFrame(process.stdout, result);
  const first = await reader.next();
  if (!first.done) {
    const input = first.value;
    const options = { executablePath: process.env.BUILDER_TEST_CHROMIUM };
    if (input.mode === 'session' || input.mode === 'web-agent') {
      let workspace, setupError, browserOperations;
      try {
        // Deployment runs exactly once. Even a failed setup answers the caller's ready request.
        const persistent = input.mode === 'web-agent';
        try {
          workspace = await createCandidateWorkspace(input, {
            ...options, ...(persistent && { persistentDirectory: '/task' })
          });
          if (persistent) browserOperations = createBrowserOperations(workspace, { ...options, allowScript: true });
        }
        catch (error) { setupError = error.message; }
        for await (const message of reader) {
          try {
            if (setupError) throw new Error(setupError);
            if (message.op === 'ready') await respond(workspace.ready());
            else if (persistent && message.op === 'snapshot') await respond(await workspace.snapshot());
            else if (persistent && message.op === 'inspect_source') await respond(await workspace.inspectSource(message.input));
            else if (persistent && message.op === 'apply_source') await respond(await workspace.applySource(message.input));
            else if (persistent && message.op === 'file_tool') await respond(await workspace.fileTool(message.name, message.args));
            else if (persistent && message.op === 'check_backend') await respond(await workspace.checkBackend());
            else if (persistent && message.op === 'database_snapshot') await respond(await workspace.databaseSnapshot());
            else if (persistent && message.op === 'image_files') await respond(await workspace.imageFiles(message.paths));
            else if (message.op === 'open_uploaded_file') {
              const entries = Object.entries(message.files ?? {});
              if (entries.length !== 1) throw new Error('每次只能打开一个上传附件。');
              await respond(await workspace.openUploadedFile(...entries[0]));
            }
            else if (!persistent && message.op === 'read_files') await respond(await workspace.readFiles(message.paths));
            else if (!persistent && message.op === 'write_files') { await workspace.writeFiles(message.files); await respond({ status: 'passed' }); }
            else if (!persistent && message.op === 'check') await respond(await browserTest({ ...input, ...message }, { ...options, workspace }));
            else if (persistent && message.op === 'browse') await respond(await browserOperations.browse(message));
            else if (message.op === undefined && typeof message.command === 'string') await respond(await workspace.runCommand(message.command, message.timeoutMs));
            else throw new Error('未知的候选容器操作。');
          } catch (error) {
            await respond({ status: 'failed', error: String(error.message).slice(0, 500),
              ...(error.code === 'WORKSPACE_SIZE_LIMIT' && { errorCode: error.code }) });
          }
        }
      } finally {
        await browserOperations?.close();
        await workspace?.close();
      }
    } else {
      await respond(await browserTest(input, options));
    }
  }
  await reader.return();
}
