import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expandSnapshotPayload } from "../hero-stats-format.mjs";

async function readExpandedJson(filePath) {
  return expandSnapshotPayload(JSON.parse(await readFile(filePath, "utf8")));
}

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "..");
const COLLECTOR = resolve(REPO_ROOT, "fetch-hero-stats.mjs");
const TEST_DATE = "2099-01-01";
const MOCK_MODE = process.env.COLLECTOR_RQ_MOCK_MODE;
const AXES = ["input", "map", "region", "role", "rq", "tier"];
const TIERS = ["All", "Bronze", "Silver", "Gold", "Platinum", "Emerald", "Diamond", "Master", "Grandmaster"];
const FILTERS_PER_INPUT_MAP_REGION = 1 + TIERS.length;
const FILTERS_PER_INPUT_MAP = FILTERS_PER_INPUT_MAP_REGION * 3;
const DEFAULT_TEST_GROUP_COUNT = 2;
const DEFAULT_TEST_LIMIT = FILTERS_PER_INPUT_MAP_REGION * DEFAULT_TEST_GROUP_COUNT;
const TOTAL_FILTER_COUNT = 2 * 32 * 3 * FILTERS_PER_INPUT_MAP_REGION;
const METRIC_CASES = [
  ...[-1, 100.01, -Infinity, Infinity, NaN, "-1", "-0", "-0.0%", "100.01", "Infinity", "-Infinity", "NaN",
    "50garbage", "50%garbage", "", " ", "%", "--", "0x10", "1e1", "0b1", null, undefined, true, false, [], {}, ["50"]]
    .map((value) => ({ value, expected: null })),
  ...[0, -0, 100, "0", "100", "25.5%", " 42 % ", "12.5"]
    .map((value) => ({ value, expected: Object.is(value, -0) ? 0 : Number(String(value).trim().replace(/%$/, "")) })),
];

if (MOCK_MODE) {
  let requestCount = 0;
  let probeFailedOnce = false;
  const missingSelectionSeen = new Set();
  const mismatchSeen = new Set();
  const requestsByUrl = new Map();
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const officialRq = url.searchParams.get("rq");
    requestCount += 1;
    console.log(`[mock-fetch] ${requestCount} rq=${officialRq}`);
    const urlAttempts = (requestsByUrl.get(url.href) ?? 0) + 1;
    requestsByUrl.set(url.href, urlAttempts);

    // 中断可能な応答遅延。収集側の AbortController によるタイムアウトをそのまま再現する。
    const respondAfter = (ms) => new Promise((resolve, reject) => {
      const signal = init.signal;
      const timer = setTimeout(resolve, ms);
      if (!signal) return;
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException("aborted", "AbortError"));
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    if (MOCK_MODE === "latency") {
      console.log(`[mock-start] ${Date.now()}`);
      await respondAfter(300);
    }
    // Bronze だけ常に300msかかる。第1パスの短いタイムアウトでは落ち、第2パスでは回復する。
    if (MOCK_MODE === "slow-bronze" && url.searchParams.get("tier") === "Bronze") {
      await respondAfter(300);
    }
    // 公式側で特定の低サンプル条件だけ永続的に応答しない状態 (2026-12-11〜の 504 を再現)。
    if (
      MOCK_MODE === "timeout-antarctic-asia-gm" &&
      url.searchParams.get("map") === "antarctic-peninsula" &&
      url.searchParams.get("region") === "Asia" &&
      url.searchParams.get("tier") === "Grandmaster"
    ) {
      await respondAfter(10_000);
    }
    // 判定用 all-maps の1条件が初回だけ応答しない (不調時間帯の散発タイムアウト)。
    if (
      MOCK_MODE === "early-timeout-once" &&
      urlAttempts === 1 &&
      url.searchParams.get("map") === "all-maps" &&
      url.searchParams.get("region") === "Europe" &&
      url.searchParams.get("tier") === "Silver"
    ) {
      await respondAfter(10_000);
    }

    if (MOCK_MODE === "timeout") {
      return await new Promise((_, reject) => {
        const signal = init.signal;
        if (!signal) return;
        const abort = () => reject(signal.reason ?? new DOMException("aborted", "AbortError"));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    }

    const supportedRankedRq = MOCK_MODE === "valid-rq1" || MOCK_MODE.includes("probe-rq1")
      ? "1"
      : MOCK_MODE.startsWith("mid-run-rq-flip")
        ? (requestCount <= 10 ? "2" : "1")
        : MOCK_MODE.startsWith("pass2-rq-flip")
          ? (requestCount <= 100 ? "2" : "1")
          : ["fallback", "timeout"].includes(MOCK_MODE) ? null : "2";
    const isRanked = officialRq === supportedRankedRq;
    // 途中切替の再探査 (rq=1 への最初のリクエスト) だけが一時的に失敗する。
    if (MOCK_MODE.endsWith("-probe-504") && officialRq === "1" && !probeFailedOnce) {
      probeFailedOnce = true;
      return new Response("gateway timeout", { status: 504 });
    }
    const tierIndex = Math.max(0, TIERS.indexOf(url.searchParams.get("tier")));
    const selected = Object.fromEntries(AXES.map((axis) => [axis, url.searchParams.get(axis)]));

    if (officialRq !== "0" && !isRanked) {
      selected.rq = "0";
      if (MOCK_MODE === "mid-run-rq-flip-with-tier-reset") selected.tier = "All";
    }
    const probeTarget = officialRq !== "0" &&
      url.searchParams.get("region") === "Americas" && url.searchParams.get("tier") === "All";
    if (MOCK_MODE === "probe-transport-persistent" && probeTarget) throw new Error("mock transport failure");
    // 初回パス (同URL 3回) だけ失敗し、第2パスで回復する探査フィルタ。
    if (MOCK_MODE === "probe-transport-first-pass" && probeTarget && urlAttempts <= 3) {
      throw new Error("mock transport failure");
    }
    const targetKey = `${url.searchParams.get("map")}|${url.searchParams.get("region")}|${url.searchParams.get("tier")}`;
    const mismatchTarget = url.searchParams.get("region") === "Asia" && url.searchParams.get("tier") === "Grandmaster";
    if (MOCK_MODE === "mismatch-then-transport" && mismatchTarget && urlAttempts >= 2) {
      return new Response("bad gateway", { status: 502 });
    }
    if (MOCK_MODE === "http-502-stalled-cancel" && mismatchTarget) {
      return {
        ok: false,
        status: 502,
        body: { cancel: () => new Promise(() => {}) },
      };
    }
    if (MOCK_MODE === "primitive-rejection" && mismatchTarget) {
      throw "raw socket reset";
    }
    if (MOCK_MODE === "frozen-error-rejection" && mismatchTarget) {
      throw Object.freeze(new Error("frozen transport error"));
    }
    if (MOCK_MODE === "start-outage-all-fail") {
      throw new Error("outage transport error");
    }
    if (MOCK_MODE === "http-429-retry-after" && probeTarget && urlAttempts === 1) {
      return new Response("too many requests", {
        status: 429,
        headers: { "Retry-After": "1" },
      });
    }
    if (MOCK_MODE === "http-429-pass1-nonprobe" && url.searchParams.get("tier") === "Bronze" && urlAttempts === 1) {
      return new Response("too many requests", {
        status: 429,
        headers: { "Retry-After": "1" },
      });
    }
    if (MOCK_MODE === "fetch-failed-with-cause" && mismatchTarget) {
      const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      throw new TypeError("fetch failed", { cause });
    }
    if (
      MOCK_MODE.startsWith("pass2-rq-flip") &&
      requestCount <= 100 &&
      officialRq !== "0" &&
      url.searchParams.get("map") === "antarctic-peninsula" &&
      url.searchParams.get("region") === "Americas" &&
      ["Bronze", "Silver", "Gold", "Platinum", "Emerald"].includes(url.searchParams.get("tier"))
    ) {
      return new Response("bad gateway", { status: 502 });
    }
    const selectionMismatch =
      (MOCK_MODE === "selection-mismatch-persistent" && mismatchTarget) ||
      (MOCK_MODE === "mismatch-then-transport" && mismatchTarget && urlAttempts === 1) ||
      (MOCK_MODE === "probe-confirmed-then-mismatch" && probeTarget && officialRq === "2" && urlAttempts === 2) ||
      (MOCK_MODE === "selection-mismatch-once" && mismatchTarget && !mismatchSeen.has(targetKey)) ||
      (MOCK_MODE === "selection-mismatch-systemic" && officialRq !== "0" && url.searchParams.get("region") !== "Americas");
    if (selectionMismatch) {
      mismatchSeen.add(targetKey);
      // 2026-10-28 run 40664679407 と同じ形: 要求と無関係に既定ビュー (all-maps / rq=0) が返る。
      selected.map = "all-maps";
      selected.rq = "0";
    }
    const missingWholeMap =
      MOCK_MODE === "missing-all-maps" && ["Asia", "Europe"].includes(url.searchParams.get("region"));
    const missingSingleMap =
      MOCK_MODE === "missing-map" && isRanked && url.searchParams.get("map") === "antarctic-peninsula" &&
      ["Asia", "Europe"].includes(url.searchParams.get("region"));
    const missingGrandmaster =
      url.searchParams.get("tier") === "Grandmaster" &&
      ((MOCK_MODE === "missing-selected-once" && url.searchParams.get("region") === "Asia" && !missingSelectionSeen.has(targetKey)) ||
        (MOCK_MODE === "missing-selected-persistent" && url.searchParams.get("region") === "Asia") ||
        (MOCK_MODE === "missing-selected-axis" && ["Asia", "Europe"].includes(url.searchParams.get("region"))));
    const missingSelectionTarget = missingSingleMap ||
      isRanked && url.searchParams.get("map") === "all-maps" && (
        missingWholeMap ||
        missingGrandmaster ||
        (MOCK_MODE === "probe-missing-selected-first-pass" && probeTarget && urlAttempts <= 3) ||
        (MOCK_MODE === "probe-missing-selected-persistent" && probeTarget) ||
        (MOCK_MODE === "tier-collapsed-without-all" && url.searchParams.get("region") === "Asia" && url.searchParams.get("tier") === "All")
      );
    if (missingSelectionTarget) missingSelectionSeen.add(targetKey);

    const collapsedTierValues = MOCK_MODE === "tier-collapsed-without-all" && url.searchParams.get("region") === "Asia";
    const allNullLowSample =
      MOCK_MODE === "all-null-low-sample-region" &&
      url.searchParams.get("map") === "antarctic-peninsula" &&
      url.searchParams.get("region") === "Asia";
    const cells = {
      name: "Ana",
      winrate: allNullLowSample ? -1 : isRanked ? (collapsedTierValues ? 50 : 50 + tierIndex / 10) : 45,
      pickrate: allNullLowSample ? -1 : isRanked ? (collapsedTierValues ? 10 : 10 + tierIndex / 10) : 5,
      banrate: allNullLowSample ? -1 : isRanked ? 1 : MOCK_MODE === "dry-null-ban" ? null : 0,
    };
    if (MOCK_MODE === "missing-metrics" && url.searchParams.get("tier") === "Grandmaster") {
      cells.winrate = "--";
      cells.pickrate = "--";
      if (isRanked) cells.banrate = "--";
    }

    const missingHeroTarget =
      MOCK_MODE === "missing-hero" &&
      isRanked &&
      url.searchParams.get("map") === "all-maps" &&
      url.searchParams.get("tier") === "Grandmaster";

    const body = {
      rates: {
        rates: [
          {
            id: "ana",
            cells,
          },
          ...(!missingHeroTarget
            ? [{
                id: "mercy",
                cells: allNullLowSample
                  ? { name: "Mercy", winrate: -1, pickrate: -1, banrate: -1 }
                  : { name: "Mercy", winrate: 50, pickrate: 10, banrate: isRanked ? 1 : 0 },
              }]
            : []),
        ],
        extrema: {},
        ...(missingSelectionTarget ||
          (MOCK_MODE === "probe-rq1-retried-rejection" && probeTarget && officialRq === "2" && urlAttempts < 3)
          ? {}
          : MOCK_MODE === "array-selected-persistent" && mismatchTarget
            ? { selected: [] }
            : MOCK_MODE === "probe-blank-selected-persistent" && probeTarget
              ? { selected: {} }
              : MOCK_MODE === "array-axis-selected-persistent" && mismatchTarget
                ? { selected: { ...selected, rq: [selected.rq] } }
                : { selected }),
      },
      columns: [],
    };

    const parseTarget = isRanked &&
      (MOCK_MODE.startsWith("probe-") ? probeTarget :
        url.searchParams.get("region") === "Asia" && url.searchParams.get("tier") === "Grandmaster");
    if (MOCK_MODE === "probe-confirmed-then-mismatch" && probeTarget && officialRq === "2" && urlAttempts === 1) {
      body.rates.rates = [];
    }
    if (MOCK_MODE === "blank-row-id-persistent" && mismatchTarget) {
      body.rates.rates.push({ id: "   ", cells });
    }
    if (parseTarget && (MOCK_MODE.includes("persistent") || MOCK_MODE.includes("retried-rejection") ||
        (MOCK_MODE.includes("transient") && urlAttempts < 3))) {
      if (MOCK_MODE.includes("empty") || MOCK_MODE === "probe-rq1-retried-rejection") body.rates.rates = [];
      if (MOCK_MODE.includes("missing-row-id")) body.rates.rates.push({ cells });
    }
    if (MOCK_MODE === "metric-normalization") {
      body.rates.rates.push(...METRIC_CASES.map(({ value }, index) => ({
        id: `metric-${index}`,
        cells: parseTarget ? { winrate: value, pickrate: value, banrate: value } :
          { winrate: 50, pickrate: 10, banrate: isRanked ? 1 : 0 },
      })));
      // JSON cannot encode NaN/Infinity; json() also exercises the numeric guard directly.
      return { ok: true, json: async () => body };
    }

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  };
} else {
  function runCollector(
    mode,
    outDir,
    { limit = DEFAULT_TEST_LIMIT, fetchTimeoutMs, envExtra = {}, extraArgs = [], delayMs = 0 } = {}
  ) {
    return spawnSync(
      process.execPath,
      ["--import", pathToFileURL(THIS_FILE).href, COLLECTOR, `--limit=${limit}`, `--delay-ms=${delayMs}`, ...extraArgs],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          COLLECTOR_RQ_MOCK_MODE: mode,
          STATS_DATE_OVERRIDE: TEST_DATE,
          STATS_OUT_DIR: outDir,
          ...(fetchTimeoutMs ? { STATS_FETCH_TIMEOUT_MS: String(fetchTimeoutMs) } : {}),
          ...envExtra,
        },
        timeout: 6000,
      }
    );
  }

  async function assertSelectedRankedRq(mode, expectedRq, expectedRequestCount) {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-rq-"));
    try {
      const result = runCollector(mode, outDir);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, new RegExp(`公式競技モードを rq=${expectedRq} で確定`));
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, expectedRequestCount);

      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.totalFilterCount, TOTAL_FILTER_COUNT);
      // Watchpoint: Grímsvötn は公式 value "grimsvotn" (接頭辞なし) で収集する。
      assert.ok(payload.filterPlan.maps.includes("grimsvotn"));
      assert.ok(!payload.filterPlan.maps.includes("watchpoint-grimsvotn"));
      assert.deepEqual(payload.filterPlan.modeTiers[1].tiers, TIERS);
      assert.equal(payload.filterPlan.capturedFilterCount, DEFAULT_TEST_LIMIT);
      assert.equal(payload.filterPlan.failedFilterCount, 0);

      const quickPlay = payload.snapshots.filter((snapshot) => snapshot.filters.rq === "0");
      const ranked = payload.snapshots.filter((snapshot) => snapshot.filters.rq === "2");
      assert.equal(quickPlay.length, DEFAULT_TEST_GROUP_COUNT);
      assert.equal(ranked.length, TIERS.length * DEFAULT_TEST_GROUP_COUNT);
      assert.ok(quickPlay.every((snapshot) => new URL(snapshot.url).searchParams.get("rq") === "0"));
      assert.ok(ranked.every((snapshot) => new URL(snapshot.url).searchParams.get("rq") === expectedRq));

      const firstRankedGroup = ranked.filter(
        (snapshot) =>
          snapshot.filters.input === "PC" &&
          snapshot.filters.map === "all-maps" &&
          snapshot.filters.region === "Americas"
      );
      assert.deepEqual(firstRankedGroup.map((snapshot) => snapshot.filters.tier), TIERS);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }

  test("includes Emerald and uses official rq=2 while preserving canonical rq=2", async () => {
    await assertSelectedRankedRq("valid-rq2", "2", DEFAULT_TEST_LIMIT);
  });

  test("falls back to official rq=1 when rq=2 is rejected while preserving canonical rq=2", async () => {
    await assertSelectedRankedRq("valid-rq1", "1", DEFAULT_TEST_LIMIT + 1);
  });

  test("aborts when every official competitive rq candidate is rejected", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-rq-fallback-"));
    try {
      const result = runCollector("fallback", outDir);
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /公式競技モードを確定できません/);
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 3);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("times out a stalled official request after three attempts without saving", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-timeout-"));
    try {
      const result = runCollector("timeout", outDir, { limit: 1, fetchTimeoutMs: 10 });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}\n${result.error ?? ""}`);
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 3);
      assert.match(result.stderr, /公式API応答待ちが 10ms を超えました/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("retries a transient missing rates.selected response and saves the complete set", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-selected-retry-"));
    try {
      const limit = FILTERS_PER_INPUT_MAP_REGION * 3;
      const result = runCollector("missing-selected-once", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /再試行成功/);
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, limit + 1);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, limit);
      assert.equal(payload.filterPlan.failedFilterCount, 0);
      assert.equal(payload.collectionQuality.status, "complete");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("keeps a persistent missing-selected filter out of a partial snapshot", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-selected-partial-"));
    try {
      const limit = FILTERS_PER_INPUT_MAP_REGION * 3;
      const result = runCollector("missing-selected-persistent", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, limit + 2);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, limit - 1);
      assert.equal(payload.filterPlan.failedFilterCount, 1);
      assert.equal(payload.collectionQuality.status, "partial");
      assert.equal(payload.collectionQuality.failedFilters[0].code, "missing-selected");
      assert.equal(payload.collectionQuality.failedFilters[0].attempts, 3);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("preserves null metric values and records incomplete heroes", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-missing-metrics-"));
    try {
      const result = runCollector("missing-metrics", outDir, { limit: 18 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      const affected = payload.snapshots.find((snapshot) => snapshot.filters.tier === "Grandmaster");
      assert.equal(affected.heroes.ana.win, null);
      assert.equal(affected.heroes.ana.pick, null);
      assert.equal(affected.heroes.ana.ban, null);
      assert.equal(payload.collectionQuality.status, "partial");
      assert.ok(payload.collectionQuality.missingMetricCount >= 3);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("normalizes invalid percentages to null while preserving zero, 100, and valid strings", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-metric-range-"));
    try {
      const result = runCollector("metric-normalization", outDir, { limit: 30 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      const affected = payload.snapshots.find((snapshot) =>
        snapshot.filters.region === "Asia" && snapshot.filters.tier === "Grandmaster");
      assert.equal(affected.heroCount, METRIC_CASES.length + 2);
      for (const [index, { value, expected }] of METRIC_CASES.entries()) {
        assert.deepEqual(affected.heroes[`metric-${index}`],
          { win: expected, pick: expected, ban: expected }, `metric input ${String(value)}`);
      }
      assert.equal(payload.collectionQuality.status, "partial");
      assert.equal(payload.collectionQuality.incompleteSnapshotCount, 1);
      assert.equal(payload.collectionQuality.missingMetricCount,
        METRIC_CASES.filter(({ expected }) => expected === null).length * 3);
      assert.equal(payload.collectionQuality.failedFilters.length, 0);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  for (const mode of ["empty-rates-transient", "missing-row-id-transient", "probe-empty-transient"]) {
    test(`recovers ${mode} on the third actual request`, async () => {
      const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-parse-retry-"));
      try {
        const limit = 30;
        const result = runCollector(mode, outDir, { limit });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, limit + 2);
        if (!mode.startsWith("probe-")) assert.match(result.stdout, /再試行成功/);
        assert.doesNotMatch(result.stdout, /rq=1/);
        const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
        assert.equal(payload.filterPlan.capturedFilterCount, limit);
        assert.equal(payload.collectionQuality.status, "complete");
        assert.equal(payload.collectionQuality.failedFilters.length, 0);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    });
  }

  for (const [mode, code, attempts, extraRequests] of [
    ["empty-rates-persistent", "empty-rates", 3, 2],
    ["missing-row-id-persistent", "missing-row-id", 3, 2],
    ["probe-empty-persistent", "empty-rates", 5, 4],
    ["probe-transport-persistent", "request", 5, 4],
    ["probe-rq1-empty-persistent", "empty-rates", 6, 5],
    ["probe-rq1-retried-rejection", "empty-rates", 8, 7],
  ]) {
    test(`records actual attempts for ${mode}`, async () => {
      const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-parse-partial-"));
      try {
        const limit = 30;
        const result = runCollector(mode, outDir, { limit });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, limit + extraRequests);
        if (!mode.includes("rq1")) assert.doesNotMatch(result.stdout, /rq=1/);
        const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
        assert.equal(payload.filterPlan.capturedFilterCount, limit - 1);
        assert.equal(payload.collectionQuality.status, "partial");
        assert.equal(payload.collectionQuality.failedFilters.length, 1);
        assert.equal(payload.collectionQuality.failedFilters[0].code, code);
        assert.equal(payload.collectionQuality.failedFilters[0].attempts, attempts);
        const expectedRq = mode.includes("rq1") ? "1" : "2";
        assert.ok(payload.snapshots.filter((snapshot) => snapshot.filters.rq === "2")
          .every((snapshot) => new URL(snapshot.url).searchParams.get("rq") === expectedRq));
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    });
  }

  test("recovers a transient selection mismatch on the retry pass and saves the complete set", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-selection-mismatch-once-"));
    try {
      const limit = 30;
      const result = runCollector("selection-mismatch-once", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /選択値が要求と不一致/);
      assert.match(result.stdout, /再試行: 1 フィルタ/);
      assert.match(result.stdout, /再試行成功/);
      // 再試行は失敗した1条件だけ: 初回 limit 件 + 再試行 1 件
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, limit + 1);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, limit);
      assert.equal(payload.filterPlan.failedFilterCount, 0);
      assert.equal(payload.collectionQuality.status, "complete");
      // 第2パスで回復したフィルタも末尾ではなくフィルタ定義順の位置に保存される。
      assert.deepEqual(
        payload.snapshots.map(({ filters }) => `${filters.region}|${filters.rq}|${filters.tier}`),
        ["Americas", "Asia", "Europe"].flatMap((region) => [
          `${region}|0|All`,
          ...TIERS.map((tier) => `${region}|2|${tier}`),
        ])
      );
      const recovered = payload.snapshots.find(
        (snapshot) => snapshot.filters.region === "Asia" && snapshot.filters.tier === "Grandmaster"
      );
      assert.equal(recovered.filters.rq, "2");
      assert.equal(new URL(recovered.url).searchParams.get("rq"), "2");
      assert.equal(recovered.heroes.ana.ban, 1);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("records a persistent selection mismatch as a failed filter without aborting the run", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-selection-mismatch-persistent-"));
    try {
      const limit = 30;
      const result = runCollector("selection-mismatch-persistent", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /選択値が要求と不一致/);
      assert.match(result.stderr, /再試行後も取得失敗/);
      // 初回1回 + 第2パスで最大2回 = 3回 (missing-selected と同じ)
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, limit + 2);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, limit - 1);
      assert.equal(payload.filterPlan.failedFilterCount, 1);
      assert.equal(payload.collectionQuality.status, "partial");
      assert.equal(payload.collectionQuality.failedFilters.length, 1);
      const [failed] = payload.collectionQuality.failedFilters;
      assert.equal(failed.code, "selection-mismatch");
      assert.equal(failed.attempts, 3);
      assert.deepEqual(
        { region: failed.filter.region, tier: failed.filter.tier, rq: failed.filter.rq },
        { region: "Asia", tier: "Grandmaster", rq: "2" }
      );
      assert.match(failed.message, /rq: requested="2", selected="0"/);
      // 不一致の応答は保存されない
      assert.ok(!payload.snapshots.some(
        (snapshot) => snapshot.filters.region === "Asia" && snapshot.filters.tier === "Grandmaster"
      ));
      assert.ok(payload.snapshots.every((snapshot) => snapshot.filters.rq !== "2" || snapshot.heroes.ana.ban === 1));
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("aborts without retrying when selection mismatches exceed the failure threshold", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-selection-mismatch-systemic-"));
    try {
      // limit 30 → 失敗閾値 floor(30 * 0.05) = 1 件。Americas 10 件成功後、Asia の競技 2 件目で閾値超過。
      const result = runCollector("selection-mismatch-systemic", outDir, { limit: 30 });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /選択値の不一致が 2 件に達し、失敗閾値 1 件/);
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 13);
      assert.doesNotMatch(result.stdout, /再試行:/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("records a hero row missing from only some filters", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-missing-hero-"));
    try {
      const result = runCollector("missing-hero", outDir, { limit: 18 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.ok(payload.collectionQuality.heroUniverse.includes("mercy"));
      assert.ok(
        payload.collectionQuality.incompleteSnapshots.some((issue) => issue.missingHeroes.includes("mercy"))
      );
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("rejects a severe hero-row drop against the previous snapshot", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-hero-coverage-"));
    try {
      await writeFile(
        join(outDir, "2098-12-31.json"),
        JSON.stringify({ snapshots: [{ heroes: { ana: {}, mercy: {}, genji: {} } }] }),
        "utf8"
      );
      const result = runCollector("missing-hero", outDir, { limit: 18 });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /ヒーロー行の欠損を検知/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("rejects axis-concentrated missing filters even within the global failure rate", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-axis-coverage-"));
    try {
      const result = runCollector("missing-selected-axis", outDir, {
        limit: FILTERS_PER_INPUT_MAP_REGION * 3,
      });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /部分欠損の偏りを検知/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("quarantines an incomplete map and saves the remaining maps within the global limit", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-map-quarantine-"));
    try {
      const limit = FILTERS_PER_INPUT_MAP * 20;
      const result = runCollector("missing-map", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /品質基準未満の 1 マップを全体隔離/);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, limit - FILTERS_PER_INPUT_MAP);
      assert.equal(payload.filterPlan.failedFilterCount, FILTERS_PER_INPUT_MAP);
      assert.equal(payload.filterPlan.quarantinedMapCount, 1);
      assert.equal(payload.collectionQuality.quarantinedMaps[0].map, "antarctic-peninsula");
      assert.ok(payload.snapshots.every((snapshot) => snapshot.filters.map !== "antarctic-peninsula"));
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("aborts instead of saving a snapshot without all-maps", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-all-maps-incomplete-"));
    try {
      const result = runCollector("missing-all-maps", outDir, { limit: FILTERS_PER_INPUT_MAP * 20 });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /all-maps の取得率が品質基準未満です \(取得 12\/30\)/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("re-probes the competitive rq on the retry pass instead of requesting rq=null", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-probe-retry-"));
    try {
      // QP 1件 + 競技 1件 (= 探査フィルタ)。探査が通信失敗すると競技 rq が未確定のまま第2パスへ進む。
      const result = runCollector("probe-transport-first-pass", outDir, { limit: 2 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.doesNotMatch(result.stdout, /rq=null/);
      assert.match(result.stdout, /再試行成功/);
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 5);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, 2);
      assert.equal(payload.filterPlan.failedFilterCount, 0);
      const ranked = payload.snapshots.find((snapshot) => snapshot.filters.rq === "2");
      assert.equal(new URL(ranked.url).searchParams.get("rq"), "2");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("dedupes identical data even when the previous run recovered filters on the retry pass", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-dedupe-retry-order-"));
    try {
      const first = runCollector("selection-mismatch-once", outDir, { limit: 30 });
      assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
      await rename(join(outDir, `${TEST_DATE}.json`), join(outDir, "2098-12-31.json"));

      const second = runCollector("valid-rq2", outDir, { limit: 30 });
      assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
      assert.match(second.stdout, /重複排除/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("dedupe ignores snapshot order and official rq in urls but not data changes", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-dedupe-legacy-"));
    try {
      const first = runCollector("valid-rq2", outDir, { limit: 30 });
      assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
      const todayPath = join(outDir, `${TEST_DATE}.json`);
      const previousPath = join(outDir, "2098-12-31.json");
      const payload = await readExpandedJson(todayPath);
      await rm(todayPath);

      // 過去ファイルの形: 第2パス回復分が末尾に並び、公式競技 rq=1 の日の url を持つ。
      payload.snapshots.reverse();
      for (const snapshot of payload.snapshots) snapshot.url = snapshot.url.replace("rq=2", "rq=1");
      await writeFile(previousPath, JSON.stringify(payload), "utf8");
      const same = runCollector("valid-rq2", outDir, { limit: 30 });
      assert.equal(same.status, 0, `${same.stdout}\n${same.stderr}`);
      assert.match(same.stdout, /重複排除/);
      await assert.rejects(readFile(todayPath, "utf8"), { code: "ENOENT" });

      payload.snapshots[0].heroes.ana.win = 12.3;
      await writeFile(previousPath, JSON.stringify(payload), "utf8");
      const changed = runCollector("valid-rq2", outDir, { limit: 30 });
      assert.equal(changed.status, 0, `${changed.stdout}\n${changed.stderr}`);
      assert.doesNotMatch(changed.stdout, /重複排除/);
      await readFile(todayPath, "utf8");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  for (const value of ["abc", "-1", "1.5"]) {
    test(`rejects invalid STATS_FETCH_DELAY_MS=${value} instead of disabling the delay`, async () => {
      const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-delay-"));
      try {
        const result = runCollector("valid-rq2", outDir, { limit: 1, envExtra: { STATS_FETCH_DELAY_MS: value } });
        assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stderr, /STATS_FETCH_DELAY_MS must be a non-negative integer/);
        assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 0);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    });
  }

  test("queues missing-selected on the first competitive probe instead of aborting the whole run", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-probe-missing-selected-"));
    try {
      const limit = 30;
      const recovered = runCollector("probe-missing-selected-first-pass", outDir, { limit });
      assert.equal(recovered.status, 0, `${recovered.stdout}\n${recovered.stderr}`);
      assert.match(recovered.stdout, /再試行成功/);
      const recoveredPayload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(recoveredPayload.filterPlan.capturedFilterCount, limit);
      assert.equal(recoveredPayload.collectionQuality.status, "complete");
      await rm(join(outDir, `${TEST_DATE}.json`));

      const persistent = runCollector("probe-missing-selected-persistent", outDir, { limit });
      assert.equal(persistent.status, 0, `${persistent.stdout}\n${persistent.stderr}`);
      const persistentPayload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(persistentPayload.filterPlan.capturedFilterCount, limit - 1);
      assert.equal(persistentPayload.collectionQuality.failedFilters.length, 1);
      assert.equal(persistentPayload.collectionQuality.failedFilters[0].code, "missing-selected");
      assert.equal(persistentPayload.collectionQuality.failedFilters[0].attempts, 5);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("keeps confirmed competitive rq when a later probe retry hits selection mismatch", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-probe-confirmed-mismatch-"));
    try {
      const limit = 30;
      const result = runCollector("probe-confirmed-then-mismatch", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.doesNotMatch(result.stdout, /rq=1/);
      assert.match(result.stdout, /再試行成功/);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, limit);
      assert.equal(payload.collectionQuality.status, "complete");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("updates failure.code to request when pass 2 fails with a transport error after pass 1 selection mismatch", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-retry-code-update-"));
    try {
      const limit = 30;
      const result = runCollector("mismatch-then-transport", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.collectionQuality.failedFilters.length, 1);
      assert.equal(payload.collectionQuality.failedFilters[0].code, "request");
      assert.match(payload.collectionQuality.failedFilters[0].message, /HTTP 502/);
      assert.equal(payload.collectionQuality.failedFilters[0].attempts, 3);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("detects tier axis collapse even when tier=All is missing", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-tier-collapse-no-all-"));
    try {
      const result = runCollector("tier-collapsed-without-all", outDir, { limit: 30 });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /縮退検知:.*全ティア変種が完全同値/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("treats array rates.selected as missing-selected and whitespace row ids as missing-row-id", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-malformed-shapes-"));
    try {
      const arraySelected = runCollector("array-selected-persistent", outDir, { limit: 30 });
      assert.equal(arraySelected.status, 0, `${arraySelected.stdout}\n${arraySelected.stderr}`);
      const arrayPayload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(arrayPayload.collectionQuality.failedFilters[0].code, "missing-selected");
      await rm(join(outDir, `${TEST_DATE}.json`));

      const blankRowId = runCollector("blank-row-id-persistent", outDir, { limit: 30 });
      assert.equal(blankRowId.status, 0, `${blankRowId.stdout}\n${blankRowId.stderr}`);
      const blankPayload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(blankPayload.collectionQuality.failedFilters[0].code, "missing-row-id");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("dedupe ignores hero key order and manual patch annotations", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-dedupe-canonical-"));
    try {
      const first = runCollector("valid-rq2", outDir, { limit: 30 });
      assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
      const todayPath = join(outDir, `${TEST_DATE}.json`);
      const previousPath = join(outDir, "2098-12-31.json");
      const payload = await readExpandedJson(todayPath);
      await rm(todayPath);

      payload.patch = "Season 15 Midseason";
      for (const snapshot of payload.snapshots) {
        snapshot.heroes = Object.fromEntries(Object.entries(snapshot.heroes).reverse());
      }
      await writeFile(previousPath, JSON.stringify(payload), "utf8");

      const second = runCollector("valid-rq2", outDir, { limit: 30 });
      assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
      assert.match(second.stdout, /重複排除/);
      await assert.rejects(readFile(todayPath, "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  for (const value of ["abc", "0.5garbage", "-0.1", "1.5"]) {
    test(`rejects invalid STATS_MAX_FAILURE_RATE=${value}`, async () => {
      const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-max-fail-"));
      try {
        const result = runCollector("valid-rq2", outDir, {
          limit: 1,
          envExtra: { STATS_MAX_FAILURE_RATE: value },
        });
        assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stderr, /STATS_MAX_FAILURE_RATE must be a number between 0 and 1/);
        assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 0);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    });
  }

  for (const value of ["2026-02-31", "2026-13-01", "2026-99-99", "../evil", "2026/12/06"]) {
    test(`rejects invalid STATS_DATE_OVERRIDE=${value}`, async () => {
      const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-date-override-"));
      try {
        const result = runCollector("valid-rq2", outDir, {
          limit: 1,
          envExtra: { STATS_DATE_OVERRIDE: value },
        });
        assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stderr, /STATS_DATE_OVERRIDE must be a valid YYYY-MM-DD date/);
        assert.doesNotMatch(result.stderr, /RangeError/);
        assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 0);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    });
  }

  test("rejects unknown CLI flags and applies last-wins for repeated CLI options", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-cli-args-"));
    try {
      for (const badArgs of [["--dry-run"], ["--limit", "5"], ["--delay=0"]]) {
        const bad = runCollector("valid-rq2", outDir, { limit: 1, extraArgs: badArgs });
        assert.equal(bad.status, 1, `${bad.stdout}\n${bad.stderr}`);
        assert.match(bad.stderr, /Unknown CLI option/);
        assert.equal((bad.stdout.match(/\[mock-fetch\]/g) ?? []).length, 0);
      }

      const lastWins = runCollector("valid-rq2", outDir, { limit: 1, extraArgs: ["--limit=2"] });
      assert.equal(lastWins.status, 0, `${lastWins.stdout}\n${lastWins.stderr}`);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, 2);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("rejects 32-bit setTimeout overflow values for delay and timeout", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-timer-overflow-"));
    try {
      const delayEnv = runCollector("valid-rq2", outDir, {
        limit: 1,
        envExtra: { STATS_FETCH_DELAY_MS: "2147483648" },
      });
      assert.equal(delayEnv.status, 1);
      assert.match(delayEnv.stderr, /STATS_FETCH_DELAY_MS must be a non-negative integer/);

      const timeoutEnv = runCollector("valid-rq2", outDir, {
        limit: 1,
        fetchTimeoutMs: "2147483648",
      });
      assert.equal(timeoutEnv.status, 1);
      assert.match(timeoutEnv.stderr, /STATS_FETCH_TIMEOUT_MS must be a positive integer/);

      const delayArg = runCollector("valid-rq2", outDir, {
        limit: 1,
        extraArgs: ["--delay-ms=2147483648"],
      });
      assert.equal(delayArg.status, 1);
      assert.match(delayArg.stderr, /--delay-ms must be a non-negative integer/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("treats empty rates.selected object on first competitive probe as missing-selected instead of rejecting rq", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-empty-selected-probe-"));
    try {
      const result = runCollector("probe-blank-selected-persistent", outDir, { limit: 30 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.doesNotMatch(result.stdout, /rq=1/);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.collectionQuality.failedFilters.length, 1);
      assert.equal(payload.collectionQuality.failedFilters[0].code, "missing-selected");
      assert.equal(payload.collectionQuality.failedFilters[0].attempts, 5);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("ignores future-dated snapshots when finding the previous snapshot", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-future-snapshot-"));
    try {
      await writeFile(
        join(outDir, "2099-01-02.json"),
        JSON.stringify({ snapshots: [{ heroes: { ana: {}, mercy: {}, genji: {}, tracer: {}, winston: {} } }] }),
        "utf8"
      );
      // 2099-01-01 の実行は未来ファイル 2099-01-02.json を比較対象にしないため、2ヒーローでも中断しない。
      const result = runCollector("valid-rq2", outDir, { limit: 30 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      await readFile(join(outDir, `${TEST_DATE}.json`), "utf8");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("formats null metrics as dash in --dry output without writing a file", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-dry-null-"));
    try {
      const result = runCollector("dry-null-ban", outDir, { limit: 1, extraArgs: ["--dry"] });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /ban -/);
      assert.doesNotMatch(result.stdout, /null%/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("rejects non-primitive axis values like array rq in rates.selected as missing-selected", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-array-axis-selected-"));
    try {
      const result = runCollector("array-axis-selected-persistent", outDir, { limit: 30 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.collectionQuality.failedFilters.length, 1);
      assert.equal(payload.collectionQuality.failedFilters[0].code, "missing-selected");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("does not crash when the previous snapshot file contains malformed JSON structures", async () => {
    for (const content of ["null", "[]", JSON.stringify({ snapshots: "bad" }), JSON.stringify({ snapshots: [null] })]) {
      const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-bad-prev-"));
      try {
        await writeFile(join(outDir, "2098-12-31.json"), content, "utf8");
        const result = runCollector("valid-rq2", outDir, { limit: 30 });
        assert.equal(result.status, 0, `content=${content}\n${result.stdout}\n${result.stderr}`);
        await readFile(join(outDir, `${TEST_DATE}.json`), "utf8");
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    }
  });

  test("rejects disjoint hero slugs even when total hero count matches previous snapshot", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-disjoint-heroes-"));
    try {
      await writeFile(
        join(outDir, "2098-12-31.json"),
        JSON.stringify({ snapshots: [{ heroes: { genji: {}, tracer: {} } }] }),
        "utf8"
      );
      const result = runCollector("valid-rq2", outDir, { limit: 30 });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /ヒーロー行の欠損を検知/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("reports HTTP 502 immediately without misreporting timeout when body.cancel stalls", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-http-cancel-"));
    try {
      const result = runCollector("http-502-stalled-cancel", outDir, { limit: 30, fetchTimeoutMs: 50 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.collectionQuality.failedFilters.length, 1);
      assert.equal(payload.collectionQuality.failedFilters[0].code, "request");
      assert.match(payload.collectionQuality.failedFilters[0].message, /HTTP 502/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  for (const [mode, expectedMessage] of [
    ["primitive-rejection", /raw socket reset/],
    ["frozen-error-rejection", /frozen transport error/],
  ]) {
    test(`handles ${mode} without crashing when attaching retry metadata`, async () => {
      const outDir = await mkdtemp(join(tmpdir(), `overwatch-stats-${mode}-`));
      try {
        const result = runCollector(mode, outDir, { limit: 30 });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
        assert.equal(payload.collectionQuality.failedFilters.length, 1);
        assert.equal(payload.collectionQuality.failedFilters[0].code, "request");
        assert.equal(payload.collectionQuality.failedFilters[0].attempts, 3);
        assert.match(payload.collectionQuality.failedFilters[0].message, expectedMessage);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    });
  }

  test("computes exact decimal maxFailures without IEEE-754 undercount and rejects > 1 precision overflow", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-exact-rate-"));
    try {
      // 100 * 0.29 は浮動小数点だと 28.999999999999996 になり Math.floor で 28 に減るが、厳密計算では 29。
      const exact = runCollector("selection-mismatch-persistent", outDir, {
        limit: 100,
        envExtra: { STATS_MAX_FAILURE_RATE: "0.29" },
      });
      assert.equal(exact.status, 0, `${exact.stdout}\n${exact.stderr}`);
      assert.match(exact.stderr, /閾値内 \(<= 29 件\)/);

      const gtOne = runCollector("valid-rq2", outDir, {
        limit: 1,
        envExtra: { STATS_MAX_FAILURE_RATE: "1.0000000000000000000001" },
      });
      assert.equal(gtOne.status, 1, `${gtOne.stdout}\n${gtOne.stderr}`);
      assert.match(gtOne.stderr, /STATS_MAX_FAILURE_RATE must be a number between 0 and 1/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("handles malformed collectionQuality structures in previous snapshot during dedupe", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-bad-prev-cq-"));
    try {
      await writeFile(
        join(outDir, "2098-12-31.json"),
        JSON.stringify({
          snapshots: [{ filters: null, heroes: { ana: {}, mercy: {} } }],
          collectionQuality: {
            failedFilters: [null],
            incompleteSnapshots: [null],
            quarantinedMaps: [null],
          },
        }),
        "utf8"
      );
      const result = runCollector("valid-rq2", outDir, { limit: 30 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      await readFile(join(outDir, `${TEST_DATE}.json`), "utf8");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("detects mid-run official rq flip (rq=2 -> rq=1) and recovers transitioned filters on retry pass", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-mid-run-rq-flip-"));
    try {
      const limit = 60;
      const result = runCollector("mid-run-rq-flip", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /公式競技モードを rq=2 で確定/);
      assert.match(result.stdout, /公式競技モードの途中切替を検知: rq=2 → rq=1/);
      assert.match(result.stdout, /再試行: 2 フィルタ/);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, limit);
      assert.equal(payload.filterPlan.failedFilterCount, 0);
      assert.equal(payload.collectionQuality.status, "complete");
      assert.ok(
        payload.snapshots
          .filter((snapshot) => snapshot.filters.rq === "2")
          .every((snapshot) => ["1", "2"].includes(new URL(snapshot.url).searchParams.get("rq")))
      );
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("does not 3x-amplify pass 1 retries across every competitive filter during a start-of-run outage", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-start-outage-"));
    try {
      // limit=10: QP 1件(1回) + 初回競技探査 1件(3回) + 残り競技 8件(各1回) + 第2パス 10件(各2回) = 32回
      const result = runCollector("start-outage-all-fail", outDir, { limit: 10 });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 32);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("honors Retry-After header on HTTP 429 when delayMs > 0", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-retry-after-"));
    try {
      const startedAt = Date.now();
      const result = runCollector("http-429-retry-after", outDir, { limit: 2, delayMs: 5 });
      const elapsedMs = Date.now() - startedAt;
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.ok(elapsedMs >= 900, `expected Retry-After wait >= 900ms, got ${elapsedMs}ms`);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("detects mid-run rq flip even when official fallback also resets selected.tier to All", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-mid-run-rq-tier-reset-"));
    try {
      const limit = 60;
      const result = runCollector("mid-run-rq-flip-with-tier-reset", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /公式競技モードの途中切替を検知: rq=2 → rq=1/);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, limit);
      assert.equal(payload.collectionQuality.status, "complete");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("detects official rq flip occurring during pass 2 retries and recovers transition failures", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-pass2-rq-flip-"));
    try {
      const limit = 100;
      const result = runCollector("pass2-rq-flip", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /公式競技モードの途中切替を検知: rq=2 → rq=1/);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      // 切替を検知した3件目以降だけでなく、切替直前の2件も新 rq で救済され全件回復する。
      assert.equal(payload.filterPlan.capturedFilterCount, limit);
      assert.equal(payload.filterPlan.failedFilterCount, 0);
      assert.equal(payload.collectionQuality.status, "complete");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  for (const [mode, limit] of [["mid-run-rq-flip-probe-504", 60], ["pass2-rq-flip-probe-504", 100]]) {
    test(`re-probes the competitive rq after a transient probe failure (${mode})`, async () => {
      const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-rq-probe-504-"));
      try {
        const result = runCollector(mode, outDir, { limit });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stdout, /公式競技モードの途中切替を検知: rq=2 → rq=1/);
        const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
        assert.equal(payload.filterPlan.capturedFilterCount, limit);
        assert.equal(payload.filterPlan.failedFilterCount, 0);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    });
  }

  test("honors Retry-After between pass 1 non-probe filters", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-retry-after-pass1-"));
    try {
      const startedAt = Date.now();
      const result = runCollector("http-429-pass1-nonprobe", outDir, { limit: 4, delayMs: 5 });
      const elapsedMs = Date.now() - startedAt;
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.ok(elapsedMs >= 900, `expected pass 1 Retry-After wait >= 900ms, got ${elapsedMs}ms`);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("honors Retry-After between the last pass 1 filter and pass 2", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-retry-after-pass2-"));
    try {
      const startedAt = Date.now();
      // limit 3 では第1パスの最後が Bronze (429) になり、その直後に第2パスが始まる。
      const result = runCollector("http-429-pass1-nonprobe", outDir, { limit: 3, delayMs: 5 });
      const elapsedMs = Date.now() - startedAt;
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /Bronze: 再試行成功/);
      assert.ok(elapsedMs >= 900, `expected pass 2 Retry-After wait >= 900ms, got ${elapsedMs}ms`);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("aborts early after 60 consecutive timeouts instead of hanging through the whole matrix", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-consecutive-timeouts-"));
    try {
      const result = runCollector("timeout", outDir, { limit: 70, fetchTimeoutMs: 5 });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /タイムアウトが 60 回連続しました/);
      assert.doesNotMatch(result.stdout, /再試行:/);
      // 60フィルタ分(初回競技プローブ3回 + 他59フィルタ各1回 = 62回)で早期中断し、70件目や第2パスへ進まない。
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 62);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("preserves underlying network cause code when fetch throws generic fetch failed", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-fetch-cause-"));
    try {
      const result = runCollector("fetch-failed-with-cause", outDir, { limit: 30 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.collectionQuality.failedFilters.length, 1);
      assert.equal(payload.collectionQuality.failedFilters[0].code, "request");
      assert.match(payload.collectionQuality.failedFilters[0].message, /fetch failed \(ECONNRESET\)/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("does not falsely abort as tier or rq collapse on an all-null low-sample bucket", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-all-null-low-sample-"));
    try {
      const limit = 60;
      const result = runCollector("all-null-low-sample-region", outDir, { limit });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, limit);
      assert.equal(payload.collectionQuality.status, "partial");
      assert.equal(payload.collectionQuality.incompleteSnapshotCount, 10);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("uses the short pass 1 timeout and the full timeout for pass 2 retries", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-pass1-timeout-"));
    try {
      const result = runCollector("slow-bronze", outDir, {
        limit: FILTERS_PER_INPUT_MAP_REGION,
        fetchTimeoutMs: 3000,
        envExtra: { STATS_PASS1_FETCH_TIMEOUT_MS: "50" },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      // 第1パスは50msで切り上げ、第2パスは3000msまで待って300msの応答を回収する。
      assert.match(result.stderr, /公式API応答待ちが 50ms を超えました/);
      assert.doesNotMatch(result.stderr, /3000ms を超えました/);
      assert.match(result.stdout, /Bronze: 再試行成功/);
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, FILTERS_PER_INPUT_MAP_REGION + 1);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, FILTERS_PER_INPUT_MAP_REGION);
      assert.equal(payload.filterPlan.failedFilterCount, 0);
      assert.equal(payload.collectionQuality.status, "complete");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("caps the pass 1 timeout at STATS_FETCH_TIMEOUT_MS", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-pass1-timeout-cap-"));
    try {
      const result = runCollector("timeout", outDir, {
        limit: 1,
        fetchTimeoutMs: 20,
        envExtra: { STATS_PASS1_FETCH_TIMEOUT_MS: "5000" },
      });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /公式API応答待ちが 20ms を超えました/);
      assert.doesNotMatch(result.stderr, /5000ms/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  for (const value of ["0", "-1", "abc", "1.5", "2147483648"]) {
    test(`rejects invalid STATS_PASS1_FETCH_TIMEOUT_MS=${value}`, async () => {
      const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-pass1-timeout-invalid-"));
      try {
        const result = runCollector("valid-rq2", outDir, {
          limit: 1,
          envExtra: { STATS_PASS1_FETCH_TIMEOUT_MS: value },
        });
        assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stderr, /STATS_PASS1_FETCH_TIMEOUT_MS must be a positive integer/);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    });
  }

  test("scales the consecutive timeout limit when pass 1 uses a shorter timeout", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-consecutive-timeouts-scaled-"));
    try {
      // 再試行10ms / 第1パス5ms → 待ち時間を従来(60回分)と揃えるため 60 × 10 / 5 = 120 回で中断。
      const result = runCollector("timeout", outDir, {
        limit: 130,
        fetchTimeoutMs: 10,
        envExtra: { STATS_PASS1_FETCH_TIMEOUT_MS: "5" },
      });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /タイムアウトが 120 回連続しました/);
      assert.doesNotMatch(result.stdout, /再試行:/);
      assert.equal((result.stdout.match(/\[mock-fetch\]/g) ?? []).length, 122);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("paces requests by start time so response latency counts toward the delay", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-pacing-"));
    try {
      const delayMs = 400;
      const result = runCollector("latency", outDir, { limit: 6, delayMs });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const starts = [...result.stdout.matchAll(/\[mock-start\] (\d+)/g)].map((m) => Number(m[1]));
      assert.equal(starts.length, 6);
      const gaps = starts.slice(1).map((t, i) => t - starts[i]);
      // 上限 (delayMs に1回) は守る。タイマー/時計の丸め分だけ許容する。
      assert.ok(Math.min(...gaps) >= delayMs - 10, `gaps below delay: ${gaps.join(", ")}`);
      // 応答300msを待ち時間に含めるため、旧方式 (応答後に400ms = 700ms以上) より短い。
      const sorted = [...gaps].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      assert.ok(median < 600, `expected start-based pacing (~${delayMs}ms), got gaps ${gaps.join(", ")}`);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  // 未更新の早期判定: 前回分 (2098-12-31) を保存してから TEST_DATE を収集する。
  const EARLY_LIMIT = FILTERS_PER_INPUT_MAP * 2; // PC/all-maps 30 + PC/antarctic-peninsula 30
  const EARLY_CHECK_COUNT = FILTERS_PER_INPUT_MAP; // all-maps 分
  async function seedPreviousSnapshot(outDir, mode = "valid-rq2", { fetchTimeoutMs, envExtra = {} } = {}) {
    const seeded = runCollector(mode, outDir, {
      limit: EARLY_LIMIT,
      fetchTimeoutMs,
      envExtra: { STATS_DATE_OVERRIDE: "2098-12-31", ...envExtra },
    });
    assert.equal(seeded.status, 0, `${seeded.stdout}\n${seeded.stderr}`);
    await readFile(join(outDir, "2098-12-31.json"), "utf8");
  }
  const mockFetchCount = (result) => (result.stdout.match(/\[mock-fetch\]/g) ?? []).length;

  test("early unchanged check only records its verdict by default and still collects everything", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-log-only-"));
    try {
      await seedPreviousSnapshot(outDir);
      const result = runCollector("valid-rq2", outDir, { limit: EARLY_LIMIT });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /未更新の早期判定: 同一 \(all-maps 30 条件が 2098-12-31\.json と一致。記録のみ/);
      assert.equal(mockFetchCount(result), EARLY_LIMIT);
      assert.match(result.stdout, /早期判定の検証: 早期=同一 \/ 最終=同一 → 一致/);
      assert.match(result.stdout, /重複排除/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("STATS_EARLY_SKIP_UNCHANGED=1 stops after the all-maps filters when they match the previous snapshot", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-skip-"));
    try {
      await seedPreviousSnapshot(outDir);
      const result = runCollector("valid-rq2", outDir, {
        limit: EARLY_LIMIT,
        envExtra: { STATS_EARLY_SKIP_UNCHANGED: "1" },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /残り 30 条件の取得を省略します/);
      assert.equal(mockFetchCount(result), EARLY_CHECK_COUNT);
      assert.match(result.stdout, /結果：未更新の早期判定で取得を省略/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("early unchanged check keeps collecting and saves when all-maps changed", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-changed-"));
    try {
      // 前回はQPのBAN率が null。今回は 0 になるため QP の all-maps 3条件が変化する。
      await seedPreviousSnapshot(outDir, "dry-null-ban");
      const result = runCollector("valid-rq2", outDir, {
        limit: EARLY_LIMIT,
        envExtra: { STATS_EARLY_SKIP_UNCHANGED: "1" },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /未更新の早期判定: 変化あり \(all-maps 3\/30 条件/);
      assert.equal(mockFetchCount(result), EARLY_LIMIT);
      assert.match(result.stdout, /早期判定の検証: 早期=変化あり \/ 最終=変化あり → 一致/);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, EARLY_LIMIT);
      // 保存順は取得順 (all-maps 優先) ではなく FILTERS の定義順を維持する。
      assert.deepEqual(
        payload.snapshots.slice(0, 2).map((snapshot) => [snapshot.filters.map, snapshot.filters.rq, snapshot.filters.tier]),
        [["all-maps", "0", "All"], ["all-maps", "2", "All"]]
      );
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("early unchanged check accepts a previous snapshot whose only gaps are outside all-maps", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-partial-ok-"));
    try {
      // 前回: antarctic-peninsula/Asia/GM (QPでない低サンプル条件) だけ公式が応答せず欠損。
      await seedPreviousSnapshot(outDir, "timeout-antarctic-asia-gm", { fetchTimeoutMs: 50 });
      const previous = await readExpandedJson(join(outDir, "2098-12-31.json"));
      assert.equal(previous.filterPlan.failedFilterCount, 1);
      const result = runCollector("valid-rq2", outDir, {
        limit: EARLY_LIMIT,
        envExtra: { STATS_EARLY_SKIP_UNCHANGED: "1" },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /all-maps 30 条件が 2098-12-31\.json と同一のため、残り 30 条件の取得を省略します/);
      assert.equal(mockFetchCount(result), EARLY_CHECK_COUNT);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("early unchanged check records the previous gaps in log-only mode", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-partial-log-"));
    try {
      await seedPreviousSnapshot(outDir, "timeout-antarctic-asia-gm", { fetchTimeoutMs: 50 });
      const result = runCollector("timeout-antarctic-asia-gm", outDir, { limit: EARLY_LIMIT, fetchTimeoutMs: 50 });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /未更新の早期判定: 同一 \(all-maps 30 条件が 2098-12-31\.json と一致。前回欠損 1 条件あり。記録のみ/);
      // 同じ条件が今回も欠けるため、最終判定も同一 (重複排除) となり一致する。
      assert.match(result.stdout, /早期判定の検証: 早期=同一 \/ 最終=同一 → 一致/);
      assert.match(result.stdout, /失敗した条件：PC\/antarctic-peninsula\/ランク\/Asia\/Grandmaster/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("early unchanged check refuses a previous snapshot with gaps inside all-maps", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-partial-allmaps-"));
    try {
      // fetch-failed-with-cause は Asia/GM を全マップで失敗させるため、all-maps にも欠損が出る。
      await seedPreviousSnapshot(outDir, "fetch-failed-with-cause");
      const result = runCollector("valid-rq2", outDir, {
        limit: EARLY_LIMIT,
        envExtra: { STATS_EARLY_SKIP_UNCHANGED: "1" },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /未更新の早期判定: 判定不可 \(前回の all-maps に欠損あり\)/);
      assert.equal(mockFetchCount(result), EARLY_LIMIT);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("early unchanged check refuses a previous snapshot whose counts do not add up", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-partial-mismatch-"));
    try {
      await seedPreviousSnapshot(outDir);
      const previousPath = join(outDir, "2098-12-31.json");
      const previous = await readExpandedJson(previousPath);
      previous.filterPlan.failedFilterCount = 1;
      await writeFile(previousPath, JSON.stringify(previous));
      const result = runCollector("valid-rq2", outDir, {
        limit: EARLY_LIMIT,
        envExtra: { STATS_EARLY_SKIP_UNCHANGED: "1" },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /未更新の早期判定: 判定不可 \(前回と取得範囲が異なる\)/);
      assert.equal(mockFetchCount(result), EARLY_LIMIT);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("retries failed all-maps filters immediately so the early check can still judge", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-retry-"));
    try {
      await seedPreviousSnapshot(outDir);
      const summaryPath = join(outDir, "summary.md");
      const result = runCollector("early-timeout-once", outDir, {
        limit: EARLY_LIMIT,
        fetchTimeoutMs: 3000,
        envExtra: {
          STATS_PASS1_FETCH_TIMEOUT_MS: "50",
          STATS_EARLY_SKIP_UNCHANGED: "1",
          GITHUB_STEP_SUMMARY: summaryPath,
        },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /判定用 all-maps の取得失敗 1 件をその場で再試行します/);
      assert.match(result.stdout, /PC\/all-maps\/ランク\/Europe\/Silver: 即時再試行成功/);
      assert.match(result.stdout, /残り 30 条件の取得を省略します/);
      assert.equal(mockFetchCount(result), EARLY_CHECK_COUNT + 1);
      const summary = await readFile(summaryPath, "utf8");
      assert.match(summary, /即時再試行で別途 1 件回復/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("early retry recovery is not retried again in pass 2 and keeps the total attempts", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-retry-full-"));
    try {
      await seedPreviousSnapshot(outDir);
      const result = runCollector("early-timeout-once", outDir, {
        limit: EARLY_LIMIT,
        fetchTimeoutMs: 3000,
        envExtra: { STATS_PASS1_FETCH_TIMEOUT_MS: "50" },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /即時再試行成功/);
      assert.doesNotMatch(result.stdout, /再試行:/);
      assert.equal(mockFetchCount(result), EARLY_LIMIT + 1);
      assert.match(result.stdout, /早期判定の検証: 早期=同一 \/ 最終=同一 → 一致/);
      assert.match(result.stdout, /第1パスの失敗 → 第2パスで回復：0 → 0 \(判定用 all-maps の即時再試行で別途 1 件回復\)/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("does not retry all-maps immediately when there is no usable previous snapshot", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-retry-noprev-"));
    try {
      const result = runCollector("early-timeout-once", outDir, {
        limit: EARLY_LIMIT,
        fetchTimeoutMs: 3000,
        envExtra: { STATS_PASS1_FETCH_TIMEOUT_MS: "50" },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.doesNotMatch(result.stdout, /即時再試行/);
      assert.match(result.stdout, /Europe\/Silver: 再試行成功/);
      assert.equal(mockFetchCount(result), EARLY_LIMIT + 1);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, EARLY_LIMIT);
      assert.equal(payload.collectionQuality.status, "complete");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("rejects invalid STATS_EARLY_SKIP_UNCHANGED", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-early-invalid-"));
    try {
      const result = runCollector("valid-rq2", outDir, {
        limit: 1,
        envExtra: { STATS_EARLY_SKIP_UNCHANGED: "yes" },
      });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /STATS_EARLY_SKIP_UNCHANGED must be 0 or 1/);
      assert.equal(mockFetchCount(result), 0);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("writes a run summary table to GITHUB_STEP_SUMMARY on success", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-summary-"));
    try {
      const summaryPath = join(outDir, "summary.md");
      const result = runCollector("valid-rq2", outDir, {
        limit: FILTERS_PER_INPUT_MAP_REGION,
        envExtra: { GITHUB_STEP_SUMMARY: summaryPath },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      const summary = await readFile(summaryPath, "utf8");
      assert.match(summary, /### ヒーロー統計の収集結果/);
      assert.match(summary, new RegExp(`\\| 結果 \\| 保存した \\(${TEST_DATE}\\.json / 10 スナップショット\\) \\|`));
      assert.match(summary, /\| リクエスト数 \| 10 \|/);
      assert.match(summary, /\| タイムアウト \| 0 \|/);
      assert.match(summary, /\| 未更新の早期判定 \| 判定不可 \(前回スナップショットなし\) \|/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("writes a run summary even when the collection aborts", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-summary-abort-"));
    try {
      const summaryPath = join(outDir, "summary.md");
      const result = runCollector("timeout", outDir, {
        limit: 1,
        fetchTimeoutMs: 10,
        envExtra: { GITHUB_STEP_SUMMARY: summaryPath },
      });
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      const summary = await readFile(summaryPath, "utf8");
      assert.match(summary, /\| 結果 \| 中断 \(保存なし\) \(all filters failed\) \|/);
      assert.match(summary, /\| タイムアウト \| 3 \|/);
      assert.match(summary, /\| 第1パスの失敗 → 第2パスで回復 \| 1 → 0 \|/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  // 数値が同一で当日だけ取得失敗が増えた日 (2026-12-13 実例) は、前回より情報が少ないので保存しない。
  test("skips saving when values are identical and today only has extra gaps", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-dedupe-extra-gap-"));
    try {
      await seedPreviousSnapshot(outDir);
      const summaryPath = join(outDir, "summary.md");
      const result = runCollector("timeout-antarctic-asia-gm", outDir, {
        limit: EARLY_LIMIT,
        fetchTimeoutMs: 50,
        envExtra: { GITHUB_STEP_SUMMARY: summaryPath },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /重複排除: 2098-12-31\.json と数値が同一で、今回取得できた条件は前回の範囲内 \(前回のみ 1 条件\)/);
      assert.match(result.stdout, /早期判定の検証: 早期=同一 \/ 最終=同一 → 一致 \(数値は同一。取得できた条件のみ差分: 今回のみ 0 \/ 前回のみ 1\)/);
      await assert.rejects(readFile(join(outDir, `${TEST_DATE}.json`), "utf8"), { code: "ENOENT" });
      const summary = await readFile(summaryPath, "utf8");
      assert.match(summary, /前回と同一のため保存なし \(59 スナップショット \/ 数値は前回と同一。今回の欠損が 1 条件多いだけ\)/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("saves when values are identical but today fills a gap the previous snapshot had", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-dedupe-filled-gap-"));
    try {
      await seedPreviousSnapshot(outDir, "timeout-antarctic-asia-gm", { fetchTimeoutMs: 50 });
      const result = runCollector("valid-rq2", outDir, { limit: EARLY_LIMIT });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.doesNotMatch(result.stdout, /重複排除/);
      assert.match(result.stdout, /早期判定の検証: 早期=同一 \/ 最終=同一 → 一致 \(数値は同一。取得できた条件のみ差分: 今回のみ 1 \/ 前回のみ 0\)/);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, EARLY_LIMIT);
      assert.equal(payload.filterPlan.failedFilterCount, 0);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("same-day rerun overwrites only when it adds filters or values changed", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-same-day-rerun-"));
    const outPath = join(outDir, `${TEST_DATE}.json`);
    const rerun = async (mode) => {
      const result = runCollector(mode, outDir, { limit: EARLY_LIMIT, fetchTimeoutMs: mode.startsWith("timeout-") ? 50 : undefined });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      return { stdout: result.stdout, text: await readFile(outPath, "utf8"), payload: await readExpandedJson(outPath) };
    };
    try {
      const gapped = await rerun("timeout-antarctic-asia-gm");
      assert.equal(gapped.payload.snapshots.length, EARLY_LIMIT - 1);
      const filled = await rerun("valid-rq2");
      assert.equal(filled.payload.snapshots.length, EARLY_LIMIT);
      const kept = await rerun("timeout-antarctic-asia-gm");
      assert.match(kept.stdout, /重複排除: 保存済みの 2099-01-01\.json と数値が同一.*上書きしません/);
      assert.equal(kept.text, filled.text);
      // QP の BAN率が 0 から null に変わるため、数値の変化として上書きする。
      const changed = await rerun("dry-null-ban");
      assert.doesNotMatch(changed.stdout, /重複排除/);
      assert.notEqual(changed.text, filled.text);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("still saves a --limit run whose range differs from the previous snapshot", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "overwatch-stats-dedupe-limit-range-"));
    try {
      await seedPreviousSnapshot(outDir);
      const result = runCollector("valid-rq2", outDir, { limit: EARLY_CHECK_COUNT });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.doesNotMatch(result.stdout, /重複排除/);
      const payload = await readExpandedJson(join(outDir, `${TEST_DATE}.json`));
      assert.equal(payload.filterPlan.capturedFilterCount, EARLY_CHECK_COUNT);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
}
