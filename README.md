# dsh-session-ledger

在 DeepSeek Harness 中找回历史对话。你可以核对出处、编辑内容，再决定是否保存为当前工作区的长期记忆。插件不会自动把记忆加入模型上下文。

## 安装或升级

在已安装 DSH CLI 的环境中，将插件添加到 Web 配置。如果该配置已在运行，升级后重新启动它。

```bash
dsh plugin --profile web add dsh-session-ledger@latest
dsh web
```

打开侧栏的 **记忆账本**（Session Ledger），选择工作区后搜索你记得的一段话。入口也可能收在 **更多** 中。升级时请继续使用原来的 Web 配置和工作区，保留已保存的记忆与来源。

如果需要跨重启复用全文索引，可按[持久化搜索说明](docs/design/m7.md#启用持久化搜索)启用 Harness 自带的 SQLite 搜索。首次建立索引需要额外时间和磁盘空间。插件不会自动更改你的 Web 配置。

如果预览版 DSH 的侧栏能看到入口，打开时却返回 HTTP 500，请参阅 [0.2.1 兼容性说明](docs/release/0.2.1.md)。使用 npm 上的 `0.2.0` 时，建议搭配 DSH `0.2.2-rc.5`。

## 用示例会话试用

在仓库根目录运行以下命令。演示使用独立的临时配置，结束后清理演示数据。

```bash
npm ci
npm run demo:web
```

1. 打开终端显示的本地链接，点击侧栏的 **记忆账本**，在右上角选择 **Atlas**。如果侧栏没有直接显示入口，可以展开 **更多**。
2. 在 **搜索会话** 输入 `deployments`。点 **打开原会话** 可以查看上下文。没有全文索引时，每次按从新到旧的顺序查找最多 12 个会话。
3. 选 **整理为记忆**，编辑文字和类型。点 **预览** 后核对工作区、来源和正文，再点 **确认保存**。
4. 在 **长期记忆** 查看来源、筛选、撤销或删除。删除会清空该条记忆的正文和来源，原会话、候选记录和审计记录仍会保留。

![在 Harness 里搜索历史对话并打开原会话](docs/images/m6-search.png)

参见 [M6 试用说明与浏览器测试](docs/release/m6.md) 和 [设计文档](docs/design/session-ledger.md)。

## 从源码安装与配置

开发时也可以直接安装 GitHub 默认分支。

```bash
dsh plugin --profile web add github:lishibin/dsh-session-ledger
dsh web
```

无需预先配置密钥。未设置 `DSH_SESSION_LEDGER_SECRET` 时，每次插件激活会生成独立的 256 位随机确认密钥。Host 集成可以通过该环境变量配置稳定的随机密钥，请勿将密钥提交到仓库。Web 预览在重启后始终需要重新确认，已保存的长期记忆保持不变。

`npm run smoke:host` 使用临时 `DSH_HOME` 和真实 Web profile，验证无密钥配置时账本服务注册、HTTP 200 和重启。需要 PATH 中存在 DSH CLI，不会改动日常 profile。

第一版复用 Harness 的 `ctx.sessionQuery` 与 `ctx.storageDomain`，不重复实现会话全文索引。

M1 账本核心、真实 Harness 适配器、Domain 重启恢复测试和 Host smoke 已完成。运行 `npm test` 验证核心与真实 Domain 恢复行为。

M3 已接入 Harness 的 `ctx.userQuestions` approval intent：`ctx.sessionLedgerConfirmation.request()` 展示候选和来源，只有用户选择保存才晋升长期记忆，拒绝则转为 `dismissed`。

M5 已补齐来源二次验证、确认凭证防重放和记忆生命周期状态机：晋升前复核事件身份、内容哈希、时间和来源版本；重复签发会使旧确认失效；并发晋升按候选串行化且保持幂等。详见 [`docs/release/m5.md`](docs/release/m5.md)。

**M7 是插件 v0.3.0 的核心目标。** 我们计划在 10 万条合成事件、1,000 个会话和 10 个工作区上复用已有索引，让重启后第一次点击搜索到看见原话和来源的 P95 低于 1 秒。Host 启动时间、首次建库和增量更新单独测量。详见 [M7 方案与验证记录](docs/design/m7.md)。

试用开发版前请阅读 [v0.3.0 升级、回退和验收清单](docs/release/0.3.0-preflight.md)。当前开发包尚不支持 DSH `0.4.0-alpha.2`。

**[M8 开发中，尚未发布](docs/design/m8.md)。** 如果原会话已删除，或预览后取消了保存，可在「候选来源」核对账本保留的消息摘录。点「忘记来源」可预览将清除的候选和记忆记录。确认后，账本清除关联记录、屏蔽这条消息，并单独记录一次[遗忘审计](docs/design/m8.md#遗忘审计)。新记录不含消息正文、工作区路径或会话 ID。搜索结果和长期记忆的来源也提供同一操作。Harness 原会话和索引不受影响。

恢复备份时，账本会用保留下来的遗忘标记重新清理旧记录。整份账本一起回滚时，只有另存的[遗忘清单](docs/design/m8.md#恢复备份前核对遗忘清单)才能帮助识别缺失的标记。清单需要提前导出。

`src/plugin.mjs` 打开 `session_ledger` domain，提供 `ctx.sessionLedger` 与 `ctx.sessionLedgerConfirmation`。Web 端只提交工作区 ID，Host 通过 `workspaceRegistry` 解析规范路径。账本沿用 `SessionHeader.cwd` 作为存储范围，旧数据无需迁移。Web 的预览和确认编号只在当前 Host 进程内有效。

参见 [0.2.0 发布说明](docs/release/0.2.0.md)、[0.1.0 发布说明](docs/release/0.1.0.md) 和 [M4 参考基准](docs/release/m4-benchmark.md)。
