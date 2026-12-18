# 第三方组件、来源与许可声明

本文件列出 EProject 仓库中再分发的第三方代码/文档、以及运行时按需从上游获取的组件的来源与许可。
EProject 自有代码采用 [MIT License](LICENSE)。所有上游项目均通过链接给出，版本/commit 固定方式与
`mimo-patches/upstream.json` 相同。

## 随仓库再分发的第三方内容（均已保留上游许可证）

| 组件 | 版本 / 固定点 | 上游来源链接 | 许可证 | 仓库内位置与说明 |
|---|---|---|---|---|
| MiMoCode（`@mimo-ai/cli`） | v0.1.18，commit `c76be68bc47877aa923f20953328c97db731623d` | https://github.com/XiaomiMiMo/MiMo-Code/tree/v0.1.18 | MIT（含 opencode 版权声明）+ Use Restrictions（`Mimo-Code/USE_RESTRICTIONS.md`，随上游保留） | `Mimo-Code/`（MiMoCode v0.1.18 完整未编译源码快照，含上游 README 与素材）；与上游同 commit 逐文件核对：除 `mimo-patches/*.patch` 两处 EProject 补丁外内容一致；上游固定清单见 `mimo-patches/upstream.json`；许可证 `Mimo-Code/LICENSE` |
| MiMoCode 内嵌第三方技能/资产：`docx-official`、`pdf-official`、`pptx-official`、`xlsx-official`、`html-to-video-pipeline` | 随 MiMoCode v0.1.18 | https://github.com/XiaomiMiMo/MiMo-Code/tree/v0.1.18 | Apache-2.0 | `Mimo-Code/packages/cli/src/skill/builtin/.bundle/<name>/LICENSE`（各自保留） |
| MiMoCode 内嵌 `playwright` 技能 | 随 MiMoCode v0.1.18 | https://github.com/microsoft/playwright-cli | Apache-2.0 | `Mimo-Code/packages/cli/src/skill/builtin/.bundle/playwright/`；`LICENSE.txt`、`NOTICE.txt` 已保留（NOTICE 注明来源与修改） |
| TEN VAD（WASM 语音活动检测资源） | 随 MiMoCode v0.1.18 | https://github.com/ten-framework/ten-vad | Apache-2.0（Copyright © 2025 Agora） | `Mimo-Code/packages/cli/src/cli/cmd/tui/asset/ten_vad.wasm`、`ten_vad_loader.js`；许可说明 `TEN_VAD_LICENSE` |
| Hermes Agent 技能：`docx`、`pdf`、`powerpoint`、`xlsx` | 随本仓库快照（各技能 `version` 字段） | https://github.com/NousResearch/hermes-agent | MIT，Copyright (c) 2026 Nous Research | `skills/docx/`、`skills/pdf/`、`skills/powerpoint/`、`skills/xlsx/`；各自 `LICENSE` 已保留 |
| Windows PowerShell Reference 技能 | PowerShell-Docs 快照 commit `2a4b9570939a97008d5039b9b318f6e8585338bb`（见 `references/manifest.json`） | https://github.com/MicrosoftDocs/PowerShell-Docs | 文档 CC BY 4.0；代码 MIT；商标与第三方声明见 `ThirdPartyNotices.md` | `skills/windows-powershell-reference/`；`LICENSE.md`、`LICENSE-CODE.md`、`ThirdPartyNotices.md`、`references/sources.md` 已保留 |
| VSCodium `product.json` 配置 | 基于 VSCodium 产品配置改写 | https://github.com/VSCodium/vscodium | MIT | `vendor/vscodium/product.json`（EProject 定制了数据目录、Open VSX、关闭遥测等字段） |

EProject 自有内置技能（`skills/datasheet/`、`skills/kicad-sch-pcb/`、`skills/project-report/`）随 EProject 以
根目录 [LICENSE](LICENSE) 的 MIT 许可发布；其中 `kicad-sch-pcb` 的 frontmatter 保留其原有
`author: MiMo Desktop export`、`license: MIT` 标注。

## 运行时按需下载 / 外部组件（不随 git 仓库分发）

| 组件 | 版本 | 上游来源链接 | 许可证 | 获取方式与说明 |
|---|---|---|---|---|
| code-server | 4.138.0 | https://github.com/coder/code-server/releases/tag/v4.138.0 | MIT | `start.bat` / `tools/get-code-server.ps1` 下载官方 Windows x64 包并解压到 `vendor/ide/code-server/`（`.gitignore` 排除）；其发行包自带的 `LICENSE`、`ThirdPartyNotices.txt` 等上游文件应随发行包保留；EProject 运行时在本地做兼容处理（如 argon2 子进程预哈希、wrapper `windowsHide` 等），`scripts/prepare-vscodium.js` 仅做依赖/原生模块校验 |
| Electron | 33.4.11 | https://github.com/electron/electron/releases/tag/v33.4.11 | MIT | `tools/get-electron.ps1` / `npm install` 下载到 `node_modules/electron/dist/`（`.gitignore` 排除）；发行包含上游 `LICENSE` |
| VS Code / Code-OSS 工作台与语言包 | 随 code-server 4.138.0 | https://github.com/microsoft/vscode ；中文语言包 https://marketplace.visualstudio.com/items?itemName=MS-CEINTL.vscode-language-pack-zh-hans | 工作台 MIT；Microsoft 语言包按其随附许可 | 由 code-server / 本地 `vendor/ide/langpack/` 提供，均不随本仓库 git 分发；如制作整合包，保留上游许可与第三方声明（含其中的图标字体等资源许可） |
| Bun 便携运行时 | 1.3.14 | https://github.com/oven-sh/bun | MIT | 可选放在 `Mimo-Code/tools/bun-windows-x64/bun.exe`（`.gitignore` 排除），或使用用户已安装的 bun 1.3.14；发行包含上游 `LICENSE` |
| KiCad | 用户本机安装版本 | https://www.kicad.org/ ；源码 https://gitlab.com/kicad/code/kicad | GPLv3+ | **不随仓库/分发**；EProject 只调用本机安装的 `kicad-cli`，唯一来源是用户在设置中选择的本机安装目录 |
| Python 文档处理依赖 | 用户环境安装 | 例：python-docx、pypdf、reportlab、python-pptx、openpyxl 等 | 各自开源许可 | 技能脚本按需调用用户 Python 环境中已安装的第三方库；仓库未打包这些库 |

## 项目自有资产

- `assets/icon.ico`：EProject 自制的字母 E 渐变图标（用于窗口/应用图标），随项目 MIT 许可发布。

## 字体说明

- 仓库跟踪的文件中**没有字体文件**（`.ttf` / `.otf` / `.woff` / `.woff2` / `.eot` 计数为 0）。
- `renderer/styles.css` 只声明系统字体名：`"Segoe UI"`、`"Microsoft YaHei"`、`Consolas`、`"Cascadia Mono"`，
  并回退到系统 `sans-serif` / `monospace`。这些字体由操作系统提供、随系统许可使用，不随本项目再分发；
  本项目不包含需要单独购买商用授权的字体。
- 若后续把 code-server / Electron 等上游运行时整体打包分发，请保留上游发行包内自带的许可与第三方声明
  （其中可能包含上游使用的图标字体等资源）；如自行内嵌字体文件，需另行确认该字体的商用许可。

## 说明

- 第三方组件的版权归各自作者所有；本仓库仅保留其许可文本与必要的来源/修改说明（如 `mimo-patches/`、
  `NOTICE.txt`）。
- 如果你认为某项来源标注不完整，请通过仓库 Issue 指出，我们会补充链接或更正声明。
