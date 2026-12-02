// 统计文件的格式与查询。统计文件由 scripts/analyze.mjs 生成。

import type { Address, Hex } from "viem";

export type BufferEntry = {
  /** 这一组在窗口内出现过的最大“需要的余量”，0.05 表示 5% */
  buffer: number;
  /** 算出这个数用了多少笔历史交易 */
  samples: number;
};

export type GroupStats = {
  calls: number;
  estimateMedian: number;
  estimateMax: number;
  /** 键是“估算时的状态比执行时旧多少个区块” */
  lookbacks: Record<string, BufferEntry>;
  /** 按输入长度（字节）细分 */
  byLen: Record<string, Record<string, BufferEntry>>;
};

export type GasStats = {
  version: 1;
  chainId: number;
  network: string;
  createdAt: string;
  fromBlock: number;
  toBlock: number;
  windowSeconds: number;
  method: string;
  minHistory: number;
  lookbackBlocks: number[];
  /** 键是 `${合约地址小写}:${函数选择器}` */
  groups: Record<string, GroupStats>;
  /** 合并进来的各次运行（窗口内）。groups 是它们合并后的结果 */
  runs?: { createdAt: string; fromBlock: number; toBlock: number; windowSeconds: number; groups: Record<string, GroupStats> }[];
};

export function groupKey(to: Address, data: Hex | undefined): string {
  const selector = data && data.length >= 10 ? data.slice(0, 10).toLowerCase() : "0x";
  return `${to.toLowerCase()}:${selector}`;
}

export function inputLength(data: Hex | undefined): number {
  return data ? (data.length - 2) / 2 : 0;
}

export type HistoryLookup = {
  buffer: number;
  samples: number;
  lookbackBlocks: number;
  /** 是否来自按输入长度细分的记录 */
  byInputLength: boolean;
};

/** 在统计文件里查一笔调用所在的组。查不到返回 null。 */
export function lookupHistory(
  stats: GasStats,
  to: Address,
  data: Hex | undefined,
  opts: { lookbackBlocks?: number; byInputLength?: boolean } = {},
): HistoryLookup | null {
  const group = stats.groups[groupKey(to, data)];
  if (!group) return null;
  // 默认取统计里最大的间隔：假设钱包估算到交易上链之间隔得久，这是偏保守的选择
  const lookback = opts.lookbackBlocks ?? Math.max(...stats.lookbackBlocks);
  const key = String(lookback);
  if (opts.byInputLength) {
    const fine = group.byLen[String(inputLength(data))]?.[key];
    if (fine) return { ...fine, lookbackBlocks: lookback, byInputLength: true };
  }
  const entry = group.lookbacks[key];
  return entry ? { ...entry, lookbackBlocks: lookback, byInputLength: false } : null;
}

export function statsAgeSeconds(stats: GasStats, nowMs: number = Date.now()): number {
  return Math.max(0, (nowMs - Date.parse(stats.createdAt)) / 1000);
}

/** 定时任务发布的最新统计文件的地址（仓库的 stats 分支，每 3 小时更新一次）。 */
export function statsUrl(chainId: number, repo = "slucifersz/backdraft-monad", ref = "stats"): string {
  return `https://raw.githubusercontent.com/${repo}/${ref}/sdk/stats/${chainId}.json`;
}

/** 从一个地址取统计文件。取不到或格式不对返回 null，不抛错。网络不稳时会再试一次。 */
export async function fetchStats(url: string, timeoutMs = 6000, attempts = 2): Promise<GasStats | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null; // 地址不对或文件不存在，重试没有意义
      const json = (await res.json()) as GasStats;
      return json && json.version === 1 && typeof json.groups === "object" ? json : null;
    } catch {
      // 超时或连接失败，再试一次
    }
  }
  return null;
}
