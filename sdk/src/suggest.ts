// 给一笔调用建议 gas 上限。
//
// Monad 按 gas 上限收费，而且交易失败也按上限全额收费。所以规则偏保守：
//   1. 先做 eth_estimateGas。估算失败就直接报错，不给建议。
//   2. 上限 = 估算值 ×（1 + 余量）。余量的来源按顺序：
//        - 普通转账（目标地址没有代码、没有输入数据）：0
//        - 这个「合约 + 函数」有新鲜的历史统计：用历史上需要过的最大余量
//        - 历史统计过期了：只允许它把余量调大，不允许调小
//        - 没有历史：固定 7.5%（Monad 官方建议的固定余量）
//   3. 链上登记合约有这笔完全相同的调用的实测记录、且不低于估算值、且更省，才采用它。

import type { Account, Address, Hex } from "viem";
import { REGISTRY_ADDRESS, readRegistry, type RegistryReading } from "./registry.ts";
import { lookupHistory, statsAgeSeconds, type GasStats } from "./stats.ts";

export type CallRequest = {
  /** 发送者。估算时需要，因为很多函数的用量和调用者有关 */
  account?: Address | Account;
  to: Address;
  data?: Hex;
  value?: bigint;
};

/** viem 的 PublicClient 满足这个接口 */
export type GasClient = {
  estimateGas(args: any): Promise<bigint>;
  getCode(args: { address: Address }): Promise<Hex | undefined>;
  readContract?(args: any): Promise<any>;
  chain?: { id: number } | undefined;
};

export type SuggestOptions = {
  /** 历史统计。不传就没有历史，按固定余量算 */
  stats?: GasStats | null;
  /** 没有历史时用的固定余量。默认 0.075 */
  fixedBuffer?: number;
  /** 余量下限。默认 0.01：历史统计来自抽样，留一点余地 */
  minBuffer?: number;
  /** 余量上限。默认 0.5 */
  maxBuffer?: number;
  /** 统计多久算过期（秒）。默认 6 小时，和 Category Labs 的窗口一致 */
  maxStatsAgeSeconds?: number;
  /** 假设估算到上链之间隔了多少个区块。默认取统计里最大的一档 */
  lookbackBlocks?: number;
  /** 按输入长度细分的余量。默认关：在我们的数据里它更省，但失败率略高 */
  byInputLength?: boolean;
  /** 读链上登记合约。true 用内置地址（目前只有测试网），也可以传地址 */
  registry?: boolean | Address;
  /** 当前时间（毫秒），测试用 */
  now?: number;
};

export type SuggestionSource =
  | "transfer" // 普通转账，不需要余量
  | "history" // 新鲜的历史统计
  | "history-stale" // 历史统计已过期，但它要求的余量比固定余量大，按大的来
  | "fixed" // 固定余量
  | "registry"; // 链上登记合约的实测记录

export type GasSuggestion = {
  /** 建议的 gas 上限 */
  gasLimit: bigint;
  /** eth_estimateGas 的结果 */
  estimate: bigint;
  /** 实际采用的余量。来源是 registry 时，这个数是 gasLimit / estimate - 1 */
  buffer: number;
  source: SuggestionSource;
  /** 用到的历史统计（没有则为 null） */
  history: { buffer: number; samples: number; lookbackBlocks: number; byInputLength: boolean; ageSeconds: number; stale: boolean } | null;
  /** 链上登记合约的读数（没有读或没有记录则为 null） */
  registry: RegistryReading | null;
  /** 只用固定余量时的上限，用来对比 */
  fixedGasLimit: bigint;
};

const BPS = 10_000n;

/** 估算值 ×（1 + 余量），向上取整 */
export function applyBuffer(estimate: bigint, buffer: number): bigint {
  const bps = BigInt(Math.round(buffer * 10_000));
  return estimate + (estimate * bps + BPS - 1n) / BPS;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

export async function suggestGasLimit(client: GasClient, call: CallRequest, options: SuggestOptions = {}): Promise<GasSuggestion> {
  const fixedBuffer = options.fixedBuffer ?? 0.075;
  const minBuffer = options.minBuffer ?? 0.01;
  const maxBuffer = options.maxBuffer ?? 0.5;
  const maxAge = options.maxStatsAgeSeconds ?? 6 * 3600;
  const hasData = !!call.data && call.data !== "0x";

  // 估算失败（这笔调用在当前状态下会回滚）时让错误直接抛出：不能给一笔会失败的交易建议上限
  const estimate = await client.estimateGas({ account: call.account, to: call.to, data: call.data, value: call.value });
  const fixedGasLimit = applyBuffer(estimate, fixedBuffer);

  let buffer = fixedBuffer;
  let source: SuggestionSource = "fixed";
  let history: GasSuggestion["history"] = null;

  if (!hasData && !(await hasCode(client, call.to))) {
    buffer = 0;
    source = "transfer";
  } else if (options.stats) {
    const found = lookupHistory(options.stats, call.to, call.data, options);
    if (found && found.samples >= options.stats.minHistory) {
      const ageSeconds = statsAgeSeconds(options.stats, options.now);
      const stale = ageSeconds > maxAge;
      history = { ...found, ageSeconds, stale };
      const wanted = clamp(found.buffer, minBuffer, maxBuffer);
      if (!stale) {
        buffer = wanted;
        source = "history";
      } else if (wanted > fixedBuffer) {
        buffer = wanted;
        source = "history-stale";
      }
    }
  }

  let gasLimit = applyBuffer(estimate, buffer);

  let registry: RegistryReading | null = null;
  const registryAddress =
    typeof options.registry === "string" ? options.registry : options.registry ? REGISTRY_ADDRESS[client.chain?.id ?? 0] : undefined;
  if (registryAddress && hasData && client.readContract) {
    try {
      registry = await readRegistry(client as Required<Pick<GasClient, "readContract">>, registryAddress, { to: call.to, data: call.data! });
    } catch {
      registry = null; // 读不到登记合约不影响建议
    }
    // 只采用完全相同的调用的记录；低于估算值的不用；不比现有建议更省的也不用
    if (registry?.exact && registry.gasLimit >= estimate && registry.gasLimit < gasLimit) {
      gasLimit = registry.gasLimit;
      source = "registry";
      buffer = Number((gasLimit * BPS) / estimate) / 10_000 - 1;
    }
  }

  return { gasLimit, estimate, buffer, source, history, registry, fixedGasLimit };
}

async function hasCode(client: GasClient, address: Address): Promise<boolean> {
  const code = await client.getCode({ address });
  return !!code && code !== "0x";
}
