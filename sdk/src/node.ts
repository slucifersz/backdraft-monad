// 只能在 Node 里用的部分：读随包附带的统计文件。

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetchStats, type GasStats } from "./stats.ts";

/** 读随包附带的统计文件。没有这个链的文件返回 null。 */
export function readBundledStats(chainId: number): GasStats | null {
  const path = fileURLToPath(new URL(`../stats/${chainId}.json`, import.meta.url));
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as GasStats;
}

/** 先从给定地址取最新的统计，取不到再用随包附带的。 */
export async function loadStats(chainId: number, url?: string): Promise<GasStats | null> {
  const remote = url ? await fetchStats(url) : null;
  return remote ?? readBundledStats(chainId);
}
