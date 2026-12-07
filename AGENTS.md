# orca-session-cockpit

Orca 右侧栏与底栏轻量驾驶舱插件（`execution: "trusted-worker"`），聚焦当前会话上下文进度、实时 `tok/s`、Token 用量、5h/7d 额度、只读 Git 改动统计、待办清单与跨工作区待确认提醒。

- 纯本机离线运行，禁止引入任何外部网络请求、遥测或对用户项目文件的写入操作。
- 涉及三家日志解析（`src/transcripts.ts`）、额度（`src/quotas.ts`）或界面（`src/panel/`）改动时，同步补齐 `src/plugin.test.ts` 测试并通过 `orca plugin validate . && orca plugin test .`。
- `.orca/` 下的类型文件由 `orca plugin types .` 生成，不纳入 Git 跟踪。

合入前检查：`orca plugin validate . && orca plugin test .`
