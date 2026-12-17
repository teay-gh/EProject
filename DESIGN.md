# EProject V5.3 — V5.2 线延续（本轮：项目台账四改 + AI 设置模型页下拉修复 + 版本号标注）

> V5.3 在 V5.2 基础上（2026-11-25）。本轮：
> ① **AI 设置 → 模型页**：自绘下拉标签异步灌入选项后不同步（「要点一下才会恢复」）——
> 重灌选项/直改 value 后立即 `uiSelectUpgrade` 重同步。
> ② **项目台账四改**：标题下小字「一个 KiCad 工程可绑定…」删除；空内容整块不渲染（不再「—」「无」）；
> 卡标题空项跳过、项间只留一个「·」；项目介绍上方加**标签栏**（主控 + 标签同一套 `tag-mini`）；
> 软件下方加**备注栏**（store 新字段 `remark`，编辑页「软件工程列表」下加备注编辑）。
> ③ **卡标题在卡顶留白带居中**（改前上 39.5px / 下 20px，`#proj-card-title` 显式 margin 8/26）。
> ④ **版本号标注**：`package.json` `0.5.2` → `0.5.3`（description 同步）、窗口标题 / `productVersion` /
> `<title>` / `releaseDate` → 2026-11-25，以及各源文件头注释、路径注释（`EProjectV5.2` → `EProjectV5.3`）、
> 调试产物标题、启动器、内置技能路径、README —— 共 **23 文件 / 37 行**（DESIGN.md 头部另计）。
> 「（V5.1，用户 …）」这类**溯源标记**保持原样。

## V5.3 变更（相对 V5.2）

| 类别 | 内容 |
|---|---|
| 版本 | `package.json` 0.5.2 → 0.5.3（description 同步、`releaseDate` 2026-11-25）/ 窗口标题 `EProject v0.5.3` / `productVersion: 'v0.5.3'` / `<title>` / `renderer/app.js` 关于页兜底；头注释、路径注释、调试产物标题（`records.js` 写进用户数据的两行）、启动器、内置技能路径、README，23 文件 37 行 |
| AI 设置 | 模型页四条自绘下拉标签不点不显示修复：`aiFillModelSelect` / `aiFillAgentSelect` / `aiSelectOptions` 重灌后、模型 chip 直改 `setModel.value` 后立即 `uiSelectUpgrade` 重同步 |
| 台账 | 标题下小字删除（i18n `projSub`）；空内容整块不渲染；卡标题空项跳过只留「·」；项目介绍上方标签栏（主控+标签同套 `tag-mini`，与左侧项目列表同色）；软件下方备注栏（store `remark` 字段 + 编辑页备注编辑，legend 顺序 基本信息/硬件·KiCad 工程/软件工程列表/备注）；卡标题卡顶留白带居中（margin 8/26，DOM 实测上 27 / 下 26） |

## V5.2 变更（相对 V5.1）

| 类别 | 内容 |
|---|---|
| 版本 | `package.json` 5.2.0（description 同步）/ 窗口标题 `EProject V5.2` / 关于页 `productVersion: 'V5.2'` / `<title>`；头注释、路径注释、调试产物标题、启动器、内置技能路径共 22 文件 32 行 |
| 性能 | 设置 → **性能 → 核显加速**（`settings.gpuAccel`，默认开）：关掉后整个应用（含内嵌 VSCodium 那一帧、独立窗口）走 Skia CPU 软件光栅 + 软件合成。落库在 `lib/store.js`；主进程在**模块加载时**用 `store.readGpuAccelSync()` 读盘（`store.init()` 挂在 whenReady 链上，太晚）。`app:info` 增返 `gpuAccel`（本次生效值）与 `gpuFeatureStatus`（Chromium 自报特性，探针靠它判「确实只走 CPU」）。设置页与本次运行值不一致时只写一行「重启后生效」，不弹提示 |
| 实测 | 常规滚动/布局/JS 无差别（≤4%，都在 120Hz 上限内）；**每帧重光栅的负载 120 → 54 fps（−55%）**、p95 帧时间 9 → 34 ms；硬件区大 SVG 缩放平移 96 → 67 fps（−31%）；同一负载整实例 CPU 时间 **2.2×**；canvas2d 绘制+回读反而快 32%；WebGL 由 Intel Arc 140V 降为 SwiftShader 软件实现；启动到就绪持平（5.5~5.8s） |

## V5.1 变更（相对 V5.0）

| 类别 | 内容 |
|---|---|
| 版本 | `package.json` 5.1.0 / 窗口标题 `EProject V5.1` / 关于页 `productVersion: 'V5.1'` / `<title>` / i18n「V5.1 内嵌 VSCodium…」全部改到 V5.1 |
| 注释 | 源文件里的 `EProject V5.0 —` 头注释 / `EProjectV5.0` 路径注释 / 调试产物标题，共 **28 行**（分布在 18 个文件）改到 V5.1 |
| 其它 | `package.json` 的 `version` 字段 `5.0.0` → `5.1.0`。连同上面各行，合计 **20 个源文件 / 32 行**，另有 DESIGN.md 头部重写 |
| 启动器 | `start.ps1` / `start.bat` 里 V3.0 时代残留的「EProjectV3.0」字样改到 V5.1 |
| 未动 | 溯源标记「（V5.0 第 4 轮）」「（V5.0）」保留；更早版本的文件头（V3.0 / V2.x）保持原样 |

## V5.0 变更（相对 V4.1）

| 类别 | 内容 |
|---|---|
| 版本 | `package.json` 5.0.0 / 窗口标题 / 关于页 / `<title>` / `lib/mimo.js` 注释全部改到 V5.0 |
| 删除 | 活动栏「扩展」按钮、`#sidebar-market` 面板、`#view-ext-detail` 详情页、`setSidebarMode('market')` 与其全部渲染代码、扩展商城 CSS/i18n；`lib/marketplace.js` 与 `marketplace:*` IPC 保留（界面不可达） |
| 调试 | 活动栏「调试」页签：左栏是上位机控制面板（设备 / 端口 / 功能 / 数据目录），主区域 `#view-debug` 是示波器波形、频谱、电压表与电源、信号发生、通讯监视；每页都能「截图存 PNG / 记录 CSV / 清空」 |
| 调试后端 | `lib/debug/zookee.js`（Zookee 协议 + PowerShell 串口桥 `resources/debug/zookee-bridge.ps1`）、`lib/debug/iio.js`（Scopy 的 libiio CLI：`iio_info`/`iio_attr`/`iio_readdev`）、`lib/debug/records.js`（落盘：PNG / CSV / 通讯日志 / 索引） |
| 硬件解析 | `lib/hwparse.js`：本地结构化解析原理图/PCB（元件 / 网络 / 引脚 / 主控候选）+ 交给内置 AI（MiMoCode）补器件说明与找技术手册；报告写进 `EProject数据/解析/`，审阅弹窗展示 |
| AI 工作区 | `lib/mimo.js` 生成的 `AGENTS.md` 增加「硬件数据（调试 / 解析）」一节，把两个数据目录与记录文件路径交给 AI |

## V4.1 变更（相对 V4.0）

| 类别 | 内容 |
|---|---|
| 版本 | `package.json` 4.1.0 / 窗口标题 / 关于页 / `<title>` 全部改到 V4.1 |
| AI 标题 | 左栏 AI 面板不再显示 `.sidebar-header` 里的「AI Agent」标题 → 与右侧 AI 面板内容逐项一致 |
| 双窗口 | AI 面板拆成**两个独立窗口**：左栏 `#sidebar-ai`（HTML 里那份）与右侧 `#sidebar-ai-right`（启动时克隆同一份 DOM），各有自己的会话 / 消息 / 忙闲 / 模型下拉 / 设置导航；引擎（`lib/mimo.js`）、凭据、引擎配置、项目工作区仍是全局一份 |
| ⇄ | 由「换边」改为「**复制窗口到另一侧**」：另一侧没有 AI 窗口就在那边开一个**新会话**，已有就关掉它；点按钮的那一侧对话不受影响，左栏也**不再**退回项目列表 |
| 设置 | 设置 → AI 窗口位置：`左侧`（只有左栏）/ `右侧`（只有右侧，左栏回到项目）/ `两侧`（左右各一个 AI 窗口）；改动即时生效并落库（`settings.aiDock`） |

## V4.0 变更（相对 V3.1）

> V4.0 由 V3.1 整树拷贝而来（2026-09-25），V3.1 及以前功能一字未动；该版加**左侧栏 AI Agent**：
> 活动栏新增 AI 页签，左栏变成对话区（右侧工作区不动），底层引擎是仓库内 `Mimo-Code/` 的
> MiMoCode 源码（便携 bun 直接跑 TypeScript，无构建；2026-12-15 已升级到 v0.1.18，旧 `MimoC/` 弃用）。

| 类别 | 内容 |
|---|---|
| 版本 | `package.json` 4.0.0 / 窗口标题 / 关于页 / `<title>` 全部改到 V4.0 |
| 新机制 | **左侧栏 AI Agent**：`lib/mimo.js`（主进程托管引擎：挑端口、隔离 profile、Basic auth、SSE 事件转发）+ `renderer` 侧 AI 面板（状态行/模型下拉/会话列表/流式气泡） |
| 引擎 | 内置引擎 = `Mimo-Code/`（MiMoCode v0.1.18 源码，入口 `packages/cli/src/index.ts`），用 `Mimo-Code/tools/bun-windows-x64/bun.exe` 启动；改源码重启即生效（不编译） |
| 隔离 | 引擎四根目录走 `MIMOCODE_HOME=%USERPROFILE%\.eproject-mimocode`，并显式关掉 `~/.claude` 继承、`~/.agents` 技能、环境变量里的 provider 密钥；与本机 MiMoCode CLI/Desktop 互不干扰 |
| 内置技能 | `skills/kicad-sch-pcb/`（原理图/PCB 文本解析），启动时同步进 agent 的技能根，开箱即用；浮动图纸窗口右上角新增「AI 分析」按钮 |
| 新增文件 | `lib/mimo.js`、`skills/kicad-sch-pcb/**` |

## V3.1 变更（相对 V3.0）

> V3.1 由 V3.0 拷贝而来（2026-09-24），架构与 V3.0 一致；本版做两件事：
> ① 版本号从 3.0.0 提到 3.1.0（V3.0 拷贝后一直没改）；② 新增**工作台直连桥**（方案①），
> 让「搜索结果点击 → 打开文件并精确选中关键词」不再依赖合成输入。
> V3.0 及以前版本保持不变。

| 类别 | 内容 |
|---|---|
| 版本 | `package.json` 3.1.0 / 窗口标题 / 关于页 / `<title>` 全部改到 V3.1 |
| 新机制 | **工作台直连桥**：主进程本地 HTTP 桥（`lib/workbenchBridge.js`）+ 内置工作台扩展（`resources/workbench-ext/eproject-bridge/`），搜索命中由**工作台扩展宿主自己**执行 `showTextDocument(uri, { selection })` |
| 新文件 | `lib/workbenchBridge.js`（桥）、`lib/workbenchExt.js`（把内置扩展同步进 profile）、`resources/workbench-ext/eproject-bridge/{package.json,extension.js}` |
| 搜索 | 「当前文件」范围改用**工作台里真正打开的文件**（扩展回报），不再只信外壳记忆的旧值 |
| 搜索 UI | 搜索面板状态行右侧新增「工作台直连 / 桥待连 / 桥未就绪」徽标 |
| 兜底 | 桥不可用时自动退回 V3.0 的合成输入（`lib/workbenchInput.js`），再不行才复制路径 |

## 搜索结果跳转：三条路（按稳定性排）

| 方式 | 做什么 | 何时用 |
|---|---|---|
| ① 工作台桥 | 扩展宿主调 `showTextDocument(uri, {selection: Range, preview:false})` → 打开 + 滚动 + **精确选中** | 默认首选（`eproject.eproject-bridge` 就位且已连上） |
| ② 合成输入 | `lib/workbenchInput.js`：Ctrl+P 输入 `路径:行:列` + Enter，再用 DOM Range 量坐标拖选 | ① 不可用（扩展没装上 / 宿主刚重启 / 旧 profile） |
| ③ 复制路径 | 复制绝对路径，提示用户 Ctrl+P 粘贴 | ①② 都失败 |

主进程 `vscodium:openFileAt` 统一编排 ①→②，返回结构里带 `method` 与 `selected.text`
（真实选中文本，来自工作台回报，前端不必猜）。

### 桥的协议（127.0.0.1，NDJSON + JSON）

- 端口：每次启动从 **8975** 起找空闲端口；令牌随机 32 hex；都写进
  `~/.eproject-vscodium/eproject-bridge.json`。
- 扩展侧连接信息两路：**启动环境变量**（`lib/vscodium.js` 的 `start()` 注入
  `EPROJECT_BRIDGE_PORT/TOKEN/FILE`，扩展宿主是 code-server 的子进程，天然继承）
  → 失败再读上面那个 profile 文件。
- `GET /events?t=<token>`：扩展长连（服务端 20s 主动收线，扩展立刻重连）；
  主进程用 `{"type":"open",id,file,line,col,len,query}` 下发命令，`ping` 保活。
- `POST /result?t=`：扩展回 `{id, result, active}`；主进程用 `id` 兑现 `openInWorkbench()` 的 Promise。
- `POST /state?t=`：扩展回报「当前活动文件/光标」（`onDidChangeActiveTextEditor` 去抖 150ms）。
- 令牌只防本机其它程序误撞端口，**不是安全边界**；桥只绑 `127.0.0.1`。

### 为什么用 `selection` 而不是 `revealRange`

内置 VS Code 1.138 的扩展宿主（`out/vs/workbench/api/node/extensionHostProcess.js`）
在 `showTextDocument` 里只转 `position/selection/preserveFocus/pinned` 四项，
**`revealRange` 没有被读取**（`TextEditor.revealRange()` 是另一个 API）。
所以「精确选中」必须走 `options.selection = new Range(...)`。

### 内置扩展怎么进 profile

`lib/workbenchExt.js`（启动时由 `lib/vscodium.js` 调 `sync()`）：
以「已解包目录」形态写进 `<profile>/extensions/eproject.eproject-bridge-1.0.0/`，
并登记 `extensions.json`。幂等：目录内容哈希一致就不动；变了先拷到 staging 再改名顶替
（Windows 上扩展宿主占用目录时删不掉，改名几乎不会失败），旧版本目录标记进 `.obsolete`。

### 验证手法

- 协议级：`test-bridge.js`（桩 vscode，14 项全绿）。
- 真机：临时 code-server(8899) + Electron(CDP 9333) 打开工作台，
  断言扩展宿主连上桥、`open` 命令被应答、工作台状态栏出现「已选择 N」。
  见端到端探针 `e2e-workbench.js`；CDP 直连手法见本机调试脚本。
- 判据：`<profile>/logs/<时间戳>/exthost*/eproject.eproject-bridge/` 只在扩展**被激活**时生成。

## 目标

**软件编辑部分完全依赖 VSCodium**：去掉 Monaco 独立编辑器，软件栏只保留内嵌 VSCodium 工作台（资源管理器、多标签、扩展、终端、调试 UI 全在其中）。EProject 负责项目台账、KiCad 硬件栏、构建命令与窗口壳。

## 融合边界

| 模块 | 归属 |
|------|------|
| 项目台账 / 设置 / 日志 | EProject |
| 硬件栏 KiCad 预览 / 工程文件目录 | EProject（**本机安装的 KiCad**，不随工程分发） |
| 快速构建命令（pio/make） | EProject |
| **软件资源管理器、编辑、扩展、终端、调试** | **VSCodium（内嵌）** |

## 运行时

- 软件栏 **永远直接是 VSCodium**，无启停按钮；生命周期静默（启动 / 切换软件根目录时 `ensureForRoot`）
- **Web 宿主完全离线内嵌**于 `vendor/ide/code-server/`（含启动器 `code-server.cmd`），不依赖全局 npm
- 主进程启动后预热宿主，退出时 `stop()` 回收
- 产品配置：`vendor/vscodium/product.json`（Open VSX、关遗测）
- 构建仓：`vendor/vscodium/vscodium-master`

## 解析顺序（Web 宿主）

1. `vendor/ide/code-server.cmd` / `code-server.sh`（**离线内嵌，默认唯一**）  
2. `vendor/ide/code-server/out/node/entry.js`（经本地 node 启动）  
3. `EPROJECT_VSCODIUM_SERVER`（仅逃生口，正常不用）

可选外开仅 VSCodium.exe，**永不调用 Microsoft Code.exe**。

## 为何不是「把桌面 VSCodium 塞进 Electron 窗口」

桌面 VSCodium 是独立 Electron 进程，无法作为子窗口稳定嵌入宿主的扩展宿主与 UI。完全融合的可行形态是 **同一应用内嵌 VSCodium Web 工作台**，由 EProject 生命周期托管——这是 V2.0 的实现。

## 硬件 KiCad：只用本机安装（2026-10-25 起）

- **不随工程带 KiCad**（`vendor/kicad` 6 GB 不迁移）；唯一来源 = 设置 → 内置工具 里用「浏览」选的安装目录
  （`settings.kicadRoot`，选含 `bin\` 的那一层；`kicad-cli` / `kicad` / `eeschema` / `pcbnew` 全从它的 `bin\` 取）
- 解析优先级：`EPROJECT_KICAD_ROOT` 环境变量（自测用，必须是有效安装）→ `settings.kicadRoot` → 都没有 = **未选择**
- 没有内置兜底：「恢复内置」按钮已删；未选择时硬件栏预览报「未找到 kicad-cli —— 去设置里选」
- 选目录时会自动在该目录或其上一级找 `bin/kicad-cli(.exe)`，找不到就拒绝且不落库
- 设置里的「测试」真跑 `kicad-cli version` + 探工作台 URL，用灰/黄/绿/红小球报状态
- 内置 VSCodium 里的 KiCad 类扩展（KiCad Studio Kit 等）会自动被告知这个本机路径（`ensureKicadStudioPaths`）

## API

- `eproject.vscodium.ensureForRoot(root)` / `start` / `stop` / `detect`
- `eproject.vscodium.openFileAt({file,line,col,query})` — 桥优先、合成输入兜底（返回 `method` / `selected.text`）
- `eproject.vscodium.bridge()` — 桥状态（`ready`/`port`/`workbench.activeFile` + 内置扩展是否就位）
- `lib/vscodium.js` 还要导出 `userDataRoot()`（profile 根）：桥与内置扩展同步都按它定位
- 软件文件不走 EProject `fs.writeFile` 编辑路径；保存在 VSCodium 内完成

## 启动顺序铁律（V3.1 起踩过的坑，V4.1 仍适用）

`app.whenReady()` 里**先把窗口立起来，再做任何后台初始化**。本轮 `workbenchBridge.start()`
写在 `createWindow()` 前面，而它调用了没导出的 `vscodium.userDataRoot()` → TypeError →
whenReady 的 Promise 链断掉 → **进程活着、窗口永远不出现**，用户看到的是「start.bat 打不开」
（`start.log` 里 `rc=0`，任务管理器里有 electron 进程，`EnumWindows` 看得到 1440×773 的窗口但
`IsWindowVisible=false`）。所以：桥/扩展同步这类副作用一律包在 `startWorkbenchBridge()` 里，
内部 try/catch + `.catch()`，永不外抛。
