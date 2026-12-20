<div align="center">

<img src="icon.svg" alt="PDF 工作室图标" width="72" height="72" />

# PDF 工作室 · PDF Studio

**在 DeepSeek Harness 里，把 PDF 变成可批注、可整理、可带走的工作稿。**

打开、批注并整理本地 PDF，再保存回原文件。支持原文选字、高亮与评论、手写、文本框、形状、页面整理、多标签，以及基于当前 DSH 模型的全文摘要和内嵌对话。

[![License: MIT](https://img.shields.io/badge/license-MIT-22a06b.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.1.0-4f7cff.svg)](package.json)
[![DSH plugin](https://img.shields.io/badge/DSH-local%20plugin-4b5563.svg)](cordis.patch.yml)

[功能特性](#功能特性) · [界面预览](#界面预览) · [隐私与数据边界](#隐私与数据边界) · [安装](#安装) · [开发与测试](#开发与测试)

<img src="docs/screenshots/tabs.png" alt="PDF 工作室：多标签、连续页面视图、左侧工具和右侧属性面板" width="960" />

</div>

> [!IMPORTANT]
> **PDF 的打开、解析、编辑、渲染和导出在本机完成。AI 摘要与 Agent 对话会把 PDF 的文字摘录交给你在 DSH 中配置的模型。** 打开新文档时会自动发起一次全文摘要。处理敏感文档前，请先阅读[隐私与数据边界](#隐私与数据边界)，并确认当前 DSH 默认模型适合处理这份文档。

## 功能特性

- **多标签与连续长卷**：同时打开多个 PDF，每个标签保留自己的路径、页面顺序、批注、选中对象、工具样式和 60 步撤销历史。页面沿连续长卷排列，采用固定页面槽位和按需 PDFium 渲染，支持 25%–400% 缩放与跨页选字；点击内部链接跳页，`Ctrl`/`⌘` + 点击外部链接在新标签打开。
- **原文选字与四种文字标记**：用 PDFium 字符几何索引按真实字形范围拖选，可跨页。选区工具栏提供**高亮、下划线、波浪线、删除线**；标记作为 PDF 原生注释写入，带 12 色、不透明度、线条粗细和评论。多行选区按各页文本基线归并，下划线不会整段“拍平”。
- **自由批注**：文本框、自由画笔、半透明荧光笔、矩形和椭圆。文字框可改宽度、字号、粗细与颜色；形状可移动、缩放、旋转；画笔支持多段重绘。文本标记位置固定在原文字上，避免拖动后与原文脱节。
- **页面整理与文档属性**：用缩略图选择页面，旋转、上移/下移、复制或删除；编辑标题、作者、主题、关键词等文档属性。支持“保原文件保存”“另存为”和下载。
- **保存、冲突检测与恢复**：保存回原文件前比对文件修订，避免两个窗口相互覆盖。切出侧栏再回来可恢复各标签的草稿；关闭有未保存更改的标签前会提示。另存/保存后的文件是可被其他 PDF 阅读器打开的普通 PDF，不依赖本插件才能查看。
- **全文摘要**：从可提取正文生成 180–350 字的中文概述。正文过长时按每页首尾节选；摘要不写入 PDF，可手动刷新。示例：[全文概述与内嵌 Agent](docs/screenshots/summary.png)。
- **内嵌 Agent 与“询问 AI”**：每个标签有独立的 DSH 对话会话，可让 Agent 针对当前文档文本摘录回答问题；“询问 AI”会把选区文本和页码引用带进输入框，由你决定是否发送。对话第一句发送后，会话出现在 DSH 普通对话栏，标题为 `PDF · 文件名`。

> AI 摘要和对话只根据可提取的文字摘录工作，可能漏掉节选之外的内容；它们是阅读辅助，不替代核对原文。摘要和对话依赖 DSH 提供的模型与会话接口，不影响本地编辑与保存。

## 界面预览

| 在原文上标记并添加评论 | 连续长卷与跨页选字 |
| :-: | :-: |
| <img src="docs/screenshots/text-comment.png" alt="选中英文段落，使用高亮并写下面评论" width="560" /> | <img src="docs/screenshots/text-cross-page.png" alt="连续长卷中跨页选中文字，显示高亮、下划线、波浪线、删除线和询问按钮" width="560" /> |
| **全文概述与内嵌 Agent** | **多行下划线按文字基线对齐** |
| <img src="docs/screenshots/summary.png" alt="右侧文档摘要与内嵌 Agent，左侧为 PDF 页面" width="560" /> | <img src="docs/screenshots/underline-baseline.png" alt="在公开论文页面上示范多行下划线按文本基线对齐" width="560" /> |

更多截图（多标签、编辑器、关闭确认、页面连续滚动等）见 [界面截图](docs/SCREENSHOTS.md)。

## 隐私与数据边界

**插件不提供独立的云存储、账号或远程 PDF 处理服务。** PDF 的读取、解析、渲染、批注、页面整理和导出都在本机完成；模型由你在 DSH 中配置，API Key 也由 DSH 管理，插件不另行收集。

| 操作 | 内容去向 |
| --- | --- |
| 打开、编辑、整理、保存、另存、下载 | PDF 字节和批注留在本机；只会写入你打开的原文件或你选择的保存位置。 |
| 自动全文摘要 | 首次打开新文档或刷新摘要时，把从 PDF 提取的正文摘录交给 **当前 DSH 默认模型**。客户端摘录上限为 48,000 字符，长文按每页首尾节选；摘要缓存在当前标签的内存中，不写入 PDF。 |
| “询问 AI”与内嵌 Agent | 工具把选区文本、页码引用插入输入框，**不会自动发送**。当你在内嵌会话发送消息时，该标签的 PDF 文本摘录和会话内容会交给当前 DSH 模型；摘录同样有 48,000 字符的客户端上限。 |
| 模型服务所在位置 | 由 DSH 当前选择的模型决定。若使用云端模型提供商，摘录会离开本机；若使用本机模型，则不会因该次调用离开本机。 |

> [!NOTE]
> 触发 AI 操作即表示相应文字摘录会交给所选模型。对于需要严格保密的材料，请先确认模型部署与数据政策；避免在未经授权的文档上发送敏感正文或批注。你可以完全不发送消息，只使用本地批注、页面整理和保存功能。更多说明见 [SECURITY.md](SECURITY.md)。

## 安装

### 环境要求

- **DeepSeek Harness（DSH）桌面应用**，并带有本地插件 bundle 安装能力。
- **Node.js ≥ 22.13.0** 与 npm（从源码安装时使用；当前开发与验证环境是 Node 24.15.0）。
- 如需运行浏览器回归测试，还需本机 Edge 或 Chromium（见[开发与测试](docs/DEVELOPMENT.md)）。

### 从源码安装

```bash
git clone https://github.com/Dysfunctional-And-Arrogant/dsh-pdf-studio.git
cd dsh-pdf-studio
npm ci
npm run build
```

仓库附带了已构建的 `client.js`、`assets/pdfium.wasm` 和 `assets/pdfium-text.worker.js`；**改动源码或升级依赖后**请重新运行 `npm run build`，这一步会同步这些产物。

然后在 DSH 中把克隆目录安装为本地 bundle：

- 打开 DSH 的插件/扩展管理入口，选择安装本地 bundle（local bundle / link install），目标指向刚克隆的目录；或
- 通过 DSH 的 `plugin_manager` 工具执行 `install_bundle`，参数 `target` 设为 `link:<克隆目录的绝对路径>`。

确认 `@local/dsh-pdf-studio` 已启用。侧栏出现 **PDF 工作室** 即安装成功；若没有出现，先刷新 DSH 页面，必要时再重启 DSH。

> 本项目的首个公开版本在 **Windows + DSH Desktop + Microsoft Edge** 上开发与验证；其他平台尚未做过同等程度的回归测试。

### 第一次使用

1. 打开侧栏的 **PDF 工作室**，选择“打开 PDF”，或把 PDF 拖到编辑器的任意位置。想先试功能，可打开仓库中的 [tests/demo.pdf](tests/demo.pdf)。
2. 默认工具是“选择”。在正文上拖选一段文字，使用浮出的工具条添加高亮、下划线、波浪线、删除线，或点击“询问”。
3. 需要自由批注时，按 `T` 输入文字，按 `P` 画笔，按 `H` 高亮笔，按 `R`/`E` 画矩形/椭圆。使用左侧缩略图整理页面，右侧面板可编辑属性和评论。
4. 按 `Ctrl+S` 保存回原文件，或使用“另存为”生成新文件。未保存的标签会带圆点与提示。

## 快捷键

| 操作 | 按键 |
| --- | --- |
| 默认选择 / 选字 | `V` 或 `S` |
| 文本框 | `T` |
| 画笔 | `P` |
| 荧光笔 | `H` |
| 矩形 | `R` |
| 椭圆 | `E` |
| 移动选中的批注 | 方向键（`Shift` 加速） |
| 撤销 / 重做 | `Ctrl+Z` / `Ctrl+Y` |
| 保存 | `Ctrl+S` |
| 打开 PDF | `Ctrl+O` |
| 删除选中批注 | `Delete` |
| 取消选择 / 取消文字选区 | `Esc` |
| 缩放 | `Ctrl+滚轮`（macOS 为 `⌘+滚轮`） |
| 跟随链接 | `Ctrl+点击`（macOS 为 `⌘+点击`） |

以上默认键位以 Windows 实际界面为准；输入法和浏览器可能拦截个别组合键。

## 技术架构

- **Client（`src/main.jsx` → `client.js`）**：React 界面、连续长卷、选区与属性面板、多标签及草稿。通过 DSH 的 `window.__ModuleLoader__` 插件机制加载；`build.mjs` 用 esbuild 打包。
- **Host（`index.js` / `host.js`）**：注册 DSH 插件入口、本地 PDF 文件 API、摘要与 Agent 上下文接口；`/api/pdf-studio/*` 只服务本机 loopback，并校验 Host 头。
- **渲染与文字几何**：`@hyzyla/pdfium` 的 WASM 在独立 Worker 中栅格化页面、提取每个字符的矩形，因此文字索引不阻塞主线程。渲染缓存按像素预算做 LRU，页面槽位保持尺寸稳定。
- **读取与写出**：`pdfjs-dist` 用于链接、元数据、已有注释回读与导出协同；`pdf-lib` + `@pdf-lib/fontkit` 写出页面、文字与批注，嵌入随仓库提供的 Noto Sans SC（已精简 GSUB 表）。文字标记以 PDF 原生注释写入，其他批注以页面内容流绘制。
- **AI**：全文摘要和 Agent 上下文由 host 转发给当前 DSH 模型，只使用按页首尾截断的文本摘录；Agent 会话通过 DSH 的会话接口按标签独立维护。

更详细的目录、数据流、测试方法和发布前核查见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 已知限制

- 这是**批注与页面整理工具**，不能直接改写 PDF 里已有的正文、表格或矢量。需要修改原文字句时，请先在源文档或专业工具中完成。
- 不包含 OCR、翻译、手写识别、表单填写、加密/签名；扫描图片型 PDF 没有文字层，不能选字或生成正文摘要。
- 密码保护、损坏或不被 PDFium/pdf-lib 正常解析的文件可能无法打开或保存。文件大小上限为 200 MB；极大文档或同时打开大量页面会占用更多内存。
- 页面结构保持不变时，已有书签、表单域等通常可保留；重排、复制或删除含这些结构的页面前会有提示，继续可能导致部分结构失效。
- 摘要与 Agent 依赖可提取文字和当前 DSH 模型，节选上限之外的内容可能被遗漏；摘要不写回 PDF。内嵌 Agent 需要匹配版本的 DSH 会话接口，缺接口时会显示不可用，但本地编辑不受影响。
- 切出侧栏重挂载后可恢复标签和草稿；完整刷新/重启页面不会恢复未保存草稿。关闭标签前若存在未保存修改会提醒，仍请养成手动保存的习惯。
- 辅助技术下的批注编辑与键盘可访问性尚不完整；当前只在 Windows/Edge 自动化上验证。

## 开发与测试

```bash
npm ci
npm run check       # 生产构建 + 单元测试
```

UI 回归测试通过 `tests/ui-harness.mjs` 启动本地夹具，再由各 `tests/e2e-*.mjs` 使用 Playwright Core 驱动 Edge。浏览器不在默认 PATH 时，可通过 `PDF_STUDIO_BROWSER` 指定可执行文件。测试脚本、可选数据集和调试方法见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

欢迎提交 Issue 和 Pull Request。报告问题时请附上 DSH 版本、系统、复现步骤，以及经过去隐私处理的示例 PDF；请勿上传私人文档、凭据或 API Key。安全问题请按 [SECURITY.md](SECURITY.md) 的方式报告。

## 许可证与第三方组件

本项目源代码以 [MIT License](LICENSE) 发布。随仓库分发的字体、WASM、PDF 库和构建产物权利归各自权利人；许可证与完整第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 及 [`docs/licenses/`](docs/licenses/)。

- **Noto Sans SC**：SIL Open Font License 1.1，原文见 [assets/fonts/LICENSE.txt](assets/fonts/LICENSE.txt)。
- **PDFium / @hyzyla/pdfium**：MIT 及第三方声明，见 [docs/licenses/hyzyla-pdfium-LICENSE.md](docs/licenses/hyzyla-pdfium-LICENSE.md) 与 [THIRD_PARTY_NOTICES.md](docs/licenses/hyzyla-pdfium-THIRD_PARTY_NOTICES.md)。
- **pdf-lib**：MIT，见 [docs/licenses/pdf-lib-LICENSE.md](docs/licenses/pdf-lib-LICENSE.md)；**@pdf-lib/fontkit**：MIT。
- **PDF.js（pdfjs-dist）**：Apache-2.0，见 [assets/pdfjs/LICENSE](assets/pdfjs/LICENSE)。

PDF Studio 是独立的社区项目，不隶属于 DeepSeek。DeepSeek Harness 及相关名称为其权利人所有。
