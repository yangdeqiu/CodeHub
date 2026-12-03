# CodeHub 工作台界面调整

## 设计决定

工作台采用深灰导航、白底正文和浅灰侧栏。页面用细分隔线建立层级。会话和资产选中状态使用低饱和蓝色，运行失败仍有独立的文字和颜色提示。公共按钮、表单和表格沿用同一配色。

对话中的问题保留独立的浅灰行，回复按技术报告排版。表格、代码、标题和列表保留 Markdown 结构。回复组件从 Marked 读取语法结构，再由 Vue 逐项创建正文节点。模型输出中的 HTML 作为文本显示。链接目标可以悬停查看，图片显示替代文字。 [Marked 文档](https://marked.js.org/)

完成的工具进度合并到对应证据行。证据行保留操作、资产、状态和耗时，点开后查看证据编号和原始数据。新打开的会话定位到最近一轮，向上加载旧消息时保留当前阅读位置。

## 桌面预览

用同一条历史回复对照 0.2.9 和 0.2.10 的显示。新版在隔离资料目录回放已保存的回复。对照截图保存在本机 `.audit/db-workbench-slow-0.2.9.png` 和 `.audit/workbench-ui/workbench-session.png`。

工作台表格和窄窗口的本机截图分别为 `.audit/workbench-ui/workbench.png` 和 `.audit/workbench-ui/workbench-compact.png`。

## 验证范围

Electron 回归覆盖 Markdown 表格与代码、证据的键盘展开、历史会话恢复到最新一轮，以及模型 HTML、外部链接和图片的文本呈现。窗口缩到 900 像素时，宽表在回复内滚动，输入框保持可见。 [工作台回归](../tests/workbench-rendering.test.cjs)

Windows 0.2.10 便携版的 50 项回归全部通过。本机回归日志为 `.audit/workbench-ui/packaged-final-tests.log`。
