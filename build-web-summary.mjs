// build-web-summary.mjs
// Rebuild projections/web-summary.json from all hero-stats/YYYY-MM-DD.json snapshots (v1 and v2).

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildWebSummaryFromExtracted,
  extractWebDayFromPayload,
} from "./hero-stats-format.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATS_DIR = resolve(process.env.STATS_OUT_DIR?.trim() || resolve(__dirname, "hero-stats"));
const OUT_PATH = resolve(
  process.env.STATS_WEB_SUMMARY_PATH?.trim() || resolve(__dirname, "projections/web-summary.json")
);

const files = readdirSync(STATS_DIR)
  .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
  .sort();

const extracted = [];
for (const name of files) {
  const date = name.slice(0, 10);
  const raw = JSON.parse(readFileSync(resolve(STATS_DIR, name), "utf8"));
  extracted.push(extractWebDayFromPayload(date, raw));
}

const summary = buildWebSummaryFromExtracted(extracted);
mkdirSync(dirname(OUT_PATH), { recursive: true });
const tmpPath = `${OUT_PATH}.tmp-${process.pid}-${Date.now()}`;
try {
  const text = `${JSON.stringify(summary)}\n`;
  writeFileSync(tmpPath, text, "utf8");
  renameSync(tmpPath, OUT_PATH);
  const kb = (Buffer.byteLength(text, "utf8") / 1024).toFixed(1);
  console.log(
    `[web-summary] ✓ ${OUT_PATH} を生成しました (${summary.days.length} 日分・縮退除外 ${summary.degradedDates.length} 件・最新マップ ${Object.keys(summary.latestMaps.maps).length} 件・${kb} KB)`
  );
} catch (err) {
  rmSync(tmpPath, { force: true });
  throw err;
}
