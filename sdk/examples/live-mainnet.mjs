// 示例：取主网最新几个区块里属于已统计函数的真实交易，用 SDK 给建议，和发送者实际设置的上限对比。
// 只读，不发交易。先运行 pnpm build。
import { createPublicClient, http, fallback } from "viem";
import { suggestGasLimit } from "../dist/index.js";
import { readBundledStats } from "../dist/node.js";
const client = createPublicClient({ transport: fallback([http("https://rpc.monad.xyz"), http("https://monad-mainnet.drpc.org")]) });
const stats = readBundledStats(143);
const head = await client.getBlockNumber();
const seen = new Map();
for (let i = 0n; i < 6n; i++) {
  const b = await client.getBlock({ blockNumber: head - i, includeTransactions: true });
  for (const t of b.transactions) {
    if (!t.to || t.input.length < 10) continue;
    const key = t.to.toLowerCase() + ":" + t.input.slice(0, 10);
    if (stats.groups[key] && (seen.get(key) ?? 0) < 2) { seen.set(key, (seen.get(key) ?? 0) + 1); (seen.list ??= []).push(t); }
  }
}
for (const t of seen.list ?? []) {
  const tag = `${t.to.slice(0, 10)} ${t.input.slice(0, 10)} 实际上限 ${t.gas}`;
  try {
    const s = await suggestGasLimit(client, { account: t.from, to: t.to, data: t.input, value: t.value }, { stats });
    console.log(`${tag} | 估算 ${s.estimate} | 建议 ${s.gasLimit} (+${(s.buffer * 100).toFixed(1)}%, ${s.source}) | 固定7.5% ${s.fixedGasLimit}`);
  } catch (e) {
    console.log(`${tag} | 现在估算失败（${String(e.shortMessage ?? e.message).slice(0, 50)}）`);
  }
}
