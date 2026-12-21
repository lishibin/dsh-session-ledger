# 检索基准

## M7 真实 Harness Web

按 [M7 环境准备与复现](../docs/design/m7.md#复现实验)安装 DSH 和打包待测插件。这组命令在一次性 Web 配置里运行，不读取日常会话。每次执行都会新建并清理独立的 `DSH_HOME`。

| 命令 | 用途 | 本地结果 |
| --- | --- | --- |
| `npm run bench:m7 -- --smoke` | 4,000 条事件，重启 1 次，检验功能和读取范围 | `bench/results/m7-smoke.json` |
| `npm run bench:m7` | 10 万条事件，重启 20 次，记录基线 | `bench/results/m7-latest.json` |
| `npm run bench:m7 -- --enforce` | 同样的全量实验，并检查 P95 门槛 | `bench/results/m7-latest.json` |
| `npm run bench:m7 -- --enforce --browser` | 额外用独立重启测量首屏 P95，检查确认保存和原会话跳转 | `bench/results/m7-latest.json` |
| `npm run bench:m7:burst -- --smoke` | 在 Chrome 中快速连续提交两组查询，核对最终结果 | `bench/results/m7-burst-smoke.json` |
| `npm run bench:m7:burst` | 10 万事件下连续搜索 20 组，记录末次搜索延迟、取消和实际读取量 | `bench/results/m7-burst.json` |
| `npm run bench:m7 -- --persistence=jsonl-12 --enforce --browser` | 对照 JSONL 列表读取并发上限 12，沿用同样的测试数据和门槛 | `bench/results/m7-latest-jsonl-12.json` |
| `npm run bench:m7 -- --persistence=sqlite --enforce --browser` | 使用新的临时 SQLite 会话存储，沿用同样的测试数据和门槛 | `bench/results/m7-latest-sqlite.json` |
| `npm run bench:m7:memory -- --enforce` | 在当前源码上检查 1 万条记忆下的列表读取时间 | `bench/results/m7-memory.json` |

浏览器基准在插件页面中选定工作区并直接设置合成搜索词，避免宿主弹窗在自动输入时抢走焦点。真实点击搜索按钮时开始计时，提交时再次校验工作区和搜索词。表单未提交或内容改变会中止实验，不补填、不重试。`npm run smoke:web` 另外用 Playwright 的 `fill()` 测试输入。

`--runs=N` 指定接口实验的重启次数。加上 `--browser` 后，用相同次数的额外重启测量 Chrome 首屏。浏览器验证需要另行准备 Playwright 和 Chrome，详见 [M7 实验说明](../docs/design/m7.md#复现实验)。`--enforce` 要求至少 20 次完整重启。每次运行会覆盖对应的报告，请先保留旧版本结果再做对照。使用 `LEDGER_SMOKE_PACKAGE` 指向待测包的绝对 `.tgz` 路径，可在报告中记录包的 SHA-256。省略时直接安装本地仓库。

### 对照会话存储

三组都启用同一份 SQLite 全文索引，分别在自己的临时目录建库。报告中的 `persistence` 记录所选模式，`patchSha256` 标识存储和全文索引配置。

- 默认沿用 Host 选择的会话存储。DSH `0.3.0-rc.4` 的 Web 默认使用 JSONL，枚举文件时的并发上限为 3。
- `--persistence=jsonl-12` 加载[临时测试配置](host/persistence-jsonl-12.yml)，把列表读取并发上限设为 12，仍使用默认的 JSONL 目录。该组出现过额外会话读取，仅作实验对照。小规模报告为 `m7-smoke-jsonl-12.json`。
- `--persistence=sqlite` 在实验中切换到官方 SQLite 会话存储。可先执行 `npm run bench:m7 -- --persistence=sqlite --smoke --browser`，小规模报告为 `m7-smoke-sqlite.json`。

**仅在临时配置中做存储对照。** 不要把测试用 SQLite 存储补丁套到日常配置上。旧 JSONL 会话可能在打开时导入 SQLite，之后的新增消息只写入新存储。停用补丁不会把这些消息同步回旧文件。

### 区分浏览器启动和历史索引读取

浏览器可能在首次查询期间创建或激活一个额外会话。在每次 `searchEvidence` 中，观测插件按 `providerCall` 区分不同的 `searchSessions` 调用。`indexLists` 记录持久化会话列表，`liveLists` 记录活跃会话列表。`providerMs` 合计本次搜索内各次调用耗时。两种列表的 `extra` 表示不属于本次合成会话集合的数量。`added` 和 `removed` 仅比较同一次调用中的相邻列表，不写入会话 ID 和原文。宿主读取列表报错时，`failedLists` 单独记录调用序号、耗时和是否收到 `SESSION_STORAGE_MISSING`。失败的调用不算空列表，也不会自动重试。

`fixtureReads` 和 `extraReads` 分别统计索引阶段读取的合成会话和其他会话事件数，两者之和为 `indexEventsRead`。`extraSessionsRead` 统计被读取的其他会话数。`extraMessagesRead` 仅统计这些事件中的用户和助手消息。读取额外会话后，`liveLists[].extraReadNowLive` 统计同一次调用中读取过且此时还在活跃列表里的额外会话数。确认来源所需的事件仍单列为 `sourceEventsRead`。所有索引回读继续计入验收，额外会话也不能豁免。

`summary.firstIndexLists` 和 `summary.browserIndexLists` 分别汇总接口与浏览器组。`totalMs` 先在每次检索内累加列表耗时，再计算分位数。`counts` 按枚举次数统计查询数。`liveAddedWithStableStorage` 只统计调用查询服务一次、至少取得两份持久化列表、列表成员与版本未变且有新活跃会话的查询。

`firstOutsideProviderMs` 和 `browserOutsideProviderMs` 分别统计接口、浏览器重启组在 `searchEvidence` 中扣除查询服务后的耗时。每次观测先做减法，再计算分位数。这部分包含遗忘检查、核对原文和截取片段，不含 Web 补查标题、网络或页面绘制。`load1m` 记录 Host 就绪时系统最近一分钟的平均负载，用于解释机器忙闲变化，所有样本仍参与计算。浏览器等待首屏超时时记录表单提交次数、已完成请求的状态码和界面状态，不记录输入内容，不自动重试。浏览器组未跑完时，磁盘上的接口报告仍可查看，不能用来判定首屏通过。

### 2026 年 12 月 20 日最终包复测

在 [M7 设计文档](../docs/design/m7.md#2026-年-12-月-20-日复测) 的同一台机器上，以 `2017044` 加本轮插件改动打包。归档 SHA-256 前缀为 `eee89bd820c3`。两版官方 Host 均使用默认 JSONL 和同一个全文检索配置，分别测量 20 次接口重启和 20 次独立浏览器重启。时间单位为毫秒。

| DSH | 接口 P95 | 点击到首屏 P95 | 首屏最慢 | 启动到首屏 P95 | 首屏查询中列举 4 次的次数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `0.3.0-rc.3` | 348.6 | 677.6 | 698.5 | 7,388.7 | 7 / 20 |
| `0.3.0-rc.4` | 328.3 | 637.7 | 639.8 | 7,363.1 | 8 / 20 |

两组通过严格检查，未变历史的索引读取量均为零。较高负载下另一次 rc.4 首屏 P95 达到 1,509.8 毫秒，其中 Host 查询 P95 为 1,190.2 毫秒。应保留高负载复测，不能用上表断言发布目标已稳定达成。

排查重复列举时还发现一个首查漏搜条件。如果实时会话在第一次列举期间接管日志，查询服务可能跳过该日志。若实时会话在最终核对前又退出，原版 rc.4 在新建日志和已索引日志追加两种受控场景中均漏掉了第一次命中，下一次才找到。单独修改宿主以追踪接管日志的会话后，两种场景都能首查命中。上表只含官方宿主数据。插件没有增加自动重试。

## M4 参考索引

以下命令在独立的参考索引上运行，便于验证数据生成与计时逻辑。

### 快速运行

```bash
npm run bench:generate
npm run bench
npm run check
```

M4 的可复现实验使用临时索引，避免复用旧的增量状态：

```bash
npm run bench:m4
```

结果写入被忽略的 `bench/results/m4-latest.json`，包含首次构建、重启加载、追加 1,000 条事件和追加前后的查询样本。

默认生成 100,000 条事件、1,000 个会话和 10 个工作区。首次 `npm run bench` 会构建一个可重启复用的参考 token 索引；再次运行会直接加载索引并执行查询。输出中的 `eventsScanned=0` 只表示参考索引的重启路径满足基线，不代表官方 provider 已经满足该指标。

### 输出

基准结果写入 `bench/results/latest.json`，包含：

- 数据集规模与 fixture 哈希；
- 初次构建、重启加载、查询和增量追加的耗时；
- 查询 p50/p95/p99；
- 扫描事件数与索引新增文档数；
- Node 和平台信息。

M4 采用扁平事件。M7 使用包含完整轮次、步骤和工具调用关系的 Harness 事件，两个基准的计时不能直接比较。
