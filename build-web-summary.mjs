// build-web-summary.mjs
// Rebuild projections/web-summary.json and projections/web-latest/*.json from all hero-stats/YYYY-MM-DD.json snapshots (v1 and v2).

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildWebLatestProjections,
  buildWebSummaryFromExtracted,
  extractWebDayFromPayload,
  extractWebLatestDayFromPayload,
} from "./hero-stats-format.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATS_DIR = resolve(process.env.STATS_OUT_DIR?.trim() || resolve(__dirname, "hero-stats"));
const OUT_PATH = resolve(
  process.env.STATS_WEB_SUMMARY_PATH?.trim() || resolve(__dirname, "projections/web-summary.json")
);
const LATEST_DIR = resolve(
  process.env.STATS_WEB_LATEST_DIR?.trim() || resolve(__dirname, "projections/web-latest")
);

function writeJsonAtomic(targetPath, data) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  const text = `${JSON.stringify(data)}\n`;
  try {
    writeFileSync(tmpPath, text, "utf8");
    renameSync(tmpPath, targetPath);
    return Buffer.byteLength(text, "utf8");
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

const files = readdirSync(STATS_DIR)
  .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
  .sort();

const extracted = [];
const extractedLatest = [];
let newestValid = null;
for (const name of files) {
  const date = name.slice(0, 10);
  const raw = JSON.parse(readFileSync(resolve(STATS_DIR, name), "utf8"));
  extracted.push(extractWebDayFromPayload(date, raw));
  const latest = extractWebLatestDayFromPayload(date, raw);
  extractedLatest.push(latest);
  if (latest.slices) {
    // 個別マップを出力に使うのは最新の有効日だけ。古い日の分はメモリに残さない。
    for (const slice of Object.values(newestValid?.slices ?? {})) slice.maps = {};
    newestValid = latest;
  }
}

const generatedAt = new Date().toISOString();
const summary = buildWebSummaryFromExtracted(extracted, { generatedAt });
const summaryBytes = writeJsonAtomic(OUT_PATH, summary);
console.log(
  `[web-summary] ✓ ${OUT_PATH} を生成しました (${summary.days.length} 日分・縮退除外 ${summary.degradedDates.length} 件・最新マップ ${Object.keys(summary.latestMaps.maps).length} 件・${(summaryBytes / 1024).toFixed(1)} KB)`
);

const latestPack = buildWebLatestProjections(extractedLatest, { generatedAt });
let sliceTotalBytes = 0;
for (const [fileName, payload] of Object.entries(latestPack.files)) {
  const bytes = writeJsonAtomic(resolve(LATEST_DIR, fileName), payload);
  sliceTotalBytes += bytes;
}
writeJsonAtomic(resolve(LATEST_DIR, "index.json"), latestPack.index);
const historyBytes = writeJsonAtomic(resolve(LATEST_DIR, "history.json"), latestPack.history);
console.log(
  `[web-latest] ✓ ${LATEST_DIR} を生成しました (${latestPack.index.latestDate} / 前週 ${latestPack.index.prevDate || "なし"}・6系統計 ${(sliceTotalBytes / 1024).toFixed(1)} KB・履歴 ${latestPack.history.days.length}日 ${(historyBytes / 1024).toFixed(1)} KB)`
);
