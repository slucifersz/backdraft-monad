import assert from "node:assert/strict";
import { test } from "node:test";
import { bufferOf, buildGroups, buildStatsFile, mergeRuns, pickSamples } from "../scripts/lib.mjs";

// 造一笔抽样交易：est0 是执行时需要的，estX 是旧状态下估算的
const tx = (key, est0, est10, len = 36) => ({ key, groupSize: 100, len, est: { 0: est0, 1: est0, 10: est10 } });
const many = (key, n, est0, est10, len) => Array.from({ length: n }, () => tx(key, est0, est10, len));

test("余量 = 需要过的最大值，限制在 50%", () => {
  const list = [...many("a", 10, 100, 100), tx("a", 130, 100), tx("a", 1000, 100)];
  assert.equal(bufferOf(list, [10])[10].buffer, 0.5);
  assert.equal(bufferOf(list.slice(0, 11), [10])[10].buffer, 0.3);
  assert.equal(bufferOf(list, [10])[10].samples, 12);
});

test("估算值比旧状态下还低时，需要的余量记为 0", () => {
  assert.equal(bufferOf(many("a", 10, 90, 100), [10])[10].buffer, 0);
});

test("历史不足 10 笔不给余量；估算失败的不计入", () => {
  assert.deepEqual(bufferOf(many("a", 9, 100, 100), [10]), {});
  const withFailures = [...many("a", 9, 100, 100), tx("a", null, 100), tx("a", 100, null)];
  assert.deepEqual(bufferOf(withFailures, [10]), {});
});

test("buildGroups 按输入长度细分", () => {
  const g = buildGroups([...many("a", 10, 100, 100, 36), ...many("a", 10, 120, 100, 68)], [10]);
  assert.equal(g.a.lookbacks[10].buffer, 0.2);
  assert.equal(g.a.byLen[36][10].buffer, 0);
  assert.equal(g.a.byLen[68][10].buffer, 0.2);
});

const run = (createdAt, fromBlock, groups) => ({ createdAt, fromBlock, toBlock: fromBlock + 2999, windowSeconds: 900, groups });
const group = (buffer, samples = 120, calls = 1000) => ({ calls, estimateMedian: 100, estimateMax: 120, lookbacks: { 10: { buffer, samples } }, byLen: {} });

test("合并多次运行：余量取最大，笔数相加，函数取并集", () => {
  const merged = mergeRuns([run("", 1, { a: group(0), b: group(0.1) }), run("", 5000, { a: group(0.2), c: group(0.05) })]);
  assert.equal(merged.a.lookbacks[10].buffer, 0.2);
  assert.equal(merged.a.lookbacks[10].samples, 240);
  assert.equal(merged.a.calls, 2000);
  assert.deepEqual(Object.keys(merged).sort(), ["a", "b", "c"]);
});

test("统计文件只保留窗口内的运行，过期的丢掉", () => {
  const previous = {
    lookbackBlocks: [10],
    runs: [run("2026-12-01T00:00:00Z", 1, { old: group(0.4) }), run("2026-12-01T09:00:00Z", 100000, { a: group(0.2) })],
  };
  const stats = buildStatsFile({
    chainId: 143,
    network: "mainnet",
    lookbacks: [10],
    previous,
    run: run("2026-12-01T12:00:00Z", 200000, { a: group(0) }),
  });
  assert.equal(stats.runs.length, 2); // 00:00 的那次超过 6 小时，丢掉
  assert.equal(stats.groups.old, undefined);
  assert.equal(stats.groups.a.lookbacks[10].buffer, 0.2);
  assert.equal(stats.createdAt, "2026-12-01T12:00:00Z");
  assert.equal(stats.fromBlock, 100000);
  assert.equal(stats.windowSeconds, 1800);
});

test("统计文件：上一份的间隔设置不同，或区块有重叠时不合并", () => {
  const base = { chainId: 143, network: "mainnet", lookbacks: [10], run: run("2026-12-01T12:00:00Z", 200000, { a: group(0) }) };
  const otherLookbacks = { lookbackBlocks: [1, 10], runs: [run("2026-12-01T11:00:00Z", 100000, { a: group(0.2) })] };
  assert.equal(buildStatsFile({ ...base, previous: otherLookbacks }).runs.length, 1);
  const overlapping = { lookbackBlocks: [10], runs: [run("2026-12-01T11:59:00Z", 199000, { a: group(0.2) })] };
  assert.equal(buildStatsFile({ ...base, previous: overlapping }).runs.length, 1);
  assert.equal(buildStatsFile({ ...base, previous: null }).runs.length, 1);
});

test("抽样：取笔数最多的组，每组不超过上限", () => {
  const txs = [...Array.from({ length: 50 }, (_, i) => ({ k: "a", i })), ...Array.from({ length: 5 }, (_, i) => ({ k: "b", i })), { k: "c", i: 0 }];
  const picked = pickSamples(txs, (t) => t.k, 2, 10);
  assert.equal(picked.totalGroups, 3);
  assert.deepEqual(picked.top, [{ key: "a", count: 50 }, { key: "b", count: 5 }]);
  assert.equal(picked.samples.filter((t) => t.key === "a").length, 10);
  assert.equal(picked.samples.filter((t) => t.key === "b").length, 5);
  assert.equal(picked.samples[0].groupSize, 50);
});
