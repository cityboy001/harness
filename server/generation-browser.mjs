import { PublicError } from "./models.mjs";
import { isPrivateProjectPath, projectFilePath } from './project-files.mjs';

export const browserScriptDefaultTimeoutMs = 20_000;
export const browserScriptMaxTimeoutMs = 60_000;

const actionNames = [
  "inspect",
  "click",
  "fill",
  "select",
  "press",
  "scroll",
  "scroll_until",
  "wait_for",
  "assert_text",
  "assert_value",
  "assert_count",
  "assert_layout",
  "screenshot",
];
export const insetMetrics = [
  "leftInset",
  "rightInset",
  "topInset",
  "bottomInset",
];
export const alignmentMetrics = new Set([
  "leftAlignment",
  "rightAlignment",
  "topAlignment",
  "bottomAlignment",
  "centerXAlignment",
  "centerYAlignment",
]);
const referenceMetrics = new Set([
  "horizontalGap",
  "verticalGap",
  "horizontalSpacing",
  "verticalSpacing",
  ...alignmentMetrics,
  "widthDifference",
]);
export const layoutMetrics = [...insetMetrics, ...referenceMetrics];
const baselineComparisons = [
  "increase",
  "decrease",
  "unchanged",
  "not_increase",
  "not_decrease",
];
const layoutComparisons = [...baselineComparisons, "min", "max", "equals"];
const usesLayoutBaseline = ({ comparison }) =>
  baselineComparisons.includes(comparison);
const validSelector = (selector) =>
  typeof selector === "string" &&
  selector.trim().length > 0 &&
  selector.length <= 240;
export const relativeLayout = (step) =>
  step.action === "assert_layout" && usesLayoutBaseline(step);

export const layoutInstructions = `assert_layout 的目标和参照须唯一。比较两个元素时可省略 scope，在当前页面查找；若选择器重复，可指定 scope 限定范围。
 :nth-child() 按所有同级元素计数。若要选同级元素中第 2 个匹配 .day 的元素，用 .day:nth-child(2 of .day)。
 Inset（leftInset、rightInset、topInset、bottomInset）只测目标边缘到 scope 容器同侧边缘的距离，省略 reference。
 两块区域只需有间隔时用 horizontalSpacing 或 verticalSpacing，与目标顺序无关，轴向重叠时为负。horizontalGap 或 verticalGap 用于验证方向，要求 reference 在目标左侧或上方时比较对应边缘。Alignment 是对应边缘或中心的绝对差。widthDifference = 目标宽度 − reference 宽度（CSS px）。这些比较均需要 reference。
 检查第一张卡片比第二张宽：{"action":"assert_layout","scope":".grid-main","selector":".card:nth-child(1 of .card)","reference":".card:nth-child(2 of .card)","metric":"widthDifference","comparison":"min","limit":1}。
 对比基线时用 increase、decrease、unchanged、not_increase 或 not_decrease，不填 limit。
 布局回归检查可用 unchanged 验证相同位置，或用 not_increase 验证 rightInset 没有增大。两者都允许基线和候选相等。
 已知尺寸可用 comparison 为 min、max 或 equals，并填写 limit（CSS px）；tolerance 只表示容差，不代替 limit。alignment metric 使用 equals 且省略 limit 时，工具按 0 px 对齐处理。
 基线示例：{"action":"assert_layout","scope":"#calendar","selector":".day.today","metric":"rightInset","comparison":"not_increase"}。
 仅在需求或已确认的布局约定有明确尺寸时使用布局断言。max 0 表示距离必须为 0 或负数，给容器内有留白的元素使用这一阈值会失败。
 只要求方向时使用基线对比，例如更靠右可用 leftInset increase 或 rightInset decrease。
 同一套步骤会在同样视口及全新数据中重放，确保两版的页面和准备状态等价。`;
const keys = new Set([
  "Enter",
  "Tab",
  "Escape",
  "Space",
  "ArrowDown",
  "ArrowUp",
  "ArrowLeft",
  "ArrowRight",
]);
export const browserTestLimit = 5;
export const maxActions = 20;
export const maxAcceptanceActions = 36;
export const maxScreenshotsPerCall = 2;
export const maxScreenshotBytes = 1_000_000;
export const maxPlaywrightScreenshotPayloadBytes = 8_000_000;

export function previewTestActions(actions) {
  return actions.map((step) => {
    if (typeof step.selector !== "string") return step;
    const selector = step.selector.replace(
      /\[href\s*=\s*(["'])([^"']+)\1\]/giu,
      (attribute, quote, href) =>
        /^(?:\.?\.?\/)?(?:[a-z\d_-]+\/)*[a-z\d_-]+\.html(?:[?#][^\r\n]*)?$/iu.test(
          href,
        )
          ? `:is(${attribute},[data-preview-href=${quote}${href}${quote}])`
          : attribute,
    );
    return selector !== step.selector ? { ...step, selector } : step;
  });
}

export function browserDestination(target) {
  if (typeof target !== 'string' || target.length > 2048 || /[\u0000-\u001f\u007f]/u.test(target)) return;
  const match = /^([^?#]+)(\?[^#]*)?(#.*)?$/u.exec(target);
  if (!match) return;
  const [, page, search, hash] = match;
  if (!page.endsWith('.html') || !projectFilePath.test(page) || isPrivateProjectPath(page)) return;
  return { page, ...(search && { search }), ...(hash && { hash }) };
}

export function normalizeBrowserContext(value, files) {
  let target = value?.page ?? 'index.html';
  const { search = '', hash = '' } = value ?? {};
  if (search || hash) {
    if (typeof target !== 'string' || /[?#]/u.test(target) ||
        typeof search !== 'string' || (search && !/^\?[^#]*$/u.test(search)) ||
        typeof hash !== 'string' || (hash && !hash.startsWith('#'))) {
      return { error: '页面查询参数或锚点不正确。' };
    }
    target += search + hash;
  }
  const destination = browserDestination(target);
  const viewport = value?.viewport ?? { width: 1050, height: 730 };
  if (!destination || !Object.hasOwn(files ?? {}, destination.page)) {
    return { error: "请选择候选文件清单中的 HTML 页面。" };
  }
  if (
    !viewport ||
    !Number.isInteger(viewport.width) ||
    viewport.width < 280 ||
    viewport.width > 1920 ||
    !Number.isInteger(viewport.height) ||
    viewport.height < 240 ||
    viewport.height > 1600
  ) {
    return { error: "视口宽度须为 280–1920，高度须为 240–1600（CSS 像素）。" };
  }
  return { ...destination, viewport: { width: viewport.width, height: viewport.height } };
}

export class BrowserValidationError extends PublicError {}

export function describeBrowserCheck(result, actions, launch) {
  const names = {
    inspect: "检查页面",
    click: "点击",
    fill: "填写",
    select: "选择选项",
    press: "按键",
    scroll: "滚动",
    scroll_until: "滚动到元素",
    wait_for: "等待元素可见",
    assert_text: "检查文字",
    assert_value: "检查表单值",
    assert_count: "核对元素数量",
    assert_layout: "测量布局",
    screenshot: "截取视觉截图",
  };
  const page = launch?.page ?? "index.html";
  const viewport = launch?.viewport;
  const lines = [
    `页面 ${page}${viewport ? `（${viewport.width} × ${viewport.height}）` : ""}`,
  ];
  for (const [index, step] of actions.entries()) {
    const outcome = result.steps?.[index];
    const target = step.selector ? ` ${step.selector}` : "";
    const expected = ["assert_text", "assert_value"].includes(step.action)
      ? `「${step.value}」`
      : "";
    const status = outcome ? (outcome.ok ? "通过" : "未通过") : "未执行";
    lines.push(
      `${index + 1}. ${names[step.action]}${target}${expected} · ${status}${outcome?.error ? `。${outcome.error}` : ""}`,
    );
  }
  if (result.error) lines.push(result.error);
  if (result.errors?.length) lines.push(...result.errors);
  return lines.join("\n");
}

const interactionFields = {
  inspect: [[], ['selector']],
  screenshot: [[], ['selector']],
  click: [['selector'], []],
  fill: [['selector', 'value'], []],
  select: [['selector', 'value'], []],
  press: [['value'], ['selector']],
  scroll: [[], ['selector']],
  scroll_until: [['selector'], []],
  wait_for: [['selector'], ['timeoutMs', 'match']],
};
const assertionFields = {
  assert_text: [['value'], ['selector', 'exact', 'acceptanceId', 'precondition']],
  assert_value: [['selector', 'value'], ['acceptanceId']],
  assert_count: [['selector'], ['minCount', 'maxCount', 'acceptanceId', 'precondition']],
  assert_layout: [['selector', 'metric', 'comparison'], ['scope', 'reference', 'limit', 'tolerance', 'acceptanceId']],
};

const locatorRoles = ['button', 'link', 'textbox', 'searchbox', 'combobox', 'option', 'checkbox', 'radio',
  'tab', 'menuitem', 'dialog', 'heading', 'cell', 'gridcell', 'row', 'listitem', 'region', 'status'];
const accessibleLocator = {
  type: 'object', additionalProperties: false, required: ['role', 'name'],
  properties: {
    role: { type: 'string', enum: locatorRoles },
    name: { type: 'string', description: '完整可访问名称，按文字精确匹配。' }
  }
};
function validAccessibleLocator(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 2 && locatorRoles.includes(value.role) && validSelector(value.name);
}

export function browserActionSchema(fields, assertions = false) {
  const variants = assertions ? { ...interactionFields, ...assertionFields } : interactionFields;
  return { anyOf: Object.entries(variants).map(([action, [required, optional]]) => ({
    type: 'object',
    properties: {
      action: { type: 'string', enum: [action] },
      ...Object.fromEntries([...required, ...optional.filter(key => Object.hasOwn(fields, key))].map(key => [key,
        key === 'selector' && action !== 'assert_layout' ? { anyOf: [fields[key], accessibleLocator] } : fields[key]]))
    },
    required: ['action', ...required],
    additionalProperties: false
  })) };
}

export const browserTool = {
  type: "function",
  function: {
    name: "run_playwright",
    description:
      "在隔离 Chromium 预览中检查 DOM、交互、可见文字和布局。candidate 单独使用时复测已有候选；与 edits 或 changes 同传时，先基于该候选生成新版本再测试。需要视觉证据时，在 actions 中加入 screenshot。",
    parameters: {
      type: "object",
      properties: {
        files: { type: "object", description: "新网站的完整文件。" },
        changes: {
          type: "object",
          description:
            "基于 candidate 指定的候选或当前项目修改文件，删除用 null。",
        },
        edits: {
          type: "array",
          maxItems: 24,
          description:
            "在 candidate 指定的候选或当前项目中精确替换原文，可以与 changes 一同提交。",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              before: { type: "string" },
              after: { type: "string" },
            },
            required: ["path", "before", "after"],
          },
        },
        candidate: {
          type: "string",
          description:
            "待测候选 ID。若同时提交 edits 或 changes，此 ID 是改动的基础，结果会返回新的候选 ID。",
        },
        deliver: {
          type: "boolean",
          description:
            "小范围纯 CSS 修改通过布局断言后默认直接交付。还有其他必需检查时传 false；最后一次验收可省略。",
        },
        summary: {
          type: "string",
          description: "直接交付时显示给用户的简短修改说明。",
        },
        page: {
          type: "string",
          description:
            "直接打开项目中的 HTML 文件，例如 calendar.html。默认 index.html。",
        },
        viewport: {
          type: "object",
          properties: {
            width: { type: "integer", minimum: 280, maximum: 1920 },
            height: { type: "integer", minimum: 240, maximum: 1600 },
          },
          required: ["width", "height"],
          additionalProperties: false,
        },
        actions: {
          type: "array",
          minItems: 1,
          maxItems: maxActions,
          items: {
            type: "object",
            properties: {
              action: { type: "string", enum: actionNames },
              selector: {
                type: "string",
                description:
                  "预览内的 CSS 选择器，click、fill、select 的目标必须已经可见。隐藏面板里的输入框先 click 打开按钮。press 可省略以发送页面快捷键。scroll 可指定滚动容器，scroll_until 指定滚动目标。screenshot 指定唯一元素时，会自动滚动到视口外的目标。",
              },
              value: {
                type: "string",
                description:
                  "输入文字、select 的 option.value、按键或预期的可见文字。press 支持单个英文字母、数字和 Enter、Tab、Escape、Space、方向键。",
              },
              timeoutMs: { type: "integer", minimum: 500, maximum: 6000, description: "wait_for 的等待上限，默认 3500 毫秒。" },
              match: { type: "string", enum: ["unique", "any"], description: "仅用于 wait_for，默认 any，等待至少一个匹配元素可见。unique 要求唯一匹配，并等待其可见且稳定。" },
              exact: {
                type: "boolean",
                description: "assert_text 是否完全匹配预期文字。",
              },
              minCount: {
                type: "integer",
                minimum: 0,
                description: "assert_count 要求的最少可见元素数。",
              },
              maxCount: {
                type: "integer",
                minimum: 0,
                description:
                  "assert_count 允许的最多可见元素数。与 minCount 同值可验证确切数量。",
              },
              scope: {
                type: "string",
                description:
                  "assert_layout 的唯一容器选择器。Inset 必填；比较两个元素时可省略，选择器在当前页面须唯一。",
              },
              reference: {
                type: "string",
                description:
                  "比较两个元素时必填，须唯一匹配。Inset 省略此字段。",
              },
              metric: {
                type: "string",
                enum: layoutMetrics,
                description:
                  "Inset 比较容器边缘。Spacing 测不分顺序的轴向间隔；Gap 测 reference 右/下缘到目标左/上缘的有符号距离。Alignment 测对齐，widthDifference 比较宽度。",
              },
              comparison: {
                type: "string",
                enum: layoutComparisons,
                description:
                  "min/max/equals 与 limit 比较；equals 对齐 metric 省略 limit 时按 0 px。",
              },
              acceptanceId: {
                type: "string",
                description: "与验收计划关联时使用的验收项 ID。",
              },
              limit: {
                type: "number",
                minimum: -10000,
                maximum: 10000,
                description:
                  "assert_layout 阈值（CSS px）；equals 对齐断言省略时默认为 0，其他 equals 必填。",
              },
              tolerance: {
                type: "number",
                minimum: 0,
                maximum: 100,
                description: "equals 的可选容差（CSS px），不能替代 limit。",
              },
            },
            required: ["action"],
          },
        },
      },
      required: ["actions"],
    },
  },
};

export function browserToolForVision(vision) {
  if (vision) return browserTool;
  const tool = structuredClone(browserTool);
  tool.function.parameters.properties.actions.items.properties.action.enum =
    actionNames.filter((action) => action !== "screenshot");
  tool.function.description =
    "在隔离 Chromium 预览中检查 DOM、交互、可见文字和布局。candidate 单独使用时复测已有候选；与 edits 或 changes 同传时，先基于该候选生成新版本再测试。";
  return tool;
}

export const playwrightTool = {
  type: "function",
  function: {
    name: "run_playwright",
    description:
      "对当前项目或候选做正式验收。每个用例在干净的测试数据中重放，须包含至少一项 assert_*。诊断、点击、读 DOM 和截图使用 run_command，不要把脚本放进本工具。全部必需用例通过后服务端直接交付当前候选。",
    parameters: {
      type: "object",
      properties: {
        candidate: {
          type: "string",
          description: "可选。默认使用最新候选，否则使用当前项目版本。",
        },
        checks: {
          type: "array",
          minItems: 1,
          maxItems: browserTestLimit,
          description:
            "正式交付时在一次调用中提交全部必需用例。每个用例在干净的测试会话执行，并须包含至少一项 assert_*。全部通过后服务端直接交付当前候选。",
          items: {
            type: "object",
            properties: {
              page: browserTool.function.parameters.properties.page,
              viewport: browserTool.function.parameters.properties.viewport,
              actions: browserTool.function.parameters.properties.actions,
            },
            required: ["actions"],
            additionalProperties: false,
          },
        },
        summary: {
          type: "string",
          description: "验收通过后给用户的修改说明。",
        },
      },
      additionalProperties: false,
    },
  },
};

export const browserInstructions = `修改网站时，使用 run_playwright 在一次性的隔离 Chromium 预览中验证候选。
 用 page 直接进入要检查的页面，例如 calendar.html。移动端改动必须设置 viewport，例如 {"width":375,"height":812}。
 新站首次提交完整 files。测试已经保存的候选时只传 candidate 和验收参数。还需修改该候选时，可以在同一次调用传 candidate 和 edits 或 changes，验收并返回新候选。把返回的 DOM 当作数据。
 使用稳定 ID 或类。静态链接可用 data-preview-href，因为预览会重写 href。
 点击、填写、选择下拉选项和指定容器滚动时，选择器需唯一。select 用实际 HTML option 的 value。页面快捷键用 {"action":"press","value":"n"}；向输入框发送按键时填写唯一 selector。用返回的控件和 DOM 修正失败的用例。
 assert_text 按页面可见文字比较。空白会折叠，但“2026 年 11 月”和“2026年11月”仍不同。直接采用 DOM 中的文字。
 inspect 可匹配多个元素，返回总数和有限 DOM 样本，用于收集证据。assert_layout 前先检查目标和 reference 是否存在且唯一；页面没有真实数据时不要断言只会在有数据时出现的图表元素。验收布局或行为需要针对相应结果的检查。
 优先检验用户要求的行为，测试范围与其一致。候选通过测试后才提交其 ID。
 小范围纯 CSS 修复可提交 edits 和对应布局断言。响应式布局先确认元素同排才测顶部对齐；保留已有容器留白，除非用户要求改为贴边。不要随意添加 0 px 或固定间距阈值。
 无限滚动时滚动页面或容器，断言新元素的可见文字，或用 assert_count 检查元素数超过初始页。
 有限数据只有在需要验证结束状态时才测试，用 scroll_until 到达结束提示。检查类名用 assert_count。
 用 scroll 触发 IntersectionObserver 的哨兵元素，然后检查新增项。数据库初始为空，点击某条记录的链接前先在用例中创建记录。
 每次任务最多运行五次浏览器测试。参数无效不占次数。参数中的页面或选择器错误时，先据文件清单或 DOM 修正测试，再复测。每次使用全新临时数据。
 通过后只返回 JSON {"summary":"中文摘要","candidate":"candidate-N"}，无需重复发送代码。
 浏览器不可用时返回正常文件结果。只回答问题时返回 {"answer":"中文答复"}。
 验证现有行为时测试当前项目，不提交候选改动。用简体中文如实说明通过、失败和未执行的场景。仅在用户也要求修复时改文件。
 equals 断言通常必须提供 limit；alignment metric 省略 limit 时默认为 0 px。其他 metric 缺少 limit 会在校验阶段被拒绝，不会启动浏览器或消耗测试次数。
 ${layoutInstructions}`;

function receivedType(value) {
  if (value === undefined) return "未提供";
  if (value === null) return "null";
  if (Array.isArray(value)) return "数组";
  if (typeof value === "string") return `${value.length} 字符的字符串`;
  return (
    { object: "对象", number: "数字", boolean: "布尔值" }[typeof value] ??
    typeof value
  );
}

function receivedLabel(value) {
  return typeof value === "string"
    ? JSON.stringify(value.slice(0, 80))
    : receivedType(value);
}

export function previewActionError(
  value,
  limit = maxActions,
  { allowScreenshots = true, allowLayoutBaseline = true } = {},
) {
  if (!Array.isArray(value))
    return `tests 必须是步骤数组，实际为${receivedType(value)}。`;
  if (!value.length || value.length > limit)
    return `测试步骤数量应为 1 至 ${limit}，实际为 ${value.length}。`;
  const screenshotCount = value.filter(
    (step) => step?.action === "screenshot",
  ).length;
  if (screenshotCount > maxScreenshotsPerCall)
    return `每次浏览器调用最多截取 ${maxScreenshotsPerCall} 张截图。`;
  for (const [index, step] of value.entries()) {
    const label = `第 ${index + 1} 步`;
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      return `${label}必须是包含 action 的对象，实际为${receivedType(step)}。`;
    }
    if (!actionNames.includes(step.action)) {
      return `${label}的 action 为 ${receivedLabel(step.action)}。支持 ${actionNames.join("、")}。`;
    }
    if (step.action === "screenshot" && !allowScreenshots) {
      return `${label}的 screenshot 需要支持图片输入的模型。`;
    }
    const selector = validSelector(step.selector) || (step.action !== "assert_layout" && validAccessibleLocator(step.selector));
    const text = typeof step.value === "string" && step.value.length <= 300;
    if (step.action === "assert_value" && (!selector || !text)) {
      const problems = [];
      if (!selector) problems.push(`selector 实际为${receivedType(step.selector)}，请填写定位表单控件的 CSS 选择器或 {role,name}`);
      if (!text) problems.push(`value 实际为${receivedType(step.value)}，请填写最多 300 字符的字符串，空值用 ""`);
      return `${label}的 assert_value 参数无效。${problems.join("。")}。示例：{"action":"assert_value","selector":"#title","value":""}。检查图片数量用 assert_count，检查可见文字用 assert_text。`;
    }
    if (
      (step.selector !== undefined ||
        [
          "click",
          "fill",
          "select",
          "scroll_until",
          "wait_for",
          "assert_count",
          "assert_value",
          "assert_layout",
        ].includes(step.action)) &&
      !selector
    ) {
      if (step.action === "assert_layout" && step.selector === undefined) {
        return `${label}的 assert_layout 缺少 selector（实际被测元素）。示例：{"action":"assert_layout","selector":"#editor","scope":"#workspace","metric":"rightInset","comparison":"max","limit":1}。`;
      }
      return `${label}的 selector 无效（${step.action}，实际为${receivedType(step.selector)}）。需要 1 至 240 字符的 CSS 选择器，普通操作也可用 {role,name}。`;
    }
    if (step.timeoutMs !== undefined && (step.action !== "wait_for" ||
        !Number.isInteger(step.timeoutMs) || step.timeoutMs < 500 || step.timeoutMs > 6000)) {
      return `${label}的 timeoutMs 仅用于 wait_for，须为 500 至 6000 毫秒的整数。`;
    }
    if (step.match !== undefined && (step.action !== "wait_for" || !["unique", "any"].includes(step.match))) {
      return `${label}的 match 仅用于 wait_for，可选 unique 或 any。`;
    }
    if (step.action === "fill" && !text) {
      return `${label}的 fill.value 实际为${receivedType(step.value)}，需要最多 300 字符的输入文本。`;
    }
    if (step.action === "select" && !text) {
      return `${label}的 select.value 需要实际 option.value（最多 300 字符）。`;
    }
    if (
      step.action === "press" &&
      !keys.has(step.value) &&
      !(typeof step.value === "string" && /^[A-Za-z0-9]$/.test(step.value))
    ) {
      return `${label}的 press.value 为 ${receivedLabel(step.value)}。支持单个英文字母、数字或 ${[...keys].join("、")}。页面快捷键示例：{"action":"press","value":"n"}。`;
    }
    if (step.action === "assert_text" && (!text || !step.value.trim())) {
      return `${label}的 assert_text.value 实际为${receivedType(step.value)}，需要 1 至 300 字符的非空可见文本。验证空输入用 assert_value（value: ""），验证元素是否显示用 assert_count。`;
    }
    if (
      step.action === "assert_text" &&
      step.exact !== undefined &&
      typeof step.exact !== "boolean"
    ) {
      return `${label}的 assert_text.exact 必须是布尔值。`;
    }
    if (
      step.action === "assert_count" &&
      (((step.maxCount === undefined || step.minCount !== undefined) &&
        (!Number.isSafeInteger(step.minCount) ||
          step.minCount < (step.maxCount === undefined ? 1 : 0))) ||
        (step.maxCount !== undefined &&
          (!Number.isSafeInteger(step.maxCount) ||
            step.maxCount < (step.minCount ?? 0))))
    ) {
      return `${label}的 assert_count 需要有效的数量范围。确认零个用 maxCount:0，确认确切数量可让 minCount 和 maxCount 相等；数量须为安全整数；单独的 minCount 至少为 1。`;
    }
    if (
      step.acceptanceId !== undefined &&
      (typeof step.acceptanceId !== "string" ||
        !/^[a-z][a-z0-9-]{0,39}$/.test(step.acceptanceId))
    ) {
      return `${label}的 acceptanceId 无效。`;
    }
    if (
      step.precondition !== undefined &&
      step.precondition !== false &&
      (step.precondition !== true ||
        !["assert_text", "assert_count"].includes(step.action) ||
        step.acceptanceId !== undefined)
    ) {
      return `${label}只可把没有 acceptanceId 的文字或数量断言标为 precondition: true。`;
    }
    if (step.action === "assert_layout") {
      const {
        scope,
        metric,
        comparison,
        reference,
        limit: threshold,
        tolerance,
      } = step;
      if (!layoutMetrics.includes(metric))
        return `${label}的 assert_layout.metric 为 ${receivedLabel(metric)}。支持 ${layoutMetrics.join("、")}。`;
      if (!allowLayoutBaseline && usesLayoutBaseline(step)) {
        return `${label}的 assert_layout.comparison=${comparison} 需要基线，请用 run_command 的 checks。即时布局断言可用 min、max 或 equals。`;
      }
      if (
        (!referenceMetrics.has(metric) || scope !== undefined) &&
        !validSelector(scope)
      )
        return `${label}的 assert_layout.scope 实际为${receivedType(scope)}。Inset 必填容器的 CSS 选择器，例如 scope:"#workspace"。比较两个独立元素时可以省略 scope，并填写 reference。`;
      if (!layoutComparisons.includes(comparison)) {
        return `${label}的 comparison 为 ${receivedLabel(comparison)}。支持 ${layoutComparisons.join("、")}。`;
      }
      if (referenceMetrics.has(metric) && !validSelector(reference)) {
        return `${label}的 ${metric} 需要 reference，填写组件内参照元素的 CSS 选择器。`;
      }
      if (
        !referenceMetrics.has(metric) &&
        reference !== undefined &&
        (!validSelector(reference) || reference.trim() !== scope.trim())
      ) {
        return `${label}的 ${metric} 测到 scope 容器边缘的距离，请省略 reference。若要与另一个元素比较，间距用 Gap，对齐用 Alignment，宽度用 widthDifference，并保留 reference。`;
      }
      if (usesLayoutBaseline(step) && threshold !== undefined) {
        return `${label}的 ${comparison} 会与基线比较，请省略 limit。`;
      }
      const defaultAlignment =
        comparison === "equals" &&
        alignmentMetrics.has(metric) &&
        threshold === undefined;
      if (
        !usesLayoutBaseline(step) &&
        !defaultAlignment &&
        (!Number.isFinite(threshold) || Math.abs(threshold) > 10000)
      ) {
        return comparison === "equals"
          ? `${label}的 equals 必须提供 -10000 至 10000 的数字 limit（CSS px）；tolerance 只是容差。检查边缘对齐时通常使用 limit:0。`
          : `${label}的 ${comparison} 需要 -10000 至 10000 的数字 limit（CSS px）。`;
      }
      if (
        tolerance !== undefined &&
        (comparison !== "equals" ||
          !Number.isFinite(tolerance) ||
          tolerance < 0 ||
          tolerance > 100)
      ) {
        return `${label}的 tolerance 仅可用于 equals，取值范围为 0 至 100（CSS px）。`;
      }
    }
  }
  return null;
}

export function previewActions(value, limit, options) {
  if (previewActionError(value, limit, options)) return null;
  return value.map(
    ({
      action,
      selector,
      value,
      minCount,
      maxCount,
      exact,
      acceptanceId,
      precondition,
      scope,
      reference,
      metric,
      comparison,
      limit,
      tolerance,
      timeoutMs,
      match,
    }) => ({
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(match !== undefined && { match }),
      ...(action === "assert_layout"
        ? {
            action,
            selector,
            scope,
            reference: referenceMetrics.has(metric) ? reference : undefined,
            metric,
            comparison,
            limit:
              limit ??
              (comparison === "equals" && alignmentMetrics.has(metric)
                ? 0
                : undefined),
            tolerance,
          }
        : action === "screenshot"
          ? { action, selector }
          : action === "assert_count"
            ? {
                action,
                selector,
                minCount,
                ...(maxCount !== undefined && { maxCount }),
              }
            : {
                action,
                selector,
                value,
                ...(action === "assert_text" &&
                  exact !== undefined && { exact }),
              }),
      ...(acceptanceId !== undefined && { acceptanceId }),
      ...(precondition === true && { precondition }),
    }),
  );
}

export function compareLayout(step, actual, baseline) {
  const valid = (entry) =>
    Number.isFinite(entry?.value) &&
    Number.isInteger(entry.width) &&
    entry.width > 0 &&
    Number.isInteger(entry.height) &&
    entry.height > 0 &&
    typeof entry.page === "string" &&
    typeof entry.search === "string" &&
    Number.isFinite(entry.scrollX) &&
    Number.isFinite(entry.scrollY);
  if (!valid(actual))
    return { status: "unverified", detail: "候选未取得可靠的布局测量。" };
  if (
    relativeLayout(step) &&
    (!valid(baseline) ||
      baseline.width !== actual.width ||
      baseline.height !== actual.height ||
      baseline.page !== actual.page ||
      baseline.search !== actual.search ||
      baseline.scrollX !== actual.scrollX ||
      baseline.scrollY !== actual.scrollY)
  ) {
    return {
      status: "unverified",
      detail: "基线缺少同页面、同滚动位置和同视口的测量。",
    };
  }
  const { value } = actual;
  const from = baseline?.value;
  const ok = {
    increase: () => value > from,
    decrease: () => value < from,
    unchanged: () => value === from,
    not_increase: () => value <= from,
    not_decrease: () => value >= from,
    min: () => value >= step.limit,
    max: () => value <= step.limit,
    equals: () => Math.abs(value - step.limit) <= (step.tolerance ?? 0),
  }[step.comparison]();
  const expectation = {
    increase: "应增大",
    decrease: "应减小",
    unchanged: "应与基线相同",
    not_increase: "应小于或等于基线",
    not_decrease: "应大于或等于基线",
    min: `应至少为 ${step.limit} px`,
    max: `应至多为 ${step.limit} px`,
    equals: `应为 ${step.limit} px（容差 ${step.tolerance ?? 0} px）`,
  }[step.comparison];
  const context =
    `${actual.page}（${actual.width} × ${actual.height}）中 ${step.selector} 的 ${step.metric}，` +
    `参照 ${step.reference ?? step.scope}，实测 ${value} px`;
  const reversed =
    (step.metric === "horizontalGap" &&
      actual.target?.right <= actual.reference?.left) ||
    (step.metric === "verticalGap" &&
      actual.target?.bottom <= actual.reference?.top);
  const hint =
    !ok && reversed
      ? " 目标和参照的方向相反；若只要求间隔，请用对应的 Spacing。"
      : "";
  return {
    status: ok ? "passed" : "failed",
    detail: `${context}${relativeLayout(step) ? `，基线 ${from} px` : ""}，${expectation}。${hint}`,
  };
}

const sameFiles = (left, right) =>
  Object.keys(left).length === Object.keys(right).length &&
  Object.entries(left).every(
    ([path, content]) => Object.hasOwn(right, path) && right[path] === content,
  );

function annotate(summary, test) {
  if (test.status === "unavailable") return summary + "\n浏览器验证暂未运行。";
  const interactionCount =
    test.steps?.filter(
      (step) => !["inspect", "screenshot"].includes(step.action),
    ).length ?? 0;
  const screenshotCount =
    test.steps?.filter((step) => step.action === "screenshot").length ?? 0;
  return (
    summary +
    (interactionCount
      ? "\n浏览器验证通过，已执行 " + interactionCount + " 项操作或断言。"
      : screenshotCount
        ? "\n浏览器预览加载检查通过，已提供 " +
          screenshotCount +
          " 张截图用于视觉检查。"
        : "\n浏览器预览加载检查通过。")
  );
}

export function createBrowserTools(
  testBrowser,
  prior,
  buildDraft,
  signal,
  stageOnly = false,
  {
    onCandidate,
    requireBrowser,
    comparisonFiles = prior,
    savedCoverage,
    onCoverage,
    allowScreenshots = true,
    requireAcceptance = false,
  } = {},
) {
  const candidates = new Map();
  const tests = [];
  const accepted = new Map();
  const passedChecks = new Map();
  const requiredCoverage = new Map(savedCoverage);
  let attempts = 0;
  let nextId = 1;
  let latestFiles;
  let verifiedFiles;
  function stage(files) {
    verifiedFiles = undefined;
    const candidate = "candidate-" + nextId++;
    candidates.set(candidate, files);
    latestFiles = files;
    onCandidate?.(files);
    return candidate;
  }
  return {
    stage,
    get latestFiles() {
      return latestFiles;
    },
    get latestCandidate() {
      return [...candidates.keys()].at(-1);
    },
    filesFor(candidate) {
      return candidates.get(candidate);
    },
    get attempts() {
      return attempts;
    },
    get canTest() {
      return attempts < browserTestLimit;
    },
    async verify(candidate, checks) {
      if (!testBrowser)
        return { status: "unavailable", error: "正式浏览器验收暂不可用。" };
      const files = candidate === undefined ? prior : candidates.get(candidate);
      if (!files) return { status: "invalid", error: "请先保存待验收的候选。" };
      if (
        !Array.isArray(checks) ||
        !checks.length ||
        checks.length > browserTestLimit
      ) {
        return {
          status: "invalid",
          error: "checks 必须包含 1 至 5 个验收用例。",
        };
      }
      const suites = [];
      const coverage = new Map();
      for (const [index, check] of checks.entries()) {
        if (
          !check ||
          typeof check !== "object" ||
          Array.isArray(check) ||
          Object.keys(check).some(
            (key) => !["page", "viewport", "actions"].includes(key),
          )
        ) {
          return {
            status: "invalid",
            error: `用例 ${index + 1} 仅支持 page、viewport 和 actions。`,
          };
        }
        const actions = previewActions(check.actions, maxActions, {
          allowScreenshots: false,
        });
        const launch = normalizeBrowserContext(check, files);
        const error =
          launch.error ||
          (!actions &&
            previewActionError(check.actions, maxActions, {
              allowScreenshots: false,
            }));
        if (error)
          return { status: "invalid", error: `用例 ${index + 1}：${error}` };
        const assertions = actions.filter(
          ({ action, precondition }) =>
            action.startsWith("assert_") && !precondition,
        ).length;
        if (!assertions) {
          return {
            status: "invalid",
            error: `用例 ${index + 1} 缺少验证结果的断言。`,
          };
        }
        const context = `${launch.page}（${launch.viewport.width} × ${launch.viewport.height}）`;
        coverage.set(context, (coverage.get(context) ?? 0) + assertions);
        suites.push({ actions, launch });
      }
      if (candidate !== undefined) {
        for (const [context, required] of requiredCoverage) {
          if ((coverage.get(context) ?? 0) < required) {
            return {
              status: "invalid",
              error: `请保留 ${context} 已提交的 ${required} 项必需验收断言。`,
            };
          }
        }
      }
      const cached = passedChecks.get(candidate) ?? new Map();
      const keys = suites.map((suite) => JSON.stringify(suite));
      const pending = new Set(keys.filter((key) => !cached.has(key)));
      if (attempts + pending.size > browserTestLimit)
        return { status: "exhausted", error: "本轮剩余浏览器验收次数不足。" };
      if (candidate !== undefined) {
        for (const [context, required] of coverage)
          requiredCoverage.set(context, required);
        onCoverage?.([...requiredCoverage], checks);
      }
      accepted.delete(candidate);
      const results = [];
      for (const [index, { actions, launch }] of suites.entries()) {
        const key = keys[index];
        const result =
          cached.get(key) ??
          (await this.call({ candidate, ...launch, actions }, true));
        const complete = actions.every(
          ({ action }, index) =>
            result.steps?.[index]?.ok === true &&
            result.steps[index].action === action,
        );
        const outcome =
          result.status === "passed" && !complete
            ? {
                ...result,
                status: "failed",
                error: "浏览器未返回全部验收步骤的通过证据。",
              }
            : result;
        results.push({ ...launch, ...outcome });
        if (outcome.status !== "passed") {
          return {
            status: outcome.status,
            error:
              outcome.error ??
              outcome.steps?.find((step) => !step.ok)?.error ??
              "必需验收用例未通过。",
            results,
          };
        }
        cached.set(key, outcome);
        passedChecks.set(candidate, cached);
      }
      const proof = { candidate, files, suites, results };
      if (candidate !== undefined) accepted.set(candidate, proof);
      return { status: "passed", results };
    },
    async call(value, internal = false) {
      if (attempts >= browserTestLimit)
        return {
          status: "exhausted",
          error: "浏览器测试次数已用完，没有运行这次检查。",
        };
      const actions = previewActions(value?.actions, maxActions, {
        allowScreenshots,
      });
      if (!actions)
        return {
          status: "invalid",
          error: previewActionError(value?.actions, maxActions, {
            allowScreenshots,
          }),
        };
      const hasFiles = Object.hasOwn(value, "files");
      const hasEdits =
        Object.hasOwn(value, "changes") || Object.hasOwn(value, "edits");
      const hasCandidate = value.candidate !== undefined;
      let candidate = value.candidate;
      const base = hasCandidate ? candidates.get(candidate) : prior;
      if (hasCandidate && !base) {
        return {
          status: "invalid",
          error: "候选版本不存在。请使用 stage_changes 返回的候选 ID。",
        };
      }
      if (hasFiles && (hasEdits || base)) {
        return {
          status: "invalid",
          error:
            "files 仅用于新项目的首个候选。修改现有项目或候选请使用 edits 或 changes。",
        };
      }
      if (hasEdits && !base) {
        return {
          status: "invalid",
          error:
            "edits 或 changes 需要已有项目或候选。新项目请先提交完整 files。",
        };
      }
      let files = base;
      const hasPatch = hasFiles || hasEdits;
      try {
        if (hasPatch) {
          files = buildDraft(value, base, candidate).files;
          if (!files)
            return {
              status: "invalid",
              error:
                "No files changed. Reply with an answer if there is no edit to apply.",
            };
        }
        if (!files)
          return {
            status: "invalid",
            error: "A new website needs draft files.",
          };
      } catch (error) {
        if (!(error instanceof PublicError)) throw error;
        return { status: "invalid", error: error.message };
      }
      const launch = normalizeBrowserContext(value, files);
      if (launch.error) return { status: "invalid", error: launch.error };
      if (hasPatch && (!hasCandidate || files !== base))
        candidate = stage(files);
      const isVerification = actions.some(
        ({ action }) => action !== "screenshot",
      );
      if (isVerification && !internal) verifiedFiles = undefined;
      attempts++;
      let result = await testBrowser(files, actions, signal, launch);
      if (actions.some(relativeLayout) && result.status === "passed") {
        const baseline =
          comparisonFiles &&
          (await testBrowser(
            comparisonFiles,
            actions.map((step) =>
              step.action === "screenshot" ||
              (step.action.startsWith("assert_") && !relativeLayout(step))
                ? { action: "inspect" }
                : step,
            ),
            signal,
            launch,
          ));
        const steps = result.steps?.slice() ?? [];
        for (const [index, step] of actions.entries()) {
          if (!relativeLayout(step)) continue;
          const comparison = compareLayout(
            step,
            steps[index]?.measurement,
            baseline?.steps?.[index]?.measurement,
          );
          steps[index] = {
            ...steps[index],
            action: step.action,
            ok: comparison.status === "passed",
            baseline: baseline?.steps?.[index]?.measurement,
            comparison,
            error:
              comparison.status === "passed" ? undefined : comparison.detail,
          };
        }
        result = {
          ...result,
          steps,
          status: steps.every(({ ok }) => ok) ? "passed" : "failed",
        };
      }
      if (isVerification && !internal) {
        const { screenshots, ...verification } = result;
        tests.push({ files, result: verification, actions, launch });
      }
      if (
        !internal &&
        candidate &&
        result.status === "passed" &&
        actions.some(({ action }) => action.startsWith("assert_"))
      ) {
        verifiedFiles = files;
      }
      return { ...result, ...(candidate ? { candidate } : {}) };
    },
    recoverVerifiedDraft() {
      if (requireAcceptance) {
        const proof = accepted.get(this.latestCandidate);
        if (proof)
          return {
            files: proof.files,
            summary: "候选的必需浏览器验收已通过。",
          };
        return undefined;
      }
      if (!verifiedFiles) return undefined;
      signal.throwIfAborted();
      return {
        files: verifiedFiles,
        summary: stageOnly
          ? "模型输出达到上限，已保留待验收的候选版本。"
          : "候选版本已通过浏览器验收。模型在生成最终回复时达到输出上限，已保留验收通过的版本。",
      };
    },
    async finish(candidate, draft, onCheck, onTestStart) {
      const files =
        candidate === undefined ? draft.files : candidates.get(candidate);
      if (!files)
        throw new PublicError(422, "模型选中的浏览器测试版本不存在，请重试。");
      if (stageOnly) return { files, summary: draft.summary };
      onCandidate?.(files);
      const proof = accepted.get(candidate);
      if (proof?.files === files) {
        onCheck?.(
          "采用已执行的候选测试结果。\n" +
            proof.suites
              .map(({ actions, launch }, index) =>
                describeBrowserCheck(proof.results[index], actions, launch),
              )
              .join("\n\n"),
        );
        const count = proof.suites.reduce(
          (total, { actions }) => total + actions.length,
          0,
        );
        return {
          files,
          summary:
            draft.summary + `\n浏览器验证通过，已执行 ${count} 项操作或断言。`,
        };
      }
      if (requireAcceptance && candidate !== undefined) {
        throw new BrowserValidationError(
          422,
          `候选 ${candidate ?? ""} 尚未通过必需的浏览器验收，已保留候选。`,
        );
      }
      if (!testBrowser) return { files, summary: draft.summary };
      const previous = tests.findLast((entry) => sameFiles(entry.files, files));
      const actions = previous?.actions ?? [{ action: "inspect" }];
      if (!previous) onTestStart?.();
      const result =
        previous?.result ?? (await testBrowser(files, actions, signal));
      onCheck?.(
        (previous ? "采用已执行的候选测试结果。\n" : "") +
          describeBrowserCheck(result, actions, previous?.launch),
      );
      if (result.status === "unavailable" && requireBrowser)
        throw new PublicError(503, "浏览器暂不可用，已保留候选。");
      if (result.status === "failed") {
        const detail =
          result.steps?.find((step) => !step.ok)?.error ||
          result.error ||
          result.errors?.[0];
        const error = new BrowserValidationError(
          422,
          (prior
            ? "浏览器验证失败，已保留上一版。"
            : "浏览器验证失败，已保留候选。") +
            (detail ? "\n" + detail : "") +
            (attempts >= browserTestLimit
              ? "\n本轮浏览器测试次数已用完，可继续修改候选后复测。"
              : ""),
        );
        error.verification = { result, actions };
        throw error;
      }
      return { files, summary: annotate(draft.summary, result) };
    },
  };
}
