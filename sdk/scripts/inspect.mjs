#!/usr/bin/env node
// 给一个合约（或一个发送者）做 gas 体检：
// 最近一段时间里，发给它的交易上限设了多少、估算下来需要多少、多付了多少，以及每个函数建议留多少余量。
//
//   node sdk/scripts/inspect.mjs --contract 0x… [--blocks 3000] [--network mainnet]
//   node sdk/scripts/inspect.mjs --sender 0x…   （看某个地址发出的交易）
//
// 同时把这个合约各函数的余量写成统计文件（stats/custom/<chainId>-<地址>.json），SDK 可以直接读。
// 只读链上数据，不发交易，不需要私钥。无第三方依赖。

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { NETWORKS, FIXED, Pool, parseArgs, pct, quantile, scanBlocks, pickSamples, reestimate, buildGroups, buildStatsFile } from "./lib.mjs";

const args = parseArgs();
const NETWORK = args.network ?? "mainnet";
const BLOCKS = Number(args.blocks ?? 3000);
const TOP_GROUPS = Number(args.groups ?? 10);
const PER_GROUP = Number(args["per-group"] ?? 60);
const LOOKBACKS = (args.lookbacks ?? "1,10").split(",").map(Number);
const MIN_BUFFER = 0.01; // 和 SDK 的余量下限一致
const net = NETWORKS[NETWORK];
if (!net) throw new Error(`未知网络 ${NETWORK}`);
const contract = args.contract?.toLowerCase();
const sender = args.sender?.toLowerCase();
const target = contract ?? sender;
if (!target || !/^0x[0-9a-f]{40}$/.test(target)) {
  console.error("用法：node sdk/scripts/inspect.mjs --contract <合约地址>   或   --sender <发送者地址>");
  process.exit(1);
}

const pool = new Pool(args.rpc ? args.rpc.split(",") : net.rpcs);
const fmt = (n) => Math.round(n).toLocaleString("en-US");
const mon = (wei) => (wei / 1e18).toFixed(wei / 1e18 >= 10 ? 1 : 4);

const scan = await scanBlocks(pool, BLOCKS, (t) => (contract ? t.to === contract : t.from === sender));
if (!scan.txs.length) {
  console.log(`最近 ${BLOCKS} 个区块（约 ${Math.round(scan.seconds / 60)} 分钟）里没有找到${contract ? "发给这个合约" : "这个地址发出"}的合约调用。可以用 --blocks 加大范围。`);
  process.exit(0);
}
const picked = pickSamples(scan.txs, (t) => t.to + ":" + t.selector, TOP_GROUPS, PER_GROUP);
await reestimate(pool, picked.samples, LOOKBACKS);
const groups = buildGroups(picked.samples, LOOKBACKS);
const lookback = String(Math.max(...LOOKBACKS));

// 每个函数一行
const rows = [];
for (const { key, count } of picked.top) {
  const all = scan.txs.filter((t) => t.to + ":" + t.selector === key);
  const samples = picked.samples.filter((t) => t.key === key);
  const valid = samples.filter((t) => t.est[0]);
  // 是否写死：同一个上限值占了八成以上
  const freq = new Map();
  for (const t of all) freq.set(t.gas, (freq.get(t.gas) ?? 0) + 1);
  const [commonGas, commonCount] = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
  const history = groups[key]?.lookbacks[lookback];
  const buffer = history ? Math.max(history.buffer, MIN_BUFFER) : FIXED;
  let limitSum = 0;
  let unusedSum = 0;
  let overpayWei = 0;
  for (const t of valid) {
    const suggested = Math.ceil(t.est[0] * (1 + buffer));
    limitSum += t.gas;
    unusedSum += Math.max(t.gas - t.est[0], 0);
    overpayWei += Math.max(t.gas - suggested, 0) * t.price;
  }
  const scale = valid.length ? count / valid.length : 0; // 从抽样推到这个函数的全部交易
  rows.push({
    key,
    selector: key.split(":")[1],
    to: key.split(":")[0],
    calls: count,
    sampled: samples.length,
    valid: valid.length,
    limitMedian: quantile(all.map((t) => t.gas), 0.5),
    hardcoded: commonCount / all.length >= 0.8 ? commonGas : null,
    estimateMedian: quantile(valid.map((t) => t.est[0]), 0.5),
    unused: limitSum ? unusedSum / limitSum : null,
    buffer,
    bufferSource: history ? "history" : "fixed",
    unusedAfter: buffer / (1 + buffer),
    overpayWei: overpayWei * scale,
  });
}

const totalOverpay = rows.reduce((a, r) => a + r.overpayWei, 0);
const perDay = scan.seconds ? (totalOverpay * 86400) / scan.seconds : 0;
const createdAt = new Date().toISOString();

const stats = buildStatsFile({
  chainId: net.chainId,
  network: NETWORK,
  lookbacks: LOOKBACKS,
  run: { createdAt, fromBlock: scan.from, toBlock: scan.head, windowSeconds: scan.seconds, groups },
});
const HERE = dirname(fileURLToPath(import.meta.url));
const outPath = args.out ?? join(HERE, "..", "stats", "custom", `${net.chainId}-${target}.json`);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(stats, null, 2) + "\n");

if (args.json === "true") {
  console.log(JSON.stringify({ network: NETWORK, target, mode: contract ? "contract" : "sender", fromBlock: scan.from, toBlock: scan.head, seconds: scan.seconds, calls: scan.txs.length, overpayWei: totalOverpay, overpayPerDayWei: perDay, functions: rows }, null, 2));
  process.exit(0);
}

const lines = [];
lines.push(`# Gas 体检 · ${target}`);
lines.push("");
lines.push(`- 网络：Monad ${NETWORK}，区块 ${scan.from} – ${scan.head}（约 ${Math.round(scan.seconds / 60)} 分钟）`);
lines.push(`- ${contract ? "发给这个合约的调用" : "这个地址发出的合约调用"}：${fmt(scan.txs.length)} 笔，${picked.totalGroups} 个函数${picked.totalGroups > picked.top.length ? `，下表是调用最多的 ${picked.top.length} 个` : ""}`);
lines.push(`- 这段时间按上限多付的手续费：约 ${mon(totalOverpay)} MON；按这个速度一天约 ${mon(perDay)} MON（由抽样推算，是估算值）`);
lines.push("");
lines.push(`| ${sender ? "合约 | " : ""}函数 | 笔数 | 上限中位数 | 是否写死 | 估算中位数 | 现在未用 | 建议余量 | 改后未用 | 这段时间多付 |`);
lines.push(`|${sender ? "---|" : ""}---|---|---|---|---|---|---|---|---|`);
for (const r of rows) {
  lines.push(
    `| ${sender ? r.to.slice(0, 10) + "… | " : ""}${r.selector} | ${fmt(r.calls)} | ${fmt(r.limitMedian)} | ${r.hardcoded ? "是（" + fmt(r.hardcoded) + "）" : "否"} | ${r.valid ? fmt(r.estimateMedian) : "估算失败"} | ${r.unused == null ? "—" : pct(r.unused)} | ${pct(r.buffer)}${r.bufferSource === "fixed" ? "（历史不足，用固定值）" : ""} | ${r.valid ? pct(r.unusedAfter) : "—"} | ${r.valid ? mon(r.overpayWei) + " MON" : "—"} |`,
  );
}
lines.push("");
lines.push("说明：");
lines.push("- “估算”是在每笔交易的前一个区块状态上重新做的 eth_estimateGas，不是链上实测用量。Monad 的公共 RPC 拿不到实测用量。");
lines.push("- “建议余量”是这个函数在这段时间里需要过的最大余量（估算到执行隔 " + lookback + " 个区块），下限 1%。");
lines.push("- “多付”= （实际上限 − 估算值 ×（1 + 建议余量））× 这笔交易的 gas 价格，从抽样推到全部交易。");
const failed = rows.reduce((a, r) => a + (r.sampled - r.valid), 0);
if (failed) lines.push(`- 有 ${failed} 笔抽样交易估算失败（交易本身回滚，或只在很新的状态下才有效），没有计入。`);
lines.push("");
lines.push(`统计文件已写到 ${relative(process.cwd(), outPath)}，SDK 可以直接读。`);
console.log(lines.join("\n"));
process.exit(0);
