# Session Cockpit · 会话驾驶舱

聚焦当前工作区与当前会话的 Orca 右侧栏 & 状态栏轻量驾驶舱插件，同时支持 **Claude Code、Codex 与 Antigravity**。纯本机只读，**零外网请求**。

A calm, focused Orca sidebar & status-bar cockpit for **Claude Code, Codex, and Antigravity** — showing live context window fill, real-time `tok/s`, session/today/7d token usage, segmented `5h / 7d` quotas, compact git `+/-` file counts, synced AI & personal todos, and cross-workspace confirmation alerts. **100% local, zero network calls.**

![Session Cockpit Cover](assets/cover.png)

## 核心特性 / Features

- **当前上下文 & 实时速率（Context & Live `tok/s`）**：大号百分比＋`已用 / 上限`＋40 格分段上下文条（区分缓存命中与新增输入，带留意线与压缩提醒线），同步显示实时输出速率、均速与缓存命中率；临近压缩自动暖橘提醒并支持一键复制 `/compact`。
- **用量与 5h / 7d 账号额度（Token Usage & Quotas）**：简洁三列呈现 **本会话 / 今日 / 近 7 天** Token 总量（悬停查看输入/缓存/输出构成），配 20 格分段式 `5h / 7d` 剩余额度条与重置倒计时，支持在 Claude / Codex / AGY 间一键切换。
- **紧凑改动统计（Git `+/-` Summary）**：直接展示当前工作区改动文件数与总增删行数（`+add -del`），列出变动文件清单，点击文件名即可在 Orca 编辑器中打开；非 Git 目录自动优雅展示。
- **AI 步骤 + 个人待办（AI & Personal Todos）**：自动同步当前对话里的 AI 任务计划（Claude `TodoWrite` / `TaskCreate`、Codex `update_plan`、Antigravity `update_steps`），附带按工作区持久化的随手个人待办（回车新增、一键勾选）。
- **跨任务待确认提醒（Cross-Workspace Confirmation Alerts）**：监控所有工作区的权限审批、问答选择与计划确认；平时安静待在底部，一旦有其他任务停下来等你拍板立刻高亮置顶，点击直达对应会话。
- **动态底栏与双色主题（Dynamic Status Bar & Light/Dark Theme）**：底栏按状态自动切换（进度与速率 / 临近压缩 / 等你回复 / 跨任务待确认），界面自动适配 Orca 明暗主题（与 [Claude Paper Deep](https://github.com/Sorasukiawa/orca-claude-paper-deep) 暖炭深色天然绝配）。

![Active Sidebar Overview](assets/cockpit-active.png)
![Cross-Workspace Alerts & Compaction Warning](assets/cockpit-alerts.png)

## 安装 / Install

在 Orca 的 **Settings → Plugins** 搜索 **Session Cockpit** 安装，或在终端运行：

```bash
orca plugin install Sorasukiawa/orca-session-cockpit
```

本插件使用 `trusted-worker` 权限模式，首次安装时 Orca 会列出权限清单，确认授权即可启用。

## 数据访问与隐私 / Data Access & Privacy

- **零外网请求**：不连接任何远程 API、定价服务或遥测端点。
- **只读本机日志**：仅增量读取本机 Claude Code（`~/.claude/projects/`）、Codex（`~/.codex/sessions/` 及 Orca 托管目录）、Antigravity（`~/.gemini/antigravity*/brain/` 及 Orca 托管目录）近 7 天的会话日志用于统计上下文、速率与步骤，不上传也不修改任何对话内容。
- **只读 Git 与账号额度**：对当前聚焦工作区执行带 `--no-optional-locks` 的只读 `git status` / `git diff --numstat`，并通过 `orca account list --json` 读取本地账号额度。
- **私有存储**：仅在 Orca 分配给本插件的私有存储空间（`storage:own`）中保存你的个人随手待办。

## 设置项 / Settings

| 设置 / Setting | 默认值 / Default | 说明 / Description |
| :--- | :---: | :--- |
| `pollSeconds` | `2` | 轮询热会话日志与工作区状态的间隔（1–10 秒） |
| `warnContextPercent` | `75` | 上下文转为暖橘留意状态的百分比阈值 |
| `compactContextPercent` | `88` | 顶部与底栏高亮提醒压缩的百分比阈值 |

## 开发与测试 / Development

```bash
orca plugin types .
orca plugin validate .
orca plugin test .
```

## 许可 / License

MIT License (`LICENSE`). Bundled `Figtree` and `Newsreader` WOFF2 fonts are licensed under SIL OFL 1.1 (`THIRD_PARTY_LICENSES.md`).
