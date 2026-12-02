#!/usr/bin/env node
// MCP 服务（stdio）。让 Agent 在发交易前查建议的 gas 上限。
// 三个工具都只读链上数据，不发交易，不需要私钥。
//
//   node dist/mcp.js
//
//   suggest_gas_limit  给一笔调用建议 gas 上限
//   gas_stats          看已统计的函数和它们的余量
//   inspect_contract   给一个合约做 gas 体检（要扫描区块，约一分钟）

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createPublicClient, defineChain, fallback, http, type Address, type Hex } from "viem";
import { z } from "zod";
import { loadStats } from "./node.ts";
import { statsAgeSeconds, type GasStats } from "./stats.ts";
import { suggestGasLimit } from "./suggest.ts";

const NETWORKS = {
  mainnet: { id: 143, name: "Monad", rpcs: ["https://rpc.monad.xyz", "https://rpc1.monad.xyz", "https://monad-mainnet.drpc.org"] },
  testnet: { id: 10143, name: "Monad Testnet", rpcs: ["https://testnet-rpc.monad.xyz", "https://monad-testnet.drpc.org"] },
} as const;
type NetworkName = keyof typeof NETWORKS;

const network = z.enum(["mainnet", "testnet"]).default("mainnet").describe("Monad network");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "a 20-byte hex address");
const hexBytes = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, "hex-encoded bytes");

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }],
});
const fail = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e) }],
});

function clientFor(name: NetworkName) {
  const net = NETWORKS[name];
  const chain = defineChain({
    id: net.id,
    name: net.name,
    nativeCurrency: { name: "MON", symbol: "MON", decimals: 18 },
    rpcUrls: { default: { http: [...net.rpcs] } },
  });
  return createPublicClient({ chain, transport: fallback(net.rpcs.map((u) => http(u, { timeout: 10_000 }))) });
}

// 统计文件 10 分钟内不重复取
const cache = new Map<number, { at: number; stats: GasStats | null }>();
async function statsFor(chainId: number) {
  const hit = cache.get(chainId);
  if (hit && Date.now() - hit.at < 600_000) return hit.stats;
  const stats = await loadStats(chainId);
  cache.set(chainId, { at: Date.now(), stats });
  return stats;
}

const server = new McpServer({ name: "backdraft-gas", version: "0.1.0" });

server.registerTool(
  "suggest_gas_limit",
  {
    title: "Suggest a gas limit for a Monad transaction",
    description:
      "Monad charges for the full gas limit, not for gas used, and a failed transaction is still charged the full limit. Call this before sending a transaction: it runs eth_estimateGas and adds a buffer based on how much this contract function's gas need has drifted historically (fixed 7.5% when there is no history). Returns gasLimit, the estimate, the buffer and what it is based on. Read-only; sends nothing. Fails if the call would revert.",
    inputSchema: {
      network,
      to: address.describe("Contract (or recipient) address"),
      data: hexBytes.default("0x").describe("Calldata"),
      from: address.optional().describe("Sender address; gas often depends on the caller"),
      value: z.string().regex(/^\d+$/).optional().describe("Value in wei, as a decimal string"),
      registry: z.boolean().default(false).describe("Also read the on-chain gas usage registry (testnet only)"),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ network, to, data, from, value, registry }) => {
    try {
      const net = NETWORKS[network];
      const s = await suggestGasLimit(
        clientFor(network),
        { account: from as Address | undefined, to: to as Address, data: data as Hex, value: value ? BigInt(value) : undefined },
        { stats: await statsFor(net.id), registry },
      );
      return text(s);
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "gas_stats",
  {
    title: "List per-function gas buffers",
    description:
      "List the contract functions that have history-based gas buffers on Monad, with call counts, median estimate and the buffer each one has needed. Optionally filter by contract address. Read-only.",
    inputSchema: { network, contract: address.optional().describe("Only show functions of this contract") },
    annotations: { readOnlyHint: true },
  },
  async ({ network, contract }) => {
    try {
      const stats = await statsFor(NETWORKS[network].id);
      if (!stats) return text({ network, groups: [], note: "no stats available for this network" });
      const lookback = String(Math.max(...stats.lookbackBlocks));
      const groups = Object.entries(stats.groups)
        .filter(([key]) => !contract || key.startsWith(contract.toLowerCase()))
        .sort((a, b) => b[1].calls - a[1].calls)
        .map(([key, g]) => ({
          contract: key.split(":")[0],
          selector: key.split(":")[1],
          calls: g.calls,
          estimateMedian: g.estimateMedian,
          buffer: g.lookbacks[lookback]?.buffer ?? null,
          samples: g.lookbacks[lookback]?.samples ?? 0,
        }));
      return text({
        network,
        fromBlock: stats.fromBlock,
        toBlock: stats.toBlock,
        coveredSeconds: stats.windowSeconds,
        ageSeconds: Math.round(statsAgeSeconds(stats)),
        lookbackBlocks: Number(lookback),
        groups,
      });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "inspect_contract",
  {
    title: "Gas check-up for a contract",
    description:
      "Scan recent Monad blocks for calls to a contract (or sent by an address) and report, per function: the gas limits senders set, the re-estimated gas need, the share of gas paid for but unused, a suggested buffer, and the fee overpaid in the window. Takes about a minute for 500 blocks. Read-only. Numbers are based on re-estimation, not measured gas usage.",
    inputSchema: {
      network,
      contract: address.optional().describe("Contract to inspect (calls sent to it)"),
      sender: address.optional().describe("Or: an address whose outgoing contract calls to inspect"),
      blocks: z.number().int().min(50).max(3000).default(500).describe("How many recent blocks to scan"),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ network, contract, sender, blocks }) => {
    if (!contract === !sender) return fail(new Error("pass exactly one of contract or sender"));
    const script = fileURLToPath(new URL("../scripts/inspect.mjs", import.meta.url));
    const args = [script, "--network", network, "--blocks", String(blocks), "--json", contract ? "--contract" : "--sender", (contract ?? sender)!];
    return new Promise((resolve) => {
      const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("error", (e) => resolve(fail(e)));
      child.on("close", (code) => {
        if (code !== 0) return resolve(fail(new Error(`inspect exited with code ${code}`)));
        try {
          resolve(text(JSON.parse(out)));
        } catch {
          resolve(text({ note: out.trim() }));
        }
      });
    });
  },
);

await server.connect(new StdioServerTransport());
