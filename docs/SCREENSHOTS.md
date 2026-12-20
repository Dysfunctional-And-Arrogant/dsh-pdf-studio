# 界面截图

以下截图展示 PDF Studio 0.1.0 在 DeepSeek Harness 中的界面。除特别说明外，示例文档为仓库自带的合成文档 [tests/demo.pdf](../tests/demo.pdf)。

公开前已检查并裁剪了包含完整 DSH 窗口的截图：`summary.png`、`agent-inline.png`、`agent-tabs.png` 和 `underline-baseline.png` 只保留插件视图，左侧会话栏、账号名、系统任务栏与通知区域不随仓库公开。原始未裁剪文件不在公开仓库内。截图中的时间、系统语言、模型名称与示例数据只代表截图当时的状态。

## 欢迎页与编辑器

### 欢迎页

![欢迎页：打开 PDF、选择本地文件及功能介绍](screenshots/welcome.png)

空状态提供“打开 PDF”和“选择本地文件”，并显示本地处理提示。

### 多标签编辑器

![多标签编辑器：两个标签、左侧工具栏与右侧文字属性面板](screenshots/tabs.png)

同时打开两个 PDF；每个标签有独立的页面、批注与撤销历史。右侧面板显示当前选中的文字批注样式与文档属性。

### 单文档概览

![单文档编辑器与右侧文档摘要](screenshots/editor.png)

右侧显示当前文档的摘要、快捷键提示与文档信息；切换到其他侧栏或面板再回来时，标签和草稿仍会恢复。

## 连续长卷、选字与文字标记

### 连续长卷与跨页选字

![连续滚动的两页与跨页选区工具条](screenshots/continuous.png)

页面首尾相接；选区可跨越页面边界，工具条提供高亮、下划线、波浪线、删除线和“询问”。

### 在原文上添加高亮

![选中的文字显示高亮，右侧是文字标记属性](screenshots/text-markup.png)

从真实字符几何生成文字标记；右侧可调整标记类型、颜色、线条粗细和评论。

### 标记与评论

![带评论的高亮：需要核对这段说明的出处](screenshots/text-comment.png)

文字标记的评论随 PDF 原生注释的 `/Contents` 一起保存。

### 跨页选区工具条

![跨页选区及“跨 2 页”工具条](screenshots/text-cross-page.png)

工具条显示“跨 2 页”；保存时选区按页拆开，成为各页自己的 PDF 注释。

### 跨页邻居页面

![从页面底部向下一页选字](screenshots/neighbor-drag.png)

在页面交界附近拖动文字选区，下一页的文字仍会纳入选区。

### 多行下划线基线

![公开论文页面上的多行下划线，按各行基线对齐](screenshots/underline-baseline.png)

多行下划线按每一行的文字基线定位，而不是把整段选区画成一个扁平的框。此示例使用了已在期刊公开发表的论文页面；页面的版权归原作者/出版方所有（详见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)）。

## 摘要与 Agent

### 全文概述与内嵌 Agent

![右侧摘要和 AI 对话，左侧为 PDF 页面](screenshots/summary.png)

打开文档后会自动生成中文概述。摘要基于可提取正文，不修改也不写回 PDF。

### 内嵌 Agent

![全文概述下方打开 AI 对话，并显示回答](screenshots/agent-inline.png)

在标签页内继续对话；Agent 会收到与该会话绑定的 PDF 文本摘录。

### 多标签与对话

![两个标签页、摘要和对话数统计](screenshots/agent-tabs.png)

每个标签对应独立的 DSH 会话，互不混淆。

## 保存前检查

### 关闭未保存的 PDF

![关闭 PDF 前保存修改的对话框](screenshots/close-dialog.png)

关闭有未保存修改的标签前，可选“保存并关闭”“不保存并关闭”或“取消”。
