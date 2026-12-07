# Web Agent 模块与断点恢复设计

每个建站任务都有一个持久工作区。Agent 在同一目录处理文本和二进制文件，容器重启后继续使用实际文件。交付保存通过验收的完整项目快照，并返回相对起始版本的增删改清单。

## 模块边界

| 组件 | 职责 |
| --- | --- |
| 工作台任务服务 | 校验用户和项目权限，创建、停止、恢复任务，持久化 checkpoint，向客户端推送进度，应用最终源码变更。 |
| Web Agent 模块 | 在同一服务进程内提供独立入口，组装模型上下文，维护计划，调度文件、shell 和浏览器工具，输出运行事件与交付请求。 |
| 持久工作区 | 项目目录保存实际文本文件和原始二进制文件。任务 Git 和目录外的测试 SQLite 用于开发和恢复。 |
| 执行容器 | 挂载该任务的工作区，运行 shell、预览服务和 Chromium。容器内的浏览器通过本地 CDP 接入。 |

模块入口接收任务 ID、用户需求及最新补充、起始版本、工作区句柄、可选 checkpoint 和取消信号。模型调用、容器管理、事件写入和交付由工作台通过接口注入。前端继续使用任务 ID 订阅进度。立项时记录项目和起始版本，恢复时校验任务归属。

## 执行模式与任务列表

Agent 在首段 ReAct 中理解请求，必要时先做少量调查，再根据范围自动选择模式。简单问答、单点查询和验证路径清晰的局部修改走 **Direct ReAct**。涉及多个独立结果、跨模块修改、迁移或多阶段验收的任务走 **ReAct → Plan-and-Execute → ReAct**。如果 Direct 在执行中发现范围扩大，可以带着已有工具结果切换到混合模式。

```mermaid
flowchart TD
    R["首段 ReAct<br/>理解需求、调查并判断复杂度"] --> M{"选择模式"}
    M -->|"单点需求"| D["Direct ReAct<br/>执行、观察、验证"]
    M -->|"多阶段任务"| P["建立任务列表<br/>定义每个节点的完成条件"]
    D -->|"发现范围扩大"| P
    P --> E["按顺序执行节点<br/>节点内用 ReAct 循环完成修改和验证"]
    E --> C["核对证据并标记节点完成<br/>持久化进度，通知前端"]
    C -->|"还有节点"| E
    C -->|"节点均完成"| F["末段 ReAct<br/>复核整体效果和交付证据"]
    F -->|"发现遗漏或回归"| P
    D -->|"结果达到要求"| O["回答或发起交付"]
    F -->|"复核通过"| O
```

- **任务列表**。混合模式必须先建立并保存任务列表。每个节点包含稳定 ID、任务说明、可验证的完成条件、当前状态及证据引用。节点状态为 `pending`、`in_progress`、`completed` 或 `blocked`。
- **完成标记**。执行器选取下一待执行节点并标记为 `in_progress`。Agent 达成该节点的完成条件后，通过 `complete_plan_step` 提交结果及相关工具调用 ID。服务端校验引用后保存 `completed`、证据和完成时间，向前端推送任务列表更新。验证失败时在当前节点内继续修复。等待用户决定或遇到无法继续的依赖时，标记为 `blocked` 并记录原因。
- **调整与恢复**。重规划优先调整待执行节点。新改动影响已完成节点的验证时，显式重开该节点并记录原因。停止后保存模式、列表及当前节点 ID。继续时恢复原模式和列表，核对未确认的操作，然后决定续跑当前节点或进入下一个节点。
- **最终复核**。所有节点完成后，末段 ReAct 汇总结果并复核完整用户流程。代码任务使用与当前源码匹配的验证证据发起交付。问答任务直接回复。

## 开发、验证与交付

```mermaid
flowchart TD
    U["用户或客户端"] -->|"任务需求"| T["工作台任务服务"]
    P[("正式项目版本与 SQLite")] -->|"起始源码和项目库一致性副本"| T
    T -->|"初始化源码、Git 基线和测试库"| W[("任务持久工作区")]
    T -->|"任务 ID、需求、工作区句柄"| A["Web Agent"]
    U -->|"上传图片或附件"| F[("工作台附件与产物存储")]
    F -->|"有权限的附件引用和图像内容"| A
    A -->|"需求、计划、工具结果和图片输入"| M["LLM"]
    M -->|"工具调用或结果摘要"| A
    A -->|"读、搜、改或运行 shell"| C["隔离容器与预览服务"]
    C <-->|"读写源码和测试库"| W
    C -->|"路径、退出码和命令输出"| A
    C -->|"浏览器截图记录"| F
    C -->|"shell 启动 Chromium，脚本通过 CDP 操作"| B["同一个 Chromium 标签页"]
    B -->|"页面和 API 请求"| C
    C -->|"最新页面和测试数据响应"| B
    B -->|"DOM、截图、控制台和交互结果"| C
    A -->|"验证失败，继续修改"| C
    A -->|"执行进度、工具状态和验证指纹"| K[("服务端 checkpoint")]
    A -->|"验证完成，请求交付"| D["工作台交付逻辑"]
    W -->|"新增和修改的内容、删除的路径"| D
    D -->|"核验源码与正式版本后原子更新"| P
    D -->|"新版本和修改摘要"| U
```

1. 代码修改任务启动时，将项目起始源码和 SQLite 一致性副本放入持久卷。新项目从空工作区和空测试库开始。临时 Git 初始化一次，作为任务起始基线。
2. Agent 直接读、搜、改工作区。首轮修改后打开预览，后续从同一个标签页刷新，检查用户要求的页面行为。容器通过本机 HTTP 服务直接打开项目 HTML，浏览器加载项目资源并访问 `/api/`。
3. Agent 可通过 `workspace_files` 或 Shell 直接操作项目目录。下载和生成二进制文件时写到目标路径。需要对比图片时使用 `view`，确认后删除不需要发布的候选文件。
4. 准备交付时，暂停派发新命令，等待在途命令完成，并确认后台进程停止写入源码。交付服务从同一份只读源码快照计算指纹、生成变更清单并读取文件。指纹与验证记录不符时，恢复工作区并重新验证。版本核对与源码更新放在同一事务内。正式项目版本已经变化时，返回冲突并保留工作区。

任务创建时，服务端记录正式项目的起始版本和对应的文件清单。临时 Git 可以帮助发现改动，交付清单以服务端保存的起始源码为准，即使 Agent 改动了 Git 索引或增加了提交，也能识别任务的净改动。发布事务写入版本清单及 SQLite BLOB，并切换项目的当前版本。容器传输二进制时使用原始字节，正式、草稿和分享预览按版本读取文件。旧版内嵌位图在打开版本时解码，旧任务卷在首次恢复时转换为真实文件。测试 SQLite 留在任务卷。

## 工具类型与接口

工具调用自动绑定当前任务和工作区，模型参数里无需传任务 ID、候选 ID 或宿主机路径。下表是建站 Agent 使用的接口。

| 类型 | 工具与输入 | 行为与输出 |
| --- | --- | --- |
| 文件操作 | `workspace_files({ operation, ... })` | `read` 列出、读取和搜索；`write` 下载、写文本、批量替换、复制、移动或删除；`view` 按路径看图片。查询二进制返回路径、类型和字节数。 |
| 命令执行 | `run_command({ command?, timeoutMs?, verification?, checks? })` | Shell 从项目根目录开始，可直接读写文本和二进制。后端检查用 `regression`，正式浏览器验收用 `checks`。 |
| 页面操作 | `browser_operate({ operation, page?, viewport?, tabId?, actions? })` | 打开和操作任务 Chromium 来检查实际页面，截图交给读图能力。 |
| 正式交付 | `deliver_changes({ summary, evidenceCallIds })` | 引用本任务的验证调用，请求交付当前工作区的净改动。服务端核对证据、冻结写入并应用增删改，返回新项目版本、变更路径或冲突原因。 |
| 联网搜索 | `search_web({ query })` | 通过工作台的搜索服务查询公开网页，返回标题、链接和摘要。用于查找官方文档、技术资料和公开数据。 |
| 网页读取 | `read_web_page({ url })` | 通过工作台读取搜索结果或用户提供的公开网页正文。 |

工作台右侧预览由 `open_preview` 和 `close_preview` 控制。任务浏览器的页面、标签和截图操作见 [浏览器工具说明](../server/browser-operation.md)。

### 文件调用示例

普通模式下，`read` 可以同时查询文本和二进制文件。

```json
{"operation":"read","paths":["app.css","images/background.jpg"]}
```

`view` 接受 PNG、JPEG、WebP、GIF 和 BMP 的项目路径。

```json
{"operation":"view","paths":["images/background.jpg","images/alternative.jpg"]}
```

```json
{"operation":"write","changes":{"images/unused.jpg":null,"theme.css":"body { margin: 0; }"},"transfers":[{"from":"images/alternative.jpg","to":"images/background.jpg","move":true}]}
```

有实际图片网址时，可以在一次 `write` 调用中用 `downloads` 将它写到项目路径，同时用 `edits` 更新 HTML 或 CSS 的相对引用。需要执行自定义处理时，可用 `run_command` 执行 `mkdir -p images && curl --fail --location --output images/background.jpg "图片网址"`。正式交付包含项目目录中符合路径和大小限制的普通文件。需要排除的候选图、临时下载页面和测试脚本由 Agent 从项目目录移除，或创建在 `TMPDIR`。工作区快照最多 12 MiB，单个文本文件最多 3 MiB。

```json
{"operation":"write","downloads":[{"url":"https://example.com/photo.jpg","path":"images/background.jpg"}],"edits":[{"path":"app.css","before":"url(images/old.jpg)","after":"url(images/background.jpg)"}]}
```

DeepSeek 严格模式将参数包在 `request` 中。写入模式的 `changes` 使用由 `path` 和 `content` 组成的数组，删除项的 `content` 填 `null`，不使用的可选字段也填 `null`。

```json
{"request":{"operation":"write","changes":[{"path":"images/unused.jpg","content":null}],"edits":null,"transfers":null,"downloads":null}}
```

严格模式也可以在一次调用里下载素材并更新引用。

```json
{"request":{"operation":"write","changes":null,"transfers":null,"downloads":[{"url":"https://example.com/photo.jpg","path":"images/background.jpg"}],"edits":[{"path":"app.css","before":"url(images/old.jpg)","after":"url(images/background.jpg)"}]}}
```

普通 Shell 每次从项目根目录启动。`timeoutMs` 只限制 Shell。后端检查使用 `verification: "backend"` 和 `regression.script`。正式浏览器验收传 `verification: "browser"` 和 `checks`，默认验收 `index.html`。

正式验收包含至少一项页面断言。工作台把当前源码和工作区测试 SQLite 的一致性副本交给独立的 Playwright 验收容器，浏览器从新页面和空的浏览器存储开始。需要特定页面状态时，在验收步骤里重做准备操作。每次调用都有 `callId`，验收通过后才会登记可交付的浏览器证据。

服务端记录验证开始和结束时的源码指纹。正式证据要求执行器成功完成至少一条页面断言，且验证前后指纹一致。交付时核对证据属于当前任务，且对应即将同步的源码。后端测试可标记为 `backend`，作为补充证据。交付时引用成功验收结果顶层的 `callId`。普通读写命令的 ID 无法作为交付证据。如果误带此类 ID，且当前源码已有匹配的浏览器验收，错误结果会列出可重试交付的证据 ID。重复提交同一任务时返回已有交付结果。

### Node.js 与 Playwright 断言

涉及页面显示、布局或交互的源码改动，交付前必须用 Playwright 连接 Chromium，验证用户关心的实际页面行为。`deliver_changes` 对这类任务要求至少引用一条与待交付源码匹配的 Playwright 浏览器验证记录。语法检查、接口测试和源码检查可补充其他验证证据。

镜像预装 Node.js、`playwright-core` 和 Chromium，容器通过 `NODE_PATH` 提供 CommonJS 模块解析。Agent 通过 `run_command` 执行 Node.js 脚本，每轮验证连接一次 CDP，在同一脚本中完成刷新、定位、交互、断言和必要截图。Playwright 负责连接和操作真实页面，`node:assert/strict` 可用于比较页面观察值。短检查可以直接用 heredoc，多步骤验证可以写成脚本复用。

```sh
node "$BROWSER_CTL" start && node <<'NODE'
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

async function verify() {
  const browser = await chromium.connectOverCDP(process.env.CDP, { timeout: 5000 });
  try {
    const origin = new URL(process.env.PROJECT_URL).origin;
    const page = browser.contexts().flatMap(context => context.pages())
      .find(tab => tab.url().startsWith(origin + '/'));
    assert.ok(page, '找不到项目标签页');
    await page.reload({ timeout: 8000 });
    await page.getByRole('button', { name: '保存' }).click({ timeout: 3000 });
    const status = page.getByRole('status').getByText('保存成功', { exact: true });
    await status.waitFor({ state: 'visible', timeout: 3000 });
    assert.equal((await status.innerText()).trim(), '保存成功');
    console.log('保存后显示成功提示');
  } finally {
    await browser.close();
  }
}

verify().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
NODE
```

这个脚本演示诊断用的 CDP 连接和断言方式。正式验收由工作台在独立容器中执行声明式检查并记录结果。`$BROWSER_CTL` 的启动操作可重复调用，已运行的 Chromium 会被复用。通过 CDP 接入的脚本在结束时断开客户端，Chromium 保持后台运行。

正式验证脚本为每次运行准备明确的初始状态，并断言本次操作产生的结果。例如验证新增记录时，先生成本次运行独有的名称，确认列表中没有该名称，再创建记录并断言列表显示它。复测可以沿用同一个标签页和测试库。脚本通过设置路由、准备数据或清理自身创建的记录，让结果可重复。

`search_web` 和 `read_web_page` 复用工作台的联网能力。搜索参数只包含完成查询所需的公开信息。网页内容作为资料传给模型。

- 建站任务 Shell 可访问受限的公网，可下载文件或在构建阶段处理外部数据。
- 候选和已发布页面的 `fetch`、XHR 受 `connect-src 'self'` 约束，可访问同源静态文件和 `/api/`。正式浏览器验收在独立离线容器运行，素材和数据应随项目提供。
- 站点后端在 QuickJS 中运行，提供 `db` 存储接口，无法使用 `fetch`、Node.js 或外网。实时第三方服务需要另行确认运行时接入方式。

辅助工具保留各自职责。`update_plan` 和 `complete_plan_step` 管理计划，`ask_user` 收集必要决定，`search_project_history` 和 `read_attachment` 读取需求资料。多个 Agent 参与时，调查可以并行，主 Agent 负责工作区写入和交付。

## 图片输入

- 项目图片通过 `workspace_files.view` 从工作区读取，在模型的图片输入中查看。普通文件查询和恢复任务的上下文只携带二进制文件元数据。
- `browser_operate` 或正式验收执行截图时，平台调用读图能力并返回结果，Agent 再决定修改或交付。截图证据保留在任务记录里。
- 发布读取项目目录中的真实字节。版本和浏览器预览之间按权限传输原始文件；已发布图片无需通过任务记录加载。

## Checkpoint 与继续

Checkpoint 按任务 ID 持久化。它保存起始版本、工作区标识、任务状态、执行模式、任务列表及节点状态、当前节点 ID、近期工具结果、未确认的调用，以及最近一次验证的源码指纹和证据。原始请求与完整工具日志可按任务 ID 查阅。持久卷保存源码、Git 基线和测试库，任务 checkpoint 保存执行进度。

```mermaid
sequenceDiagram
    participant U as 用户
    participant T as 工作台任务服务
    participant A as Web Agent
    participant K as Checkpoint
    participant C as 容器与持久工作区

    A->>K: 保存调用 ID、操作摘要和 running 状态
    A->>C: 执行文件或浏览器操作
    C-->>A: 返回结果或在途中断
    A->>K: 记录结果和进度，或标记结果未知
    U->>T: 停止
    T->>A: 停止派发，限时等待在途调用
    T->>C: 停止执行容器，保留任务卷
    T->>K: 保存恢复位置与待核对调用
    U->>T: 继续，提交原任务 ID
    T->>K: 读取任务进度和工作区标识
    T->>C: 启动容器并挂载原任务卷
    A->>C: 核对未确认操作，重开浏览器并复测
    A->>K: 更新核对结果，继续计划
```

- **客户端断开**。任务继续运行。客户端带任务 ID 和上次收到的事件位置重连，先补收事件，再订阅实时进度。
- **任务暂停或容器退出**。恢复时以任务卷的实际文件和 SQLite 为准，先核对结果未知的操作。例如对照文件差异，或者查询测试记录是否已经创建，再决定是否重试。浏览器重建后，重新执行依赖标签页或表单状态的步骤。
- **执行并发**。同一任务只允许一个执行实例取得写权限。写权限释放前，等待在途操作结束或终止旧容器。重复点击继续时返回同一运行状态。
- **待确认的业务决定**。用户未在等待时间内回答时，保存问题并停止任务。即使模型在同一批次还提交了后续工具，也不会执行。继续时可提交原选项的完整文字，其他输入会重新显示原问题。
- **模型上下文**。继续时传原始需求、最新补充、已确认的用户决定、计划、近期相关工具结果、当前变更路径和待核对操作。较早的内容通过摘要或历史检索获取，源码按需从工作区读取。

## 验收场景

- 新建站点和修改已有站点均能直接在容器写源码，刷新同一标签页后看到最新代码。
- shell 通过补丁、脚本或格式化产生的新增、修改、删除均能进入交付清单。测试数据库、浏览器文件和 Git 元数据留在任务卷。
- 按同一个项目路径读取、复制、移动和删除图像及其他二进制文件。图片经读图输入查看，重新打开草稿和发布版本后仍可显示。
- 浏览器交互失败后可以在原工作区修复并复测。验收之后再改源码时，需要重新验证才能发布。
- 仅打印成功或返回退出码 0 的脚本无法交付。正式执行器须返回与当前源码一致的实际断言结果。同一用例连续运行，上一轮留下的数据无法替代本轮操作结果。
- Agent 已暂存或提交的改动仍计入交付清单。模拟后台写入以及正式版本并发更新，确认交付使用同一只读快照并正确返回冲突。
- 客户端重连能收到原任务后续事件。主动停止和容器异常退出后能从原工作区继续。
- 简单任务直接执行。复杂任务生成可见列表，节点通过后逐项标记完成，停止并继续后保留原节点状态和完成证据。
- 模拟写入成功而工具结果尚未保存的中断，确认恢复先核对真实状态，避免重复写入。重复继续和正式版本前进时，验证任务互斥与交付冲突处理。
