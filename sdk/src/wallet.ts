// 套在 viem 钱包客户端上：发交易时如果没有写 gas，就自动填建议的上限。
// writeContract 同样生效。

import type { WalletClient } from "viem";
import { sendTransaction, writeContract } from "viem/actions";
import { suggestGasLimit, type GasClient, type GasSuggestion, type SuggestOptions } from "./suggest.ts";

export type WithSuggestedGasOptions = SuggestOptions & {
  /** 每次填好上限后回调一次，方便记录用了什么依据 */
  onSuggestion?: (suggestion: GasSuggestion) => void;
};

export function withSuggestedGas<W extends WalletClient>(wallet: W, publicClient: GasClient, options: WithSuggestedGasOptions = {}): W {
  return wallet.extend((client: any) => {
    const send = async (args: any) => {
      // 调用方自己写了 gas，或者是部署合约（没有 to），就不动
      if (args.gas != null || !args.to) return sendTransaction(client, args);
      const suggestion = await suggestGasLimit(
        publicClient,
        { account: args.account ?? client.account, to: args.to, data: args.data, value: args.value },
        options,
      );
      options.onSuggestion?.(suggestion);
      return sendTransaction(client, { ...args, gas: suggestion.gasLimit });
    };
    // viem 原有的 writeContract 绑定的是旧客户端，这里换成会走上面 send 的版本
    const patched = { ...client, sendTransaction: send };
    return {
      sendTransaction: send,
      writeContract: (args: any) => writeContract(patched, args),
    };
  }) as unknown as W;
}
