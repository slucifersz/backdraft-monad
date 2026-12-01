import assert from "node:assert/strict";
import { test } from "node:test";
import { createWalletClient, custom, encodeAbiParameters, encodeFunctionResult, parseAbi, type Address, type Hex } from "viem";
import { applyBuffer, suggestGasLimit, withSuggestedGas, registryAbi, type GasClient, type GasStats } from "../src/index.ts";

const TO: Address = "0x1111111111111111111111111111111111111111";
const FROM: Address = "0x2222222222222222222222222222222222222222";
const REGISTRY: Address = "0x3333333333333333333333333333333333333333";
const DATA: Hex = "0xabcdef01" + "00".repeat(32) as Hex; // 选择器 + 32 字节
const NOW = Date.parse("2026-12-01T12:00:00Z");

function stats(over: { buffer: number; samples?: number; ageSeconds?: number; byLenBuffer?: number }): GasStats {
  const entry = { buffer: over.buffer, samples: over.samples ?? 120 };
  return {
    version: 1,
    chainId: 143,
    network: "mainnet",
    createdAt: new Date(NOW - (over.ageSeconds ?? 60) * 1000).toISOString(),
    fromBlock: 1,
    toBlock: 3000,
    windowSeconds: 900,
    method: "test",
    minHistory: 10,
    lookbackBlocks: [1, 10],
    groups: {
      [`${TO}:0xabcdef01`]: {
        calls: 1000,
        estimateMedian: 100_000,
        estimateMax: 120_000,
        lookbacks: { "1": { buffer: 0, samples: entry.samples }, "10": entry },
        byLen: over.byLenBuffer == null ? {} : { "36": { "10": { buffer: over.byLenBuffer, samples: 50 } } },
      },
    },
  };
}

function client(over: Partial<GasClient> & { estimate?: bigint; code?: Hex } = {}): GasClient {
  return {
    estimateGas: async () => over.estimate ?? 100_000n,
    getCode: async () => over.code ?? "0x60",
    ...over,
  };
}

test("向上取整", () => {
  assert.equal(applyBuffer(100_000n, 0.075), 107_500n);
  assert.equal(applyBuffer(74_081n, 0.075), 79_638n); // 74081 × 1.075 = 79637.075
  assert.equal(applyBuffer(21_000n, 0), 21_000n);
});

test("普通转账不加余量", async () => {
  const s = await suggestGasLimit(client({ estimate: 21_000n, code: "0x" }), { account: FROM, to: TO });
  assert.equal(s.source, "transfer");
  assert.equal(s.gasLimit, 21_000n);
});

test("向合约转账（没有输入数据但目标有代码）按固定余量", async () => {
  const s = await suggestGasLimit(client({ estimate: 30_000n }), { account: FROM, to: TO });
  assert.equal(s.source, "fixed");
  assert.equal(s.gasLimit, 32_250n);
});

test("没有历史统计时用固定 7.5%", async () => {
  const s = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA });
  assert.equal(s.source, "fixed");
  assert.equal(s.gasLimit, 107_500n);
  assert.equal(s.history, null);
});

test("统计里没有这个函数时用固定余量", async () => {
  const s = await suggestGasLimit(client(), { account: FROM, to: TO, data: "0x99999999" }, { stats: stats({ buffer: 0 }), now: NOW });
  assert.equal(s.source, "fixed");
});

test("用量稳定的函数：余量降到下限 1%", async () => {
  const s = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA }, { stats: stats({ buffer: 0 }), now: NOW });
  assert.equal(s.source, "history");
  assert.equal(s.gasLimit, 101_000n);
  assert.ok(s.gasLimit < s.fixedGasLimit);
});

test("波动大的函数：余量比固定值大", async () => {
  const s = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA }, { stats: stats({ buffer: 0.226 }), now: NOW });
  assert.equal(s.source, "history");
  assert.equal(s.gasLimit, 122_600n);
});

test("余量不超过上限 50%", async () => {
  const s = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA }, { stats: stats({ buffer: 0.5 }), maxBuffer: 0.3, now: NOW });
  assert.equal(s.gasLimit, 130_000n);
});

test("历史笔数不足时不采用", async () => {
  const s = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA }, { stats: stats({ buffer: 0, samples: 5 }), now: NOW });
  assert.equal(s.source, "fixed");
});

test("统计过期：不允许把余量调小", async () => {
  const s = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA }, { stats: stats({ buffer: 0, ageSeconds: 7 * 3600 }), now: NOW });
  assert.equal(s.source, "fixed");
  assert.equal(s.gasLimit, 107_500n);
  assert.equal(s.history?.stale, true);
});

test("统计过期：仍允许把余量调大", async () => {
  const s = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA }, { stats: stats({ buffer: 0.3, ageSeconds: 7 * 3600 }), now: NOW });
  assert.equal(s.source, "history-stale");
  assert.equal(s.gasLimit, 130_000n);
});

test("可以指定按较短的间隔取余量", async () => {
  const s = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA }, { stats: stats({ buffer: 0.2 }), lookbackBlocks: 1, now: NOW });
  assert.equal(s.gasLimit, 101_000n); // lookback 1 的余量是 0，取下限
});

test("按输入长度细分默认关闭，打开后才用", async () => {
  const st = stats({ buffer: 0.2, byLenBuffer: 0.05 });
  const coarse = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA }, { stats: st, now: NOW });
  const fine = await suggestGasLimit(client(), { account: FROM, to: TO, data: DATA }, { stats: st, byInputLength: true, now: NOW });
  assert.equal(coarse.gasLimit, 120_000n);
  assert.equal(fine.gasLimit, 105_000n);
  assert.equal(fine.history?.byInputLength, true);
});

test("估算失败时报错，不给建议", async () => {
  const c = client({ estimateGas: async () => { throw new Error("execution reverted"); } });
  await assert.rejects(suggestGasLimit(c, { account: FROM, to: TO, data: DATA }), /execution reverted/);
});

function withRegistry(reading: [bigint, bigint, bigint, boolean]): GasClient {
  return client({ readContract: async () => reading });
}

test("登记合约：完全相同的调用、不低于估算、且更省，才采用", async () => {
  const s = await suggestGasLimit(withRegistry([103_000n, 80_000n, 4n, true]), { account: FROM, to: TO, data: DATA }, { registry: REGISTRY });
  assert.equal(s.source, "registry");
  assert.equal(s.gasLimit, 103_000n);
});

test("登记合约：建议低于估算值时不采用", async () => {
  const s = await suggestGasLimit(withRegistry([90_000n, 70_000n, 4n, true]), { account: FROM, to: TO, data: DATA }, { registry: REGISTRY });
  assert.equal(s.source, "fixed");
  assert.equal(s.gasLimit, 107_500n);
  assert.equal(s.registry?.gasLimit, 90_000n);
});

test("登记合约：不是完全相同的调用时不采用", async () => {
  const s = await suggestGasLimit(withRegistry([103_000n, 80_000n, 4n, false]), { account: FROM, to: TO, data: DATA }, { registry: REGISTRY });
  assert.equal(s.source, "fixed");
});

test("登记合约：比现有建议更高时不采用", async () => {
  const s = await suggestGasLimit(withRegistry([115_000n, 90_000n, 4n, true]), { account: FROM, to: TO, data: DATA }, { registry: REGISTRY });
  assert.equal(s.source, "fixed");
});

test("登记合约读取失败不影响建议", async () => {
  const c = client({ readContract: async () => { throw new Error("rpc down"); } });
  const s = await suggestGasLimit(c, { account: FROM, to: TO, data: DATA }, { registry: REGISTRY });
  assert.equal(s.gasLimit, 107_500n);
});

// 钱包扩展：用一个假的节点记录收到的 eth_sendTransaction 参数
function fakeWallet() {
  const sent: any[] = [];
  const wallet = createWalletClient({
    account: FROM,
    chain: { id: 143, name: "Monad", nativeCurrency: { name: "MON", symbol: "MON", decimals: 18 }, rpcUrls: { default: { http: ["http://localhost"] } } },
    transport: custom({
      async request({ method, params }: { method: string; params: any[] }) {
        if (method === "eth_chainId") return "0x8f";
        if (method === "eth_sendTransaction") {
          sent.push(params[0]);
          return "0x" + "ab".repeat(32);
        }
        throw new Error("unexpected " + method);
      },
    }),
  });
  return { wallet, sent };
}

test("钱包扩展：没写 gas 时自动填建议上限", async () => {
  const { wallet, sent } = fakeWallet();
  let seen: bigint | undefined;
  const w = withSuggestedGas(wallet, client(), { onSuggestion: (s) => (seen = s.gasLimit) });
  await w.sendTransaction({ to: TO, data: DATA });
  assert.equal(BigInt(sent[0].gas), 107_500n);
  assert.equal(seen, 107_500n);
});

test("钱包扩展：调用方自己写了 gas 就不动", async () => {
  const { wallet, sent } = fakeWallet();
  const w = withSuggestedGas(wallet, client({ estimateGas: async () => { throw new Error("不应该被调用"); } }));
  await w.sendTransaction({ to: TO, data: DATA, gas: 500_000n });
  assert.equal(BigInt(sent[0].gas), 500_000n);
});

test("钱包扩展：writeContract 也生效", async () => {
  const { wallet, sent } = fakeWallet();
  const w = withSuggestedGas(wallet, client({ estimate: 200_000n }));
  await w.writeContract({ address: TO, abi: parseAbi(["function crunch(uint256 n)"]), functionName: "crunch", args: [8n] });
  assert.equal(BigInt(sent[0].gas), 215_000n);
});

test("登记合约的 ABI 能解码 suggestFor 的返回值", () => {
  const encoded = encodeFunctionResult({ abi: registryAbi, functionName: "suggestFor", result: [88_313n, 62_427n, 4n, true] });
  assert.equal(encoded, encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "bool" }], [88_313n, 62_427n, 4n, true]));
});
