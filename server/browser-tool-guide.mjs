import { readFileSync } from 'node:fs';
import { browserTestLimit, maxActions, maxScreenshotBytes, maxPlaywrightScreenshotPayloadBytes,
  layoutInstructions, layoutMetrics } from './generation-browser.mjs';

// One source for the repository manual and the model's runtime instructions.
// Load in the application, not the browser runner, so its isolated image needs no docs.
const values = { browserTestLimit, maxActions, maxScreenshotBytes, maxPlaywrightScreenshotPayloadBytes, layoutInstructions,
  layoutMetrics: layoutMetrics.join('、') };
export const playwrightInstructions = readFileSync(new URL('./browser-tool-guide.md', import.meta.url), 'utf8')
  .replace(/\{\{(\w+)\}\}/g, (_, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`Unknown browser guide placeholder: ${name}`);
    return String(values[name]);
  });
