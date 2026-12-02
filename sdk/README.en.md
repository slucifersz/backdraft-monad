# backdraft-gas

[中文](README.md)

Suggests gas limits for Monad transactions, and tells you how much a contract's callers are overpaying today.

Monad charges for the gas limit, not for gas used, and a failed transaction is still charged its full limit. Set the limit too high and you overpay; too low and you pay for nothing. This tool sets the buffer per (contract, function) from history: small for functions whose gas need is stable, larger for ones that drift.

Status: early. Not published to npm yet.

## What it does

| Feature | Description |
|---|---|
| Check-up | Given a contract or sender address, report the limits recent transactions set, what they needed by re-estimation, and what was overpaid |
| Suggest a limit | `suggestGasLimit`: call before sending; returns the limit and what it is based on |
| Fill it in automatically | `withSuggestedGas`: wraps a viem wallet client and fills `gas` when you leave it out |
| CLI | `suggest` / `stats` / `inspect` / `analyze` |
| MCP server | Lets an agent look up a limit before it sends |
| Network-wide stats | A scheduled job analyzes the most-called mainnet functions hourly and publishes to the `stats` branch |
| On-chain registry (optional) | Reads measured usage from a registry contract on testnet; interface in `contracts/IGasUsageRegistry.sol` |

Everything except `measureThroughRegistry` is read-only: no transactions, no private key, no account of any kind.

## Install

Needs Node 22.18 or later.

```bash
git clone https://github.com/slucifersz/backdraft-monad.git
```

```bash
cd backdraft-monad/sdk && pnpm install && pnpm build
```

## Check up a contract

```bash
node dist/cli.js inspect --contract <address>
```

Takes two or three minutes. Per function it prints: call count, median limit, whether the limit is hard-coded, median estimate, share of gas currently unused, suggested buffer, unused share after the change, and MON overpaid in the window.

`--sender <address>` inspects an address's outgoing calls instead; `--blocks 6000` widens the range; `--json` prints JSON.

The check-up also writes the contract's per-function buffers to `stats/custom/<chainId>-<address>.json`, which the SDK can read directly.

## In code

```ts
import { createPublicClient, http } from "viem";
import { suggestGasLimit } from "backdraft-gas";
import { loadStats } from "backdraft-gas/node";

const client = createPublicClient({ transport: http("https://rpc.monad.xyz") });
const stats = await loadStats(143); // latest published stats; falls back to the bundled copy

const s = await suggestGasLimit(client, { account, to, data }, { stats });
// s.gasLimit  suggested limit
// s.estimate  eth_estimateGas result
// s.buffer    buffer applied
// s.source    "history" | "history-stale" | "fixed" | "transfer" | "registry"
```

With stats for your own contract:

```ts
import { readStatsFile } from "backdraft-gas/node";
const stats = readStatsFile("stats/custom/143-0x….json");
```

### Fill gas automatically

```ts
import { withSuggestedGas } from "backdraft-gas";

const wallet = withSuggestedGas(walletClient, client, { stats });
await wallet.writeContract({ address, abi, functionName, args }); // no gas given: filled in
await wallet.sendTransaction({ to, data, gas: 500_000n });        // gas given: left alone
```

## CLI

```bash
node dist/cli.js suggest --to <address> --data <calldata> --from <sender>
```

```bash
node dist/cli.js stats
```

`--network testnet` for testnet; `--registry` also reads the on-chain registry; `--stats-file <path>` uses stats from a check-up; `--offline` skips the network; `--json` prints JSON. CLI output is in Chinese.

## MCP

```json
{
  "mcpServers": {
    "backdraft-gas": { "command": "node", "args": ["<repo path>/sdk/dist/mcp.js"] }
  }
}
```

Three read-only tools: `suggest_gas_limit`, `gas_stats`, `inspect_contract`.

## Rules

`suggestGasLimit` is conservative, because the cost of a limit that is too low is the whole fee:

- If the estimate fails (the call would revert right now), it throws. No suggestion.
- Plain transfer (no code at the target, no calldata): no buffer.
- Fresh history for the function (6 hours by default, at least 10 transactions): the largest buffer the function has needed, floor 1%, cap 50%.
- Stale history may only raise the buffer, never lower it.
- No history: fixed 7.5%.
- An on-chain registry record is used only if it is for the exact same call, is not below the estimate, and is lower than the current suggestion.
- Buffers split by calldata length are off by default (`byInputLength: true`). In our data they waste less but fail slightly more.

## Method

The buffer algorithm is from Category Labs, [Setting your Gas Limit on Monad](https://www.category.xyz/blogs/setting-your-gas-limit-on-monad):

- `est_LB0`: estimate at the state after block N-1, closest to execution.
- `est_LBX`: estimate at a state X blocks older, standing in for what a wallet saw when it built the transaction.
- Buffer a transaction needed = `max(est_LB0 / est_LBX - 1, 0)`.
- Buffer for a function = the largest value seen in a 6-hour window.

One addition: grouping by (contract, function, calldata length).

## Known limits

- **Not measured usage.** On Monad the top-level gas used in receipts, traces and simulated calls equals the gas limit, so real usage is not available from public RPC. This tool approximates it by re-estimating at the previous block's state. We found transactions that succeeded on-chain with limits 7–12% below that re-estimate and have not found out why. Failure rates, unused shares and "overpaid" figures are therefore approximations.
- **Not better than a fixed 7.5% overall.** In one mainnet sample (15 minutes, the 15 most-called functions, excluding the largest bot contract): fixed 7.5% failed 4.0% with 10.4% unused; the dynamic buffer failed 2.4% with 18.2% unused. The gain is concentrated in stable functions: under 1% unused with no failures. Full data in `data/report-mainnet.md`.
- **No use for arbitrage-bot style contracts.** Their gas need can change tenfold between adjacent blocks; any estimate-based method fails often.
- **Network-wide stats cover little.** Each run looks at about 15 minutes and the 15 most-called functions; the 6-hour window is merged from separate runs, not six continuous hours. Functions not covered fall back to fixed 7.5%. Use the check-up for your own contract.
- **Public RPC only.** Scanning a few thousand blocks takes minutes, and a quiet contract may have few transactions in range.
- **The registry contract is on testnet only**, and only records calls routed through it.

## Tests

```bash
pnpm test
```

Two examples talk to live networks:

```bash
node examples/live-mainnet.mjs
```

Takes real transactions from the latest mainnet blocks, asks the SDK for a suggestion, and compares it with the limit the sender set. Read-only.

```bash
BACKDRAFT_KEY=<testnet private key> node examples/send-testnet.mjs
```

Sends three real transactions on testnet with limits filled in by the SDK. Costs a little testnet MON.

## License

MIT
