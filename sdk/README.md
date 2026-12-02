# backdraft-gas

[English](README.en.md)

给 Monad 上的交易建议 gas 上限，并告诉你一个合约现在多付了多少。

Monad 按 gas 上限收费，不按实际用量收费；交易失败也按上限全额收费。上限设高了多付钱，设低了白付钱。这个工具根据每个「合约 + 函数」的历史数据来定余量：用量稳定的函数少留，波动大的函数多留。

状态：早期版本，还没有发布到 npm。

## 它做什么

| 功能 | 说明 |
|---|---|
| 体检 | 给一个合约或发送者地址，报告最近的交易上限设了多少、估算需要多少、多付了多少 |
| 建议上限 | `suggestGasLimit`：发交易前调用，返回建议的上限和依据 |
| 自动填上限 | `withSuggestedGas`：套在 viem 的钱包客户端上，没写 gas 时自动填 |
| 命令行 | `suggest` / `stats` / `inspect` / `analyze` |
| MCP 服务 | 让 Agent 在发交易前查建议上限 |
| 全网统计 | 仓库里的定时任务每小时分析一次主网上调用最多的函数，发布到 `stats` 分支 |
| 链上登记合约（可选） | 读测试网上登记合约的实测记录，接口见 `contracts/IGasUsageRegistry.sol` |

除了 `measureThroughRegistry`，所有功能只读链上数据，不发交易，不需要私钥，不需要任何账号。

## 安装

需要 Node 22.18 以上。

```bash
git clone https://github.com/slucifersz/backdraft-monad.git
```

```bash
cd backdraft-monad/sdk && pnpm install && pnpm build
```

## 给一个合约做体检

```bash
node dist/cli.js inspect --contract <合约地址>
```

约两三分钟。输出每个函数的：笔数、上限中位数、是否写死、估算中位数、现在未用的比例、建议余量、改后未用的比例、这段时间多付了多少 MON。

加 `--sender <地址>` 改为看某个地址发出的交易，加 `--blocks 6000` 加大范围，加 `--json` 输出 JSON。

体检同时会把这个合约各函数的余量写成统计文件 `stats/custom/<chainId>-<地址>.json`，下面的 SDK 可以直接读。

## 在代码里用

```ts
import { createPublicClient, http } from "viem";
import { suggestGasLimit } from "backdraft-gas";
import { loadStats } from "backdraft-gas/node";

const client = createPublicClient({ transport: http("https://rpc.monad.xyz") });
const stats = await loadStats(143); // 取定时任务发布的最新统计，取不到用随包附带的

const s = await suggestGasLimit(client, { account, to, data }, { stats });
// s.gasLimit  建议上限
// s.estimate  估算值
// s.buffer    采用的余量
// s.source    依据："history" | "history-stale" | "fixed" | "transfer" | "registry"
```

用自己合约的统计：

```ts
import { readStatsFile } from "backdraft-gas/node";
const stats = readStatsFile("stats/custom/143-0x….json");
```

### 自动填上限

```ts
import { withSuggestedGas } from "backdraft-gas";

const wallet = withSuggestedGas(walletClient, client, { stats });
await wallet.writeContract({ address, abi, functionName, args }); // 没写 gas，自动填
await wallet.sendTransaction({ to, data, gas: 500_000n });        // 自己写了 gas，不动
```

## 命令行

```bash
node dist/cli.js suggest --to <合约地址> --data <调用数据> --from <发送者>
```

```bash
node dist/cli.js stats
```

`--network testnet` 查测试网；`--registry` 同时读链上登记合约；`--stats-file <路径>` 用体检生成的统计；`--offline` 不联网；`--json` 输出 JSON。

## MCP

```json
{
  "mcpServers": {
    "backdraft-gas": { "command": "node", "args": ["<仓库路径>/sdk/dist/mcp.js"] }
  }
}
```

三个工具，都是只读的：`suggest_gas_limit`、`gas_stats`、`inspect_contract`。

## 规则

`suggestGasLimit` 的规则偏保守，因为上限设低了的代价是整笔手续费：

- 估算失败（这笔调用在当前状态下会回滚）时直接报错，不给建议。
- 普通转账（目标没有代码、没有输入数据）：不加余量。
- 这个函数有新鲜的历史统计（默认 6 小时内、至少 10 笔）：用历史上需要过的最大余量，下限 1%，上限 50%。
- 统计过期了：只允许它把余量调大，不允许调小。
- 没有历史：固定 7.5%。
- 链上登记合约的记录，只有同时满足“完全相同的调用、不低于估算值、比现有建议更省”才采用。
- 按输入长度细分的余量默认关闭（`byInputLength: true` 打开）。在我们的数据里它更省，但失败率略高。

## 方法和来源

余量的算法来自 Category Labs 的文章 [Setting your Gas Limit on Monad](https://www.category.xyz/blogs/setting-your-gas-limit-on-monad)：

- `est_LB0`：在区块 N-1 结束时的状态上估算，最接近执行时的状态。
- `est_LBX`：在更早 X 个区块的状态上估算，相当于钱包发交易时看到的旧状态。
- 一笔交易需要的余量 = `max(est_LB0 / est_LBX - 1, 0)`。
- 一个函数的余量 = 6 小时窗口内出现过的最大值。

在此基础上多做了一档：按「合约 + 函数 + 输入长度」分组。

## 已知的局限

- **不是实测用量。** Monad 的回执、trace 和模拟调用里，顶层的 gas 用量都等于上限，公共 RPC 拿不到真实用量。这里用“在前一个区块的状态上重新估算”来近似。核对时发现有的交易上限比重估值低 7%–12%，链上却成功了，原因还没有查清。所以报告里的失败率、未用比例和“多付”都是近似值。
- **整体上没有胜过固定 7.5%。** 在一次主网数据里（15 分钟，调用最多的 15 个函数，去掉占比最大的机器人合约后）：固定 7.5% 的失败率 4.0%、未用 10.4%；动态余量的失败率 2.4%、未用 18.2%。动态余量的好处集中在用量稳定的函数上：未用比例不到 1%，失败率为 0。完整数据见 `data/report-mainnet.md`。
- **对套利机器人这类合约没用。** 它们需要的 gas 在相邻区块之间能差十倍，基于估算的方法失败率很高。
- **全网统计的覆盖面小。** 每次运行只看约 15 分钟、调用最多的 15 个函数；6 小时窗口是把各次运行合并出来的，不是连续的 6 小时。查不到的函数退回固定 7.5%。自己的合约请用体检命令单独生成统计。
- **用的是公共 RPC。** 扫描几千个区块要几分钟，调用量小的合约可能扫不到几笔。
- **链上登记合约只在测试网。** 而且只记录经过它的调用。

## 测试

```bash
pnpm test
```

另外两个示例会连真实网络：

```bash
node examples/live-mainnet.mjs
```

取主网最新几个区块里的真实交易，用 SDK 给建议，和发送者实际设置的上限对比。只读。

```bash
BACKDRAFT_KEY=<测试网私钥> node examples/send-testnet.mjs
```

在测试网上真发三笔交易，上限由 SDK 自动填。会花一点测试网的 MON。

## 许可证

MIT
