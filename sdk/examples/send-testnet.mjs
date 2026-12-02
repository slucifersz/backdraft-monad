// 示例：在 Monad 测试网上真发几笔交易，gas 上限由 SDK 自动填。
// 会花一点测试网的 MON。私钥从环境变量 BACKDRAFT_KEY 读，不要写进文件。
//
//   BACKDRAFT_KEY=0x… node examples/send-testnet.mjs
//
// 先运行 pnpm build。

import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { withSuggestedGas } from "../dist/index.js";

const key = process.env.BACKDRAFT_KEY ?? process.env.NEXT_PUBLIC_DEMO_KEY;
if (!key) {
  console.error("缺少环境变量 BACKDRAFT_KEY（测试网私钥）");
  process.exit(1);
}

const chain = defineChain({
  id: 10143,
  name: "Monad Testnet",
  nativeCurrency: { name: "MON", symbol: "MON", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet-rpc.monad.xyz"] } },
});
const DEMO_APP = "0x9097f732659811c4119a28B887ED8f829E11a7A5"; // 演示合约：crunch(n) 的用量随 n 增大
const abi = parseAbi(["function crunch(uint256 n)"]);

const account = privateKeyToAccount(key);
const publicClient = createPublicClient({ chain, transport: http() });
let last;
const wallet = withSuggestedGas(createWalletClient({ account, chain, transport: http() }), publicClient, {
  registry: true,
  onSuggestion: (s) => (last = s),
});

console.log("发送者", account.address);
for (const n of [8n, 20n, 50n]) {
  const hash = await wallet.sendTransaction({ to: DEMO_APP, data: encodeFunctionData({ abi, functionName: "crunch", args: [n] }) });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  const tx = await publicClient.getTransaction({ hash });
  console.log(
    `crunch(${n})  估算 ${last.estimate}  上限 ${tx.gas}（+${(last.buffer * 100).toFixed(1)}%，${last.source}）  ${receipt.status === "success" ? "成功" : "失败"}  ${hash}`,
  );
}
