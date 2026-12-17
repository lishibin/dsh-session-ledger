# 检索基准

## M7 真实 Harness Web

按 [M7 环境准备与复现](../docs/design/m7.md#复现实验)安装 DSH 和打包待测插件。这组命令在一次性 Web 配置里运行，不读取日常会话。每次执行都会新建并清理独立的 `DSH_HOME`。

| 命令 | 用途 | 本地结果 |
| --- | --- | --- |
| `npm run bench:m7 -- --smoke` | 4,000 条事件，重启 1 次，检验功能和读取范围 | `bench/results/m7-smoke.json` |
| `npm run bench:m7` | 10 万条事件，重启 20 次，记录基线 | `bench/results/m7-latest.json` |
| `npm run bench:m7 -- --enforce` | 同样的全量实验，并检查 P95 门槛 | `bench/results/m7-latest.json` |
| `npm run bench:m7 -- --enforce --browser` | 额外用独立重启测量首屏 P95，检查确认保存和原会话跳转 | `bench/results/m7-latest.json` |
| `npm run bench:m7:memory -- --enforce` | 在当前源码上检查 1 万条记忆下的列表读取时间 | `bench/results/m7-memory.json` |

`--runs=N` 指定接口实验的重启次数。加上 `--browser` 后，用相同次数的额外重启测量 Chrome 首屏。浏览器验证需要另行准备 Playwright 和 Chrome，详见 [M7 实验说明](../docs/design/m7.md#复现实验)。`--enforce` 要求至少 20 次完整重启。每次运行会覆盖对应的报告，请先保留旧版本结果再做对照。使用 `LEDGER_SMOKE_PACKAGE` 指向待测包的绝对 `.tgz` 路径，可在报告中记录包的 SHA-256。省略时直接安装本地仓库。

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
