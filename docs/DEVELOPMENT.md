# 开发与架构

本文面向需要修改源码、调试或运行回归测试的开发者。首次使用请看 [README](../README.md)。

## 环境与依赖

- **Node.js ≥ 22.13.0**（当前验证环境为 Node 24.15.0）与 npm；依赖版本由 `package-lock.json` 锁定。
- **SQLite**：知识库使用 Node.js 内置的 `node:sqlite`，不需要额外原生数据库依赖。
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
| `index.js` | DSH host 入口：注入 `webServer`、`systemPrompt`，并在 `agent/pre-step` 为分组会话临时追加一轮原文检索证据。 |
| `host.js` | 本机 HTTP API、文件读写、SHA-256 修订校验、全文摘要代理、知识库路由、RAG 索引任务与按会话保存的临时 PDF 上下文。 |
| `library.js` | 使用 `node:sqlite` 的知识库数据层：目录和副本管理、书目元数据、引用导入、PubMed 补全、标签、分组、检索、文章总结与 RAG 数据表。 |
| `rag.js`、`rag-embedding.js` | 按页切块、本地 FTS5 检索、向量存取与混合排序；可选的 MiniMax `embo-01` 云端 embedding（没有凭据时自动退回 FTS5）。 |
| `cordis.patch.yml` | DSH bundle 的补丁；插入 `@local/dsh-pdf-studio` 插件。**修改包名时要同步修改这里。** |
| `src/main.jsx` | 客户端入口，挂载到 DSH 侧栏面板。 |
| `src/app.jsx` | 编辑器状态、标签页、打开/保存流程、摘要请求、主题与本地界面逻辑。 |
| `src/library-ui.jsx` | 知识库欢迎页、新建/打开目录对话框、知识库工作区、文件信息与标签编辑、PDF/Markdown/引用/通用文件导入入口。 |
| `src/library-detail.jsx` | 点击文件后显示的右侧详情、书目信息、PubMed 自动匹配状态与文章总结；Markdown 显示“打开笔记”，通用文件显示归档提示。 |
| `src/markdown-editor.jsx`、`src/markdown.js`、`src/markdown-preview.jsx` | 库内 Markdown 的编辑/分栏/预览、自动保存与关闭前保存；解析和预览基于原 Markdown 笔记插件的无/低依赖实现。 |
| `src/citation.js`、`src/pubmed.js` | RIS/NBIB/PubMed XML 引用解析、DOI/PMID 识别，以及 NCBI E-utilities 书目补全与标题匹配。 |
| `src/page-stage.jsx`、`src/render.js`、`src/render-cache` 相关代码 | 连续长卷、页面槽位、PDFium 栅格化调度和渲染缓存。 |
| `src/text-index.js`、`src/pdfium-text.worker.js` | 后台 Worker 提取字符边界、词分组和文字索引；主线程据此做真实字形范围选择。 |
| `src/text-selection.js`、`src/text-layout.js` | 选区、跨页与多行基线归并。 |
| `src/pdf-markup.js`、`src/pdf-export.js` | 文字标记（PDF 原生注释）与页面内容流绘制的批注、页面变换与最终导出。 |
| `src/properties.jsx`、`src/agent-dock.jsx`、`src/group-agent-dock.jsx`、`src/document-summary.js`、`src/summary-format.js`、`src/summary-queue.js`、`src/memory-budget.js` | 属性/标注面板、单篇与当前分组的 DSH 会话、摘要文本摘录与请求、摘要行内标记解析，以及知识库自动文章总结的 FIFO 并发队列与基于内存余量的动态准入。分组面板顶部自动补齐原文索引，只显示百分比和细进度条。 |
| `src/file-browser.jsx`、`src/icons.jsx`、`src/geometry.js`、`src/styles.css` | 路径选择器、图标、几何工具与样式。 |
| `assets/` | PDFium WASM、文字 Worker、PDF.js 运行文件/CMaps/字体，以及仓库自带字体。 |
| `locale/` | DSH 插件市场卡片使用的标题和说明。 |
| `tests/` | Node 单元测试、浏览器 E2E、可选性能脚本和 `demo.pdf`。 |
| `docs/` | 开发说明、截图与第三方许可证副本。 |

## 数据流

### 1. 打开与渲染

1. 客户端通过本机 API 浏览目录并读取 PDF，得到文件字节、真实路径、大小和修订标识，然后在标签页中创建独立文档状态。PDF 与通用文件不再按 **200 MiB** 固定阈值拒绝；文件仍会被整份读入内存，极大文档能否成功取决于当时可用内存。
2. 页面在连续的固定高度槽位中展示；PDFium 在后台 Worker 中提取文字几何并栅格化页面。缩放范围为 25%–400%，页面图按像素预算进入 LRU 缓存；远处的页面不会一起保留高分辨率位图。
3. 文字选择依赖字符矩形和文本行，而不是浏览器对 `<span>` 的选区；因此选区能贴合多行、跨页，并为下划线/波浪线使用真实基线。跨页选区在导出时按页拆成各自的标记。
4. `pdfjs-dist` 用于读取链接、元数据、书签/表单结构及已有批注等阅读信息；渲染高保真页面与文字几何主要靠 PDFium。

### 2. 批注与导出

- **文字标记**：高亮、下划线、波浪线、删除线保存为 PDF 原生注释（`/QuadPoints`、颜色、不透明度、`/Contents` 评论、作者与外观流），其他 PDF 阅读器通常可以显示和编辑评论。文字标记固定依附于原来的字符几何，不支持拖动。
- **自由批注**：文本框、画笔、荧光笔、矩形、椭圆以及旋转后的页面批注会由 `pdf-export.js` 写入页面内容流；导出时按页面尺寸、旋转与坐标变换还原位置。字体使用仓库自带的 Noto Sans SC（已精简 GSUB 表）并嵌入 PDF。
- **页面结构**：旋转、移动、复制、删除会改变页面顺序。若原文档有书签、表单域等页引用结构，界面会在操作前提示风险；不改变页结构时导出流程会尽量保留原有阅读信息。
- **保存**：打开时记录 SHA-256 修订；`PUT /file` 只有修订匹配才覆盖。若文件被其他程序改动，host 返回 `409`，客户端提示用户确认后才可强制覆盖。另存和下载不覆盖原路径。

### 3. 本地知识库

- 一个知识库就是一个普通文件夹：`library.sqlite` 保存 `library_meta`、`documents`、`tags`、`document_tags`、`groups`、`document_groups`、`summaries`，以及原文 RAG 的 `rag_documents`、`rag_chunks`、`rag_vectors`；`pdfs/` 保存导入的 PDF 副本，`notes/` 保存 Markdown（编辑保存的权威副本），`files/` 保存其他通用文件副本。原文件不会被知识库修改。
- `documents` 保存书目字段 `journal`、`publication_date`、`doi`、`pmid`、`volume`、`issue`、`pages`、`abstract`、`url`、`source`、`pdf_present`、`metadata_checked_at` 与 `mime_type`；schema 4 新增 `groups` / `document_groups` 两张表；schema 5 新增 `rag_documents`（每篇 PDF 的提取/嵌入状态、内容哈希、页数与分块数）、`rag_chunks`（页号、起止页、章节、原文和字符数）和 `rag_vectors`（向量模型、维度、Float32 BLOB）；旧库打开时自动迁移并保留原记录。`source='pdf' | 'citation' | 'markdown' | 'file'` 表示记录类型；`pdf_present=0` 的仅引文记录没有 PDF 文件名，页数/字节为 0，界面用虚线空壳框标识，不计作真实 PDF 附件。
- 引用导入接受 RIS、NBIB/MEDLINE、PubMed XML；解析到的 PDF 附件若不在本机，同样按仅引文记录保存。PDF 与引用记录导入后，客户端自动查询缺失的书目字段（DOI/PMID/题名）；普通文件只在检测到 DOI 或 PMID 时按标识查询。已有字段不会被覆盖；查询成功或无匹配都会记录检查时间，避免每次打开都重复自动请求。
- Markdown 识别按 `.md`/`.markdown`/`.mdown`/`.mkd` 或 `text/markdown` MIME；页面只在库内编辑器打开并自动保存（`GET/PUT /libraries/file-text`，客户端以 JSON 发送 `{text}`，服务端写入 `notes/<documentId>.md`）。其他扩展名都按通用文件保存到 `files/`，列表和详情提示库内归档，不尝试用 PDF 或 Markdown 编辑器打开。PDF 与通用文件没有固定 200 MiB 上限；Markdown 保存正文仍限制为 16 MiB；引用文件走原解析入口（8 MiB 请求体上限）。
- 文件列表由 `listDocumentsPage(id, { q, tag, groupId, page, pageSize=25, maxPageSize=100 })` 分页返回 `{ documents, total, page, pageSize, hasMore }`。前端每页请求 25 条，加载后按固定行高（约 114px）只渲染视口内文档以及上下各 4 行的缓冲；滚动接近底部时把 `page` 加一并向已有列表去重追加。筛选或分组变化会回到第 1 页并清空列表；后台补全/总结完成只刷新当前页，不会把已滚动的列表重置到顶部。分组列表的计数 `unassignedCount` 随当前搜索/标签过滤结果计算。
- `library.js` 用内存注册表把本轮 host 生命周期的 `id` 映射到数据库连接；数据库读取使用参数化查询，元数据、标签和摘要都留在本机。导入、上传和修改路径均通过 host API 完成，客户端不直接访问 SQLite。
- 在 DSH Desktop 中，新建和打开知识库通过 preload 暴露的 `window.__DSH_DIRECTORY_PICKER__.pick()` 调用系统目录窗口（支持新建文件夹）。新建时选中的空文件夹本身成为知识库根目录，host 用空目录校验后创建 `library.sqlite` 与 `pdfs/`，不会覆盖或删除其中的用户文件；打开已有库需要目录中存在 `library.sqlite`。没有该桥的普通浏览器测试使用内置目录对话框与“父目录 + 名称”作为回退。关闭持久库只关闭连接和占用，不删除目录。
- 临时库位于 `%TEMP%/dsh-pdf-studio-temp`（可用 `DSH_PDF_STUDIO_TEMP_ROOT` 覆盖）；新建临时库前会清理上次残留的临时目录。客户端在关闭最后一个临时文档或页面触发 `pagehide` 时调用 `/libraries/close`，host 会删除整个临时目录。客户端在同一页面内切换侧栏时通过 `panelDraft` 保留临时库和标签；刷新/重启不属于保留范围。
- 首次打开知识库文献，或向知识库导入含 PDF 的文献时，客户端会先按 `/libraries/work-queue` 的候选列表进入同一个后台任务：先调用 `/libraries/enrich` 补齐缺失的 PubMed 书目字段，再在含 PDF 时提取正文并调用 `/libraries/summary`。同一篇文献的后台生成共享一个进行中的 Promise，导入后立即打开 PDF 会等待这一份结果，不重复调用模型。`POST` 在 `force` 为空时复用已存摘要，`force: true` 才会重新调用模型并替换结果；`GET` 仅读出已保存的文章总结。摘要、模型名与生成时间保存到 `summaries`，不写入 PDF。仅引文、Markdown 与通用文件不会发起摘要生成。
- 后台队列默认最多 10 个任务。客户端每 2 秒读取 `/libraries/memory` 的 `totalMemory` / `freeMemory`，并结合 `performance.memory` 的 JS 堆用量计算 `memoryLimitRef`：系统余量按物理内存的 15% 计算，但夹在 512 MiB 下限与 1 GiB 上限之间，并为 JS 堆留出 256 MiB；然后按约 192 MiB 基础开销 + 2.5 倍文件大小的估算判断一个 PDF 是否能开始。内存紧张时可以降到 0（暂停新任务，已完成中的任务不受影响），恢复后由队列重新唤醒。`summary-queue.js` 还支持 `canStart` 对超大条目单独延期，避免它阻塞后面较小的条目。
- 在编辑器中保存知识库副本时，`PUT /file` 仍按 SHA-256 修订校验覆盖库内文件，成功后再调用 `/libraries/document-sync` 更新大小、页数和修订；另存到库外会自动清除标签页上的知识库绑定，避免把外部文件误存回库内索引。
- **RAG 原文索引**（schema 5）：客户端通过 `/libraries/rag/status` 读取当前分组及当前知识库的 `total` / `pending` / `ready` / `error` / `fullyEmbedded`、embedding 可用性和进行中的 job。**客户端打开分组对话就自动补齐**：仍有待处理/错误文档，或有正文的文档尚未全部向量化时会自动 `POST /libraries/rag/index`；页面只把完成度显示成「原文索引 NN%」和细进度条，不再提供手动索引按钮或计数文案。自动重试按状态签名去重，同一失败状态不会请求风暴。`POST /libraries/rag/index` 在 host 中启动单个顺序后台任务：读取该组有正文的 PDF 副本，用 PDF.js 按页提取文字，按页切成约 900–1,250 字符的分块（单块 meta 记录题名、章节、起止页），写 `rag_chunks` 并建 FTS5 trigram 虚表；如果存在凭据则把分块（每批 16）发给 MiniMax `embo-01`，写 Float32 向量。没有 `MINIMAX_CN_API_KEY`、接口失败或限流时，索引照样完成文本/FTS 部分，只记录 `embeddingErrors`，不会下载或调用本地模型。索引 job 不占用文章总结/PubMed 的 10 并发槽位，但会自己逐篇、逐批等待，避免和队列抢内存。客户端切换知识库或关闭面板时只是隐藏进度，已开始的 host job 继续到完成或用户点取消。
- **PDF.js 生命周期**：`pdfjs-dist` 6 的 `PDFDocumentProxy` 没有 `destroy()`，实际销毁入口是 `pdf.loadingTask.destroy()`。`app.jsx` 的 `destroyPdfjsDocument()` 统一走这条路径；自动文章总结的 `finally`、打开失败、关闭标签页和 `destroyPdfLater` 都必须使用它。不要再写 `pdf.destroy?.()`，它在 PDF.js 6 中是无效空操作，会留下 Worker 与文档内存。PDFium 文档仍有独立的 `destroyPdfiumDocument()`，关闭标签时与 PDF.js 的释放一并调用。

### 4. 全文摘要与 Agent

| 项目 | 当前实现 |
| --- | --- |
| 摘要触发 | 新 PDF 打开后自动请求；也可在属性面板手动刷新。普通文档只在标签页内存中缓存摘要；知识库文献首次生成后固定存入本地 SQLite，再次打开直接读取，只有手动刷新才重新请求模型。摘要不写回 PDF。知识库已导入的 PDF 即使没有打开，也会在后台进入合并任务队列：**默认最多 10 篇同时处理，先 PubMed 补全、再文章总结，其余按 FIFO 顺序排队并在名额空出后自动接续**；队列并发会按可用内存动态降低；切换或关闭知识库时清掉尚未开始的等待项。 |
| 摘要输入 | 客户端从 PDF 可提取文字构建摘录，上限 **48,000 字符**；长文按每页首尾节选。host 还会在 50,000 字符处硬截断。 |
| 摘要模型 | host 通过当前 DSH 的 LLM 服务调用 **默认模型**，要求输出 1–2 段、通常约 180–300 汉字的中文科研进展简报；支持 `[[T:论文标题]]`、`[[A:主要作者]]`、`[[K:关键创新点]]` 行内标记，客户端分别渲染为蓝/黑/红加粗正体。单次调用超时 60 秒，`maxTokens` 为 8192，预算由模型内部推理与可见回复共用；具体网络位置与数据政策由用户配置的模型提供商决定。 |
| 摘要输出 | 作为界面内的“仅供参考”文本，不写回 PDF；知识库文献另存到本地 `library.sqlite`。`summary-format.js` 只把 `T`、`A`、`K` 三种标记解析为带样式的文本，其他方括号内容和旧版纯文本按原样显示。 |
| Agent 绑定 | 每个标签建立独立的 DSH 会话。Tab 文本摘录以 `sessionId` 为键暂存在 host 内存中（最多 64 个会话，每个 50,000 字符上限）；`systemPrompt` 的上下文提供器按当前 Agent 的 session id 注入。 |
| 分组 Agent 上下文 | 知识库未选中文献时，右栏显示当前分组的独立 DSH 会话。分组会话只注册会话、分组和库的绑定；此前“读全组摘要与节选”（`buildGroupAgentContext`）不再作为每轮上下文。每轮提问前，`index.js` 的 `agent/pre-step` 用最后一条真正的用户消息调用 `hybridRagSearch`，`buildAgentGroupRagMessage` 只把最多 8 个分块（默认约 7,200 字符）连同 `[S#]`、题名、第 N 页组成的一条临时 user 消息追加到本次 `decision.messages`，不写回会话记录，也不把整篇全文或整组摘要送进上下文。没有索引、没有可检索的文字或检索失败时，只返回明确的“证据未就绪，不要编造”提示。选中文献后由该文献自己的单篇上下文接管，点 `<<<` 关闭详情后恢复原分组会话。 |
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
| `POST /api/pdf-studio/libraries/temporary` | 在系统临时目录创建一个临时知识库。 |
| `POST /api/pdf-studio/libraries/create`、`/create-here`、`/open`、`/close` | 新建、打开或关闭知识库；`/create` 接受父目录与名称，`/create-here` 接受系统窗口选中的空文件夹；关闭临时库会删除其目录。 |
| `GET /api/pdf-studio/libraries/info?id=…`、`/documents?id=…&q=…&tag=…&groupId=…&page=…&pageSize=…`、`/tags?id=…`、`/groups?id=…` | 读取知识库信息；分页检索（`pageSize` 默认 25、上限 100；响应 `{documents,total,page,pageSize,hasMore}`）；标签统计；分组和未分组数量。 |
| `POST /api/pdf-studio/libraries/groups`、`PATCH/DELETE /libraries/groups` | 新建、改名或删除分组；改名/删除都校验该 group 属于当前知识库。 |
| `POST/DELETE /api/pdf-studio/libraries/document-groups` | 为文档添加／移除分组（同一文档同一分组不可重复）。 |
| `GET /api/pdf-studio/libraries/work-queue?id=…` | 返回仍需自动补全或总结的候选文档（含 `sizeBytes` 等内存估算字段），由客户端按队列并发和内存预算调度。 |
| `GET /api/pdf-studio/libraries/memory` | 返回本机物理内存总量与当前可用量（`totalMemory`、`freeMemory`），只供后台内存预算判断，不返回进程或文件信息。 |
| `GET /api/pdf-studio/libraries/rag/status?id=…&groupId=…` | 返回当前分组的原文索引状态（`total`、`pending`、`ready`、`failed`、已嵌入分块数等）、embedding 可用性（provider/model/dimension/reason）和进行中的后台索引 job。 |
| `POST /api/pdf-studio/libraries/rag/index?id=…` | 用 JSON `{ groupId, force?, indexOnly? }` 启动/复用当前知识库的原文索引 job。`force` 会重建分块；`indexOnly` 只提取正文/FTS5，不调用云端 embedding。返回 `{ job }`。 |
| `POST /api/pdf-studio/libraries/rag/cancel?id=…` | 请求取消正在进行的原文索引；已完成并写入 SQLite 的文档不会回滚。 |
| `POST /api/pdf-studio/libraries/rag/search?id=…` | 用 JSON `{ query, groupId, limit? }` 调试混合检索（FTS5 + 可用的向量检索），返回带篇名、页码、`[S#]` 与得分的证据列表；供开发/E2E 使用。 |
| `POST /api/pdf-studio/libraries/import`、`/import-upload?id=…&filename=…` | 从本机路径或上传导入 PDF、Markdown 或通用文件；PDF 写入 `pdfs/`，Markdown 写入 `notes/`，其他写入 `files/`。 |
| `POST /api/pdf-studio/libraries/import-citations?id=…` | 导入 RIS、NBIB/MEDLINE、PubMed XML 或引用文本；可以创建带 PDF 或仅引文的记录，返回 `documents` 与 `duplicates`。 |
| `POST /api/pdf-studio/libraries/enrich` | 以 DOI、PMID 或标题查询 PubMed 并补全缺失字段；返回 `{ matched, document }`，不覆盖已有值。 |
| `GET /api/pdf-studio/libraries/file?id=…&documentId=…` | 读取知识库中的 PDF 副本；响应头带修订、页数、原始文件名等。 |
| `GET/PUT /api/pdf-studio/libraries/file-text?id=…&documentId=…` | 读取 Markdown 正文或保存编辑后的 UTF-8 文本；保存后更新大小、修订和修改时间。 |
| `PATCH /api/pdf-studio/libraries/document` | 保存文献标题和作者。 |
| `POST/DELETE /api/pdf-studio/libraries/tag` | 为文献增加或删除标签。 |
| `POST /api/pdf-studio/libraries/document-sync` | 库内 PDF 保存成功后同步文件修订、大小与页数。 |
| `GET/POST /api/pdf-studio/libraries/summary?id=…&documentId=…` | 读取文章总结；`POST` 生成并保存，只有 `force: true` 才替换已有摘要。 |
| `PUT /api/pdf-studio/agent-context?sessionId=…` | 设置某个 Agent 会话的 PDF 文本上下文。 |
| `PUT /api/pdf-studio/agent-context?sessionId=…`（`kind: "group"`） | 只把该会话注册为当前知识库/当前分组的检索对话，返回分组计数与 `chars: 0`；不再保存或重放 150,000 字符的全组快照。每轮原文证据由 `agent/pre-step` 临时检索。`DELETE` 同时清除分组或单篇绑定。 |
| `DELETE /api/pdf-studio/agent-context?sessionId=…` | 移除某个 Agent 会话的 PDF 上下文。 |
| `GET/HEAD /api/pdf-studio/assets/…` | 分发 PDF.js、CMaps、字体、PDFium WASM 与 Worker 等静态资源；拒绝路径穿越。 |

响应中的敏感路径只在本地 API、界面中使用，**不要**写入 README、测试断言或公开 Issue。

## 源码约定

- **包名**：`@local/dsh-pdf-studio`。`build.mjs` 把它写进 `client.js` 的模块 id，`cordis.patch.yml` 也引用它。要改成 npm 公开包名时，同时调整两处并重建。
- **构建目标**：`es2022`、浏览器平台；`react` 外部化，由 DSH 页面提供。不要把 React 打进 `client.js`。
- **字体**：修改 `assets/fonts` 或启动时加载的字体前，检查 [assets/fonts/LICENSE.txt](../assets/fonts/LICENSE.txt) 与 OFL 条款，避免把带巨大 GSUB 表的完整中文字体带入包体积。
- **PDFium 渲染**：低倍率下既要限制像素数，也要保持文字索引独立与足够清晰；改动渲染调度后跑 `test:ui:scrollzoom`、`test:ui:cache`、`test:ui:continuous`，并用大文档测滚动与内存。
- **选区/基线**：任何选区算法或基线归并的修改都要跑文本相关 E2E（`test:ui:text*`、`test:ui:neighbor`、`test:ui:flow`）与 `pdf-markup.test.mjs`。
- **草稿恢复**：`panelDraft` 只在同一页面的面板重挂载时保留标签草稿和临时库；持久知识库、标签与文章总结由 SQLite 保存。不要把这些内存状态描述成刷新/重启后仍然存在；释放资源或新增 listener 时注意解除订阅。
- **依赖与许可证**：引入新依赖时更新 `THIRD_PARTY_NOTICES.md`，并在 `docs/licenses/` 或包原有许可位置保留许可证文本。

## 测试

### 单元测试

`npm test` 使用 Node 内置 `node --test tests/*.test.mjs`，覆盖几何、文字索引/布局/选区、PDF 标记与导出、引用解析/PubMed 匹配、知识库、Markdown/通用文件导入、分组/分页与内存预算/动态队列、分组 Agent 上下文、RAG 切块/FTS5/融合检索、稀有英文术语候选锚定与 `agent/pre-step` 证据注入，以及暂存会话仅在真实 prompt 到达时解除归档（被拒时恢复归档）等纯逻辑。它不会打开浏览器，也不需要 DSH 实例，适合作为日常提交门槛。当前共 65 项。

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
npm run test:ui:group-agent  # 当前分组 AI 对话、RAG 状态条、文献详情双态切换与分组独立会话
npm run test:ui:pdfjs-cleanup # PDF.js Worker：打开/关闭三轮后计数归零（自动总结后的释放见 library）
npm run test:ui:summary      # 摘要请求与显示
npm run test:ui:summary-queue # 12 篇 PDF 的文章总结队列：峰值 10 并发、2 篇排队、依次补位
npm run test:ui:library      # 新建/打开知识库、导入、详情、PubMed/引用导入、标签、后台文章总结、检索与临时库清理
npm run test:ui:library-scale # 60 篇列表：25 条分页、虚拟渲染、滚动加载、左侧分组过滤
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
