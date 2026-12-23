# Harness 集成说明

## 已接入的真实接口

插件声明的 DSH 兼容范围为 `>=0.2.2-rc.4 <0.3.0`。基础兼容性覆盖 `0.2.2-rc.5`，M7 的持久化检索验证使用 `0.3.0-rc.3`。

- `ctx.sessionQuery.searchSessions()` 通过 `cwd` 在排序和分页前限定工作区。
- `ctx.sessionQuery.listSessions()` 仅在全文检索关闭时为 Web 分页扫描枚举会话。
- 新版 Host 可用 `observeSession()` 和 `data.readEvents(seq, seq + 1)` 读取命中的事件。在同一观察对象上按需查询 `title` 投影，结束即释放。投影不可用时沿用 `readTitleSnapshots()`。
- `ctx.sessionQuery.readEvent()`：从返回的 `window.target` 提取事件序号、时间和正文；
- `extractSessionEventText()`：复用官方事件语义抽取规则，避免自行解释 SessionEvent；
- `ctx.storageDomain.open(sessionLedgerDomainSpec)`：打开版本为 1 的 `session_ledger` domain；
- `ctx.userQuestions.ask()`：通过官方 approval intent 展示候选记忆并等待用户选择；
- `ctx.provide('sessionLedger', ledger)`：按 Cordis 生命周期提供 Host-side 服务。
- `ctx.provide('sessionLedgerConfirmation', confirmation)`：提供不暴露 token 的确认到晋升桥接服务。

实现位置：

- [domain-spec.mjs](../../src/domain-spec.mjs)
- [storage-domain-adapter.mjs](../../src/storage-domain-adapter.mjs)
- [session-query-adapter.mjs](../../src/session-query-adapter.mjs)
- [plugin.mjs](../../src/plugin.mjs)

## 当前工作区边界

Web 请求使用工作区注册 ID。Host 通过 `workspaceRegistry` 查到规范路径，适配器将其作为 `SessionHeader.cwd` 过滤条件，账本继续用该路径作为 `workspaceId`。旧数据无需迁移。

检索时核对命中记录与原会话的工作区、会话 ID 和事件序号。缺少区间读取能力时使用 `readEvent()`。创建候选和确认保存仍分别用 `readEvent()` 重新取证，搜索结果不会替代这两次复核。参见 [M7](m7.md)。

## 安装形态

组合包通过 [cordis.patch.yml](../../cordis.patch.yml) 插入插件行：

```yaml
- insert:
    - id: dsh-session-ledger
      name: dsh-session-ledger
      config:
        confirmationSecret: !!js process.env.DSH_SESSION_LEDGER_SECRET
```

无需预设密钥。默认每次激活产生新的随机确认密钥，重启后需要重新预览。启用插件请使用原有 Web 配置。

```bash
dsh plugin --profile web add /absolute/path/to/dsh-session-ledger
dsh web --dump-config
```

插件要求宿主 profile 已经提供 `sessionQuery`、`storageDomain` 和 `userQuestions`；缺少任一服务时，Cordis 会让插件保持 pending，而不是以空历史启动。

M3 的确认入口是 `ctx.sessionLedgerConfirmation.request({ candidateId, kind, agent, signal })`。它会把候选文本和已脱敏来源交给 `ctx.userQuestions.ask()`，只有选中 `Save as long-term memory` 才在 Host 内使用绑定的 HMAC token 调用 `promote()`；选择 `Do not save` 会审计并转为 `dismissed`，取消或没有 answerer 则不会改变候选的 `presented` 状态。

## Host smoke 的执行边界

- `npm test` 通过官方 `dsh-storage-domain` 和 `dsh-storage-json` 验证持久化与重新打开。
- `npm run smoke:host` 使用临时 `DSH_HOME` 安装插件、启动真实 Web 服务，检查浏览器权限、API 客户端拒绝和重启。可用 `DSH_BIN` 指定可执行文件。
- [浏览器测试](../release/m6.md#开发验证)通过真实侧栏验证合成会话搜索、预览、保存、回溯、撤销和删除。
- [M8 来源遗忘](m8.md)在 v1 存储域增加 `forgotten` 表，确认后在原有 `audit` 表单独记录 `source.forgotten`。服务注册前恢复中断的清理和审计写入，保留 Harness 原消息和索引。降级前请先用当前版本完成恢复。
- [M7 基准](m7.md)使用独立的临时配置与持久化索引，分别测量 Web API 响应和浏览器首屏，并核验重启后的来源和工作区隔离。
