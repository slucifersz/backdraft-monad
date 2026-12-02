// 只能在 Node 里用的部分：读随包附带的统计文件。

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetchStats, statsUrl, type GasStats } from "./stats.ts";

/** 读随包附带的统计文件。没有这个链的文件返回 null。 */
export function readBundledStats(chainId: number): GasStats | null {
  const path = fileURLToPath(new URL(`../stats/${chainId}.json`, import.meta.url));
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as GasStats;
}

/**
 * 取统计文件：先取定时任务发布的最新一份（或你给的地址），取不到再用随包附带的。
 * url 传 false 表示不联网，只用随包附带的。
 */
export async function loadStats(chainId: number, url?: string | false): Promise<GasStats | null> {
  return (await loadStatsWithSource(chainId, url)).stats;
}

/** 同上，并说明这份统计是从哪来的 */
export async function loadStatsWithSource(
  chainId: number,
  url?: string | false,
): Promise<{ stats: GasStats | null; source: "remote" | "bundled" | "none" }> {
  const remote = url === false ? null : await fetchStats(url ?? statsUrl(chainId));
  if (remote) return { stats: remote, source: "remote" };
  const bundled = readBundledStats(chainId);
  return { stats: bundled, source: bundled ? "bundled" : "none" };
}

/** 读体检命令（scripts/inspect.mjs）为某个合约生成的统计文件 */
export function readStatsFile(path: string): GasStats | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as GasStats;
}
