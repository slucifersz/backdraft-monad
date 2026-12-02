// analyze.mjs 和 inspect.mjs 共用的部分：RPC 池、扫描区块、历史重估、余量计算。
// 只读链上数据。无第三方依赖。

export const NETWORKS = {
  mainnet: {
    chainId: 143,
    rpcs: ["https://rpc.monad.xyz", "https://rpc1.monad.xyz", "https://monad-mainnet.drpc.org", "https://rpc3.monad.xyz"],
  },
  testnet: {
    chainId: 10143,
    rpcs: ["https://testnet-rpc.monad.xyz", "https://monad-testnet.drpc.org", "https://rpc.ankr.com/monad_testnet"],
  },
};

export const MIN_HISTORY = 10; // 少于这么多笔历史就不给余量
export const FALLBACK = 0.05; // 评估时历史不足用的余量
export const FIXED = 0.075; // 官方建议的固定余量
export const CLIP = 0.5; // 余量上限
export const METHOD = "max(est@N-1 / est@N-1-X - 1, 0) 的窗口内最大值，限制在 0–0.5；est 为 eth_estimateGas 的历史重估值";

export function parseArgs(argv = process.argv.slice(2)) {
  return Object.fromEntries(
    argv.reduce((acc, a, i, all) => {
      if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "true"]);
      return acc;
    }, []),
  );
}

export const hex = (n) => "0x" + n.toString(16);
export const pct = (v) => (v * 100).toFixed(1) + "%";
export const clip = (b) => Math.min(Math.max(b, 0), CLIP);
export const quantile = (arr, q) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function progress(label, done, total) {
  if (done % Math.max(1, Math.floor(total / 20)) === 0 || done === total) process.stderr.write(`\r${label} ${done}/${total}   `);
  if (done === total) process.stderr.write("\n");
}

// ---------- RPC 池：多个节点分担，限流时退避重试 ----------

export class Pool {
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

// ---------- 扫描区块，取出合约调用 ----------
// keep(tx) 返回 false 的交易不保留，用来只看某个合约或某个发送者。

export async function scanBlocks(pool, blocks, keep = () => true) {
  const headRes = await pool.call("eth_blockNumber", []);
  if (!headRes.result) throw new Error("读不到最新区块：" + JSON.stringify(headRes.error));
  const head = parseInt(headRes.result, 16) - 3; // 留几个区块，避开还没最终确定的
  const from = head - blocks + 1;
  const txs = [];
  let done = 0;
  let missing = 0;
  let total = 0;
  let tsFirst = 0;
  let tsLast = 0;
  await Promise.all(
    Array.from({ length: blocks }, (_, i) => from + i).map(async (n) => {
      const r = await pool.call("eth_getBlockByNumber", [hex(n), true]);
      progress("扫描区块", ++done, blocks);
      if (!r.result) return void missing++;
      const ts = parseInt(r.result.timestamp, 16);
      if (n === from) tsFirst = ts;
      if (n === head) tsLast = ts;
      const base = r.result.baseFeePerGas ? parseInt(r.result.baseFeePerGas, 16) : 0;
      for (const t of r.result.transactions) {
        const gas = parseInt(t.gas, 16);
        if (!t.to || t.input.length < 10 || gas === 0) continue; // 只要带函数选择器的合约调用，跳过系统交易
        total++;
        const tx = {
          hash: t.hash,
          block: n,
          index: parseInt(t.transactionIndex, 16),
          from: t.from.toLowerCase(),
          to: t.to.toLowerCase(),
          selector: t.input.slice(0, 10),
          len: (t.input.length - 2) / 2,
          gas,
          value: t.value,
          // 这笔交易每单位 gas 实际付的价格（wei）
          price: t.maxFeePerGas
            ? base + Math.max(0, Math.min(parseInt(t.maxPriorityFeePerGas ?? "0x0", 16), parseInt(t.maxFeePerGas, 16) - base))
            : parseInt(t.gasPrice ?? "0x0", 16),
        }; // 完整输入不在这里保存，抽中的交易之后再单独取，省内存
        if (keep(tx)) txs.push(tx);
      }
    }),
  );
  txs.sort((a, b) => a.block - b.block || a.index - b.index);
  return { head, from, missing, seconds: tsLast - tsFirst, totalCalls: total, txs };
}

/** 按 key 分组，取笔数最多的若干组，每组在时间上均匀抽样 */
export function pickSamples(txs, keyOf, topGroups, perGroup) {
  const groups = new Map();
  for (const t of txs) {
    const k = keyOf(t);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const top = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, topGroups);
  const samples = [];
  for (const [key, list] of top) {
    const step = Math.max(1, list.length / perGroup);
    const picked = [];
    for (let i = 0; i < list.length && picked.length < perGroup; i += step) picked.push(list[Math.floor(i)]);
    for (const t of picked) samples.push({ ...t, key, groupSize: list.length });
  }
  return { totalGroups: groups.size, top: top.map(([k, l]) => ({ key: k, count: l.length })), samples };
}

// ---------- 在历史区块上重新估算 ----------
// t.est[0] 是在区块 N-1 状态上的估算；t.est[X] 是再往前 X 个区块的。估算失败记为 null。

export async function reestimate(pool, samples, lookbacks) {
  let done = 0;
  const total = samples.length * (1 + lookbacks.length);
  await Promise.all(
    samples.map(async (t) => {
      t.est = {};
      const full = await pool.call("eth_getTransactionByHash", [t.hash]);
      if (!full.result) return;
      const call = { from: t.from, to: t.to, data: full.result.input, value: t.value };
      await Promise.all(
        [0, ...lookbacks].map(async (x) => {
          const r = await pool.call("eth_estimateGas", [call, hex(t.block - 1 - x)]);
          t.est[x] = r.result ? parseInt(r.result, 16) : null;
          progress("重新估算", ++done, total);
        }),
      );
    }),
  );
}

// ---------- 余量 ----------

/** 一组交易在各个间隔下需要过的最大余量。历史不足的间隔不给数。 */
export function bufferOf(list, lookbacks) {
  const out = {};
  for (const x of lookbacks) {
    const reqs = list.filter((t) => t.est[0] && t.est[x]).map((t) => Math.max(t.est[0] / t.est[x] - 1, 0));
    if (reqs.length >= MIN_HISTORY) out[x] = { buffer: Number(clip(Math.max(...reqs)).toFixed(4)), samples: reqs.length };
  }
  return out;
}

/** 把抽样结果整理成统计文件里的 groups：每个 key 一条，带按输入长度细分的余量 */
export function buildGroups(samples, lookbacks) {
  const groups = {};
  const byKey = new Map();
  for (const t of samples) {
    if (!byKey.has(t.key)) byKey.set(t.key, []);
    byKey.get(t.key).push(t);
  }
  for (const [key, list] of byKey) {
    const lb = bufferOf(list, lookbacks);
    if (!Object.keys(lb).length) continue;
    const est0 = list.map((t) => t.est[0]).filter(Boolean);
    const byLen = {};
    const lens = new Map();
    for (const t of list) {
      if (!lens.has(t.len)) lens.set(t.len, []);
      lens.get(t.len).push(t);
    }
    for (const [len, l] of lens) {
      const b = bufferOf(l, lookbacks);
      if (Object.keys(b).length) byLen[len] = b;
    }
    groups[key] = {
      calls: list[0].groupSize,
      estimateMedian: quantile(est0, 0.5),
      estimateMax: est0.length ? Math.max(...est0) : 0,
      lookbacks: lb,
      byLen,
    };
  }
  return groups;
}

// ---------- 把多次运行合并成一个窗口 ----------
// 每次运行只覆盖十几分钟。把最近 windowHours 小时内的各次运行合并：余量取最大，笔数相加。

function mergeEntries(a, b) {
  const out = { ...a };
  for (const [x, e] of Object.entries(b)) {
    out[x] = out[x] ? { buffer: Math.max(out[x].buffer, e.buffer), samples: out[x].samples + e.samples } : e;
  }
  return out;
}

export function mergeRuns(runs) {
  const groups = {};
  for (const run of runs) {
    for (const [key, g] of Object.entries(run.groups)) {
      const cur = groups[key];
      if (!cur) {
        groups[key] = { ...g, lookbacks: { ...g.lookbacks }, byLen: { ...g.byLen } };
        continue;
      }
      cur.calls += g.calls;
      cur.estimateMax = Math.max(cur.estimateMax, g.estimateMax);
      cur.estimateMedian = g.estimateMedian; // 用最新一次的
      cur.lookbacks = mergeEntries(cur.lookbacks, g.lookbacks);
      for (const [len, e] of Object.entries(g.byLen)) cur.byLen[len] = cur.byLen[len] ? mergeEntries(cur.byLen[len], e) : e;
    }
  }
  return groups;
}

/**
 * 生成统计文件。previous 是上一份统计文件（可以没有），其中还在窗口内的运行会被保留并合并。
 * run: { createdAt, fromBlock, toBlock, windowSeconds, groups }
 */
export function buildStatsFile({ chainId, network, lookbacks, run, previous, windowHours = 6 }) {
  const cutoff = Date.parse(run.createdAt) - windowHours * 3600 * 1000;
  const old = (previous?.runs ?? []).filter(
    (r) => Date.parse(r.createdAt) > cutoff && r.toBlock < run.fromBlock && String(previous.lookbackBlocks) === String(lookbacks),
  );
  const runs = [...old, run].sort((a, b) => a.fromBlock - b.fromBlock);
  return {
    version: 1,
    chainId,
    network,
    createdAt: run.createdAt, // 最新一次运行的时间，SDK 用它判断是否过期
    fromBlock: runs[0].fromBlock,
    toBlock: run.toBlock,
    windowSeconds: runs.reduce((a, r) => a + r.windowSeconds, 0), // 各次运行实际覆盖的时间之和
    method: METHOD,
    minHistory: MIN_HISTORY,
    lookbackBlocks: lookbacks,
    groups: mergeRuns(runs),
    runs,
  };
}

/** 读一份统计文件：路径或 http(s) 地址。读不到返回 null。 */
export async function readStatsFile(source) {
  if (!source) return null;
  try {
    if (/^https?:\/\//.test(source)) {
      const res = await fetch(source, { signal: AbortSignal.timeout(15000) });
      return res.ok ? await res.json() : null;
    }
    const { readFileSync, existsSync } = await import("node:fs");
    return existsSync(source) ? JSON.parse(readFileSync(source, "utf8")) : null;
  } catch {
    return null;
  }
}
