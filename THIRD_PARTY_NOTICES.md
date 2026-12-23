# 第三方组件与许可证

PDF Studio 的原创源代码以 [MIT License](LICENSE) 许可（Copyright © 2026 Dysfunctional-And-Arrogant）。

本仓库包含或随构建产物分发的第三方软件、字体与内容仍归其各自作者所有，并按其自身许可证使用。以下汇总不是法律意见；遇到冲突时以各组件的完整许可证文本为准。

| 组件 | 版本 | 许可证 | 在本仓库中的位置 / 说明 |
| --- | --- | --- | --- |
| `@hyzyla/pdfium` | 3.0.1 | MIT（包装层）；WebAssembly 内含组件见其第三方声明 | 包装层：[docs/licenses/hyzyla-pdfium-LICENSE.md](docs/licenses/hyzyla-pdfium-LICENSE.md)；`assets/pdfium.wasm` 及 Worker 中打包的胶水代码。完整清单与文本：[docs/licenses/hyzyla-pdfium-THIRD_PARTY_NOTICES.md](docs/licenses/hyzyla-pdfium-THIRD_PARTY_NOTICES.md)（包括 PDFium、pdfium-lib、FreeType、HarfBuzz、ICU、Abseil 等）。 |
| `pdf-lib` | 1.17.1 | MIT | 见 [docs/licenses/pdf-lib-LICENSE.md](docs/licenses/pdf-lib-LICENSE.md)；其传递依赖（如 `@pdf-lib/standard-fonts`、`@pdf-lib/upng`、`pako`、`tslib`）在其 npm 包中附有许可证。 |
| `@cantoo/pdf-lib` | 2.11.1 | MIT | PDF 密码保护写入使用；见 [docs/licenses/cantoo-pdf-lib-LICENSE.md](docs/licenses/cantoo-pdf-lib-LICENSE.md)。`client.js` 中打包其加密实现。 |
| `@pdf-lib/fontkit` | 1.1.1 | MIT | 随 `client.js` 打包；npm 包的 `package.json` 标注 `license: MIT`。 |
| `@signpdf/placeholder-pdf-lib`、`@signpdf/signer-p12`、`@signpdf/signpdf`、`@signpdf/utils` | 4.1.0 | MIT | 数字证书签名：添加签名占位、读取 PKCS#12 签名与生成 PKCS#7 签名；见 [docs/licenses/signpdf-LICENSE.md](docs/licenses/signpdf-LICENSE.md)。 |
| `node-forge` | 1.4.5 | BSD-3-Clause（从 `BSD-3-Clause OR GPL-2.0` 中选用 BSD-3-Clause） | 在 host 端解析并解密 PKCS#12 证书、核对证书与私钥；见 [docs/licenses/node-forge-LICENSE.txt](docs/licenses/node-forge-LICENSE.txt)。 |
| `pdfjs-dist`（PDF.js） | 6.5.438 | Apache-2.0 | 见 [assets/pdfjs/LICENSE](assets/pdfjs/LICENSE)；CMaps、标准字体子目录有各自的 `LICENSE*` 文件。 |
| Noto Sans SC（随仓库提供的精简字体） | 见字体文件 | SIL Open Font License 1.1 | 见 [assets/fonts/LICENSE.txt](assets/fonts/LICENSE.txt)；字体文件位于 `assets/fonts/`。已移除未使用的 GSUB 表以缩小产物。 |
| React / React DOM | 18.x（由 DSH 提供，`client.js` 外部化不打包） | MIT | 运行时由 DSH 宿主注入；对应 npm 包内附 LICENSE。 |
| esbuild | 0.28.2（开发构建工具） | MIT | 仅在 `npm run build` 时使用，源包附 LICENSE.md。 |
| `playwright-core` | ^1.52.0（开发测试工具） | Apache-2.0 | 仅在运行 UI 回归测试时使用；npm 包内附 LICENSE、NOTICE 和 ThirdPartyNotices.txt。 |

## PDFium 的 WebAssembly 构建

`@hyzyla/pdfium` 的 `THIRD_PARTY_NOTICES.md` 说明其 WebAssembly 构建来自 `pdfium-lib` release 8046d，基于 PDFium `chromium/8046`，并列出所有包含的许可证文本。本仓库完整复制了该声明与包装层许可证；再分发 `assets/pdfium.wasm` 或 `assets/pdfium-text.worker.js` 时请保留这些文件。

## 截图中的示例论文页面

`docs/screenshots/underline-baseline.png` 展示了一个已公开发表的论文页面，用于说明多行下划线与文字基线对齐。论文文字、图形和商标归原作者/出版方所有，不适用本项目的 MIT 许可证；如果移除该截图或更换为合成内容，请同步更新 README 与截图说明。
