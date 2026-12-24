import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildWebLatestProjections,
  buildWebSummaryFromExtracted,
  encodeSnapshotPayloadV2,
  expandSnapshotPayload,
  extractWebDayFromPayload,
  extractWebLatestDayFromPayload,
  mergeSnapshotIntoWebLatest,
  mergeSnapshotIntoWebSummary,
} from "../hero-stats-format.mjs";

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "..");
const COLLECTOR = resolve(REPO_ROOT, "fetch-hero-stats.mjs");
const CONTRACT_MOCK = resolve(REPO_ROOT, "tests/collector-rq-contract.test.mjs");

test("v2 compact codec performs lossless round-trip including mid-run rq overrides and missing heroes", () => {
  const v1 = {
    capturedAt: "2026-12-11T03:00:00.000Z",
    source: "https://overwatch.blizzard.com/ja-jp/rates/",
    note: "test note",
    patch: null,
    filterPlan: {
      inputs: ["PC"],
      maps: ["all-maps", "kings-row"],
      regions: ["Asia"],
      role: "All",
      modeTiers: [
        { rq: "0", tiers: ["All"] },
        { rq: "2", tiers: ["All", "Grandmaster"] },
      ],
      totalFilterCount: 6,
      capturedFilterCount: 3,
      failedFilterCount: 0,
      quarantinedMapCount: 0,
    },
    collectionQuality: { status: "complete" },
    snapshots: [
      {
        filters: { input: "PC", map: "all-maps", region: "Asia", role: "All", rq: "0", tier: "All" },
        url: "https://overwatch.blizzard.com/ja-jp/rates/data/?input=PC&map=all-maps&region=Asia&role=All&rq=0&tier=All",
        heroCount: 2,
        heroes: {
          ana: { win: 48.2, pick: 11.4, ban: 0 },
          dva: { win: 51.0, pick: 8.5, ban: null },
        },
      },
      {
        filters: { input: "PC", map: "all-maps", region: "Asia", role: "All", rq: "2", tier: "All" },
        url: "https://overwatch.blizzard.com/ja-jp/rates/data/?input=PC&map=all-maps&region=Asia&role=All&rq=2&tier=All",
        heroCount: 2,
        heroes: {
          ana: { win: 50.1, pick: 12.3, ban: 1.5 },
          dva: { win: 52.4, pick: 9.1, ban: 3.2 },
        },
      },
      {
        filters: { input: "PC", map: "kings-row", region: "Asia", role: "All", rq: "2", tier: "All" },
        url: "https://overwatch.blizzard.com/ja-jp/rates/data/?input=PC&map=kings-row&region=Asia&role=All&rq=1&tier=All",
        heroCount: 1,
        heroes: {
          ana: { win: 53.0, pick: 14.0, ban: 2.0 },
        },
      },
    ],
  };

  const v2 = encodeSnapshotPayloadV2(v1);
  assert.equal(v2.schemaVersion, 2);
  assert.deepEqual(v2.heroSlugs, ["ana", "dva"]);
  assert.equal(v2.snapshots[2][6], "1"); // mid-run official rq override preserved
  assert.equal(v2.snapshots[2][5][1], null); // missing hero preserved as null

  const expanded = expandSnapshotPayload(v2);
  assert.deepEqual(expanded, v1);
});

test("incremental mergeSnapshotIntoWebSummary matches full rebuild and handles degenerate days", () => {
  const mkDay = (date, anaWin, kingsRowWin, { degenerate = false } = {}) => ({
    capturedAt: `${date}T03:00:00.000Z`,
    snapshots: [
      {
        filters: { input: "PC", map: "all-maps", region: "Asia", role: "All", rq: "2", tier: "All" },
        heroes: {
          ana: { win: anaWin, pick: 12, ban: degenerate ? 0 : 1.5 },
          reinhardt: { win: 52, pick: 8, ban: degenerate ? 0 : 2.1 },
        },
      },
      {
        filters: { input: "PC", map: "kings-row", region: "Asia", role: "All", rq: "2", tier: "All" },
        heroes: {
          ana: { win: kingsRowWin, pick: 15, ban: degenerate ? 0 : 2.0 },
        },
      },
    ],
  });

  const d1 = mkDay("2026-12-01", 50.1, 53.2);
  const d2Degenerate = mkDay("2026-12-02", 49.0, 49.0, { degenerate: true });
  const d3 = encodeSnapshotPayloadV2(mkDay("2026-12-03", 51.4, 55.6));

  const fixedNow = { generatedAt: "2026-12-03T04:00:00.000Z" };
  let incremental = mergeSnapshotIntoWebSummary(null, "2026-12-01", d1, fixedNow);
  incremental = mergeSnapshotIntoWebSummary(incremental, "2026-12-02", d2Degenerate, fixedNow);
  incremental = mergeSnapshotIntoWebSummary(incremental, "2026-12-03", d3, fixedNow);

  const rebuilt = buildWebSummaryFromExtracted(
    [
      extractWebDayFromPayload("2026-12-01", d1),
      extractWebDayFromPayload("2026-12-02", d2Degenerate),
      extractWebDayFromPayload("2026-12-03", d3),
    ],
    fixedNow
  );

  assert.deepEqual(incremental, rebuilt);
  assert.deepEqual(incremental.degradedDates, ["2026-12-02"]);
  assert.deepEqual(incremental.days.map((d) => d.date), ["2026-12-01", "2026-12-03"]);
  assert.equal(incremental.latestMaps.date, "2026-12-03");
  assert.equal(incremental.latestMaps.maps["kings-row"][0][0], 55.6);
});

test("collector writes v2 snapshot and updates web-summary.json incrementally", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overwatch-stats-v2-summary-"));
  const outDir = join(dir, "hero-stats");
  const summaryPath = join(dir, "projections", "web-summary.json");
  try {
    const result = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(CONTRACT_MOCK).href, COLLECTOR, "--limit=20", "--delay-ms=0"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          COLLECTOR_RQ_MOCK_MODE: "valid-rq2",
          STATS_DATE_OVERRIDE: "2099-01-01",
          STATS_OUT_DIR: outDir,
          STATS_WEB_SUMMARY_PATH: summaryPath,
        },
        timeout: 6000,
      }
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const rawSaved = JSON.parse(await readFile(join(outDir, "2099-01-01.json"), "utf8"));
    assert.equal(rawSaved.schemaVersion, 2);
    assert.ok(Array.isArray(rawSaved.heroSlugs));
    assert.ok(Array.isArray(rawSaved.snapshots[0]));

    const summary = JSON.parse(await readFile(summaryPath, "utf8"));
    assert.equal(summary.schemaVersion, 1);
    assert.deepEqual(summary.days.map((d) => d.date), ["2099-01-01"]);
    assert.ok(summary.heroSlugs.includes("ana"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collector records the check time even when unchanged data is not saved", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overwatch-stats-last-check-"));
  const outDir = join(dir, "hero-stats");
  const checkPath = join(dir, "projections", "last-check.json");
  const run = (date, mode, ...args) =>
    spawnSync(
      process.execPath,
      ["--import", pathToFileURL(CONTRACT_MOCK).href, COLLECTOR, "--limit=20", "--delay-ms=0", ...args],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          COLLECTOR_RQ_MOCK_MODE: mode,
          STATS_DATE_OVERRIDE: date,
          STATS_OUT_DIR: outDir,
          STATS_WEB_SUMMARY_PATH: join(dir, "projections", "web-summary.json"),
        },
        timeout: 6000,
      }
    );
  try {
    assert.equal(run("2099-01-01", "valid-rq2").status, 0);
    await rm(checkPath);

    assert.equal(run("2099-01-02", "valid-rq2", "--dry").status, 0);
    assert.notEqual(run("2099-01-02", "fallback").status, 0);
    await assert.rejects(readFile(checkPath), { code: "ENOENT" });

    const same = run("2099-01-02", "valid-rq2");
    assert.equal(same.status, 0, `${same.stdout}\n${same.stderr}`);
    await assert.rejects(readFile(join(outDir, "2099-01-02.json")), { code: "ENOENT" });
    const { checkedAt } = JSON.parse(await readFile(checkPath, "utf8"));
    assert.ok(Math.abs(Date.now() - Date.parse(checkedAt)) < 60_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collector aborts before fetching when an existing projection cannot be merged", async () => {
  const valid = JSON.stringify({ schemaVersion: 1, heroSlugs: [], days: [] });
  const cases = [
    { name: "broken summary", summary: "{", history: valid, error: /web-summary\.json を読み込めません/ },
    { name: "unsupported summary", summary: '{"schemaVersion":9,"days":[]}', history: valid, error: /web-summary\.json の形式が不正です/ },
    { name: "broken history", summary: valid, history: "{", error: /history\.json を読み込めません/ },
    { name: "missing history", summary: valid, history: null, error: /history\.json がありません/ },
  ];
  for (const { name, summary, history, error } of cases) {
    const dir = await mkdtemp(join(tmpdir(), "overwatch-stats-broken-projection-"));
    try {
      const outDir = join(dir, "hero-stats");
      const latestDir = join(dir, "web-latest");
      const summaryPath = join(dir, "web-summary.json");
      await mkdir(outDir);
      await mkdir(latestDir);
      await writeFile(join(outDir, "2098-12-31.json"), '{"snapshots":[]}');
      await writeFile(summaryPath, summary);
      if (history !== null) await writeFile(join(latestDir, "history.json"), history);
      const result = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(CONTRACT_MOCK).href, COLLECTOR, "--limit=20", "--delay-ms=0"],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            COLLECTOR_RQ_MOCK_MODE: "valid-rq2",
            STATS_DATE_OVERRIDE: "2099-01-01",
            STATS_OUT_DIR: outDir,
            STATS_WEB_SUMMARY_PATH: summaryPath,
            STATS_WEB_LATEST_DIR: latestDir,
          },
          timeout: 6000,
        }
      );
      assert.equal(result.status, 1, `${name}\n${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, error, name);
      assert.doesNotMatch(result.stdout, /\[mock-fetch\]/, name);
      assert.equal(await readFile(summaryPath, "utf8"), summary, name);
      await assert.rejects(readFile(join(outDir, "2099-01-01.json")), { code: "ENOENT" }, name);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("full rebuild keeps per-map data of the newest valid day even when a degenerate day follows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "overwatch-stats-rebuild-"));
  try {
    const mkDay = (date, win, ban) => {
      const heroes = { ana: { win, pick: 10, ban } };
      const filters = { input: "PC", region: "Asia", role: "All", rq: "2", tier: "All" };
      return {
        capturedAt: `${date}T03:00:00.000Z`,
        snapshots: ["all-maps", "kings-row"].map((map) => ({ filters: { ...filters, map }, heroes })),
      };
    };
    const days = [["2026-12-01", 49, 1], ["2026-12-02", 50, 1], ["2026-12-03", 60, 0]].map(
      ([date, win, ban]) => [date, mkDay(date, win, ban)]
    );
    const outDir = join(dir, "hero-stats");
    const latestDir = join(dir, "web-latest");
    await mkdir(outDir);
    for (const [date, day] of days) await writeFile(join(outDir, `${date}.json`), JSON.stringify(day));
    const result = spawnSync(process.execPath, [resolve(REPO_ROOT, "build-web-summary.mjs")], {
      encoding: "utf8",
      env: {
        ...process.env,
        STATS_OUT_DIR: outDir,
        STATS_WEB_SUMMARY_PATH: join(dir, "web-summary.json"),
        STATS_WEB_LATEST_DIR: latestDir,
      },
      timeout: 6000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const readLatest = async (name) => JSON.parse(await readFile(join(latestDir, name), "utf8"));
    const slice = await readLatest("pc-asia.json");
    const expected = buildWebLatestProjections(
      days.map(([date, day]) => extractWebLatestDayFromPayload(date, day)),
      { generatedAt: slice.generatedAt }
    );
    assert.equal(slice.latestDate, "2026-12-02");
    assert.deepEqual(slice.latest.All["kings-row"], [[50, 10, 1]]);
    for (const [name, file] of Object.entries(expected.files)) assert.deepEqual(await readLatest(name), file, name);
    assert.deepEqual(await readLatest("history.json"), expected.history);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real 2026-12-11 snapshot encodes to v2 with >65% size reduction and exact round-trip", async () => {
  const realPath = resolve(REPO_ROOT, "hero-stats/2026-12-11.json");
  const rawText = await readFile(realPath, "utf8");
  const v1 = JSON.parse(rawText);
  const v2 = encodeSnapshotPayloadV2(v1);
  const v2Text = JSON.stringify(v2);

  assert.ok(v2Text.length < rawText.length * 0.35, `Expected >65% reduction, got ${v2Text.length} vs ${rawText.length}`);
  const expanded = expandSnapshotPayload(v2);
  assert.equal(expanded.snapshots.length, v1.snapshots.length);
  assert.deepEqual(expanded.snapshots[0].filters, v1.snapshots[0].filters);
  assert.deepEqual(expanded.snapshots[0].heroes, v1.snapshots[0].heroes);
  assert.deepEqual(expanded.snapshots.at(-1).heroes, v1.snapshots.at(-1).heroes);
});

test("6-slice web-latest projection builds PC/Console x Asia/Americas/Europe with 7-day prevAll and incremental parity", () => {
  const mkMultiDay = (date, baseWin) => ({
    capturedAt: `${date}T03:00:00.000Z`,
    snapshots: [
      {
        filters: { input: "PC", map: "all-maps", region: "Asia", role: "All", rq: "2", tier: "All" },
        heroes: { ana: { win: baseWin, pick: 10, ban: 1.5 } },
      },
      {
        filters: { input: "Console", map: "all-maps", region: "Americas", role: "All", rq: "2", tier: "Diamond" },
        heroes: { ana: { win: baseWin + 1.2, pick: 14, ban: 2.2 } },
      },
      {
        filters: { input: "Console", map: "kings-row", region: "Americas", role: "All", rq: "2", tier: "Diamond" },
        heroes: { ana: { win: baseWin + 3.4, pick: 19, ban: 3.1 } },
      },
    ],
  });

  const d1 = mkMultiDay("2026-12-01", 49.0);
  const d2 = mkMultiDay("2026-12-05", 50.0);
  const d3 = encodeSnapshotPayloadV2(mkMultiDay("2026-12-10", 51.5));
  const fixedNow = { generatedAt: "2026-12-10T04:00:00.000Z" };

  let pack = mergeSnapshotIntoWebLatest(null, "2026-12-01", d1, fixedNow);
  pack = mergeSnapshotIntoWebLatest(pack.history, "2026-12-05", d2, fixedNow);
  pack = mergeSnapshotIntoWebLatest(pack.history, "2026-12-10", d3, fixedNow);

  const rebuilt = buildWebLatestProjections(
    [
      extractWebLatestDayFromPayload("2026-12-01", d1),
      extractWebLatestDayFromPayload("2026-12-05", d2),
      extractWebLatestDayFromPayload("2026-12-10", d3),
    ],
    fixedNow
  );

  assert.deepEqual(pack, rebuilt);
  assert.equal(Object.keys(pack.files).length, 6);
  assert.equal(pack.index.latestDate, "2026-12-10");
  // 7 days before 2026-12-10 is 2026-12-03, so 2026-12-01 should be picked as prevDate
  assert.equal(pack.index.prevDate, "2026-12-01");
  const consoleAmericas = pack.files["console-americas.json"];
  assert.equal(consoleAmericas.input, "Console");
  assert.equal(consoleAmericas.region, "Americas");
  assert.deepEqual(consoleAmericas.latest.Diamond["kings-row"][0], [54.9, 19, 3.1]);
  assert.deepEqual(consoleAmericas.prevAll.Diamond[0], [50.2, 14, 2.2]);
});
