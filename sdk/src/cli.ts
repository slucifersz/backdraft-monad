#!/usr/bin/env node
// 命令行：
//   backdraft-gas suggest --to 0x… --data 0x… --from 0x… [--network mainnet|testnet]
//   backdraft-gas stats [--network mainnet|testnet]
//   backdraft-gas inspect --contract 0x… | --sender 0x…   给一个合约或发送者做体检
//   backdraft-gas analyze                                  重新生成全网统计
// 只读链上数据，不发交易，不需要私钥。

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createPublicClient, defineChain, fallback, http, type Address, type Hex } from "viem";
import { loadStatsWithSource, readStatsFile } from "./node.ts";
import { statsAgeSeconds } from "./stats.ts";
import { suggestGasLimit } from "./suggest.ts";

const NETWORKS = {
  mainnet: { id: 143, name: "Monad", rpcs: ["https://rpc.monad.xyz", "https://rpc1.monad.xyz", "https://monad-mainnet.drpc.org"] },
  testnet: { id: 10143, name: "Monad Testnet", rpcs: ["https://testnet-rpc.monad.xyz", "https://monad-testnet.drpc.org"] },
} as const;

function parseArgs(argv: string[]) {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) flags[a.slice(2)] = argv[++i]!;
      else flags[a.slice(2)] = "true";
    } else rest.push(a);
  }
  return { command: rest[0], flags };
}

const fmt = (n: bigint | number) => Number(n).toLocaleString("en-US");
const pct = (v: number) => (v * 100).toFixed(1) + "%";
const age = (s: number) => (s < 3600 ? `${Math.round(s / 60)} 分钟` : s < 172800 ? `${(s / 3600).toFixed(1)} 小时` : `${Math.round(s / 86400)} 天`);

const USAGE = `用法：
  backdraft-gas suggest --to <合约地址> --data <调用数据> [--from <发送者>] [--value <wei>]
                        [--network mainnet|testnet] [--rpc <地址>] [--json]
                        [--stats-file <路径>] [--stats-url <地址>] [--offline]
                        [--registry] [--by-length] [--lookback <区块数>]
  backdraft-gas stats   [--network mainnet|testnet] [--stats-file <路径>] [--stats-url <地址>] [--offline]
  backdraft-gas inspect --contract <合约地址> | --sender <发送者地址> [--blocks 3000] [--network …] [--json]
  backdraft-gas analyze [--blocks 3000] [--groups 15] [--per-group 120] [--network …]

统计文件默认取仓库定时任务发布的最新一份，取不到用随包附带的；--offline 不联网。`;

const SOURCE_TEXT = {
  transfer: "普通转账，不加余量",
  history: "这个函数的历史统计",
  "history-stale": "历史统计（已过期，但它要求的余量比固定余量大，按大的来）",
  fixed: "固定余量（没有可用的历史统计）",
  registry: "链上登记合约里这笔调用的实测记录",
} as const;

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const netName = (flags.network ?? "mainnet") as keyof typeof NETWORKS;
  const net = NETWORKS[netName];
  if (!command || flags.help || !net) {
    console.log(USAGE);
    process.exit(command && net ? 0 : 1);
  }
  // inspect 和 analyze 是独立的脚本（要扫描几千个区块，跑几分钟），这里原样转交参数
  if (command === "inspect" || command === "analyze") {
    const script = fileURLToPath(new URL(`../scripts/${command}.mjs`, import.meta.url));
    const r = spawnSync(process.execPath, [script, ...process.argv.slice(3)], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }

  const loaded = flags["stats-file"]
    ? { stats: readStatsFile(flags["stats-file"]), source: "file" as const }
    : await loadStatsWithSource(net.id, flags.offline === "true" ? false : flags["stats-url"]);
  const stats = loaded.stats;
  const statsFrom = { remote: "线上最新", bundled: flags.offline === "true" ? "随包附带" : "随包附带（线上的没取到）", file: "指定的文件", none: "无" }[loaded.source];

  if (command === "stats") {
    if (!stats) return void console.log(`没有 ${net.name} 的统计文件。先运行 scripts/analyze.mjs 生成。`);
    const lookback = String(Math.max(...stats.lookbackBlocks));
    console.log(`${net.name} · 区块 ${stats.fromBlock}–${stats.toBlock}，${stats.runs?.length ?? 1} 次运行合并，覆盖约 ${Math.round(stats.windowSeconds / 60)} 分钟，最近一次 ${age(statsAgeSeconds(stats))}前`);
    console.log(`统计来源：${statsFrom}。余量按“估算比执行早 ${lookback} 个区块”计算\n`);
    console.log("合约".padEnd(44) + "函数".padEnd(12) + "笔数".padStart(8) + "  估算中位数".padStart(12) + "  建议余量");
    for (const [key, g] of Object.entries(stats.groups).sort((a, b) => b[1].calls - a[1].calls)) {
      const [to, selector] = key.split(":");
      const entry = g.lookbacks[lookback];
      console.log(`${to!.padEnd(44)}${selector!.padEnd(12)}${fmt(g.calls).padStart(8)}  ${fmt(g.estimateMedian).padStart(12)}  ${entry ? pct(entry.buffer) : "历史不足"}`);
    }
    return;
  }

  if (command === "suggest") {
    if (!flags.to) throw new Error("缺少 --to");
    const chain = defineChain({
      id: net.id,
      name: net.name,
      nativeCurrency: { name: "MON", symbol: "MON", decimals: 18 },
      rpcUrls: { default: { http: flags.rpc ? [flags.rpc] : [...net.rpcs] } },
    });
    const client = createPublicClient({ chain, transport: fallback(chain.rpcUrls.default.http.map((u) => http(u, { timeout: 10_000 }))) });
    const s = await suggestGasLimit(
      client,
      { account: flags.from as Address | undefined, to: flags.to as Address, data: flags.data as Hex | undefined, value: flags.value ? BigInt(flags.value) : undefined },
      {
        stats,
        registry: flags.registry === "true",
        byInputLength: flags["by-length"] === "true",
        lookbackBlocks: flags.lookback ? Number(flags.lookback) : undefined,
      },
    );
    if (flags.json === "true") {
      return void console.log(JSON.stringify(s, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
    }
    console.log(`估算值        ${fmt(s.estimate)}`);
    console.log(`建议上限      ${fmt(s.gasLimit)}（估算值 + ${pct(s.buffer)}）`);
    console.log(`依据          ${SOURCE_TEXT[s.source]}`);
    if (s.history) {
      console.log(`历史统计      需要过的最大余量 ${pct(s.history.buffer)}，${s.history.samples} 笔，${age(s.history.ageSeconds)}前${s.history.stale ? "（已过期）" : ""}`);
    }
    if (s.registry) {
      console.log(`链上登记      建议 ${fmt(s.registry.gasLimit)}，实测最大 ${fmt(s.registry.maxUsed)}，${s.registry.samples} 次，${s.registry.exact ? "完全相同的调用" : "同一函数的其他输入"}`);
    }
    console.log(`对比：固定 7.5% 的上限是 ${fmt(s.fixedGasLimit)}`);
    if (stats) console.log(`统计来源：${statsFrom}`);
    return;
  }

  console.log(USAGE);
  process.exit(1);
}

main().catch((e) => {
  console.error("出错：" + (e?.shortMessage ?? e?.message ?? e));
  process.exit(1);
});
