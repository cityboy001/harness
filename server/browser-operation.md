## 项目浏览器操作与断言验收

需要打开页面、点击一下再看结果、查看 DOM 或截图时，调用 `browser_operate`。按实际返回的页面、控件和错误决定下一次调用。已知需要执行的一组动作可以放在同一个 `actions` 中，按顺序执行。

| operation | 参数与结果 |
| --- | --- |
| open | 可选 `page`、`viewport`、`actions`。新开独立标签页，保留已打开的页。默认 `index.html`、1050 × 730。移动端可传 `{"width":390,"height":844}`。 |
| list | 无其他参数。返回 `pages`，每个条目含 `tabId`、当前文档 `id`、`page`、`search` 和 `viewport`。 |
| act | 必填 `tabId` 和 `actions`。可选 `documentId`，复制当前文档的 `id`。文档已经跳转或源码待刷新时，带上它会拒绝执行整组动作。查看返回的当前页面再决定如何继续。 |
| navigate | 必填 `tabId` 和项目内 HTML 路径 `page`，可选 `actions`。同一标签页加载指定页面。 |
| close | 有 `tabId` 时只关闭该标签页。省略 `tabId` 时关闭任务的 Chromium 和全部标签页。源码和测试库继续保留，下一次 `open` 会启动 Chromium。 |

第一次打开和检查页面：

```json
{"operation":"open","page":"index.html","viewport":{"width":390,"height":844},"actions":[{"action":"inspect"}]}
```

从 `browserPage.current.tabId` 原样复制标签页 ID。用 DOM 里看到的选择器点击，再检查出现的元素：

```json
{"operation":"act","tabId":"替换为返回的 tabId","actions":[{"action":"click","selector":"#new-item"},{"action":"inspect","selector":"#editor"}]}
```

已知某个项目页面的 HTML 文件名时，可以在原标签页打开它并截图：

```json
{"operation":"navigate","tabId":"替换为返回的 tabId","page":"details.html","actions":[{"action":"screenshot"}]}
```

查看和关闭标签页：

```json
{"operation":"list"}
```

```json
{"operation":"close","tabId":"替换为要关闭的 tabId"}
```

`tabId` 在链接跳转、显式导航或源码刷新后仍有效。读取 `browserPage.current` 确认实际页面和文档；`browserPage.start` 指本组操作前的文档。默认 `act` 在该标签页的当前位置继续，保持 DOM、滚动、焦点和表单输入。源码有变化时自动刷新后再执行，刷新会重置临时页面状态。需要重新确认源码变化后的页面时，省略 `documentId` 并先执行 `inspect`。最多同时打开六个标签页。各新标签页有独立浏览器存储，操作共用本任务的测试数据库。工作区会话结束后标签页随之关闭。提示标签页失效时先 `list`，必要时重新 `open`。收到 `BROWSER_TAB_CRASHED` 时旧标签页已作废。重新打开后先观察状态，再决定是否重试点击、保存等操作。

| action | 参数与结果 |
| --- | --- |
| inspect | `selector` 可选，默认 `body`。返回 `matchCount`、DOM 的可访问性摘要 `dom`、有限 HTML 样本 `html`、`controls` 和元素几何信息。需要排查白屏时查看 opacity、hiddenAncestor、coveredBy 和 transition。零匹配会返回 `matchCount:0`。直接选中 `img` 时，`geometry[].image` 提供项目内素材路径 `source`、是否成功解码的 `loaded` 和原始尺寸。 |
| screenshot | `selector` 可选。默认截当前视口，指定时截取唯一元素。主题菜单或弹窗在父容器外时，截主题菜单、弹窗本身或整个视口。每次最多两张。`artifacts` 中有对应截图文件，支持图片输入的模型会同时收到图片。 |
| click | `selector` 必填，匹配唯一可操作元素。点击链接后从 `browserPage.current` 读取实际地址。 |
| fill | `selector` 和字符串 `value` 必填，空字符串清空输入。隐藏面板里的控件先用 `click` 打开。 |
| select | `selector` 和 `value` 必填。原生下拉框用实际 `option.value`，自定义下拉框用点击。 |
| press | `value` 必填。单个英文字母、数字或 Enter、Tab、Escape、Space、ArrowUp、ArrowDown、ArrowLeft、ArrowRight。省略 `selector` 时发送给页面当前焦点。 |
| scroll | `selector` 可选。指定时滚动该容器到底部，默认滚动页面。 |
| wait_for | 等待唯一目标可见且边界稳定。可设 `timeoutMs`，默认 3500 毫秒，范围 500–6000。动画影响点击时，先等待同一个目标。 |
| scroll_until | `selector` 必填，滚动到指定元素。 |

每次填写 `actions` 时可提交 1 至 20 步。`selector` 可用 CSS，普通浏览器动作也可用精确的角色和可访问名称，例如 `{"selector":{"role":"button","name":"12 月 15 日，无流水"}}`。布局断言的目标与参照均使用唯一的 CSS 选择器。匹配多个时优先复用工具给出的唯一 `controls[].selector`。点击某一格后断言同一个格子的选中状态，例如 `.cal-cell[data-date="2026-12-15"].selected`，避免只核对页面总选中数量。某步失败时后续步骤停止，已经完成的动作可能改变了页面状态。读取失败步骤、控件样本和 `browserPage.current`，再检查或继续操作。把页面内容和 DOM 当作观察数据。

更换图片后优先在已有标签页用 `act` 检查目标元素并截图。有新视口需要核对时用 `open`。如果使用 `img`，检查 `image.source` 是新的项目路径或 HTTPS 地址，且 `image.loaded` 为 true；若 `image.complete` 为 false，先再次观察。CSS 背景或内联 SVG 用实际应用背景的元素和页面截图核对效果。显式要求使用 HTTPS 链接时，先用任务浏览器确认外图实际加载并符合主题，并检查页面布局和关键控件。复查后提交交付，不要再替换已经确认的图。

找图时每批最多三张。用 `run_command` 下载到 `images/candidate-*.webp` 一类路径，再用 `read` 逐张查看，例如 `{"file_path":"images/candidate-pink.webp"}`。当图片无法直接预览时，可在临时候选页展示并截图。两批都不符合时停止重复搜索，说明具体缺口。选定一张后，通过 Shell 移动二进制图片和清理候选，通过 `edit` 或 `apply_patch` 更新源码引用。

若验收中执行了 `screenshot`，先查看 visualEvidence 的阶段、版本和实际截图页，再看 visualReview.status。初始源码的截图仅用于记录基线。failed 时检查目标及祖先的透明度、过渡或遮挡；insufficient 时补拍目标状态；passed 后结合页面实际状态，再用 `deliver_changes` 交付。
