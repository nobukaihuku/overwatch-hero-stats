// fetch-hero-stats.mjs
// Blizzard 公式 rates ページの JSON データ (overwatch.blizzard.com/ja-jp/rates/data/) から
// 入力方法・マップ・地域・モード・ティア別に、ヒーロー別の 勝率 / ピック率 / BAN率 を取得し、
// 日付付きスナップショットとして
//   hero-stats/YYYY-MM-DD.json (サイトrepoでは src/data/hero-stats/)
// に保存する。公式は「現在のパッチの数値」しか出さないため、これを定期的に貯めることで
// 公式にも無い「時系列 (シーズン推移・パッチ前後比較)」という独自資産を育てる。
//
// 仕組み: rates ページ本体は表示更新時に /rates/data/ の JSON エンドポイントを叩く。
//   同じクエリ (input/map/region/role/rq/tier) を渡すと、フィルタ済みの rates.rates が返る。
//   認証不要。ネイティブ fetch で JSON を読み、row.id と cells の数値をそのまま使う。
//   HTML SSR は tier/map/rq が既定ビューに縮退する時期があるため、収集には使わない。
//
// 出典明記の義務: このデータを公開表示する際は必ず
//   「Blizzard 公式データ (overwatch.blizzard.com/rates) をもとに作成」と明記すること。
//   利用するのは数値 (事実) のみ。ロゴ・公式画像の転載は不可。
//
// 運用(2026-07-04 分離後): 日次収集は別リポジトリ overwatch-hero-stats のワークフローで行い、
//   そこにコミットして時系列資産を貯める(サイトrepoの .git 肥大化を避けるため)。
//   データrepo側は STATS_OUT_DIR=hero-stats を渡してこのスクリプトを再利用する。
//   サイトrepoでは src/data/hero-stats/ は gitignore 済み。ローカルで本スクリプトを直接
//   実行すると、その gitignore 済みディレクトリに書き出す(手動確認・アドホック取得用)。
//   同日再実行は、数値が変わったか、取得できた条件が増えたときだけ上書きする。
//
// 重複排除(2026-07-12): Blizzard の rates は毎日は更新されないため、直近の既存スナップショット
//   とデータが完全一致する日 (capturedAt のみ差分) は保存しない(同一データによる肥大化の防止。v2 は約1.7MB/日)。
//   その日もワークフローは確認日時 (projections/last-check.json) だけをコミットする。
//   したがって日付の欠落は「収集失敗」だけでなく「データ未変化」も意味する(Actions ログで区別)。
//
// 縮退検知(2026-07-19): 公式が rq/map フィルタを無視してクイック・プレイの既定ビューを返す日が
//   あり(実測で約4割)、そのまま保存すると時系列 delta が壊れる。assertRankedAxisNotCollapsed で
//   検知して中断するため、日付の欠落は「縮退日」も意味するようになった。
// 部分欠損(2026-08-18): 一時的なHTTP/JSON/選択情報欠損は第2パスで再試行し、回復しない
//   フィルタだけを除外して保存できる。ヒーローの未提供セルは0に補完せずnullのまま保持し、
//   collectionQuality に欠損とcoverageを記録する。軸の偏った欠損は保存しない。
// 選択値の不一致(2026-10-28): 公式が1条件だけ既定ビュー(all-maps/rq=0)を返す日があり、従来は
//   その時点で1日分を丸ごと中断していた。不一致の応答は保存しない規則はそのままに、不一致を
//   他の失敗と同じ第2パス再試行の対象にし、再試行後も不一致の条件だけを失敗フィルタ
//   (code: selection-mismatch) として除外・記録する。不一致が失敗閾値を超えた時点では
//   公式側の縮退(systemic)とみなし、再試行を待たずに中断する。
//
// 実行: npm run stats:fetch        (取得して保存)
//       npm run stats:fetch -- --dry  (取得して内容を表示するだけ・保存しない)
//       npm run stats:fetch -- --dry --limit=5 --delay-ms=0  (短い検証用)
//       npm run stats:fetch -- --pretty  (読みやすい整形JSONで保存)

import { writeFileSync, mkdirSync, readFileSync, readdirSync, statSync, renameSync, rmSync, appendFileSync, existsSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import {
  encodeSnapshotPayloadV2,
  expandSnapshotPayload,
  mergeSnapshotIntoWebLatest,
  mergeSnapshotIntoWebSummary,
} from "./hero-stats-format.mjs";

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
// 出力先。STATS_OUT_DIR があればそれを使う。無ければ、スクリプトと同じ階層に hero-stats/ がある
// データリポジトリ構成ではそこへ、それ以外 (サイトrepoの scripts/ 配置) は src/data/hero-stats へ出力する。
// (データリポジトリで env 無しに実行すると、リポジトリ外の ../src/data/hero-stats に書き出し、
//  重複排除や前回比の品質チェックも効かなくなっていたため。)
const COLOCATED_OUT_DIR = resolve(__dirname, "hero-stats");
const CONFIGURED_OUT_DIR = process.env.STATS_OUT_DIR?.trim();
const OUT_DIR = CONFIGURED_OUT_DIR
  ? resolve(CONFIGURED_OUT_DIR)
  : isDirectory(COLOCATED_OUT_DIR)
    ? COLOCATED_OUT_DIR
    : resolve(ROOT, "src/data/hero-stats");
const CONFIGURED_WEB_SUMMARY_PATH = process.env.STATS_WEB_SUMMARY_PATH?.trim();
const WEB_SUMMARY_PATH = CONFIGURED_WEB_SUMMARY_PATH
  ? resolve(CONFIGURED_WEB_SUMMARY_PATH)
  : OUT_DIR === COLOCATED_OUT_DIR
    ? resolve(__dirname, "projections/web-summary.json")
    : null;
const CONFIGURED_WEB_LATEST_DIR = process.env.STATS_WEB_LATEST_DIR?.trim();
const WEB_LATEST_DIR = CONFIGURED_WEB_LATEST_DIR
  ? resolve(CONFIGURED_WEB_LATEST_DIR)
  : OUT_DIR === COLOCATED_OUT_DIR
    ? resolve(__dirname, "projections/web-latest")
    : null;

const BASE = "https://overwatch.blizzard.com/ja-jp/rates/";
const DATA_ENDPOINT = "https://overwatch.blizzard.com/ja-jp/rates/data/";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

// ---------- 収集するフィルタの組み合わせ ----------
// 公式フィルタの確定値 (rates ページの <option> より):
//   region : Americas / Asia / Europe
//   tier   : All / Bronze / Silver / Gold / Platinum / Emerald / Diamond / Master / Grandmaster
//            (Grandmaster は「グランドマスター&チャンピオン」統合)
//   input  : PC / Console     role : All ほかサブロール多数     map : all-maps ほか個別マップ多数
// role は公式FAQ上「表示内容の絞り込み」で、再計算フィルタではないため All だけを取る。
// 下記の軸を直積して FILTERS を生成。軸を足し引きすれば収集範囲を調整できる。
const INPUTS = ["PC", "Console"];
const MAPS = [
  "all-maps",
  "antarctic-peninsula",
  "busan",
  "ilios",
  "lijiang-tower",
  "nepal",
  "oasis",
  "samoa",
  "circuit-royal",
  "dorado",
  "havana",
  "junkertown",
  "rialto",
  "route-66",
  "shambali-monastery",
  "watchpoint-gibraltar",
  // Watchpoint: Grímsvötn (エスコート)。公式 value は "watchpoint-" 接頭辞なしの "grimsvotn"
  // (2026-11-27 確認。"watchpoint-grimsvotn" を渡すと公式は all-maps に縮退して返す)。
  "grimsvotn",
  "aatlis",
  "new-junk-city",
  "suravasa",
  "blizzard-world",
  "eichenwalde",
  "hollywood",
  "kings-row",
  "midtown",
  "neon-junction",
  "numbani",
  "paraiso",
  "colosseo",
  "esperanca",
  "new-queen-street",
  "runasapi"
];
const ROLE = "All";
const REGIONS = ["Americas", "Asia", "Europe"];
const COMP_TIERS = ["All", "Bronze", "Silver", "Gold", "Platinum", "Emerald", "Diamond", "Master", "Grandmaster"];
// 公式APIの競技値は 2026-08-12〜13 に 1 と 2 の間で切り替わったため、run開始時に候補を検証する。
// 保存済み payload との互換性を保つため、canonical の競技値は常に 2 を維持する。
const CANONICAL_QUICK_PLAY_RQ = "0";
const CANONICAL_COMPETITIVE_RQ = "2";
const OFFICIAL_COMPETITIVE_RQ_CANDIDATES = ["2", "1"];

// モードごとに取得するティア: QPは全体のみ / 競技はティア別に展開
const MODE_TIERS = [
  { rq: CANONICAL_QUICK_PLAY_RQ, tiers: ["All"] },
  { rq: CANONICAL_COMPETITIVE_RQ, tiers: COMP_TIERS },
];

// 2入力 × 32マップ × 3地域 × (QP全体1 + 競技9ティア) = 1920 スナップショット
const FILTERS = [];
for (const input of INPUTS)
  for (const map of MAPS)
    for (const region of REGIONS)
      for (const { rq, tiers } of MODE_TIERS)
        for (const tier of tiers)
          FILTERS.push({ input, map, region, role: ROLE, rq, tier });

// Node.js の setTimeout は 32bit 符号付き整数上限 (2^31 - 1) を超えると 1ms に丸められるため上限を検証する。
const MAX_TIMER_MS = 2_147_483_647;

function parseBoundedInt(raw, { name, min = 0, max = Number.MAX_SAFE_INTEGER, description }) {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be ${description}.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be ${description}.`);
  }
  return value;
}

const DEFAULT_DELAY_MS = parseBoundedInt(process.env.STATS_FETCH_DELAY_MS ?? "1000", {
  name: "STATS_FETCH_DELAY_MS",
  min: 0,
  max: MAX_TIMER_MS,
  description: "a non-negative integer",
});
// 第2パス(再試行)と rq 切替後の救済で使うタイムアウト。
const FETCH_TIMEOUT_MS = parseBoundedInt(process.env.STATS_FETCH_TIMEOUT_MS ?? "15000", {
  name: "STATS_FETCH_TIMEOUT_MS",
  min: 1,
  max: MAX_TIMER_MS,
  description: "a positive integer",
});
// 第1パスのタイムアウト (2026-12-10)。実測では公式APIの不調日も応答は「数秒で返る」か
// 「返らない」かの二極で (11-29: 成功応答は最大3.7秒・タイムアウト226件)、15秒待っても
// ほぼ回復しない。一方タイムアウト分は第2パスでほぼ全件回復するため、第1パスは短く切り上げて
// 第2パス (FETCH_TIMEOUT_MS) に回す。第2パスより長くはしない。
const PASS1_FETCH_TIMEOUT_MS = Math.min(
  parseBoundedInt(process.env.STATS_PASS1_FETCH_TIMEOUT_MS ?? "6000", {
    name: "STATS_PASS1_FETCH_TIMEOUT_MS",
    min: 1,
    max: MAX_TIMER_MS,
    description: "a positive integer",
  }),
  FETCH_TIMEOUT_MS
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseCliArgs(argv) {
  let dry = false;
  let pretty = false;
  let limit = FILTERS.length;
  let delayMs = DEFAULT_DELAY_MS;

  for (const arg of argv) {
    if (arg === "--dry") {
      dry = true;
    } else if (arg === "--pretty") {
      pretty = true;
    } else if (arg.startsWith("--limit=")) {
      limit = parseBoundedInt(arg.slice("--limit=".length), {
        name: "--limit",
        min: 0,
        max: Number.MAX_SAFE_INTEGER,
        description: "a non-negative integer",
      });
    } else if (arg.startsWith("--delay-ms=")) {
      delayMs = parseBoundedInt(arg.slice("--delay-ms=".length), {
        name: "--delay-ms",
        min: 0,
        max: MAX_TIMER_MS,
        description: "a non-negative integer",
      });
    } else {
      throw new Error(
        `Unknown CLI option: ${arg} (supported: --dry, --pretty, --limit=<N>, --delay-ms=<N>)`
      );
    }
  }

  return { dry, pretty, limit, delayMs };
}

const FILTER_AXES = ["input", "map", "region", "role", "rq", "tier"];
const QUALITY_METRICS = ["win", "pick", "ban"];
const MIN_COVERAGE_RATE = 2 / 3;
const MIN_HERO_COVERAGE_RATE = 2 / 3;
const MID_RUN_RQ_REPROBE_STREAK = 3;
const MAX_RETRY_AFTER_MS = 60_000;
// 第1パスのタイムアウトが基準回数連続したら公式メンテ/全面障害とみなし、Actions の長時間ハングを
// 防ぐため早期中断する。基準は従来の「再試行タイムアウト(既定15秒) × 60回 ≒ 15分」の待ち時間を
// 維持するよう、第1パスのタイムアウト短縮率に応じて回数を増やす (既定: 15秒/6秒 × 60 = 150回)。
// 回数を60回のままにすると、10分程度の一時障害でも1日分を丸ごと中断してしまうため。
const BASE_CONSECUTIVE_TIMEOUTS = 60;
const MAX_CONSECUTIVE_TIMEOUTS = Math.ceil(
  (BASE_CONSECUTIVE_TIMEOUTS * FETCH_TIMEOUT_MS) / PASS1_FETCH_TIMEOUT_MS
);

class OfficialFilterSelectionError extends Error {
  constructor(message) {
    super(message);
    this.name = "OfficialFilterSelectionError";
  }
}

class OfficialFilterSelectionMissingError extends OfficialFilterSelectionError {
  constructor(message) {
    super(message);
    this.name = "OfficialFilterSelectionMissingError";
    this.code = "missing-selected";
  }
}

class OfficialFilterSelectionMismatchError extends OfficialFilterSelectionError {
  constructor(message, mismatchedAxes = []) {
    super(message);
    this.name = "OfficialFilterSelectionMismatchError";
    this.code = "selection-mismatch";
    this.mismatchedAxes = mismatchedAxes;
  }
}

class FilterCollectionError extends Error {
  constructor(code, message, { url = null } = {}) {
    super(message);
    this.name = "FilterCollectionError";
    this.code = code;
    this.url = url;
  }
}

class CollectionAbortError extends Error {
  constructor(message) {
    super(message);
    this.name = "CollectionAbortError";
  }
}

function normalizeError(err) {
  if (err instanceof Error && Object.isExtensible(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new Error(message, err instanceof Error ? { cause: err } : undefined);
}

function assertOfficialSelection(json, expectedFilter) {
  const selected = json?.rates?.selected;
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) {
    throw new OfficialFilterSelectionMissingError("公式応答に rates.selected がありません。");
  }

  const missingAxes = FILTER_AXES.filter((axis) => {
    if (!Object.hasOwn(selected, axis)) return true;
    const value = selected[axis];
    if (typeof value === "number") return !Number.isFinite(value);
    if (typeof value === "string") return value.trim() === "";
    return true;
  });
  if (missingAxes.length > 0) {
    throw new OfficialFilterSelectionMissingError(
      `公式応答の rates.selected に必須キーが不足しています (${missingAxes.join(", ")})。`
    );
  }

  const mismatches = FILTER_AXES.filter(
    (axis) => String(selected[axis]) !== String(expectedFilter[axis])
  );
  if (mismatches.length === 0) return;

  const details = mismatches
    .map(
      (axis) =>
        `${axis}: requested=${JSON.stringify(expectedFilter[axis])}, selected=${JSON.stringify(selected[axis])}`
    )
    .join("; ");
  throw new OfficialFilterSelectionMismatchError(
    `公式応答の選択値が要求と不一致です (${details})。この応答は保存しません。`,
    mismatches
  );
}

function errorCodeOf(err) {
  if (
    err instanceof OfficialFilterSelectionMissingError ||
    err instanceof OfficialFilterSelectionMismatchError ||
    err instanceof FilterCollectionError
  ) {
    return err.code;
  }
  return "request";
}

function toOfficialFilter(filter, officialCompetitiveRq) {
  return {
    ...filter,
    rq: filter.rq === CANONICAL_COMPETITIVE_RQ ? officialCompetitiveRq : filter.rq,
  };
}

function buildRequest(filter, officialCompetitiveRq) {
  const officialFilter = toOfficialFilter(filter, officialCompetitiveRq);
  const qs = new URLSearchParams(officialFilter).toString();
  return { officialFilter, url: `${DATA_ENDPOINT}?${qs}` };
}

async function fetchOfficialResponse(
  filter,
  officialCompetitiveRq,
  {
    attempts = 1,
    retryMissingSelection = true,
    retrySelectionMismatch = false,
    delayMs = 0,
    timeoutMs = FETCH_TIMEOUT_MS,
  } = {}
) {
  const { officialFilter, url } = buildRequest(filter, officialCompetitiveRq);
  let lastError;
  let selectionMatched = false;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const json = await fetchJsonOnce(url, timeoutMs);
      assertOfficialSelection(json, officialFilter);
      selectionMatched = true;
      const parsed = parseRates(json);
      if (parsed.slugCount === 0) {
        throw new FilterCollectionError(
          "empty-rates",
          "0件 (レスポンス構造が変わった可能性。rates.rates を要確認)",
          { url }
        );
      }
      if (parsed.slugCount !== parsed.rowCount) {
        throw new FilterCollectionError(
          "missing-row-id",
          `一部取りこぼし (slug ${parsed.slugCount} / 行 ${parsed.rowCount})`,
          { url }
        );
      }
      return { parsed, url, attempts: attempt };
    } catch (rawErr) {
      const err = normalizeError(rawErr);
      err.attempts = attempt;
      if (!err.url) err.url = url;
      if (selectionMatched && filter.rq === CANONICAL_COMPETITIVE_RQ) {
        err.officialCompetitiveRq = officialCompetitiveRq;
      }
      lastError = err;
      // 選択不一致の再試行は通常フィルタのみ。競技 rq の候補探査では不一致が「候補の棄却」を
      // 意味するため、resolveOfficialCompetitiveResponse は既定(false)のまま呼ぶ。
      const retryableSelection =
        (err instanceof OfficialFilterSelectionMissingError && retryMissingSelection) ||
        (err instanceof OfficialFilterSelectionMismatchError && retrySelectionMismatch);
      const retryableTransport = !(err instanceof OfficialFilterSelectionError);
      if (attempt >= attempts || (!retryableSelection && !retryableTransport)) throw err;
      if (delayMs > 0) {
        const backoffMs = Math.min(delayMs * attempt, Math.max(delayMs, 5000));
        await sleep(Math.max(backoffMs, retryAfterUntil - Date.now()));
      }
    }
  }
  throw lastError;
}

async function resolveOfficialCompetitiveResponse(
  filter,
  delayMs,
  attemptsPerCandidate = 3,
  timeoutMs = FETCH_TIMEOUT_MS
) {
  const rejected = [];
  let attempts = 0;
  for (let i = 0; i < OFFICIAL_COMPETITIVE_RQ_CANDIDATES.length; i++) {
    const candidate = OFFICIAL_COMPETITIVE_RQ_CANDIDATES[i];
    try {
      const response = await fetchOfficialResponse(filter, candidate, {
        attempts: attemptsPerCandidate,
        retryMissingSelection: true,
        delayMs,
        timeoutMs,
      });
      console.log(`公式競技モードを rq=${candidate} で確定`);
      return { ...response, attempts: attempts + response.attempts, officialCompetitiveRq: candidate };
    } catch (err) {
      attempts += err.attempts ?? 1;
      err.attempts = attempts;
      // 先行試行で rates.selected が一致済みなら競技 rq 自体は確定しているため、後続試行の
      // 一時的な選択不一致で別候補へ切り替えたり全候補棄却扱いにしたりしない。
      if (err.officialCompetitiveRq) {
        console.log(`公式競技モードを rq=${err.officialCompetitiveRq} で確定`);
        throw err;
      }
      if (err instanceof OfficialFilterSelectionMissingError) throw err;
      if (!(err instanceof OfficialFilterSelectionError)) throw err;
      rejected.push(`rq=${candidate}: ${err.message}`);
      if (i < OFFICIAL_COMPETITIVE_RQ_CANDIDATES.length - 1) {
        console.warn(`公式競技 rq=${candidate} は選択不一致。次候補を確認します。`);
        if (delayMs > 0) await waitForNextRequestSlot(delayMs);
      }
    }
  }
  const error = new OfficialFilterSelectionError(
    `公式競技モードを確定できません (${rejected.join(" / ")})。保存を中断します。`
  );
  error.attempts = attempts;
  throw error;
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.min(Math.max(0, seconds * 1000), MAX_RETRY_AFTER_MS) : null;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  return Math.min(Math.max(0, targetMs - Date.now()), MAX_RETRY_AFTER_MS);
}

// ---------- リクエスト間隔 ----------
// 礼儀の間隔 (delayMs) は「前回リクエストの開始」から数える (2026-12-10)。従来は応答受信後に
// delayMs 待っていたため、実際の間隔は delayMs + 応答時間 (中央値約0.17秒) だった。開始基準でも
// 「delayMs に1回以下」の上限は変わらず、1,920件で約5〜6分短縮できる。
let lastRequestStartedAt = null;
// HTTP 429/503 の Retry-After が明ける時刻 (応答受信時点から数える)。即時再試行やパスの切り替わりでも
// 待機が失われないよう、呼び出し側で受け渡さずここで保持する。
let retryAfterUntil = 0;

// 次のリクエストを送ってよい時刻まで待つ。
function waitForNextRequestSlot(intervalMs) {
  const remainingIntervalMs =
    lastRequestStartedAt === null ? 0 : lastRequestStartedAt + intervalMs - Date.now();
  const waitMs = Math.max(remainingIntervalMs, retryAfterUntil - Date.now(), 0);
  return waitMs > 0 ? sleep(waitMs) : Promise.resolve();
}

async function fetchJsonOnce(url, timeoutMs = FETCH_TIMEOUT_MS) {
  lastRequestStartedAt = Date.now();
  runStats.requests += 1;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": UA,
        "Accept-Language": "ja,en",
        "X-Requested-With": "XMLHttpRequest",
      },
    });
    if (!res.ok) {
      clearTimeout(timeoutId);
      const retryAfterMs =
        res.status === 429 || res.status === 503
          ? parseRetryAfterMs(res.headers?.get?.("retry-after"))
          : null;
      res.body?.cancel?.().catch(() => {});
      if (retryAfterMs !== null) retryAfterUntil = Date.now() + retryAfterMs;
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } catch (error) {
    if (controller.signal.aborted) {
      const timeoutError = new Error(`公式API応答待ちが ${timeoutMs}ms を超えました。`);
      timeoutError.isTimeout = true;
      runStats.timeouts += 1;
      throw timeoutError;
    }
    if (error instanceof Error && error.message === "fetch failed" && error.cause) {
      const causeDetail =
        typeof error.cause === "object"
          ? error.cause.code || error.cause.message || String(error.cause)
          : String(error.cause);
      if (causeDetail) {
        const detailed = new Error(`fetch failed (${causeDetail})`, { cause: error.cause });
        throw detailed;
      }
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

function normNum(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string") {
    const text = value.trim().replace(/%$/, "").trim();
    // Number() は "0x10"(=16) や "1e1"(=10) も受け付けるため、非負の10進数値表記だけを許可する。
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
    value = Number(text);
  }
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return value === 0 ? 0 : value;
}

// JSON から { slug: {win, pick, ban} } を抽出。出力 shape は既存データと同じ。
function parseRates(json) {
  const rows = json?.rates?.rates;
  if (!Array.isArray(rows)) return { heroes: Object.create(null), slugCount: 0, rowCount: 0 };
  const heroes = Object.create(null);
  for (const row of rows) {
    const slug = typeof row?.id === "string" ? row.id.trim() : "";
    if (!slug) continue;
    const cells = row.cells && typeof row.cells === "object" && !Array.isArray(row.cells) ? row.cells : {};
    heroes[slug] = {
      win: normNum(cells.winrate),
      pick: normNum(cells.pickrate),
      ban: normNum(cells.banrate),
    };
  }
  return { heroes, slugCount: Object.keys(heroes).length, rowCount: rows.length };
}

function filterLabel(filter) {
  return `${filter.input}/${filter.map}/${filter.rq === "0" ? "QP" : "ランク"}/${filter.region}/${filter.tier}`;
}

function filterKey(filter) {
  return FILTER_AXES.map((axis) => String(filter[axis])).join("|");
}

const FILTER_ORDER = new Map(FILTERS.map((filter, index) => [filterKey(filter), index]));

function compareCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// 保存順を FILTERS の定義順に揃える。第2パスで回復したフィルタを末尾に push したままだと、
// 同じデータでも日によって snapshots の並びが変わり、重複排除や後段の差分が壊れるため。
function sortByFilterOrder(items, getFilter) {
  const indexOf = (item) => FILTER_ORDER.get(filterKey(getFilter(item))) ?? Number.MAX_SAFE_INTEGER;
  return [...items].sort((a, b) => {
    const diff = indexOf(a) - indexOf(b);
    return diff !== 0 ? diff : compareCodePoint(filterKey(getFilter(a)), filterKey(getFilter(b)));
  });
}

function filterFailure(code, message, filter, url = null, attempts = 1) {
  return { filter, url, code, message, attempts };
}

async function fetchFilterSnapshot(
  filter,
  officialCompetitiveRq,
  { attempts, delayMs, resolveCompetitive = false, timeoutMs = FETCH_TIMEOUT_MS } = {}
) {
  let response;
  if (resolveCompetitive) {
    response = await resolveOfficialCompetitiveResponse(filter, delayMs, attempts ?? 3, timeoutMs);
  } else {
    response = await fetchOfficialResponse(filter, officialCompetitiveRq, {
      attempts,
      retryMissingSelection: true,
      retrySelectionMismatch: true,
      delayMs,
      timeoutMs,
    });
  }

  const effectiveCompetitiveRq = response.officialCompetitiveRq ?? officialCompetitiveRq;
  const parsed = response.parsed;
  return {
    snapshot: { filters: filter, url: response.url, heroCount: parsed.slugCount, heroes: parsed.heroes },
    officialCompetitiveRq: effectiveCompetitiveRq,
  };
}

function axisValues(filter) {
  return {
    input: filter.input,
    map: filter.map,
    region: filter.region,
    mode: filter.rq === "0" ? "QP" : "ランク",
    rq: filter.rq,
    tier: filter.tier,
  };
}

function calculateCoverage(activeFilters, snapshots) {
  const buckets = new Map();
  const compoundBuckets = new Map();

  const ensure = (map, key) => {
    if (!map.has(key)) map.set(key, { expected: 0, captured: 0 });
    return map.get(key);
  };

  for (const filter of activeFilters) {
    for (const [axis, value] of Object.entries(axisValues(filter))) {
      ensure(buckets, `${axis}=${value}`).expected += 1;
    }
    ensure(compoundBuckets, `${filter.input}|${filter.map}|${filter.region}`).expected += 1;
  }

  for (const snapshot of snapshots) {
    for (const [axis, value] of Object.entries(axisValues(snapshot.filters))) {
      ensure(buckets, `${axis}=${value}`).captured += 1;
    }
    ensure(compoundBuckets, `${snapshot.filters.input}|${snapshot.filters.map}|${snapshot.filters.region}`).captured += 1;
  }

  const withRates = (entries) => Object.fromEntries(
    [...entries].map(([key, value]) => [
      key,
      {
        expected: value.expected,
        captured: value.captured,
        rate: value.expected === 0 ? 1 : value.captured / value.expected,
      },
    ])
  );

  const axis = withRates(buckets);
  const compound = withRates(compoundBuckets);
  const insufficient = [
    ...Object.entries(axis)
      .filter(([, value]) => value.captured < Math.ceil(value.expected * MIN_COVERAGE_RATE))
      .map(([key, value]) => [`axis:${key}`, value]),
    ...Object.entries(compound)
      .filter(([, value]) => value.captured < Math.ceil(value.expected * MIN_COVERAGE_RATE))
      .map(([key, value]) => [`input-map-region:${key}`, value]),
  ];
  return { axis, compound, insufficient };
}

function quarantineIncompleteMaps(activeFilters, snapshots, failures) {
  const coverage = calculateCoverage(activeFilters, snapshots);
  const quarantined = new Map();

  for (const [key, value] of Object.entries(coverage.axis)) {
    if (!key.startsWith("map=")) continue;
    if (value.captured >= Math.ceil(value.expected * MIN_COVERAGE_RATE)) continue;
    quarantined.set(key.slice(4), value);
  }
  for (const [key, value] of Object.entries(coverage.compound)) {
    if (value.captured >= Math.ceil(value.expected * MIN_COVERAGE_RATE)) continue;
    const [, map] = key.split("|");
    if (!quarantined.has(map)) {
      const mapCoverage = coverage.axis[`map=${map}`];
      quarantined.set(map, mapCoverage);
    }
  }

  if (quarantined.size === 0) {
    return { activeFilters, snapshots, quarantinedMaps: [] };
  }

  // all-maps は集約ファイルの本体。隔離すると正常な系統の分まで空のまま保存されるため、中断して次の起動に任せる。
  if (quarantined.has("all-maps")) {
    const { captured, expected } = quarantined.get("all-maps");
    console.error(
      `\nall-maps の取得率が品質基準未満です (取得 ${captured}/${expected})。全マップ合計を欠いたまま保存しないよう中断します。`
    );
    throw new CollectionAbortError("all-maps coverage check failed");
  }

  const quarantinedNames = new Set(quarantined.keys());
  const existingFailures = new Set(failures.map((failure) => filterKey(failure.filter)));
  for (const filter of activeFilters) {
    if (!quarantinedNames.has(filter.map) || existingFailures.has(filterKey(filter))) continue;
    failures.push(
      filterFailure(
        "map-quarantined",
        `マップ ${filter.map} の取得率が品質基準未満のためマップ全体を除外`,
        filter,
        null,
        1
      )
    );
  }

  const quarantinedMaps = [...quarantined].map(([map, value]) => ({
    map,
    capturedFilterCountBeforeQuarantine: value.captured,
    expectedFilterCount: value.expected,
    rateBeforeQuarantine: value.rate,
  }));
  console.warn(`\n⚠ 品質基準未満の ${quarantinedMaps.length} マップを全体隔離します:`);
  for (const item of quarantinedMaps) {
    console.warn(`  - ${item.map}: ${item.capturedFilterCountBeforeQuarantine}/${item.expectedFilterCount}`);
  }

  return {
    activeFilters: activeFilters.filter((filter) => !quarantinedNames.has(filter.map)),
    snapshots: snapshots.filter((snapshot) => !quarantinedNames.has(snapshot.filters.map)),
    quarantinedMaps,
  };
}

function assertCoverage(activeFilters, snapshots) {
  const coverage = calculateCoverage(activeFilters, snapshots);
  if (coverage.insufficient.length === 0) return coverage;

  console.error(
    `\n部分欠損の偏りを検知しました。軸またはinput/map/regionグループの取得率が ${
      Math.round(MIN_COVERAGE_RATE * 100)
    }% 未満のため、保存を中断します。`
  );
  for (const [key, value] of coverage.insufficient.slice(0, 10)) {
    console.error(`  - ${key}: ${value.captured}/${value.expected}`);
  }
  if (coverage.insufficient.length > 10) {
    console.error(`  ... 他 ${coverage.insufficient.length - 10} グループ`);
  }
  throw new CollectionAbortError("coverage check failed");
}

function readJsonFile(path) {
  if (!path) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn(`⚠ スナップショット ${basename(path)} の形式が不正なため比較をスキップします。`);
      return null;
    }
    return expandSnapshotPayload(parsed);
  } catch (err) {
    console.warn(`⚠ スナップショット ${basename(path)} を読み込めないため比較をスキップします: ${err.message}`);
    return null;
  }
}

// 差分更新の土台になる既存の集計を読む。読めないまま進むと過去の時系列を当日分だけで上書きするため中断する。
function readExistingProjection(path, hasPreviousSnapshot) {
  if (!path) return null;
  const abort = (reason, cause) => {
    throw new Error(
      `集計 ${basename(path)} ${reason}。過去の履歴を失わないよう収集を中断します。` +
        "全期間の日別 JSON を展開した状態で npm run stats:build-web-summary を実行し、再構築してください。",
      { cause }
    );
  };
  if (!existsSync(path)) return hasPreviousSnapshot ? abort("がありません") : null;
  let projection;
  try {
    projection = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    abort("を読み込めません", err);
  }
  if (projection?.schemaVersion !== 1 || !Array.isArray(projection.days)) abort("の形式が不正です");
  return projection;
}

function readPreviousHeroUniverse(previousPayload) {
  if (!previousPayload || !Array.isArray(previousPayload.snapshots)) return new Set();
  const heroes = new Set();
  for (const snapshot of previousPayload.snapshots) {
    if (!snapshot?.heroes || typeof snapshot.heroes !== "object" || Array.isArray(snapshot.heroes)) continue;
    for (const slug of Object.keys(snapshot.heroes)) heroes.add(slug);
  }
  return heroes;
}

function assertHeroAvailability(snapshots, previousPayload) {
  const expectedHeroes = readPreviousHeroUniverse(previousPayload);
  if (expectedHeroes.size === 0) return;
  for (const snapshot of snapshots) {
    const captured = [...expectedHeroes].filter((slug) => Object.hasOwn(snapshot.heroes, slug)).length;
    const minimum = Math.ceil(expectedHeroes.size * MIN_HERO_COVERAGE_RATE);
    if (captured >= minimum) continue;
    console.error(
      `\nヒーロー行の欠損を検知しました: ${filterLabel(snapshot.filters)} は ${captured}/${expectedHeroes.size} 件。` +
        "前回スナップショット比で大きく欠けているため、保存を中断します。"
    );
    throw new CollectionAbortError("hero availability check failed");
  }
}

function collectQuality(snapshots, failures, previousPayload, coverage, quarantinedMaps) {
  const heroUniverse = readPreviousHeroUniverse(previousPayload);
  for (const snapshot of snapshots) {
    for (const slug of Object.keys(snapshot.heroes)) heroUniverse.add(slug);
  }

  const incompleteSnapshots = [];
  for (const snapshot of snapshots) {
    const missingHeroes = [...heroUniverse].filter((slug) => !Object.hasOwn(snapshot.heroes, slug)).sort();
    const requiredMetrics = snapshot.filters.rq === CANONICAL_QUICK_PLAY_RQ
      ? ["win", "pick"]
      : QUALITY_METRICS;
    const missingMetrics = Object.create(null);
    for (const slug of Object.keys(snapshot.heroes).sort()) {
      const values = snapshot.heroes[slug];
      const missing = requiredMetrics.filter((metric) => values[metric] == null);
      if (missing.length > 0) missingMetrics[slug] = missing;
    }
    if (missingHeroes.length > 0 || Object.keys(missingMetrics).length > 0) {
      incompleteSnapshots.push({
        filters: snapshot.filters,
        missingHeroes,
        missingMetrics,
      });
    }
  }

  const missingMetricCount = incompleteSnapshots.reduce(
    (total, issue) => total + Object.values(issue.missingMetrics).reduce((n, metrics) => n + metrics.length, 0),
    0
  );
  return {
    status: failures.length > 0 || incompleteSnapshots.length > 0 ? "partial" : "complete",
    heroUniverse: [...heroUniverse].sort(),
    failedFilters: failures.map(({ filter, code, message, attempts }) => ({ filter, code, message, attempts })),
    incompleteSnapshots,
    incompleteSnapshotCount: incompleteSnapshots.length,
    missingMetricCount,
    quarantinedMaps,
    coverageByAxis: coverage.axis,
    coverageByInputMapRegion: coverage.compound,
  };
}

function hasAnyNumericMetric(heroes) {
  return Object.values(heroes).some((h) => h.win != null || h.pick != null || h.ban != null);
}

function heroesSignature(heroes) {
  return Object.keys(heroes)
    .sort()
    .map((slug) => {
      const v = heroes[slug];
      return `${slug}:${v.win},${v.pick},${v.ban}`;
    })
    .join("|");
}

function assertTierAxisNotCollapsed(snapshots) {
  const byGroup = new Map();
  for (const snapshot of snapshots) {
    // シーズン初日・新マップ直後の低サンプルで全ヒーローが null のスナップショット同士が
    // 同値になるのは縮退ではないため比較対象から外す (全体が全 null なら BAN率検査で止まる)。
    if (!hasAnyNumericMetric(snapshot.heroes)) continue;
    const f = snapshot.filters;
    const key = `${f.input}|${f.map}|${f.region}|${f.rq}`;
    if (!byGroup.has(key)) byGroup.set(key, new Map());
    byGroup.get(key).set(f.tier, heroesSignature(snapshot.heroes));
  }

  let tierGroups = 0;
  const collapsedExamples = [];
  for (const [key, tiers] of byGroup) {
    if (tiers.size < 2) continue;
    tierGroups++;
    const referenceSignature = tiers.get("All") ?? tiers.values().next().value;
    const everyTierIdentical = [...tiers.values()].every((signature) => signature === referenceSignature);
    if (everyTierIdentical) collapsedExamples.push(key);
  }

  if (collapsedExamples.length > 0) {
    console.error(
      `\n縮退検知: ${collapsedExamples.length}/${tierGroups} グループで全ティア変種が完全同値。` +
        " tier軸が反映されていない可能性があるため、保存を中断します。"
    );
    for (const key of collapsedExamples.slice(0, 10)) console.error(`  - ${key}`);
    if (collapsedExamples.length > 10) console.error(`  ... 他 ${collapsedExamples.length - 10} 件`);
    throw new CollectionAbortError("tier axis collapsed");
  }
}

// rq/map 軸の縮退検知 (2026-07-19)
// 公式APIは日によって rq/map フィルタを適用せず、クイック・プレイの既定ビューを返すことがある。
// 実測 (2026-07-05〜18) では 11 日中 5 日がこの状態で、rq=2 を要求しても
//   - BAN率が全フィルタで消える (BANはランクでのみ発生する)
//   - per-map が全マップ all-maps と同一になる
//   - rq=2 の中身が rq=0 と完全に一致する
// という3点が同時に起きる。返る値自体はロール別合計 100/200/200 が成立する整合したQPデータのため、
// 保存してしまうと後段では異常と分からず、時系列 delta が「実際には動いていないヒーローの
// 大きな変動」として現れる (/stats/ の急上昇・急降下が誤表示になる)。
//
// assertTierAxisNotCollapsed はティア軸しか見ておらず、縮退時もティア軸は生きているため素通りする。
// ここで BAN率の欠落と rq 軸の一致を検査し、縮退日は保存せず中断する。
function assertRankedAxisNotCollapsed(snapshots) {
  const ranked = snapshots.filter((s) => s.filters.rq === "2");
  if (ranked.length === 0) return; // ランクを収集していない構成なら検査対象外
  // (1) BAN率の欠落。単発の取得失敗による部分欠損と区別するため、半数割れのみ縮退とみなす。
  const withBan = ranked.filter((s) => Object.values(s.heroes).some((h) => (h.ban ?? 0) > 0));
  if (withBan.length < ranked.length / 2) {
    console.error(
      `\n縮退検知: rq=2 の ${ranked.length - withBan.length}/${ranked.length} フィルタで BAN率が空。` +
        " ランクを要求したのにクイック・プレイの既定ビューが返っている疑いがあるため、保存を中断します。"
    );
    throw new CollectionAbortError("ranked ban rate collapsed");
  }
  // (2) rq 軸そのものの一致。同じ input/map/region/tier で rq=2 と rq=0 が同値なら rq が効いていない。
  const byKey = new Map();
  for (const s of snapshots) {
    if (!hasAnyNumericMetric(s.heroes)) continue;
    const f = s.filters;
    byKey.set(`${f.input}|${f.map}|${f.region}|${f.tier}|${f.rq}`, heroesSignature(s.heroes));
  }
  const collapsed = [];
  for (const [key, signature] of byKey) {
    if (!key.endsWith("|2")) continue;
    const qpKey = key.replace(/\|2$/, "|0");
    if (byKey.has(qpKey) && byKey.get(qpKey) === signature) collapsed.push(key.slice(0, -2));
  }
  if (collapsed.length > 0) {
    console.error(
      `\n縮退検知: ${collapsed.length} グループで rq=2 (ランク) と rq=0 (QP) が完全同値。` +
        " rq軸が反映されていないため、保存を中断します。"
    );
    for (const key of collapsed.slice(0, 10)) console.error(`  - ${key}`);
    if (collapsed.length > 10) console.error(`  ... 他 ${collapsed.length - 10} 件`);
    throw new CollectionAbortError("ranked rq axis collapsed");
  }
}

// ---------- 重複排除 ----------
// OUT_DIR にある「保存予定日より前で最新」のスナップショットのパスを返す (無ければ null)。
function findLatestSnapshotPath(outDir, targetDate) {
  let files;
  try {
    files = readdirSync(outDir);
  } catch {
    return null; // 初回実行などディレクトリ不在は「比較対象なし」扱い
  }
  const dates = files
    .map((name) => /^(\d{4}-\d{2}-\d{2})\.json$/.exec(name)?.[1])
    .filter((d) => d && d < targetDate)
    .sort();
  return dates.length > 0 ? resolve(outDir, `${dates[dates.length - 1]}.json`) : null;
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalizeValue(value[key])])
  );
}

// 比較用の正規形。capturedAt と手動記入の patch は無視し、snapshots/失敗/不完全リストは
// フィルタ順に並べ替え、オブジェクトのキー順も正規化する (過去ファイルには第2パス回復分が
// 末尾に並んだものや、APIのヒーロー返却順が変わる場合があるため)。snapshot.url は公式の競技
// rq (1/2) の切り替えだけで変わり、数値データとは無関係なので比較から外す。
function comparablePayload(payload) {
  const quality = payload?.collectionQuality;
  const hasQualityObject = Boolean(quality && typeof quality === "object" && !Array.isArray(quality));
  const rawSnapshots = Array.isArray(payload?.snapshots) ? payload.snapshots : [];
  return JSON.stringify(
    canonicalizeValue({
      ...payload,
      capturedAt: null,
      patch: null,
      collectionQuality: hasQualityObject
        ? {
            ...quality,
            heroUniverse: Array.isArray(quality.heroUniverse) ? [...quality.heroUniverse].sort() : [],
            failedFilters: sortByFilterOrder(
              Array.isArray(quality.failedFilters) ? quality.failedFilters : [],
              (item) => item?.filter ?? {}
            ),
            incompleteSnapshots: sortByFilterOrder(
              Array.isArray(quality.incompleteSnapshots) ? quality.incompleteSnapshots : [],
              (item) => item?.filters ?? {}
            ).map((issue) => ({
              ...(issue && typeof issue === "object" ? issue : {}),
              missingHeroes: Array.isArray(issue?.missingHeroes) ? [...issue.missingHeroes].sort() : [],
            })),
            quarantinedMaps: (Array.isArray(quality.quarantinedMaps) ? [...quality.quarantinedMaps] : []).sort(
              (a, b) => compareCodePoint(String(a?.map), String(b?.map))
            ),
          }
        : quality,
      snapshots: sortByFilterOrder(rawSnapshots, (item) => item?.filters ?? {}).map((snapshot) => {
        if (!snapshot || typeof snapshot !== "object") return snapshot;
        const { url, ...rest } = snapshot;
        return rest;
      }),
    })
  );
}

// capturedAt (と patch・snapshot.url・並び順) を除いて完全一致か。前ファイルが読めない/壊れている場合は
// false (=通常どおり保存)。
function isSameExceptCapturedAt(payload, previousPayload) {
  if (!previousPayload) return false;
  try {
    return comparablePayload(payload) === comparablePayload(previousPayload);
  } catch {
    return false;
  }
}

// 数値だけの比較。両日にある条件のうちヒーロー値が異なる数と、片方にしかない条件の数を返す。
// 当日の取得失敗 (公式の一時的な不調) による条件の有無の差は「数値の変化」と区別する。
function compareSnapshotData(currentSnapshots, previousPayload) {
  const previousByKey = new Map();
  for (const snapshot of previousPayload?.snapshots ?? []) {
    if (!snapshot?.filters || !snapshot?.heroes) continue;
    previousByKey.set(filterKey(snapshot.filters), heroesSignature(snapshot.heroes));
  }
  const currentKeys = new Set();
  let changed = 0;
  let onlyCurrent = 0;
  for (const snapshot of currentSnapshots) {
    const key = filterKey(snapshot.filters);
    currentKeys.add(key);
    if (!previousByKey.has(key)) {
      onlyCurrent += 1;
    } else if (previousByKey.get(key) !== heroesSignature(snapshot.heroes)) {
      changed += 1;
    }
  }
  let onlyPrevious = 0;
  for (const key of previousByKey.keys()) if (!currentKeys.has(key)) onlyPrevious += 1;
  return { changed, onlyCurrent, onlyPrevious };
}

async function tryMidRunCompetitiveRqSwitch(filter, currentCompetitiveRq, delayMs, timeoutMs = FETCH_TIMEOUT_MS) {
  const alternateCandidates = OFFICIAL_COMPETITIVE_RQ_CANDIDATES.filter(
    (candidate) => candidate !== currentCompetitiveRq
  );
  let extraAttempts = 0;
  let confirmedRq = null;
  let confirmedError = null;
  // 別候補が選択不一致で明確に拒否されたか。504 などの一時的な失敗では拒否とみなさず、次の不一致で再探査する。
  let rejected = true;
  for (const candidate of alternateCandidates) {
    if (delayMs > 0) await waitForNextRequestSlot(delayMs);
    try {
      const altResponse = await fetchOfficialResponse(filter, candidate, {
        attempts: 1,
        retryMissingSelection: false,
        retrySelectionMismatch: false,
        delayMs,
        timeoutMs,
      });
      extraAttempts += altResponse.attempts ?? 1;
      console.log(`公式競技モードの途中切替を検知: rq=${currentCompetitiveRq} → rq=${candidate}`);
      return {
        switched: true,
        officialCompetitiveRq: candidate,
        extraAttempts,
        snapshot: {
          filters: filter,
          url: altResponse.url,
          heroCount: altResponse.parsed.slugCount,
          heroes: altResponse.parsed.heroes,
        },
      };
    } catch (altErr) {
      extraAttempts += altErr?.attempts ?? 1;
      if (altErr?.officialCompetitiveRq) {
        console.log(`公式競技モードの途中切替を検知: rq=${currentCompetitiveRq} → rq=${altErr.officialCompetitiveRq}`);
        confirmedRq = altErr.officialCompetitiveRq;
        confirmedError = altErr;
        break;
      }
      if (!(altErr instanceof OfficialFilterSelectionMismatchError)) rejected = false;
    }
  }
  return {
    switched: false,
    officialCompetitiveRq: confirmedRq,
    confirmedError,
    rejected,
    extraAttempts,
    snapshot: null,
  };
}

// ---------- 未更新の早期判定 (2026-12-10) ----------
// 前回と完全に同じデータの日は約12%あり、従来は1,920件を取り切ってから重複として破棄していた。
// 第1パスで all-maps (両入力×3地域×10 = 60条件) を先に取得し、前回と同一かを判定する。
// 過去データ (114日分) では all-maps が同一なのに個別マップが変わった日が2日 (各1条件) あったため、
// 既定は「判定を記録するだけ」で全件取得を続け、最終の重複判定と照合して精度を検証する。
// STATS_EARLY_SKIP_UNCHANGED=1 のときだけ、同一判定で取得を打ち切る (保存しない)。
function parseEarlySkipSetting(raw) {
  const value = (raw ?? "").trim();
  if (value === "" || value === "0") return false;
  if (value === "1") return true;
  throw new Error("STATS_EARLY_SKIP_UNCHANGED must be 0 or 1.");
}

function isEarlyCheckFilter(filter) {
  return filter.map === "all-maps";
}

// 判定用 all-maps の即時再試行はこの件数まで。これを超える失敗は公式の不調時間帯とみなし、
// 第2パスに任せて判定不可とする (不調中に15秒待ちを重ねないため)。
const MAX_EARLY_CHECK_RETRIES = 10;

function sameFilterPlanShape(previousPlan) {
  if (!previousPlan || typeof previousPlan !== "object") return false;
  const current = { inputs: INPUTS, maps: MAPS, regions: REGIONS, role: ROLE, modeTiers: MODE_TIERS };
  const previous = {
    inputs: previousPlan.inputs,
    maps: previousPlan.maps,
    regions: previousPlan.regions,
    role: previousPlan.role,
    modeTiers: previousPlan.modeTiers,
  };
  return JSON.stringify(canonicalizeValue(current)) === JSON.stringify(canonicalizeValue(previous));
}

// 収集構成と対象条件数が同じか (--limit の部分取得と全件取得を比べないため)。
function hasSameCollectionRange(otherPayload, activeFilterCount) {
  const plan = otherPayload?.filterPlan;
  return sameFilterPlanShape(plan) && plan.capturedFilterCount + (plan.failedFilterCount ?? 0) === activeFilterCount;
}

// 省略してよいのは「前回が同じ構成・同じ取得範囲で、all-maps が全条件一致した」とき。
// 前回の失敗フィルタは、失敗許容の範囲内かつ all-maps 以外に限り許容する (2026-12-13)。公式側が
// 特定の低サンプル条件で 504 を返し続ける日 (12-11〜: Console/Asia/競技GM の一部マップ) は毎回
// 同じ条件が欠けるため、完全取得を要求すると判定自体が一度も行えなかった。
// 省略時は前回分が残るだけなので、当日なら取れたかもしれない前回の欠損条件を埋められない点だけが差となる。
function previousEligibilityIssue({ previousPayload, activeFilterCount, maxFailures }) {
  if (!previousPayload || !Array.isArray(previousPayload.snapshots)) return "前回スナップショットなし";
  const plan = previousPayload.filterPlan;
  if (!sameFilterPlanShape(plan)) return "前回と収集構成が異なる";
  if ((plan.quarantinedMapCount ?? 0) !== 0) return "前回にマップ隔離あり";
  const previousFailedCount = Number.isSafeInteger(plan.failedFilterCount) ? plan.failedFilterCount : null;
  if (previousFailedCount === null || plan.capturedFilterCount + previousFailedCount !== activeFilterCount) {
    return "前回と取得範囲が異なる";
  }
  if (previousFailedCount > maxFailures) return "前回の欠損が失敗許容を超える";
  if (previousFailedCount > 0) {
    const previousFailures = previousPayload.collectionQuality?.failedFilters;
    if (!Array.isArray(previousFailures) || previousFailures.length !== previousFailedCount) {
      return "前回の欠損内容が不明";
    }
    if (previousFailures.some((failure) => !failure?.filter || isEarlyCheckFilter(failure.filter))) {
      return "前回の all-maps に欠損あり";
    }
  }
  return null;
}

function checkUnchangedEarly({
  earlyCheckFilters,
  snapshots,
  failures,
  previousPayload,
  previousPath,
  activeFilterCount,
  maxFailures,
}) {
  const unavailable = (reason) => ({ verdict: "unavailable", reason, checked: earlyCheckFilters.length });
  const issue = previousEligibilityIssue({ previousPayload, activeFilterCount, maxFailures });
  if (issue) return unavailable(issue);
  const previousFailedCount = previousPayload.filterPlan.failedFilterCount;
  const failedKeys = new Set(failures.map((failure) => filterKey(failure.filter)));
  if (earlyCheckFilters.some((filter) => failedKeys.has(filterKey(filter)))) {
    return unavailable("判定用 all-maps の取得失敗あり");
  }
  const previousByKey = new Map();
  for (const snapshot of previousPayload.snapshots) {
    if (!snapshot?.filters || !snapshot?.heroes) continue;
    previousByKey.set(filterKey(snapshot.filters), heroesSignature(snapshot.heroes));
  }
  const currentByKey = new Map(snapshots.map((snapshot) => [filterKey(snapshot.filters), snapshot]));
  let changed = 0;
  for (const filter of earlyCheckFilters) {
    const key = filterKey(filter);
    const current = currentByKey.get(key);
    if (!current || previousByKey.get(key) !== heroesSignature(current.heroes)) changed += 1;
  }
  return {
    verdict: changed === 0 ? "same" : "changed",
    checked: earlyCheckFilters.length,
    changed,
    previousFile: basename(previousPath),
    previousFailedCount,
  };
}

function describeEarlyCheck(check, enabled) {
  if (!check) return "未実施";
  if (check.verdict === "unavailable") return `判定不可 (${check.reason})`;
  const previousGap = check.previousFailedCount > 0 ? `。前回欠損 ${check.previousFailedCount} 条件あり` : "";
  if (check.verdict === "changed") {
    return `変化あり (all-maps ${check.changed}/${check.checked} 条件が ${check.previousFile} と異なる${previousGap})`;
  }
  return enabled
    ? `同一 (all-maps ${check.checked} 条件が ${check.previousFile} と一致${previousGap})`
    : `同一 (all-maps ${check.checked} 条件が ${check.previousFile} と一致${previousGap}。記録のみで全件取得を続けます` +
        "。STATS_EARLY_SKIP_UNCHANGED=1 なら省略)";
}

// ---------- 実行結果の要約 (2026-12-10) ----------
// 効果確認をログのダウンロードなしで行えるよう、所要時間・タイムアウト数・結果を最後に出力する。
// GitHub Actions では GITHUB_STEP_SUMMARY に Markdown 表として書き出し、実行画面に表示される。
const runStats = {
  startedAt: Date.now(),
  pass1EndedAt: null,
  requests: 0,
  timeouts: 0,
  pass1Failures: 0,
  pass2Recovered: 0,
  earlyRetryRecovered: 0,
  failedFilterLabels: null,
  snapshotCount: null,
  failedFilterCount: null,
  outcome: null,
  outcomeDetail: "",
  savedFile: null,
  earlyCheck: null,
  earlySkipEnabled: false,
};

const OUTCOME_LABELS = {
  saved: "保存した",
  "dedupe-skip": "前回と同一のため保存なし",
  "early-skip": "未更新の早期判定で取得を省略 (保存なし)",
  dry: "--dry (保存なし)",
  aborted: "中断 (保存なし)",
  error: "エラー (保存なし)",
};

function formatMinutes(ms) {
  return `${(ms / 60_000).toFixed(1)} 分`;
}

// 公式側の持続的な欠損 (特定条件で 504 など) を要約だけで気付けるよう、失敗条件を先頭5件まで示す。
function formatFailedFilterLabels(labels) {
  if (!Array.isArray(labels) || labels.length === 0) return "-";
  const shown = labels.slice(0, 5).join(", ");
  return labels.length > 5 ? `${shown} ほか ${labels.length - 5} 件` : shown;
}

function writeRunSummary() {
  try {
    const endedAt = Date.now();
    const outcome = OUTCOME_LABELS[runStats.outcome] ?? "不明";
    const detail = [
      runStats.savedFile,
      runStats.snapshotCount != null && runStats.outcome !== "early-skip" ? `${runStats.snapshotCount} スナップショット` : null,
      runStats.outcomeDetail || null,
    ].filter(Boolean).join(" / ");
    const early = describeEarlyCheck(runStats.earlyCheck, runStats.earlySkipEnabled);
    const finalSame = runStats.earlyCheck?.finalSame;
    const earlyVerification =
      finalSame === undefined
        ? ""
        : ` → 最終判定 ${finalSame ? "同一" : "変化あり"} (${
            (runStats.earlyCheck.verdict === "same") === finalSame ? "一致" : "不一致"
          })`;
    const rows = [
      ["結果", detail ? `${outcome} (${detail})` : outcome],
      [
        "所要時間",
        `${formatMinutes(endedAt - runStats.startedAt)}` +
          (runStats.pass1EndedAt ? ` (第1パス ${formatMinutes(runStats.pass1EndedAt - runStats.startedAt)})` : ""),
      ],
      ["リクエスト数", String(runStats.requests)],
      ["タイムアウト", String(runStats.timeouts)],
      [
        "第1パスの失敗 → 第2パスで回復",
        `${runStats.pass1Failures} → ${runStats.pass2Recovered}` +
          (runStats.earlyRetryRecovered > 0 ? ` (判定用 all-maps の即時再試行で別途 ${runStats.earlyRetryRecovered} 件回復)` : ""),
      ],
      ["最終的な失敗フィルタ", runStats.failedFilterCount == null ? "-" : String(runStats.failedFilterCount)],
      ["失敗した条件", formatFailedFilterLabels(runStats.failedFilterLabels)],
      ["未更新の早期判定", `${early}${earlyVerification}`],
      [
        "設定",
        `開始間隔 ${runStats.delayMs ?? DEFAULT_DELAY_MS}ms / タイムアウト ${PASS1_FETCH_TIMEOUT_MS}ms・${FETCH_TIMEOUT_MS}ms / ` +
          `早期省略 ${runStats.earlySkipEnabled ? "有効" : "無効 (記録のみ)"}`,
      ],
    ];
    console.log("\n=== 実行結果の要約 ===");
    for (const [key, value] of rows) console.log(`${key}：${value}`);
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      const escape = (text) => String(text).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
      const markdown = [
        "### ヒーロー統計の収集結果",
        "",
        "| 項目 | 値 |",
        "|---|---|",
        ...rows.map(([key, value]) => `| ${escape(key)} | ${escape(value)} |`),
        "",
      ].join("\n");
      appendFileSync(summaryPath, `${markdown}\n`, "utf8");
    }
  } catch (err) {
    console.warn(`⚠ 実行結果の要約を出力できませんでした: ${err?.message ?? err}`);
  }
}

async function main() {
  const { dry, pretty, limit, delayMs } = parseCliArgs(process.argv.slice(2));
  runStats.delayMs = delayMs;
  const capturedAt = new Date().toISOString();
  // STATS_DATE_OVERRIDE は重複排除の動作検証用 (通常運用では使わない)
  const date = (() => {
    const raw = process.env.STATS_DATE_OVERRIDE;
    if (!raw) return capturedAt.slice(0, 10); // YYYY-MM-DD
    const trimmed = raw.trim();
    const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? new Date(`${trimmed}T00:00:00Z`) : null;
    if (
      !parsedDate ||
      Number.isNaN(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== trimmed
    ) {
      throw new Error("STATS_DATE_OVERRIDE must be a valid YYYY-MM-DD date.");
    }
    return trimmed;
  })();
  const activeFilters = FILTERS.slice(0, limit);
  const earlySkipEnabled = parseEarlySkipSetting(process.env.STATS_EARLY_SKIP_UNCHANGED);
  runStats.earlySkipEnabled = earlySkipEnabled;
  // 重複排除・前回比の品質チェック・未更新の早期判定で使う直前スナップショット。
  const previousPath = findLatestSnapshotPath(OUT_DIR, date);
  const previousPayload = readJsonFile(previousPath);
  // 公式へのリクエストを始める前に確認する (--dry は集計を書き換えないため対象外)。
  const historyPath = WEB_LATEST_DIR && resolve(WEB_LATEST_DIR, "history.json");
  const existingSummary = dry ? null : readExistingProjection(WEB_SUMMARY_PATH, Boolean(previousPath));
  const existingHistory = dry ? null : readExistingProjection(historyPath, Boolean(previousPath));

  // 失敗許容: 一部フィルタが失敗しても、割合が閾値以内なら「除外して保存」する。
  // (1,920件のライブ取得では単発の通信/パース差が起きやすく、1件でも中断だと丸ごと1日分を失うため。)
  // 閾値超は systemic 障害(ページ構造変化/ブロック)の疑いとして中断。既定5% / STATS_MAX_FAILURE_RATE で調整可。
  const failureRateConfig = (() => {
    const raw = process.env.STATS_MAX_FAILURE_RATE ?? "0.05";
    const text = raw.trim();
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
      throw new Error("STATS_MAX_FAILURE_RATE must be a number between 0 and 1.");
    }
    const [intPart = "0", fracPart = ""] = text.split(".");
    const numerator = BigInt(`${intPart || "0"}${fracPart}`);
    const denominator = 10n ** BigInt(fracPart.length);
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0 || value > 1 || numerator > denominator) {
      throw new Error("STATS_MAX_FAILURE_RATE must be a number between 0 and 1.");
    }
    return {
      value,
      // 浮動小数点誤差 (例: 100 * 0.29 === 28.999999999999996) を避けて厳密な整数商で算出する。
      maxFailuresFor: (total) => Number((BigInt(total) * numerator) / denominator),
    };
  })();
  const maxFailureRate = failureRateConfig.value;
  const maxFailures = failureRateConfig.maxFailuresFor(activeFilters.length);

  const snapshots = [];
  const failures = [];
  let officialCompetitiveRq = null;
  let competitiveProbeAttempted = false;
  let consecutiveRqOnlyMismatches = 0;
  let midRunReprobeExhausted = false;
  let consecutiveTimeouts = 0;
  const retryQueue = [];
  let selectionMismatchCount = 0;
  console.log(
    `取得予定: ${activeFilters.length}/${FILTERS.length} スナップショット (開始間隔 ${delayMs}ms / ` +
      `タイムアウト 第1パス ${PASS1_FETCH_TIMEOUT_MS}ms・再試行 ${FETCH_TIMEOUT_MS}ms)`
  );
  // 第1パスは all-maps (早期判定用) を先に取得する。保存順は最後に FILTERS の定義順へ並べ替える。
  const earlyCheckFilters = activeFilters.filter(isEarlyCheckFilter);
  const pass1Order = [...earlyCheckFilters, ...activeFilters.filter((filter) => !isEarlyCheckFilter(filter))];
  for (let i = 0; i < pass1Order.length; i++) {
    const filter = pass1Order[i];
    const label = filterLabel(filter);
    const resolvingCompetitive = filter.rq === CANONICAL_COMPETITIVE_RQ && officialCompetitiveRq === null;
    const pass1Attempts = resolvingCompetitive && !competitiveProbeAttempted ? 3 : 1;
    if (resolvingCompetitive) competitiveProbeAttempted = true;
    try {
      const result = await fetchFilterSnapshot(filter, officialCompetitiveRq, {
        attempts: pass1Attempts,
        delayMs,
        resolveCompetitive: resolvingCompetitive,
        timeoutMs: PASS1_FETCH_TIMEOUT_MS,
      });
      officialCompetitiveRq = result.officialCompetitiveRq ?? officialCompetitiveRq;
      consecutiveTimeouts = 0;
      if (filter.rq === CANONICAL_COMPETITIVE_RQ) {
        consecutiveRqOnlyMismatches = 0;
        midRunReprobeExhausted = false;
      }
      console.log(`  ✓ ${label}: ${result.snapshot.heroCount} 件`);
      snapshots.push(result.snapshot);
    } catch (err) {
      if (err.officialCompetitiveRq) officialCompetitiveRq = err.officialCompetitiveRq;
      consecutiveTimeouts = err.isTimeout ? consecutiveTimeouts + 1 : 0;
      // 競技 rq 候補がすべて選択不一致で確定できない場合だけ即時中断。
      // missing-selected や通常フィルタの選択不一致は他の失敗と同様に第2パスで再試行し、
      // 回復しなければ失敗フィルタとして除外する。
      const fatalSelection =
        err instanceof OfficialFilterSelectionError &&
        !(err instanceof OfficialFilterSelectionMissingError) &&
        officialCompetitiveRq === null &&
        filter.rq === CANONICAL_COMPETITIVE_RQ;
      if (fatalSelection) throw err;

      // 実測では公式APIの競技 rq が 1⇔2 間で頻繁に切り替わる。QP (rq=0) にはランクティアが無いため
      // rq 拒否時は tier 等も同時に All へ落ち得る。rq を含む選択不一致が連続したら別候補を再探査する。
      const isRqMismatch =
        filter.rq === CANONICAL_COMPETITIVE_RQ &&
        officialCompetitiveRq !== null &&
        err instanceof OfficialFilterSelectionMismatchError &&
        err.mismatchedAxes?.includes("rq");
      if (isRqMismatch) {
        consecutiveRqOnlyMismatches += 1;
      } else if (filter.rq === CANONICAL_COMPETITIVE_RQ) {
        consecutiveRqOnlyMismatches = 0;
      }

      let recoveredViaRqSwitch = false;
      let effectiveErr = err;
      let totalAttempts = err.attempts ?? 1;
      if (
        isRqMismatch &&
        consecutiveRqOnlyMismatches >= MID_RUN_RQ_REPROBE_STREAK &&
        !midRunReprobeExhausted
      ) {
        const probe = await tryMidRunCompetitiveRqSwitch(
          filter,
          officialCompetitiveRq,
          delayMs,
          PASS1_FETCH_TIMEOUT_MS
        );
        totalAttempts += probe.extraAttempts;
        if (probe.switched) {
          officialCompetitiveRq = probe.officialCompetitiveRq;
          consecutiveRqOnlyMismatches = 0;
          midRunReprobeExhausted = false;
          console.log(`  ✓ ${label}: ${probe.snapshot.heroCount} 件 (rq=${officialCompetitiveRq} へ切替)`);
          snapshots.push(probe.snapshot);
          recoveredViaRqSwitch = true;
        } else if (probe.officialCompetitiveRq) {
          officialCompetitiveRq = probe.officialCompetitiveRq;
          consecutiveRqOnlyMismatches = 0;
          midRunReprobeExhausted = false;
          effectiveErr = probe.confirmedError;
        } else if (probe.rejected) {
          midRunReprobeExhausted = true;
        }
      }

      if (!recoveredViaRqSwitch) {
        const failure = filterFailure(
          errorCodeOf(effectiveErr),
          effectiveErr.message,
          filter,
          effectiveErr.url ?? null,
          totalAttempts
        );
        console.error(`  ✗ ${label}: 取得失敗 — ${failure.message} (再試行キュー)`);
        failures.push(failure);
        retryQueue.push(failure);
        if (effectiveErr instanceof OfficialFilterSelectionMismatchError) {
          selectionMismatchCount += 1;
          if (selectionMismatchCount > maxFailures) {
            console.error(
              `\n選択値の不一致が ${selectionMismatchCount} 件に達し、失敗閾値 ${maxFailures} 件` +
                ` (${Math.round(maxFailureRate * 100)}%) を超えました。` +
                " 公式側の縮退 (systemic) の疑いがあるため、再試行せずに中断します (保存しません)。"
            );
            throw new CollectionAbortError("selection mismatch threshold exceeded");
          }
        }
        if (consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
          console.error(
            `\nタイムアウトが ${consecutiveTimeouts} 回連続しました (公式API応答不能)。` +
              " 長時間ハングを防ぐため中断します (保存しません)。"
          );
          throw new CollectionAbortError("consecutive timeout limit exceeded");
        }
      }
    }
    if (earlyCheckFilters.length > 0 && i === earlyCheckFilters.length - 1) {
      // 判定用 all-maps が第1パスで少数だけ失敗した場合は、第2パスを待たずにここで再試行してから判定する
      // (12-11 は不調日の散発タイムアウトで判定不可になった)。前回分が判定に使えるときだけ行う。
      // 競技 rq が未確定の条件 (候補探査が必要) は従来どおり第2パスに任せる。即時再試行した分は第2パスの
      // 試行を1回減らし、「初回1回 + 最大2回」の総試行数は変えない。回復した分は第2パスの対象から外す。
      const previousUsable =
        previousEligibilityIssue({ previousPayload, activeFilterCount: activeFilters.length, maxFailures }) === null;
      const failedEarly = !previousUsable
        ? []
        : retryQueue.filter(
            (failure) =>
              isEarlyCheckFilter(failure.filter) &&
              !(failure.filter.rq === CANONICAL_COMPETITIVE_RQ && officialCompetitiveRq === null)
          );
      if (failedEarly.length > 0 && failedEarly.length <= MAX_EARLY_CHECK_RETRIES) {
        console.log(`\n判定用 all-maps の取得失敗 ${failedEarly.length} 件をその場で再試行します。`);
        for (const failure of failedEarly) {
          if (delayMs > 0) await waitForNextRequestSlot(delayMs);
          const earlyLabel = filterLabel(failure.filter);
          failure.earlyRetried = true;
          try {
            const result = await fetchFilterSnapshot(failure.filter, officialCompetitiveRq, {
              attempts: 1,
              delayMs,
              timeoutMs: FETCH_TIMEOUT_MS,
            });
            officialCompetitiveRq = result.officialCompetitiveRq ?? officialCompetitiveRq;
            failures.splice(failures.indexOf(failure), 1);
            retryQueue.splice(retryQueue.indexOf(failure), 1);
            snapshots.push(result.snapshot);
            runStats.earlyRetryRecovered += 1;
            console.log(`  ↻ ${earlyLabel}: 即時再試行成功 (${result.snapshot.heroCount} 件)`);
          } catch (err) {
            // ここでの失敗は致命的に扱わず、従来どおり第2パスで再試行する。
            if (err?.officialCompetitiveRq) officialCompetitiveRq = err.officialCompetitiveRq;
            failure.code = errorCodeOf(err);
            failure.message = err?.message ?? String(err);
            failure.url = err?.url ?? failure.url;
            failure.attempts += err?.attempts ?? 1;
            console.error(`  ✗ ${earlyLabel}: 即時再試行も失敗 — ${failure.message} (第2パスで再試行)`);
          }
        }
      }
      const check = checkUnchangedEarly({
        earlyCheckFilters,
        snapshots,
        failures,
        previousPayload,
        previousPath,
        activeFilterCount: activeFilters.length,
        maxFailures,
      });
      runStats.earlyCheck = check;
      if (check.verdict === "same" && earlySkipEnabled && !dry) {
        console.log(
          `\n未更新の早期判定: all-maps ${earlyCheckFilters.length} 条件が ${basename(previousPath)} と同一のため、` +
            `残り ${pass1Order.length - earlyCheckFilters.length} 条件の取得を省略します (保存しません)。`
        );
        runStats.outcome = "early-skip";
        runStats.pass1EndedAt = Date.now();
        return;
      }
      console.log(`\n未更新の早期判定: ${describeEarlyCheck(check, earlySkipEnabled)}\n`);
    }
    // 礼儀: フィルタ間は前回リクエスト開始から delayMs 以上空ける
    if (i < pass1Order.length - 1 && delayMs > 0) await waitForNextRequestSlot(delayMs);
  }
  runStats.pass1EndedAt = Date.now();
  runStats.pass1Failures = retryQueue.length;

  if (retryQueue.length > 0) {
    if (delayMs > 0) await waitForNextRequestSlot(delayMs); // 礼儀: 第1パス末尾と第2パス先頭の間も間隔を空ける
    console.log(`\n再試行: ${retryQueue.length} フィルタ (各フィルタ残り2回まで)`);
    let pass2RqMismatchStreak = 0;
    let pass2ReprobeExhausted = false;
    let pass2TransitionFailures = [];
    const pass2ExtraRetries = [];
    for (let i = 0; i < retryQueue.length; i++) {
      const failure = retryQueue[i];
      const label = filterLabel(failure.filter);
      // 競技フィルタが1件も成功していない (公式競技 rq が未確定) 場合は、ここで候補探査をやり直す。
      // そのままだと rq=null を公式へ送ってしまい、必ず選択不一致で中断していた。
      const resolvingCompetitive =
        failure.filter.rq === CANONICAL_COMPETITIVE_RQ && officialCompetitiveRq === null;
      try {
        const result = await fetchFilterSnapshot(failure.filter, officialCompetitiveRq, {
          attempts: failure.earlyRetried ? 1 : 2,
          delayMs,
          resolveCompetitive: resolvingCompetitive,
          timeoutMs: FETCH_TIMEOUT_MS,
        });
        officialCompetitiveRq = result.officialCompetitiveRq ?? officialCompetitiveRq;
        if (failure.filter.rq === CANONICAL_COMPETITIVE_RQ) {
          pass2RqMismatchStreak = 0;
          pass2ReprobeExhausted = false;
          pass2TransitionFailures = [];
        }
        const index = failures.indexOf(failure);
        if (index >= 0) failures.splice(index, 1);
        snapshots.push(result.snapshot);
        runStats.pass2Recovered += 1;
        console.log(`  ↻ ${label}: 再試行成功 (${result.snapshot.heroCount} 件)`);
      } catch (err) {
        if (err.officialCompetitiveRq) officialCompetitiveRq = err.officialCompetitiveRq;
        if (
          err instanceof OfficialFilterSelectionError &&
          !(err instanceof OfficialFilterSelectionMissingError) &&
          officialCompetitiveRq === null &&
          failure.filter.rq === CANONICAL_COMPETITIVE_RQ
        ) {
          throw err;
        }

        const isPass2RqMismatch =
          failure.filter.rq === CANONICAL_COMPETITIVE_RQ &&
          officialCompetitiveRq !== null &&
          err instanceof OfficialFilterSelectionMismatchError &&
          err.mismatchedAxes?.includes("rq");
        if (isPass2RqMismatch) {
          pass2RqMismatchStreak += 1;
        } else if (failure.filter.rq === CANONICAL_COMPETITIVE_RQ) {
          pass2RqMismatchStreak = 0;
          pass2TransitionFailures = [];
        }

        let recoveredViaRqSwitch = false;
        let effectiveErr = err;
        let addedAttempts = err.attempts ?? 1;
        if (
          isPass2RqMismatch &&
          pass2RqMismatchStreak >= MID_RUN_RQ_REPROBE_STREAK &&
          !pass2ReprobeExhausted
        ) {
          const probe = await tryMidRunCompetitiveRqSwitch(
            failure.filter,
            officialCompetitiveRq,
            delayMs,
            FETCH_TIMEOUT_MS
          );
          addedAttempts += probe.extraAttempts;
          if (probe.switched) {
            officialCompetitiveRq = probe.officialCompetitiveRq;
            pass2RqMismatchStreak = 0;
            pass2ReprobeExhausted = false;
            pass2ExtraRetries.push(...pass2TransitionFailures);
            pass2TransitionFailures = [];
            const index = failures.indexOf(failure);
            if (index >= 0) failures.splice(index, 1);
            snapshots.push(probe.snapshot);
            runStats.pass2Recovered += 1;
            console.log(`  ↻ ${label}: 再試行成功 (${probe.snapshot.heroCount} 件 / rq=${officialCompetitiveRq} へ切替)`);
            recoveredViaRqSwitch = true;
          } else if (probe.officialCompetitiveRq) {
            officialCompetitiveRq = probe.officialCompetitiveRq;
            pass2RqMismatchStreak = 0;
            pass2ReprobeExhausted = false;
            pass2ExtraRetries.push(...pass2TransitionFailures);
            pass2TransitionFailures = [];
            effectiveErr = probe.confirmedError;
          } else if (probe.rejected) {
            pass2ReprobeExhausted = true;
            pass2TransitionFailures = [];
          }
        }

        if (!recoveredViaRqSwitch) {
          failure.code = errorCodeOf(effectiveErr);
          failure.message = effectiveErr.message;
          failure.url = effectiveErr.url ?? failure.url;
          failure.attempts += addedAttempts;
          if (isPass2RqMismatch && !pass2ReprobeExhausted) {
            pass2TransitionFailures.push(failure);
          }
          console.error(`  ✗ ${label}: 再試行後も取得失敗 — ${failure.message}`);
        }
      }
      if (i < retryQueue.length - 1 && delayMs > 0) await waitForNextRequestSlot(delayMs);
    }

    // 第2パス中に公式 rq が切り替わった場合、切替が確定する前に旧 rq で落ちた分も新 rq で1回救済する。
    for (let i = 0; i < pass2ExtraRetries.length; i++) {
      const failure = pass2ExtraRetries[i];
      if (!failures.includes(failure)) continue;
      if (delayMs > 0) await waitForNextRequestSlot(delayMs);
      const label = filterLabel(failure.filter);
      try {
        const result = await fetchFilterSnapshot(failure.filter, officialCompetitiveRq, {
          attempts: 1,
          delayMs,
          resolveCompetitive: false,
          timeoutMs: FETCH_TIMEOUT_MS,
        });
        const index = failures.indexOf(failure);
        if (index >= 0) failures.splice(index, 1);
        snapshots.push(result.snapshot);
        runStats.pass2Recovered += 1;
        console.log(`  ↻ ${label}: rq=${officialCompetitiveRq} 切替後の再試行成功 (${result.snapshot.heroCount} 件)`);
      } catch (err) {
        failure.code = errorCodeOf(err);
        failure.message = err.message;
        failure.url = err.url ?? failure.url;
        failure.attempts += err.attempts ?? 1;
        console.error(`  ✗ ${label}: rq切替後の再試行も失敗 — ${failure.message}`);
      }
    }
  }

  if (snapshots.length === 0) {
    console.error("\n全フィルタの取得に失敗しました。中断します。");
    throw new CollectionAbortError("all filters failed");
  }

  snapshots.splice(0, snapshots.length, ...sortByFilterOrder(snapshots, (snapshot) => snapshot.filters));

  const quarantine = quarantineIncompleteMaps(activeFilters, snapshots, failures);
  snapshots.splice(0, snapshots.length, ...quarantine.snapshots);
  failures.splice(0, failures.length, ...sortByFilterOrder(failures, (failure) => failure.filter));
  if (snapshots.length === 0) {
    console.error("\n品質基準未満のマップを隔離した結果、保存可能なフィルタがありません。中断します。");
    throw new CollectionAbortError("all maps quarantined");
  }

  assertHeroAvailability(snapshots, previousPayload);
  const coverage = assertCoverage(quarantine.activeFilters, snapshots);
  assertTierAxisNotCollapsed(snapshots);
  assertRankedAxisNotCollapsed(snapshots);

  if (failures.length > 0) {
    console.warn(`\n⚠ ${failures.length}/${activeFilters.length} フィルタが失敗 (保存から除外):`);
    for (const f of failures.slice(0, 20)) console.warn(`  - ${filterLabel(f.filter)}: ${f.message}`);
    if (failures.length > 20) console.warn(`  ... 他 ${failures.length - 20} 件`);
    if (failures.length > maxFailures) {
      console.error(
        `\n失敗が閾値 ${maxFailures} 件 (${Math.round(maxFailureRate * 100)}%) を超えました。` +
          ` systemic 障害の疑いがあるため中断します (保存しません)。`
      );
      throw new CollectionAbortError("failure threshold exceeded");
    }
    console.warn(`\n閾値内 (<= ${maxFailures} 件) のため、失敗分を除いた ${snapshots.length} 件を保存します。`);
  }

  const collectionQuality = collectQuality(
    snapshots,
    failures,
    previousPayload,
    coverage,
    quarantine.quarantinedMaps
  );

  const payload = {
    capturedAt,
    source: BASE,
    note: "Blizzard 公式 rates ページより取得。公開表示時は出典明記・数値のみ使用。",
    patch: null, // 手動でパッチ番号/バージョンを記入する欄 (任意)
    filterPlan: {
      inputs: INPUTS,
      maps: MAPS,
      regions: REGIONS,
      role: ROLE,
      modeTiers: MODE_TIERS,
      totalFilterCount: FILTERS.length,
      capturedFilterCount: snapshots.length,
      failedFilterCount: failures.length,
      quarantinedMapCount: quarantine.quarantinedMaps.length
    },
    collectionQuality,
    snapshots,
  };
  runStats.snapshotCount = snapshots.length;
  runStats.failedFilterCount = failures.length;
  runStats.failedFilterLabels = failures.map((failure) => filterLabel(failure.filter));

  // 重複排除: 直近スナップショットと capturedAt 以外が同一なら保存しない。
  // --limit の部分取得は snapshots 件数や filterPlan.capturedFilterCount が変わるため、
  // フル取得の前日分と誤って同一視されることはない。
  const sameAsPrevious = Boolean(previousPath) && isSameExceptCapturedAt(payload, previousPayload);
  // 数値の比較 (2026-12-13): 両日にある条件の数値がすべて同じで、今回だけにある条件も無いなら、
  // 今回は前回より欠損が多いだけで新しい情報がない。従来は収集品質 (失敗条件) まで含めた完全一致しか
  // 重複扱いしなかったため、12-13 は数値が 12-12 と同一なのに失敗が1件多いだけのファイルを保存していた。
  // 取得範囲 (収集構成と対象条件数) が前回と同じときだけ適用し、--limit の部分取得は対象外。
  const dataComparison =
    previousPath && previousPayload ? compareSnapshotData(snapshots, previousPayload) : null;
  const noNewData =
    Boolean(dataComparison) &&
    hasSameCollectionRange(previousPayload, activeFilters.length) &&
    dataComparison.changed === 0 &&
    dataComparison.onlyCurrent === 0;
  if (runStats.earlyCheck && runStats.earlyCheck.verdict !== "unavailable") {
    // 早期判定が当てるべきは「数値が変わったか」。取得できた条件の違い (当日の失敗) は含めない。
    const finalSame = Boolean(dataComparison) && dataComparison.changed === 0;
    runStats.earlyCheck.finalSame = finalSame;
    const early = runStats.earlyCheck.verdict === "same";
    const coverageNote =
      finalSame && (dataComparison.onlyCurrent > 0 || dataComparison.onlyPrevious > 0)
        ? ` (数値は同一。取得できた条件のみ差分: 今回のみ ${dataComparison.onlyCurrent} / 前回のみ ${dataComparison.onlyPrevious})`
        : "";
    console.log(
      `\n早期判定の検証: 早期=${early ? "同一" : "変化あり"} / 最終=${finalSame ? "同一" : "変化あり"} → ` +
        (early === finalSame
          ? "一致"
          : early
            ? `不一致 (早期省略していたら変化を取り逃していた: ${dataComparison?.changed ?? "?"} 条件)`
            : "不一致 (省略できたが全件取得した。データ欠落はない)") +
        coverageNote
    );
  }

  if (dry) {
    const fmt = (v) => (v == null ? "-" : `${v}%`);
    console.log("\n[--dry] 保存しません。先頭スナップショットの先頭5件:");
    const first = snapshots[0];
    console.log(`  filters: ${JSON.stringify(first.filters)}`);
    for (const [slug, v] of Object.entries(first.heroes).slice(0, 5)) {
      console.log(`    ${slug.padEnd(14)} win ${fmt(v.win)}  pick ${fmt(v.pick)}  ban ${fmt(v.ban)}`);
    }
    runStats.outcome = "dry";
    return;
  }

  if (sameAsPrevious) {
    console.log(
      `\n重複排除: ${basename(previousPath)} とデータ同一 (capturedAt のみ差分) のため保存をスキップします。`
    );
    runStats.outcome = "dedupe-skip";
    return;
  }
  if (noNewData) {
    console.log(
      `\n重複排除: ${basename(previousPath)} と数値が同一で、今回取得できた条件は前回の範囲内` +
        ` (前回のみ ${dataComparison.onlyPrevious} 条件) のため保存をスキップします。`
    );
    runStats.outcome = "dedupe-skip";
    runStats.outcomeDetail = `数値は前回と同一。今回の欠損が ${dataComparison.onlyPrevious} 条件多いだけ`;
    return;
  }

  const outPath = resolve(OUT_DIR, `${date}.json`);
  // 同日の再実行: 数値が保存済みの当日分と同じなら、取得できた条件が増えたときだけ上書きする。
  const savedToday = existsSync(outPath) ? readJsonFile(outPath) : null;
  if (hasSameCollectionRange(savedToday, activeFilters.length)) {
    const { changed, onlyCurrent, onlyPrevious } = compareSnapshotData(snapshots, savedToday);
    if (changed === 0 && onlyCurrent <= onlyPrevious) {
      console.log(
        `\n重複排除: 保存済みの ${basename(outPath)} と数値が同一で、取得できた条件も増えていない` +
          ` (今回のみ ${onlyCurrent} / 保存済みのみ ${onlyPrevious} 条件) ため上書きしません。`
      );
      runStats.outcome = "dedupe-skip";
      runStats.outcomeDetail = "当日の保存済みデータを維持";
      return;
    }
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const tmpPath = resolve(OUT_DIR, `.${date}.json.tmp-${process.pid}-${Date.now()}`);
  const encodedPayload = encodeSnapshotPayloadV2(payload);
  try {
    writeFileSync(tmpPath, JSON.stringify(encodedPayload, null, pretty ? 2 : 0) + "\n", "utf8");
    renameSync(tmpPath, outPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }

  // WEB サイト用の軽量集約ファイル (projections/web-summary.json) も差分更新する。
  // sparse-checkout 配下に置かれるため、過去 JSON 全件を展開せずに最新日だけ追記・更新できる。
  if (WEB_SUMMARY_PATH) {
    const nextSummary = mergeSnapshotIntoWebSummary(existingSummary, date, payload);
    mkdirSync(dirname(WEB_SUMMARY_PATH), { recursive: true });
    const summaryTmp = `${WEB_SUMMARY_PATH}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(summaryTmp, `${JSON.stringify(nextSummary)}\n`, "utf8");
      renameSync(summaryTmp, WEB_SUMMARY_PATH);
      console.log(`更新: ${WEB_SUMMARY_PATH} (${nextSummary.days.length} 日分)`);
    } catch (err) {
      rmSync(summaryTmp, { force: true });
      throw err;
    }
  }

  // WEB サイト用の 6 系統（3 地域 × 2 入力）最新＋前週比プロジェクションも差分更新する。
  if (WEB_LATEST_DIR) {
    const latestPack = mergeSnapshotIntoWebLatest(existingHistory, date, payload);
    mkdirSync(WEB_LATEST_DIR, { recursive: true });
    const writeLatestAtomic = (fileName, obj) => {
      const target = resolve(WEB_LATEST_DIR, fileName);
      const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
      try {
        writeFileSync(tmp, `${JSON.stringify(obj)}\n`, "utf8");
        renameSync(tmp, target);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
    };
    for (const [fileName, sliceData] of Object.entries(latestPack.files)) {
      writeLatestAtomic(fileName, sliceData);
    }
    writeLatestAtomic("index.json", latestPack.index);
    writeLatestAtomic("history.json", latestPack.history);
    console.log(
      `更新: ${WEB_LATEST_DIR} (6系統・${latestPack.index.latestDate} / 前週 ${latestPack.index.prevDate || "なし"})`
    );
  }

  runStats.outcome = "saved";
  runStats.savedFile = basename(outPath);
  console.log(`\n保存: ${outPath} (${snapshots.length} スナップショット・v2形式)`);
}

// 公式データが前回と同じで保存しない日も、確認した日時を残す (サイトが「収集停止」と区別するため)。
function writeLastCheck() {
  if (!WEB_SUMMARY_PATH || !["saved", "dedupe-skip", "early-skip"].includes(runStats.outcome)) return;
  const path = resolve(dirname(WEB_SUMMARY_PATH), "last-check.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ checkedAt: new Date(runStats.startedAt).toISOString() })}\n`, "utf8");
}

main()
  .then(writeLastCheck)
  .catch((err) => {
    if (!(err instanceof CollectionAbortError)) console.error(err);
    runStats.outcome = err instanceof CollectionAbortError ? "aborted" : "error";
    runStats.outcomeDetail = err instanceof Error ? err.message : String(err);
    process.exitCode = 1;
  })
  .finally(writeRunSummary);
