---
name: datasheet
description: Use when 用户要元器件技术手册/datasheet PDF；按型号下载到硬件工程的技术手册目录。
---

# 元器件技术手册

AI 窗口里用户要「XX 的手册 / datasheet / 数据手册」时用这个技能。

## 保存位置

`<硬件工程根目录>/EProject数据/技术手册/`

- 用户也可以把外部 PDF 直接放进这个目录；AI 窗口输入框左边的 `+` → `技术手册` 里能勾选它们。
- AI 窗口每次打开 `+` 都会重新扫这个目录，新放进来的文件会出现在列表里。

## 用法

```bash
SK="${MIMOCODE_HOME:-$HOME/.eproject-mimocode}/config/skills/datasheet"
python "$SK/scripts/download.py" --ref U12 --part ESP32-P4 --hw-root "<硬件工程根目录>"
```

- `--part` 必填（型号，例如 `ESP32-P4`、`TPS5430`）；`--ref` 是位号（可选，用来命名文件）。
- 不知道硬件根目录时可以省略 `--hw-root`：EProject 会拿「上次打开项目的第一个硬件工程」兜底；都拿不到时会返回 `no-hw-root`，这时问用户工程路径。
- 已知 PDF 直链：加 `--url https://...pdf`，跳过检索直接下载。
- 脚本输出 JSON：`{"ok":true,"saved":"<绝对路径>","dir":"<技术手册目录>","status":"downloaded"}`。
  - `status: "not_found"` 时把 `note` 告诉用户，并建议用户把 PDF 手动放进 `dir`；**不要编造链接**。

## 注意

- 脚本通过本机 EProject 桥（`%USERPROFILE%\.eproject-vscodium\eproject-bridge.json`）调用主进程下载管线（立创/厂商双通道要隐藏 Chromium，引擎侧没有 Electron），所以 **EProject 必须开着**。
- 下载完成后，用户也可以让 AI 直接读这个 PDF（pdf 技能）；读之前先抽文本，不要把二进制直接塞进上下文。
- 一次可以下载多个型号：多次调用脚本，或把多个 `--part` 分开跑；不要并发太多，立创有风控。
