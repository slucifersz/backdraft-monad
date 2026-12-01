# backdraft-gas

给 Monad 上的交易建议 gas 上限。

Monad 按 gas 上限收费，不按实际用量收费；交易失败也按上限全额收费。上限设高了多付钱，设低了白付钱。这个工具根据每个「合约 + 函数」的历史数据，给出比“固定加 7.5%”更贴合的上限：用量稳定的函数少留，波动大的函数多留。

状态：早期版本。还没有发布到 npm。

## 它做什么

1. **分析脚本**（`scripts/analyze.mjs`）：扫描最近的区块，按「合约 + 函数」分组，在历史区块上重新估算每笔交易，算出每组历史上需要过的最大余量，写成统计文件 `stats/<chainId>.json`。
2. **SDK**：发交易前调用 `suggestGasLimit`，它先做一次 `eth_estimateGas`，再按统计文件里这个函数的余量算出上限。
3. **钱包扩展**：套在 viem 的钱包客户端上，发交易时自动填上限。
4. **命令行**：查一笔调用的建议上限，或者看统计文件。
5. **链上登记合约（可选）**：读测试网上登记合约的实测记录。合约接口见 `contracts/IGasUsageRegistry.sol`。

所有功能只读链上数据。只有 `measureThroughRegistry` 会发交易，需要你自己的钱包。

## 用法

需要 Node 22.18 以上。

```bash
cd sdk
pnpm install
pnpm build
```

### 在代码里

```ts
import { createPublicClient, http } from "viem";
import { suggestGasLimit, statsUrl } from "backdraft-gas";
import { loadStats } from "backdraft-gas/node";

const client = createPublicClient({ transport: http("https://rpc.monad.xyz") });
const stats = await loadStats(143, statsUrl(143)); // 先取定时任务发布的最新统计，取不到用随包附带的

const s = await suggestGasLimit(client, { account, to, data }, { stats });
// s.gasLimit  建议上限
// s.estimate  估算值
// s.buffer    采用的余量
// s.source    依据："history" | "history-stale" | "fixed" | "transfer" | "registry"
```

### 自动填上限

```ts
import { withSuggestedGas } from "backdraft-gas";

const wallet = withSuggestedGas(walletClient, client, { stats });
await wallet.writeContract({ address, abi, functionName, args }); // 没写 gas，自动填
await wallet.sendTransaction({ to, data, gas: 500_000n });        // 自己写了 gas，不动
```

### 命令行

```bash
node dist/cli.js stats
```

```bash
node dist/cli.js suggest --to <合约地址> --data <调用数据> --from <发送者>
```

加 `--network testnet` 查测试网，加 `--registry` 同时读链上登记合约，加 `--json` 输出 JSON。

### 更新统计文件

```bash
node scripts/analyze.mjs --blocks 3000 --groups 15 --per-group 120
```

约 7 分钟，用的是公共 RPC，不需要账号。结果写到 `stats/143.json`，对比报告写到 `data/report-mainnet.md`。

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
- 一个函数的余量 = 窗口内出现过的最大值。

在此基础上多做了一档：按「合约 + 函数 + 输入长度」分组。

## 已知的局限

- **不是实测用量。** Monad 的回执、trace 和模拟调用里，顶层的 gas 用量都等于上限，公共 RPC 拿不到真实用量。这里用“在前一个区块的状态上重新估算”来近似。核对时发现有的交易上限比重估值低 7%–12%，链上却成功了，原因还没有查清。所以报告里的失败率和未用比例是近似值。
- **统计的覆盖面小。** 仓库里的定时任务每 3 小时用公共 RPC 重新生成一次统计，发布在 `stats` 分支，`loadStats(143, statsUrl(143))` 读到的就是它。每次只覆盖主网约 15 分钟、调用最多的 15 个函数；查不到的函数退回固定 7.5%。取不到远端文件时会用随包附带的那份，它超过 6 小时就算过期，同样退回固定 7.5%。
- **对套利机器人这类合约没用。** 它们需要的 gas 在相邻区块之间能差十倍，基于估算的方法失败率很高。
- **整体上没有胜过固定 7.5%。** 在我们的一次主网数据里（去掉占比最大的机器人合约后）：固定 7.5% 的失败率 4.0%、未用 10.4%；动态余量的失败率 2.4%、未用 18.2%。动态余量的好处集中在用量稳定的函数上：未用比例不到 1%，失败率为 0。完整数据见 `data/report-mainnet.md`。
- **链上登记合约只在测试网。** 而且只记录经过它的调用。

## 测试

```bash
pnpm test
```

```bash
node examples/live-mainnet.mjs
```

第二条取主网最新几个区块里的真实交易，用 SDK 给建议，和发送者实际设置的上限对比。只读，不发交易。

## 许可证

MIT
