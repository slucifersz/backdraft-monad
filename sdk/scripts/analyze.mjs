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
//   node sdk/scripts/analyze.mjs --blocks 3000 --groups 12 --per-group 120

import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "true"]);
    return acc;
  }, []),
);

const NETWORKS = {
  mainnet: {
    chainId: 143,
    rpcs: ["https://rpc.monad.xyz", "https://rpc1.monad.xyz", "https://monad-mainnet.drpc.org", "https://rpc3.monad.xyz"],
  },
  testnet: {
    chainId: 10143,
    rpcs: ["https://testnet-rpc.monad.xyz", "https://monad-testnet.drpc.org", "https://rpc.ankr.com/monad_testnet"],
  },
};

const NETWORK = args.network ?? "mainnet";
const BLOCKS = Number(args.blocks ?? 3000);
const TOP_GROUPS = Number(args.groups ?? 12);
const PER_GROUP = Number(args["per-group"] ?? 120);
const LOOKBACKS = (args.lookbacks ?? "1,10").split(",").map(Number);
const MIN_HISTORY = 10;
const FALLBACK = 0.05;
const FIXED = 0.075;
const CLIP = 0.5;
const net = NETWORKS[NETWORK];
if (!net) throw new Error(`未知网络 ${NETWORK}`);
const RPCS = args.rpc ? args.rpc.split(",") : net.rpcs;

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(HERE, "..", "data");
mkdirSync(DATA_DIR, { recursive: true });

const hex = (n) => "0x" + n.toString(16);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- RPC 池：多个节点分担，限流时退避重试 ----------

class Pool {
  constructor(urls, { workersPerUrl = 5, gapMs = 60, maxAttempts = 8 } = {}) {
    this.queue = [];
    this.waiters = [];
    this.maxAttempts = maxAttempts;
    this.stats = Object.fromEntries(urls.map((u) => [u, { ok: 0, retry: 0 }]));
    this.id = 0;
    for (const url of urls) for (let i = 0; i < workersPerUrl; i++) this.worker(url, gapMs);
  }
  call(method, params) {
    return new Promise((resolve) => {
      this.queue.push({ method, params, resolve, attempts: 0 });
      this.waiters.shift()?.();
    });
  }
  async next() {
    while (this.queue.length === 0) await new Promise((r) => this.waiters.push(r));
    return this.queue.shift();
  }
  async worker(url, gapMs) {
    let backoff = 0;
    for (;;) {
      const task = await this.next();
      const out = await this.once(url, task.method, task.params);
      if (out.retry) {
        this.stats[url].retry++;
        task.attempts++;
        if (task.attempts >= this.maxAttempts) task.resolve({ error: { message: "重试次数用尽：" + out.reason } });
        else {
          this.queue.push(task);
          this.waiters.shift()?.();
        }
        backoff = Math.min(backoff ? backoff * 2 : 400, 8000);
        await sleep(backoff);
      } else {
        this.stats[url].ok++;
        backoff = 0;
        task.resolve(out);
        await sleep(gapMs);
      }
    }
  }
  async once(url, method, params) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
        signal: AbortSignal.timeout(20000),
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return { retry: true, reason: `HTTP ${res.status}` };
      }
      if (json.error) {
        const msg = String(json.error.message ?? "");
        if (json.error.code === 429 || /rate limit|too many|not found|unknown state|timeout|busy|capacity/i.test(msg))
          return { retry: true, reason: msg.slice(0, 60) };
        return { error: json.error };
      }
      if (json.result === null && method === "eth_getBlockByNumber") return { retry: true, reason: "空区块响应" };
      return { result: json.result };
    } catch (e) {
      return { retry: true, reason: String(e).slice(0, 60) };
    }
  }
}

const pool = new Pool(RPCS);

function progress(label, done, total) {
  if (done % Math.max(1, Math.floor(total / 20)) === 0 || done === total)
    process.stderr.write(`\r${label} ${done}/${total}   `);
  if (done === total) process.stderr.write("\n");
}

// ---------- 第一步：扫描区块，取出合约调用 ----------

async function collect() {
  const headRes = await pool.call("eth_blockNumber", []);
  if (!headRes.result) throw new Error("读不到最新区块：" + JSON.stringify(headRes.error));
  const head = parseInt(headRes.result, 16) - 3; // 留几个区块，避开还没最终确定的
  const from = head - BLOCKS + 1;
  const txs = [];
  let done = 0;
  let missing = 0;
  let tsFirst = 0;
  let tsLast = 0;
  await Promise.all(
    Array.from({ length: BLOCKS }, (_, i) => from + i).map(async (n) => {
      const r = await pool.call("eth_getBlockByNumber", [hex(n), true]);
      progress("扫描区块", ++done, BLOCKS);
      if (!r.result) return void missing++;
      const ts = parseInt(r.result.timestamp, 16);
      if (n === from) tsFirst = ts;
      if (n === head) tsLast = ts;
      for (const t of r.result.transactions) {
        const gas = parseInt(t.gas, 16);
        if (!t.to || t.input.length < 10 || gas === 0) continue; // 只要带函数选择器的合约调用，跳过系统交易
        txs.push({
          hash: t.hash,
          block: n,
          index: parseInt(t.transactionIndex, 16),
          from: t.from,
          to: t.to.toLowerCase(),
          selector: t.input.slice(0, 10),
          len: (t.input.length - 2) / 2,
          gas,
          value: t.value,
        }); // 完整输入不在这里保存，抽中的交易之后再单独取，省内存
      }
    }),
  );
  txs.sort((a, b) => a.block - b.block || a.index - b.index);
  return { head, from, missing, seconds: tsLast - tsFirst, txs };
}

// ---------- 第二步：挑出调用最多的组，每组均匀抽样 ----------

function pickSamples(txs) {
  const groups = new Map();
  for (const t of txs) {
    const k = t.to + ":" + t.selector;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const top = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, TOP_GROUPS);
  const samples = [];
  for (const [key, list] of top) {
    const step = Math.max(1, list.length / PER_GROUP);
    const picked = [];
    for (let i = 0; i < list.length && picked.length < PER_GROUP; i += step) picked.push(list[Math.floor(i)]);
    for (const t of picked) samples.push({ ...t, key, groupSize: list.length });
  }
  return { totalGroups: groups.size, top: top.map(([k, l]) => ({ key: k, count: l.length })), samples };
}

// ---------- 第三步：在历史区块上重新估算 ----------

async function estimateAt(t, block) {
  const r = await pool.call("eth_estimateGas", [{ from: t.from, to: t.to, data: t.input, value: t.value }, hex(block)]);
  return r.result ? parseInt(r.result, 16) : null;
}

async function reestimate(samples) {
  let done = 0;
  const total = samples.length * (1 + LOOKBACKS.length);
  await Promise.all(
    samples.map(async (t) => {
      t.est = {};
      const full = await pool.call("eth_getTransactionByHash", [t.hash]);
      if (!full.result) return;
      t.input = full.result.input;
      await Promise.all(
        [0, ...LOOKBACKS].map(async (x) => {
          t.est[x] = await estimateAt(t, t.block - 1 - x);
          progress("重新估算", ++done, total);
        }),
      );
    }),
  );
}

// ---------- 第四步：按不同策略设上限，比较失败率和未用比例 ----------

const clip = (b) => Math.min(Math.max(b, 0), CLIP);
const quantile = (arr, q) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
};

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

// ---------- SDK 读取的统计文件 ----------
// 每个「合约 + 函数」组一条：各种旧状态间隔下需要的最大余量，以及按输入长度细分的余量。

function buildStats(raw) {
  const groups = {};
  const byKey = new Map();
  for (const t of raw.samples) {
    if (!byKey.has(t.key)) byKey.set(t.key, []);
    byKey.get(t.key).push(t);
  }
  const bufferOf = (list) => {
    const out = {};
    for (const x of LOOKBACKS) {
      const reqs = list.filter((t) => t.est[0] && t.est[x]).map((t) => Math.max(t.est[0] / t.est[x] - 1, 0));
      // 历史不足的不给数，由 SDK 退回固定余量
      if (reqs.length >= MIN_HISTORY) out[x] = { buffer: Number(clip(Math.max(...reqs)).toFixed(4)), samples: reqs.length };
    }
    return out;
  };
  for (const [key, list] of byKey) {
    const lookbacks = bufferOf(list);
    if (!Object.keys(lookbacks).length) continue;
    const est0 = list.map((t) => t.est[0]).filter(Boolean);
    const byLen = {};
    const lens = new Map();
    for (const t of list) {
      if (!lens.has(t.len)) lens.set(t.len, []);
      lens.get(t.len).push(t);
    }
    for (const [len, l] of lens) {
      const b = bufferOf(l);
      if (Object.keys(b).length) byLen[len] = b;
    }
    groups[key] = {
      calls: list[0].groupSize,
      estimateMedian: quantile(est0, 0.5),
      estimateMax: est0.length ? Math.max(...est0) : 0,
      lookbacks,
      byLen,
    };
  }
  return {
    version: 1,
    chainId: raw.chainId,
    network: raw.network,
    createdAt: raw.createdAt,
    fromBlock: raw.from,
    toBlock: raw.head,
    windowSeconds: raw.seconds,
    method: "max(est@N-1 / est@N-1-X - 1, 0) 的窗口内最大值，限制在 0–0.5；est 为 eth_estimateGas 的历史重估值",
    minHistory: MIN_HISTORY,
    lookbackBlocks: LOOKBACKS,
    groups,
  };
}

// ---------- 输出 ----------

const pct = (v) => (v * 100).toFixed(1) + "%";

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
  const scan = await collect();
  const picked = pickSamples(scan.txs);
  await reestimate(picked.samples);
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
    samples: picked.samples.map(({ input, ...rest }) => rest), // 不保存完整输入，文件小一些
  };
  writeFileSync(rawPath, JSON.stringify(raw));
}

// --exclude 0x…,0x… 可以临时去掉某些合约再看一遍总表（只打印，不写文件）
const EXCLUDE = (args.exclude ?? "").toLowerCase().split(",").filter(Boolean);
const used = raw.samples.filter((t) => !EXCLUDE.includes(t.to));
const evals = LOOKBACKS.map((x) => evaluate(used, x));
const meta = { ...raw, sampled: used.length, top: raw.top.filter((g) => !EXCLUDE.includes(g.key.split(":")[0])) };
const md = report(meta, evals);
if (EXCLUDE.length) {
  console.log(md);
  process.exit(0);
}
writeFileSync(join(DATA_DIR, `report-${NETWORK}.md`), md + "\n");
const STATS_DIR = join(HERE, "..", "stats");
mkdirSync(STATS_DIR, { recursive: true });
writeFileSync(join(STATS_DIR, `${net.chainId}.json`), JSON.stringify(buildStats(raw), null, 2) + "\n");
writeFileSync(
  join(DATA_DIR, `stats-${NETWORK}.json`),
  JSON.stringify({ network: NETWORK, chainId: net.chainId, createdAt: raw.createdAt, from: raw.from, head: raw.head, evals }, null, 2),
);
console.log(md);
process.stderr.write("\nRPC 调用统计：" + JSON.stringify(pool.stats) + "\n");
process.exit(0);
