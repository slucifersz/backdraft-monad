// 链上登记合约（可选）。目前只部署在 Monad 测试网。
// 它记录的是经过它的调用在链上实测的用量，覆盖面小，但数值是实测的。

import { parseAbi, parseEventLogs, type Address, type Hex, type TransactionReceipt } from "viem";

export const REGISTRY_ADDRESS: Record<number, Address> = {
  10143: "0xc7c9aA27aBD518AE4E321A91F33d2CB8e4338AbB",
};

export const registryAbi = parseAbi([
  "function exec(address target, bytes data) payable returns (bool mainOk, uint256 mainGas, uint256 jobGas, uint256 units, uint256 bounty)",
  "function stats(address target, bytes4 selector) view returns (uint64 last, uint64 max, uint64 avg, uint32 count, uint32 updatedAt)",
  "function suggestFor(address target, bytes data) view returns (uint256 gasLimit, uint256 maxUsed, uint256 samples, bool exact)",
  "event Recorded(address indexed target, bytes4 indexed selector, uint256 gasUsed, uint256 maxGas, uint256 samples)",
]);

export type RegistryReading = {
  /** 建议的交易 gas 上限（含 21,000 和输入数据的费用） */
  gasLimit: bigint;
  /** 建议背后实测到的最大用量 */
  maxUsed: bigint;
  samples: bigint;
  /** true：来自完全相同的调用；false：来自这个函数的历史最大值 */
  exact: boolean;
};

export type RegistryReader = {
  readContract(args: any): Promise<any>;
};

/** 读登记合约对一笔调用的建议。合约里没有记录时返回 null。 */
export async function readRegistry(
  client: RegistryReader,
  registry: Address,
  call: { to: Address; data: Hex },
): Promise<RegistryReading | null> {
  const [gasLimit, maxUsed, samples, exact] = (await client.readContract({
    address: registry,
    abi: registryAbi,
    functionName: "suggestFor",
    args: [call.to, call.data],
  })) as [bigint, bigint, bigint, boolean];
  return samples === 0n ? null : { gasLimit, maxUsed, samples, exact };
}

/**
 * 经登记合约发一笔调用，让合约量出真实用量并记下来。
 * 注意：目标合约看到的调用者是登记合约，依赖调用者身份的函数不能这样量。
 * gas 要留够：目标调用本身 + 记录（几万 gas）。
 */
export async function measureThroughRegistry(
  wallet: { writeContract(args: any): Promise<Hex> },
  registry: Address,
  call: { to: Address; data: Hex; value?: bigint; gas: bigint },
): Promise<Hex> {
  return wallet.writeContract({
    address: registry,
    abi: registryAbi,
    functionName: "exec",
    args: [call.to, call.data],
    value: call.value ?? 0n,
    gas: call.gas,
  });
}

/** 从一笔经登记合约发出的交易回执里读出实测用量。没有记录（比如剩余 gas 不够写入）返回 null。 */
export function readMeasurement(receipt: Pick<TransactionReceipt, "logs">): { gasUsed: bigint; maxGas: bigint; samples: bigint } | null {
  const logs = parseEventLogs({ abi: registryAbi, eventName: "Recorded", logs: receipt.logs });
  const last = logs.at(-1);
  if (!last) return null;
  const { gasUsed, maxGas, samples } = last.args;
  return { gasUsed, maxGas, samples };
}
