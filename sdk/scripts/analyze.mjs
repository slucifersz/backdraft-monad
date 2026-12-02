#!/usr/bin/env node
// 链下 gas 用量分析：扫描最近的区块，按「合约 + 函数」分组，在历史区块上重新估算，
// 计算每组的动态余量，并和「估算 + 7.5%」以及发送者实际设置的上限做对比。
//
// 方法取自 Category Labs《Setting your Gas Limit on Monad》：
//   est_LB0  = 在区块 N-1 结束时的状态上估算（最接近执行时的状态）
//   est_LBX  = 在更早 X 个区块的状态上估算（钱包发交易时看到的旧状态）
//   需要的余量 = max(est_LB0 / est_LBX - 1, 0)
//   动态余量   = 同一组在窗口内出现过的最大“需要的余量”（至少 10 笔历史，否则用 5%），限制在 0%–50%
// 在此基础上多做一档分组：合约 + 函数 + 输入长度。
//
// 只读链上数据，不发交易，不需要私钥。无第三方依赖，Node 18+ 直接运行：
//   node sdk/scripts/analyze.mjs --blocks 3000 --groups 15 --per-group 120
//
// --merge <路径或地址>  读上一份统计文件，把 6 小时内的各次运行合并成一个窗口
// --reuse               不重新扫描，用上次保存的抽样数据重算
// --exclude 0x…,0x…     临时去掉某些合约再看一遍总表（只打印，不写文件）

import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NETWORKS, MIN_HISTORY, FALLBACK, FIXED, Pool, parseArgs, pct, clip, quantile,
  scanBlocks, pickSamples, reestimate, buildGroups, buildStatsFile, readStatsFile,
} from "./lib.mjs";

const args = parseArgs();
const NETWORK = args.network ?? "mainnet";
const BLOCKS = Number(args.blocks ?? 3000);
const TOP_GROUPS = Number(args.groups ?? 15);
const PER_GROUP = Number(args["per-group"] ?? 120);
const LOOKBACKS = (args.lookbacks ?? "1,10").split(",").map(Number);
const WINDOW_HOURS = Number(args["window-hours"] ?? 6);
const net = NETWORKS[NETWORK];
if (!net) throw new Error(`未知网络 ${NETWORK}`);
const pool = new Pool(args.rpc ? args.rpc.split(",") : net.rpcs);

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(HERE, "..", "data");
const STATS_DIR = join(HERE, "..", "stats");
mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(STATS_DIR, { recursive: true });

// ---------- 按不同策略设上限，比较失败率和未用比例 ----------

function evaluate(samples, x) {
  const POLICIES = ["actual", "fixed", "dynamic", "dynamicLen", "dynamicP95"];
  const blank = () => Object.fromEntries(POLICIES.map((p) => [p, { n: 0, fail: 0, limit: 0, unused: 0 }]));
  const overall = blank();
  const perGroup = new Map();
  const byKey = new Map();
  for (const t of samples) {
    if (!byKey.has(t.key)) byKey.set(t.key, []);
    byKey.get(t.key).push(t);
  }
  for (const [key, list] of byKey) {
    // 每组抽样数不同，总表按各组的真实笔数加权，代表这些组的全部流量
    const validCount = list.filter((t) => t.est[0] && t.est[x]).length;
    const w = validCount ? list[0].groupSize / validCount : 0;
    const g = { key, count: list[0].groupSize, sampled: list.length, valid: 0, reqs: [], est0: [], lens: new Set(), res: blank() };
    perGroup.set(key, g);
    const hist = []; // 这一组之前的“需要的余量”
    const histLen = new Map(); // 同一输入长度的
    for (const t of list) {
      const e0 = t.est[0];
      const ex = t.est[x];
      if (!e0 || !ex) continue; // 估算失败（交易本身会回滚，或旧状态下无法估算）不参与比较
      g.valid++;
      g.est0.push(e0);
      g.lens.add(t.len);
      const req = Math.max(e0 / ex - 1, 0);
      const hl = histLen.get(t.len) ?? [];
      const bufDyn = hist.length >= MIN_HISTORY ? clip(Math.max(...hist)) : FALLBACK;
      const bufP95 = hist.length >= MIN_HISTORY ? clip(quantile(hist, 0.95)) : FALLBACK;
      const bufLen = hl.length >= MIN_HISTORY ? clip(Math.max(...hl)) : bufDyn;
      const limits = {
        actual: t.gas,
        fixed: Math.ceil(ex * (1 + FIXED)),
        dynamic: Math.ceil(ex * (1 + bufDyn)),
        dynamicLen: Math.ceil(ex * (1 + bufLen)),
        dynamicP95: Math.ceil(ex * (1 + bufP95)),
      };
      for (const p of POLICIES) {
        for (const [acc, k] of [[overall[p], w], [g.res[p], 1]]) {
          acc.n += k;
          if (limits[p] < e0) acc.fail += k;
          else {
            acc.limit += limits[p] * k;
            acc.unused += (limits[p] - e0) * k;
          }
        }
      }
      hist.push(req);
      hl.push(req);
      histLen.set(t.len, hl);
      g.reqs.push(req);
    }
  }
  const fmt = (a) => ({
    n: Math.round(a.n),
    failRate: a.n ? a.fail / a.n : 0,
    unused: a.limit ? a.unused / a.limit : 0,
  });
  return {
    lookback: x,
    overall: Object.fromEntries(POLICIES.map((p) => [p, fmt(overall[p])])),
    groups: [...perGroup.values()].map((g) => ({
      key: g.key,
      count: g.count,
      sampled: g.sampled,
      valid: g.valid,
      distinctLens: g.lens.size,
      est0Median: quantile(g.est0, 0.5),
      est0Max: g.est0.length ? Math.max(...g.est0) : 0,
      reqMax: g.reqs.length ? Math.max(...g.reqs) : 0,
      reqP95: quantile(g.reqs, 0.95),
      suggestedBuffer: g.reqs.length >= MIN_HISTORY ? clip(Math.max(...g.reqs)) : FALLBACK,
      ...Object.fromEntries(POLICIES.map((p) => [p, fmt(g.res[p])])),
    })),
  };
}

// ---------- 报告 ----------

function report(meta, evals) {
  const lines = [];
  lines.push(`# Gas 用量分析 · Monad ${NETWORK}`);
  lines.push("");
  lines.push(`- 区块范围：${meta.from} – ${meta.head}（${meta.head - meta.from + 1} 个区块，约 ${Math.round(meta.seconds / 60)} 分钟），生成于 ${meta.createdAt}`);
  lines.push(`- 合约调用：${meta.totalTxs} 笔，分布在 ${meta.totalGroups} 个「合约 + 函数」组`);
  const covered = meta.top.reduce((a, g) => a + g.count, 0);
  lines.push(`- 分析对象：调用最多的 ${meta.top.length} 组（占全部合约调用的 ${pct(covered / meta.totalTxs)}），每组最多抽 ${meta.perGroup} 笔，共 ${meta.sampled} 笔`);
  lines.push(`- 总表按各组的真实笔数加权；分组表是每组抽样内的结果`);
  lines.push(`- “执行时需要的 gas”取的是在区块 N-1 状态上的重新估算值，不是链上实测值`);
  lines.push("");
  for (const ev of evals) {
    lines.push(`## 估算时的状态比执行时旧 ${ev.lookback} 个区块`);
    lines.push("");
    lines.push("| 设上限的方式 | 代表笔数 | 失败率 | 未用比例 |");
    lines.push("|---|---|---|---|");
    const names = {
      actual: "发送者实际设置的上限",
      fixed: "估算 + 7.5%（官方固定余量）",
      dynamic: "动态余量：合约 + 函数",
      dynamicLen: "动态余量：合约 + 函数 + 输入长度",
      dynamicP95: "动态余量：合约 + 函数，取 95 分位",
    };
    for (const [p, name] of Object.entries(names)) {
      const r = ev.overall[p];
      lines.push(`| ${name} | ${r.n} | ${pct(r.failRate)} | ${pct(r.unused)} |`);
    }
    lines.push("");
    lines.push("| 合约 | 函数 | 笔数 | 有效样本 | 输入长度种类 | 估算中位数 | 建议余量 | 实际上限未用 | 固定 7.5%：失败 / 未用 | 动态：失败 / 未用 |");
    lines.push("|---|---|---|---|---|---|---|---|---|---|");
    for (const g of ev.groups) {
      const [to, sel] = g.key.split(":");
      lines.push(
        `| ${to.slice(0, 10)}… | ${sel} | ${g.count} | ${g.valid}/${g.sampled} | ${g.distinctLens} | ${g.est0Median} | ${pct(g.suggestedBuffer)} | ${pct(g.actual.unused)} | ${pct(g.fixed.failRate)} / ${pct(g.fixed.unused)} | ${pct(g.dynamic.failRate)} / ${pct(g.dynamic.unused)} |`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

// ---------- 主流程 ----------

const rawPath = join(DATA_DIR, `raw-${NETWORK}.json`);
let raw;
if (args.reuse && existsSync(rawPath)) {
  raw = JSON.parse(readFileSync(rawPath, "utf8"));
  process.stderr.write(`复用已有的抽样数据 ${rawPath}\n`);
} else {
  const scan = await scanBlocks(pool, BLOCKS);
  const picked = pickSamples(scan.txs, (t) => t.to + ":" + t.selector, TOP_GROUPS, PER_GROUP);
  await reestimate(pool, picked.samples, LOOKBACKS);
  raw = {
    network: NETWORK,
    chainId: net.chainId,
    createdAt: new Date().toISOString(),
    head: scan.head,
    from: scan.from,
    seconds: scan.seconds,
    missingBlocks: scan.missing,
    totalTxs: scan.txs.length,
    totalGroups: picked.totalGroups,
    top: picked.top,
    perGroup: PER_GROUP,
    samples: picked.samples,
  };
  writeFileSync(rawPath, JSON.stringify(raw));
}

const EXCLUDE = (args.exclude ?? "").toLowerCase().split(",").filter(Boolean);
const used = raw.samples.filter((t) => !EXCLUDE.includes(t.to));
const evals = LOOKBACKS.map((x) => evaluate(used, x));
const meta = { ...raw, sampled: used.length, top: raw.top.filter((g) => !EXCLUDE.includes(g.key.split(":")[0])) };
const md = report(meta, evals);
console.log(md);
if (EXCLUDE.length) process.exit(0);

const statsPath = join(STATS_DIR, `${net.chainId}.json`);
const previous = args.merge ? await readStatsFile(args.merge === "true" ? statsPath : args.merge) : null;
const stats = buildStatsFile({
  chainId: net.chainId,
  network: NETWORK,
  lookbacks: LOOKBACKS,
  windowHours: WINDOW_HOURS,
  previous,
  run: {
    createdAt: raw.createdAt,
    fromBlock: raw.from,
    toBlock: raw.head,
    windowSeconds: raw.seconds,
    groups: buildGroups(raw.samples, LOOKBACKS),
  },
});
writeFileSync(statsPath, JSON.stringify(stats, null, 2) + "\n");
writeFileSync(join(DATA_DIR, `report-${NETWORK}.md`), md + "\n");
writeFileSync(
  join(DATA_DIR, `stats-${NETWORK}.json`),
  JSON.stringify({ network: NETWORK, chainId: net.chainId, createdAt: raw.createdAt, from: raw.from, head: raw.head, evals }, null, 2),
);
process.stderr.write(`\n统计文件：${stats.runs.length} 次运行合并，${Object.keys(stats.groups).length} 个函数组，覆盖约 ${Math.round(stats.windowSeconds / 60)} 分钟\n`);
process.stderr.write("RPC 调用统计：" + JSON.stringify(pool.stats) + "\n");
process.exit(0);
