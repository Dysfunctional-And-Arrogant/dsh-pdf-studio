# 开发与架构

本文面向需要修改源码、调试或运行回归测试的开发者。首次使用请看 [README](../README.md)。

## 环境与依赖

- **Node.js ≥ 22.13.0**（当前验证环境为 Node 24.15.0）与 npm；依赖版本由 `package-lock.json` 锁定。
- **DSH Desktop**：用于加载本地 bundle 和运行内嵌 Agent / 全文摘要。普通单元测试不需要启动 DSH。
- **Chromium / Edge**：仅用于 `tests/e2e-*.mjs`。仓库使用 `playwright-core`，不自动下载浏览器；可以用 `PDF_STUDIO_BROWSER` 指定可执行文件，否则使用测试脚本中的 Windows Edge 默认路径。

```bash
npm ci
npm run build      # 生成 client.js、assets/pdfium-text.worker.js，并同步 assets/pdfium.wasm
npm test           # Node 内置测试运行器；不会启动浏览器
npm run check      # build + test，提交前的最小检查
```

不要手改 `client.js` 或 `assets/pdfium-text.worker.js`，它们由 `build.mjs` 从源码生成。依赖升级后也要重新构建并检查 diff，特别是 `assets/pdfium.wasm` 的版本需要与 `@hyzyla/pdfium` 一致。

## 目录概览

| 路径 | 作用 |
| --- | --- |
| `index.js` | DSH host 入口：注入 `webServer` 与 `systemPrompt`。只给与当前标签匹配的 Agent 会话注入 PDF 文本。 |
| `host.js` | 本机 HTTP API、文件读写、SHA-256 修订校验、全文摘要代理、按会话保存的临时 PDF 上下文。 |
| `cordis.patch.yml` | DSH bundle 的补丁；插入 `@local/dsh-pdf-studio` 插件。**修改包名时要同步修改这里。** |
| `src/main.jsx` | 客户端入口，挂载到 DSH 侧栏面板。 |
| `src/app.jsx` | 编辑器状态、标签页、打开/保存流程、摘要请求、主题与本地界面逻辑。 |
| `src/page-stage.jsx`、`src/render.js`、`src/render-cache` 相关代码 | 连续长卷、页面槽位、PDFium 栅格化调度和渲染缓存。 |
| `src/text-index.js`、`src/pdfium-text.worker.js` | 后台 Worker 提取字符边界、词分组和文字索引；主线程据此做真实字形范围选择。 |
| `src/text-selection.js`、`src/text-layout.js` | 选区、跨页与多行基线归并。 |
| `src/pdf-markup.js`、`src/pdf-export.js` | 文字标记（PDF 原生注释）与页面内容流绘制的批注、页面变换与最终导出。 |
| `src/properties.jsx`、`src/agent-dock.jsx`、`src/document-summary.js` | 属性/标注面板、内嵌 DSH 会话、摘要文本摘录与请求。 |
| `src/file-browser.jsx`、`src/icons.jsx`、`src/geometry.js`、`src/styles.css` | 路径选择器、图标、几何工具与样式。 |
| `assets/` | PDFium WASM、文字 Worker、PDF.js 运行文件/CMaps/字体，以及仓库自带字体。 |
| `locale/` | DSH 插件市场卡片使用的标题和说明。 |
| `tests/` | Node 单元测试、浏览器 E2E、可选性能脚本和 `demo.pdf`。 |
| `docs/` | 开发说明、截图与第三方许可证副本。 |

## 数据流

### 1. 打开与渲染

1. 客户端通过本机 API 浏览目录并读取 PDF，得到文件字节、真实路径、大小和修订标识，然后在标签页中创建独立文档状态。超过 **200 MiB** 的文件由 host 拒绝。
2. 页面在连续的固定高度槽位中展示；PDFium 在后台 Worker 中提取文字几何并栅格化页面。缩放范围为 25%–400%，页面图按像素预算进入 LRU 缓存；远处的页面不会一起保留高分辨率位图。
3. 文字选择依赖字符矩形和文本行，而不是浏览器对 `<span>` 的选区；因此选区能贴合多行、跨页，并为下划线/波浪线使用真实基线。跨页选区在导出时按页拆成各自的标记。
4. `pdfjs-dist` 用于读取链接、元数据、书签/表单结构及已有批注等阅读信息；渲染高保真页面与文字几何主要靠 PDFium。

### 2. 批注与导出

- **文字标记**：高亮、下划线、波浪线、删除线保存为 PDF 原生注释（`/QuadPoints`、颜色、不透明度、`/Contents` 评论、作者与外观流），其他 PDF 阅读器通常可以显示和编辑评论。文字标记固定依附于原来的字符几何，不支持拖动。
- **自由批注**：文本框、画笔、荧光笔、矩形、椭圆以及旋转后的页面批注会由 `pdf-export.js` 写入页面内容流；导出时按页面尺寸、旋转与坐标变换还原位置。字体使用仓库自带的 Noto Sans SC（已精简 GSUB 表）并嵌入 PDF。
- **页面结构**：旋转、移动、复制、删除会改变页面顺序。若原文档有书签、表单域等页引用结构，界面会在操作前提示风险；不改变页结构时导出流程会尽量保留原有阅读信息。
- **保存**：打开时记录 SHA-256 修订；`PUT /file` 只有修订匹配才覆盖。若文件被其他程序改动，host 返回 `409`，客户端提示用户确认后才可强制覆盖。另存和下载不覆盖原路径。

### 3. 全文摘要与 Agent

| 项目 | 当前实现 |
| --- | --- |
| 摘要触发 | 新 PDF 打开后自动请求；也可在属性面板手动刷新。每个文档在标签页内存中缓存摘要，不写回 PDF。 |
| 摘要输入 | 客户端从 PDF 可提取文字构建摘录，上限 **48,000 字符**；长文按每页首尾节选。host 还会在 50,000 字符处硬截断。 |
| 摘要模型 | host 通过当前 DSH 的 LLM 服务调用 **默认模型**，要求输出 180–350 字中文概述；单次调用超时 60 秒。具体网络位置与数据政策由用户配置的模型提供商决定。 |
| 摘要输出 | 仅作为界面内的“仅供参考”文本，不写回 PDF。 |
| Agent 绑定 | 每个标签建立独立的 DSH 会话。Tab 文本摘录以 `sessionId` 为键暂存在 host 内存中（最多 64 个会话，每个 50,000 字符上限）；`systemPrompt` 的上下文提供器按当前 Agent 的 session id 注入。 |
| 会话生命周期 | 第一条消息发送前先暂存会话，关闭标签后归档并移除该标签的 PDF 文本上下文；普通 DSH 对话不会收到该上下文。 |

> 修改 AI 数据流（摘录范围、默认模型、保存位置、会话绑定）时，必须同步更新 README 的“隐私与数据边界”和 `SECURITY.md`。不要把“PDF 本地处理”宣传成“AI 功能不发送数据”。

## Host API

`registerApiRoutes()` 在 DSH `webServer` 注册 `/api/pdf-studio` 前缀。`dispatch()` 先检查 TCP 来源地址、`Host` 和 `Origin` 都必须属于本机 loopback；然后才分发以下接口。该边界用于阻止远程/非本机网页访问，**不**用于隔离同一台机器上的恶意进程或已授权的本机应用。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/pdf-studio/meta` | 返回插件/运行环境的元信息。 |
| `GET /api/pdf-studio/browse?path=…` | 列出目录中可选择的文件夹和 PDF。 |
| `GET /api/pdf-studio/file?path=…` | 读取 PDF；响应头携带 `x-pdf-path`、`x-pdf-size`、`x-pdf-revision` 和修改时间。 |
| `PUT /api/pdf-studio/file` | 写出 PDF（保存或另存）；覆盖已有文件时校验修订。 |
| `POST /api/pdf-studio/summary` | 接收文字摘录并调用 DSH 默认模型，返回摘要。 |
| `PUT /api/pdf-studio/agent-context?sessionId=…` | 设置某个 Agent 会话的 PDF 文本上下文。 |
| `DELETE /api/pdf-studio/agent-context?sessionId=…` | 移除某个 Agent 会话的 PDF 上下文。 |
| `GET/HEAD /api/pdf-studio/assets/…` | 分发 PDF.js、CMaps、字体、PDFium WASM 与 Worker 等静态资源；拒绝路径穿越。 |

响应中的敏感路径只在本地 API、界面中使用，**不要**写入 README、测试断言或公开 Issue。

## 源码约定

- **包名**：`@local/dsh-pdf-studio`。`build.mjs` 把它写进 `client.js` 的模块 id，`cordis.patch.yml` 也引用它。要改成 npm 公开包名时，同时调整两处并重建。
- **构建目标**：`es2022`、浏览器平台；`react` 外部化，由 DSH 页面提供。不要把 React 打进 `client.js`。
- **字体**：修改 `assets/fonts` 或启动时加载的字体前，检查 [assets/fonts/LICENSE.txt](../assets/fonts/LICENSE.txt) 与 OFL 条款，避免把带巨大 GSUB 表的完整中文字体带入包体积。
- **PDFium 渲染**：低倍率下既要限制像素数，也要保持文字索引独立与足够清晰；改动渲染调度后跑 `test:ui:scrollzoom`、`test:ui:cache`、`test:ui:continuous`，并用大文档测滚动与内存。
- **选区/基线**：任何选区算法或基线归并的修改都要跑文本相关 E2E（`test:ui:text*`、`test:ui:neighbor`、`test:ui:flow`）与 `pdf-markup.test.mjs`。
- **草稿恢复**：草稿只在面板重挂载时有效，不应把它描述成刷新/重启后持久化；释放资源或新增 listener 时注意解除订阅。
- **依赖与许可证**：引入新依赖时更新 `THIRD_PARTY_NOTICES.md`，并在 `docs/licenses/` 或包原有许可位置保留许可证文本。

## 测试

### 单元测试

`npm test` 使用 Node 内置 `node --test tests/*.test.mjs`，覆盖几何、文字索引/布局/选区、PDF 标记与导出等纯逻辑。它不会打开浏览器，也不需要 DSH 实例，适合作为日常提交门槛。

### UI 回归测试

UI 测试需要本地测试夹具和已安装的 Chromium 系浏览器（默认 Windows Edge）：

```bash
# 终端 A：启动夹具服务并在前台保持
npm run test:ui:server

# 终端 B：按需运行
npm run test:ui              # 基础编辑器流程
npm run test:ui:tabs         # 多标签、切换与恢复
npm run test:ui:text         # 文字标记
npm run test:ui:textdrag     # 文字选区拖动
npm run test:ui:neighbor     # 相邻页/跨页边界
npm run test:ui:flow         # 跨页文本流
npm run test:ui:continuous   # 连续长卷
npm run test:ui:scrollzoom   # 滚动与缩放
npm run test:ui:agent        # 内嵌 Agent 对话
npm run test:ui:summary      # 摘要请求与显示
npm run test:ui:cache        # 渲染缓存
npm run test:ui:links        # 链接跳转与打开
```

默认夹具是 `tests/ui-harness.mjs --port 7391 --hold`。部分脚本会调用真实 DSH/模型或需要特定测试数据；如果脚本开头明确读取 `tests/datasets/…`，请先按脚本里的文件名准备自己的测试 PDF。**数据集不随仓库分发**（体积与第三方版权原因），`.gitignore` 已忽略 `tests/datasets/`。`tests/demo.pdf` 可用 `tests/make-demo.mjs` 生成，是仓库内置的合成演示文档。

若浏览器可执行文件不在脚本默认位置，设置环境变量：

```powershell
$env:PDF_STUDIO_BROWSER = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
npm run test:ui
```

`npm run perf:ui:continuous` 等性能脚本是可选的本地基准，不应在未记录机器、浏览器版本、文档与采样方法时把数字当成通用性能承诺。

## 提交流程

1. 运行 `npm ci && npm run check`，必要时加跑相关 UI 回归。
2. 运行 `npm run build` 后确认源码与生成产物一致；把 `client.js`、`assets/pdfium-text.worker.js` 和 `assets/pdfium.wasm` 的变更一起提交。
3. 更新 `CHANGELOG.md` 与需要调整的用户文档。
4. 检查 `git status` 与 `git diff --stat`：不要提交 `node_modules/`、`tests/datasets/`、`tests/artifacts/`、`.research/`、`.rollback/`、日志、真实研究文档、个人绝对路径、API Key 或其他凭据。
5. 在 Issue/PR 中以最小化、可公开的 PDF 复现问题；不要上传包含个人信息的原始文档。

## 发布前公开检查

- [ ] 用本地维护的敏感词清单扫描个人目录、云盘名称、访问令牌前缀、真实姓名等结果并逐项确认；路径样例和公开依赖的固定浏览器路径应能解释。
- [ ] `docs/screenshots` 中没有个人会话栏、用户名、通知、任务栏或其他私有内容。
- [ ] README、`locale/*.json`、`package.json` 的描述与实际行为一致，特别是 AI 数据去向。
- [ ] MIT `LICENSE`、第三方声明与 `docs/licenses/` 完整。
- [ ] GitHub 仓库可见性为 public，description/topics 与README相符，默认分支可正常克隆。
