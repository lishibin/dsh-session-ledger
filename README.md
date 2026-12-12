# dsh-session-ledger

在 DeepSeek Harness 中找回历史对话。你可以核对出处、编辑内容，再决定是否保存为当前工作区的长期记忆。插件不会自动把记忆加入模型上下文。

## 试用 M6 记忆账本

Web 面板目前在本地开发分支中。已发布的 npm `0.1.0` 提供 Host 服务，尚未包含这个入口。

已安装 DSH CLI 时，在本分支的仓库根目录运行以下命令。演示使用独立的临时配置，结束后清理演示数据。

```bash
npm run demo:web
```

1. 打开终端显示的本地链接，点击侧栏的 **记忆账本**，在右上角选择 **Atlas**。如果侧栏没有直接显示入口，可以展开 **更多**。
2. 在 **搜索会话** 输入 `deployments`。点 **打开原会话** 可以查看上下文。没有全文索引时，每次按从新到旧的顺序查找最多 12 个会话。
3. 选 **整理为记忆**，编辑文字和类型。点 **预览** 后核对工作区、来源和正文，再点 **确认保存**。
4. 在 **长期记忆** 查看来源、筛选、撤销或删除。删除会清空该条记忆的正文和来源，原会话、候选记录和审计记录仍会保留。

![在 Harness 里搜索历史对话并打开原会话](docs/images/m6-search.png)

参见 [M6 试用说明与浏览器测试](docs/release/m6.md) 和 [设计文档](docs/design/session-ledger.md)。

## 从默认分支安装

```bash
dsh plugin --profile web add github:lishibin/dsh-session-ledger
dsh web
```

无需预先配置密钥。未设置 `DSH_SESSION_LEDGER_SECRET` 时，每次插件激活会生成独立的 256 位随机确认密钥；重启后待确认令牌失效，需要重新展示并确认候选，已保存的长期记忆保持不变。需要确认令牌跨重启有效时，可通过该环境变量配置自己的稳定随机密钥；不要将密钥提交到仓库。

`npm run smoke:host` 使用临时 `DSH_HOME` 和真实 Web profile，验证无密钥配置时账本服务注册、HTTP 200 和重启。需要 PATH 中存在 DSH CLI，不会改动日常 profile。

第一版复用 Harness 的 `ctx.sessionQuery` 与 `ctx.storageDomain`，不重复实现会话全文索引。

M1 账本核心、真实 Harness 适配器、Domain 重启恢复测试和 Host smoke 已完成。运行 `npm test` 验证核心与真实 Domain 恢复行为。

M3 已接入 Harness 的 `ctx.userQuestions` approval intent：`ctx.sessionLedgerConfirmation.request()` 展示候选和来源，只有用户选择保存才晋升长期记忆，拒绝则转为 `dismissed`。

M5 已补齐来源二次验证、确认凭证防重放和记忆生命周期状态机：晋升前复核事件身份、内容哈希、时间和来源版本；重复签发会使旧确认失效；并发晋升按候选串行化且保持幂等。详见 [`docs/release/m5.md`](docs/release/m5.md)。

`src/plugin.mjs` 打开 `session_ledger` domain，提供 `ctx.sessionLedger` 与 `ctx.sessionLedgerConfirmation`。Web 端只提交工作区 ID，Host 通过 `workspaceRegistry` 解析规范路径。账本沿用 `SessionHeader.cwd` 作为存储范围，旧数据无需迁移。Web 的预览和确认编号只在当前 Host 进程内有效。

发布说明见 [`docs/release/0.1.0.md`](docs/release/0.1.0.md)，基准结果见 [`docs/release/m4-benchmark.md`](docs/release/m4-benchmark.md)，社区 Discussion 草稿见 [`docs/community/discussion-draft.md`](docs/community/discussion-draft.md)。
