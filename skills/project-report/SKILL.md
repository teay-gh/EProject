---
name: project-report
description: "根据项目的硬件/软件工程、Git 记录和 EProject 留痕生成 Word 或 PPT 汇报（进度/周报/总结），出稿后转 PDF 核对。"
---

# 项目汇报（Word / PPT）

用户要「周报 / 汇报 / 项目总结 / 进展汇报 / 给领导看」的 Word 或 PPT 时用本技能：先收集**真实留痕**，再按固定结构出稿，最后用 LibreOffice 转 PDF 核对。**所有事实必须来自文件、Git 或实际输出；没有证据的写「未提供/未纳入跟踪」，不要编。**

## 1. 先确定范围

- 时间窗：用户没说就默认**最近 7 天**（周报）；月度/阶段汇报按用户给的范围。
- 形式：Word（2–4 页，偏文字+表格）或 PPT（8–12 页，一页一个主题）。
- 对象：给谁看（自己/团队/领导）决定详略；缺省中文、面向项目负责人。
- 输出位置：当前项目工作区的 `reports/` 目录（**不要写进项目源码目录**）。
- 文件名用**ASCII**：`<Project>_report_YYYYMMDD.docx/.pptx`，中文标题写在文档里。
  转换报 `libpng error: Write Error` 时先清 `lo-profile/.lock`、确认文件已写完，再换 ASCII 名重试（实测同名的中文 docx 后来也能转成功，不是必然）。

## 2. 收集证据（全部用 bash，先看再写）

当前目录是 EProject 给项目建的 AI 工作区，`AGENTS.md` 里有「项目文件清单」：硬件工程根/原理图/PCB、软件工程根与文件清单，都是绝对路径。先读它。

```bash
H="${MIMOCODE_HOME:-$HOME/.eproject-mimocode}"
PY="$H/doc-tools/venv/Scripts/python.exe"
SK="$H/config/skills"
SOFFICE="$H/doc-tools/libreoffice/program/soffice.com"
LO_PROFILE="$H/doc-tools/lo-profile"
export SOFFICE LO_PROFILE
```

- **Git（优先）**：对清单里每个软件工程根检查并取记录：
  ```bash
  git -C "<软件根>" rev-parse --is-inside-work-tree
  git -C "<软件根>" log --since="7 days ago" --date=short --pretty=format:'%h|%ad|%an|%s'
  git -C "<软件根>" status --short
  git -C "<软件根>" diff --stat
  ```
  有 Git 就以 commit 为单位写「关键改动」，正文里带短 hash。**没有 Git**（`not a git repository`）就明确写「该工程未纳入 Git」，改用下面这些留痕，不能猜。
- **文件/构建留痕**：`ls -lt` 最近改动的关键文件（源文件、`.kicad_sch/.kicad_pcb`、构建产物、日志），`git` 不可用时用它说明进展。
- **EProject 留痕**：工作区 `memory/`（项目记忆）里的笔记；`EProject数据/调试` 下的串口/电压/波形记录**只有用户明确要求时才读**，且要在报告里注明来源。
- **硬件**：原理图/PCB 文件名、最近修改时间；需要器件/网络摘要时用 `kicad-sch-pcb` 技能，不要凭文件名猜电路。
- 把命令原始输出随手存到 `reports/evidence/`（可选），写报告时引用，避免记错。

## 3. 结构（照这个写）

**Word**：
1. 标题 + 项目名 + 汇报周期 + 日期
2. 项目概况（1 段：做什么、当前阶段）
3. 本期完成（按硬件/软件/其他分组，每条一个事实）
4. 关键改动（表格：日期 | 模块 | 改动 | commit）
5. 问题与风险（没有就写「无」；有就写影响+当前处理）
6. 下一步计划（3–5 条，可验证）
7. 附录：文件清单 / commit 清单（可选）

**PPT**：
1. 封面（项目 + 周期）
2. 本期摘要（3 个要点）
3. 硬件进展
4. 软件进展（含 commit 统计）
5. 关键改动/演示截图（有图才放）
6. 问题与风险
7. 下一步
8. 附录（可选）

## 4. 出稿与核对

```bash
# Word
"$PY" "$SK/docx/scripts/docx_create.py" report.json reports/<名字>.docx
"$PY" "$SK/docx/scripts/docx_read.py" reports/<名字>.docx --text

# PPT
"$PY" "$SK/powerpoint/scripts/pptx_create.py" deck.json reports/<名字>.pptx
"$PY" "$SK/powerpoint/scripts/pptx_read.py" reports/<名字>.pptx --outline
```

- 生成后**读回**：关键数字、commit hash、文件名是否都在；表格行数对不对。
- 转 PDF 核对版式（先清掉可能残留的 LibreOffice 锁，再带超时转）：
  ```bash
  rm -f "$H/doc-tools/lo-profile/.lock"
  timeout 180 "$SOFFICE" --headless --norestore -env:UserInstallation=file:///$H/doc-tools/lo-profile \
    --convert-to pdf --outdir reports/ reports/<ASCII 名>.docx
  "$PY" "$SK/pdf/scripts/pdf_read.py" reports/<ASCII 名>.pdf --text
  ```
- PPT 想要页图：`"$PY" "$SK/powerpoint/scripts/pptx_render.py" reports/<名字>.pptx --outdir reports/render`（没有 poppler 时脚本用 pypdfium2 兜底）。
- 图片/截图：只引用真实存在的本地文件；没有就留文字。

## 5. 交付

- 返回文件绝对路径 + 一句摘要（多少页、覆盖哪段时间、数据来源）。
- 明确写清：哪些软件根没有 Git、哪些数据没提供、哪些结论只是推测（尽量不推测）。
- 不要用「根据您的要求」这类套话；直接说做了什么、证据来自哪里。
