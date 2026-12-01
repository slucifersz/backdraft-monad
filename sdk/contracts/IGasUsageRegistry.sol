// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title 链上 Gas 用量登记表的只读接口
/// @notice 合约里没法调用 eth_estimateGas。需要给别的合约设 gas 的合约（跨链执行器、keeper、relayer）
/// 可以通过这个接口读取链上实测过的用量。规范见 docs/MRC-draft-gas-usage-registry.md。
/// 参考实现目前只部署在 Monad 测试网：0xc7c9aA27aBD518AE4E321A91F33d2CB8e4338AbB
interface IGasUsageRegistry {
    struct Stat {
        uint64 last; // 最近一次测得的用量
        uint64 max; // 历史最大用量
        uint64 avg; // 指数移动平均
        uint32 count; // 测量次数
        uint32 updatedAt; // 最近一次测量的区块时间戳
    }

    /// @notice 某个合约某个函数的实测用量
    function stats(address target, bytes4 selector) external view returns (Stat memory);

    /// @notice 建议转发给该调用的 gas：历史最大用量加固定余量；从未测量过则 samples 为 0
    function suggest(address target, bytes4 selector) external view returns (uint256 callGas, uint256 samples);

    /// @notice 直接发送这笔调用时建议设置的交易 gas 上限；从未测量过则返回 0
    function suggestTxGasLimit(address target, bytes calldata data) external view returns (uint256 gasLimit);

    /// @notice 同上，并返回依据。exact 为 true 表示来自完全相同的调用，false 表示来自该函数的历史最大用量
    function suggestFor(address target, bytes calldata data)
        external
        view
        returns (uint256 gasLimit, uint256 maxUsed, uint256 samples, bool exact);

    event Recorded(address indexed target, bytes4 indexed selector, uint256 gasUsed, uint256 maxGas, uint256 samples);
}
