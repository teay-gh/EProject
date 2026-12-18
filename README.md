# EProject

**当前版本：EProject Beta V0.1.1**

Beta-V0.1.1(2026.12.18)更新内容：
- 硬件区修复：修正 PCB 元器件 PIN 号旋转方向错误（90° 摆放的器件引脚曾整体反 180°）。
- 新增 iBOM：接入 KiCad InteractiveHtmlBom 插件，导入/打开 PCB 自动转换生成 iBOM；硬件左栏增加 iBOM 列表、预览区增加 iBOM 按钮并用内嵌页面显示。
- 硬件发送到 AI：优先使用已经打开的 AI 侧栏，不新建对话；左右两侧都打开时弹窗选择发左边还是右边。
- AI 历史与项目：历史列表合并项目全部软件/硬件目录（解决 NH_P4 旧对话看不到）；查看未打开项目历史不再切换工作区；弹窗输入栏增加「切换项目」按钮；空白对话按项目清理并复用，每项目最多保留 1 个。
- AI 权限：对话时自动把项目所有软件/硬件根目录写入会话级 external_directory 允许列表，AI 不再把同项目其它工程当“项目外文件夹”询问。
- AI 界面/稳定性：隐藏内置提示词、system-reminder 和附件内容；流式输出不再强制滚底，翻历史不被打断；修复带表格对话流式输出时卡死整个界面的问题；弹窗发送/暂停合并并重绘发送按钮；侧边栏对话进行中发送按钮变灰禁用。
- 新建工程：工作区新增「新建工程」按钮，输入工程名称后创建空白软件工程文件夹并直接打开。

EProject 是一个面向「硬件 + 软件」项目的桌面工作台：把项目台账、KiCad 原理图/PCB 预览、网表与 AI 分析、内嵌代码工作台、侧栏 AI Agent 和硬件调试工具集中在一个窗口里，让硬件设计与嵌入式/软件开发在同一处协作完成。

## 主要用途

- **项目与工程管理**：统一管理多个项目的硬件工程（KiCad 图纸/PCB）与软件工程，快速切换。
- **硬件区**：预览 KiCad 原理图与 PCB、查看网表与器件信息、跨图纸搜索定位，并将选中器件或区域交给 AI 分析。
- **软件区**：内嵌 VSCodium 工作台，直接浏览、编辑、搜索代码，按项目启用需要的扩展。
- **侧栏 AI Agent**：结合当前项目与所选硬件内容对话，辅助理解电路、定位问题、编写与修改代码；API Key 与对话只保存在本机。
- **调试与串口**：串口终端、波形/电压/通讯记录保存，以及面向 ADALM-2000（M2K）的示波器、信号发生、电源等调试面板。
- **项目汇报**：可生成 Word / PowerPoint / PDF 汇报材料。

## 界面预览

<table>
  <tr>
    <td width="33%"><img src="docs/1.png" alt="EProject 界面预览 1" width="100%"></td>
    <td width="33%"><img src="docs/2.png" alt="EProject 界面预览 2" width="100%"></td>
    <td width="33%"><img src="docs/3.png" alt="EProject 界面预览 3" width="100%"></td>
  </tr>
  <tr>
    <td width="33%"><img src="docs/4.png" alt="EProject 界面预览 4" width="100%"></td>
    <td width="33%"><img src="docs/5.png" alt="EProject 界面预览 5" width="100%"></td>
    <td width="33%"><img src="docs/6.png" alt="EProject 界面预览 6" width="100%"></td>
  </tr>
  <tr>
    <td width="33%"><img src="docs/7.png" alt="EProject 界面预览 7" width="100%"></td>
    <td width="33%"><img src="docs/8.png" alt="EProject 界面预览 8" width="100%"></td>
    <td width="33%"><img src="docs/9.png" alt="EProject 界面预览 9" width="100%"></td>
  </tr>
</table>

## 技术栈与依赖

使用 Electron 作为桌面外壳、内嵌 VSCodium 工作台、[MiMoCode](https://github.com/XiaomiMiMo/MiMo-Code/tree/v0.1.18) 作为侧栏 AI 引擎；**KiCad 不随应用分发，需要使用本机已安装的 KiCad**。

## 运行

双击 `start.bat`（或运行 `start.ps1`）。首次运行会自动下载所需的 Electron 与 code-server。

## 许可与隐私

- 自有代码采用 MIT 许可，见 [LICENSE](LICENSE)；第三方组件来源与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 字体：仓库不包含字体文件，界面使用系统字体。
- 隐私：项目、缓存、日志、API Key、对话历史只保存在本机，不随仓库上传；EProject 不发送遥测（内置 AI 的上游用量分析已关闭）。

---

# EProject

**Current version: EProject Beta V0.1.1**

EProject is a desktop workspace for combined hardware + software projects. It brings the project ledger, KiCad schematic/PCB preview, netlists and AI analysis, an embedded code workbench, a sidebar AI agent and hardware debugging tools into one window, so hardware design and embedded/software development can happen in one place.

## What it is for

- **Project management**: manage multiple projects with KiCad hardware projects and software projects, and switch quickly.
- **Hardware pane**: preview KiCad schematics and PCBs, inspect netlists and components, search and navigate across sheets, and send selected components or regions to AI analysis.
- **Software pane**: embedded VSCodium workbench for browsing, editing and searching code, and enabling the extensions a project needs.
- **Sidebar AI Agent**: chat with context from the current project and selected hardware content to understand circuits, diagnose issues, and write or modify code; API keys and conversations stay on the local machine.
- **Debug and serial tools**: serial terminal, waveform/voltage/comm recording, and ADALM-2000 (M2K) scope, signal-generator and power panels.
- **Project reports**: generate Word / PowerPoint / PDF reports.

## Stack and requirements

Built with Electron as the desktop shell, embedded VSCodium as the workbench, and [MiMoCode](https://github.com/XiaomiMiMo/MiMo-Code/tree/v0.1.18) as the sidebar AI engine; **KiCad is not bundled and requires a locally installed KiCad**.

## Run

Double-click `start.bat` (or run `start.ps1`). The first run automatically downloads the required Electron and code-server.

## License and privacy

- EProject's own code is MIT-licensed; see [LICENSE](LICENSE). Third-party sources and licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Fonts: no font files are included; the UI uses system fonts.
- Privacy: projects, caches, logs, API keys and conversation history stay local and are not uploaded with the repository; EProject sends no telemetry (upstream analytics in the bundled AI engine are disabled).
