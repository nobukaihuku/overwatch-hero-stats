// hero-stats-format.mjs
// Shared lossless compact v2 codec and lightweight web projection builder for overwatch-hero-stats.
// Zero external dependencies (Node.js ESM only).

export const DEFAULT_SOURCE_BASE = "https://overwatch.blizzard.com/ja-jp/rates/";
export const CANONICAL_WEB_REGION = "Asia";
export const CANONICAL_WEB_RQ = "2";
export const CANONICAL_WEB_INPUT = "PC";
export const WEB_LATEST_INPUTS = ["PC", "Console"];
export const WEB_LATEST_REGIONS = ["Asia", "Americas", "Europe"];
export const CANONICAL_WEB_TIERS = [
  "All",
  "Bronze",
  "Silver",
  "Gold",
  "Platinum",
  "Emerald",
  "Diamond",
  "Master",
  "Grandmaster",
];

export function webLatestSliceKey(input, region) {
  return `${String(input).toLowerCase()}-${String(region).toLowerCase()}`;
}

export function normalizeHeroRate(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 && value <= 100 ? (Object.is(value, -0) ? 0 : value) : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%?$/.test(trimmed)) return null;
  const num = Number(trimmed.replace(/%$/, ""));
  if (!Number.isFinite(num) || num < 0 || num > 100) return null;
  return Object.is(num, -0) ? 0 : num;
}

function buildOfficialDataUrl(sourceBase, filters, officialRq) {
  const base = typeof sourceBase === "string" && sourceBase ? sourceBase : DEFAULT_SOURCE_BASE;
  const endpoint = base.endsWith("/") ? `${base}data/` : `${base}/data/`;
  const params = new URLSearchParams({
    input: String(filters.input ?? ""),
    map: String(filters.map ?? ""),
    region: String(filters.region ?? ""),
    role: String(filters.role ?? "All"),
    rq: String(officialRq ?? filters.rq ?? ""),
    tier: String(filters.tier ?? ""),
  });
  return `${endpoint}?${params.toString()}`;
}

function extractUrlRq(url, fallback) {
  if (typeof url !== "string" || !url) return fallback;
  try {
    return new URL(url).searchParams.get("rq") ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Encode a v1-shaped snapshot payload into compact text JSON (schemaVersion: 2).
 * Lossless round-trip via expandSnapshotPayload(), shrinking raw daily JSON by ~70%
 * while remaining plain text for Git packfile delta compression.
 */
export function encodeSnapshotPayloadV2(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("encodeSnapshotPayloadV2 expects a payload object.");
  }
  const expanded = expandSnapshotPayload(payload);
  const rawSnapshots = Array.isArray(expanded.snapshots) ? expanded.snapshots : [];

  const slugSet = new Set();
  const rqCounts = new Map();
  for (const snap of rawSnapshots) {
    if (snap?.heroes && typeof snap.heroes === "object") {
      for (const slug of Object.keys(snap.heroes)) slugSet.add(slug);
    }
    if (snap?.filters?.rq === CANONICAL_WEB_RQ) {
      const orq = extractUrlRq(snap.url, CANONICAL_WEB_RQ);
      rqCounts.set(orq, (rqCounts.get(orq) ?? 0) + 1);
    }
  }
  const heroSlugs = [...slugSet].sort();
  const defaultRole = expanded.filterPlan?.role || "All";
  let officialCompetitiveRq = CANONICAL_WEB_RQ;
  let bestCount = -1;
  for (const [rq, count] of rqCounts) {
    if (count > bestCount) {
      bestCount = count;
      officialCompetitiveRq = rq;
    }
  }

  const compactSnapshots = rawSnapshots.map((snap) => {
    const f = snap?.filters ?? {};
    const heroesObj = snap?.heroes ?? {};
    const heroTuples = heroSlugs.map((slug) => {
      if (!Object.hasOwn(heroesObj, slug)) return null;
      const h = heroesObj[slug];
      return [h?.win ?? null, h?.pick ?? null, h?.ban ?? null];
    });
    const role = f.role ?? defaultRole;
    const expectedOfficialRq = f.rq === CANONICAL_WEB_RQ ? officialCompetitiveRq : String(f.rq ?? "");
    const actualOfficialRq = extractUrlRq(snap?.url, expectedOfficialRq);

    const row = [f.input, f.map, f.region, f.rq, f.tier, heroTuples];
    const hasNonDefaultRole = role !== defaultRole;
    const hasNonDefaultRq = actualOfficialRq !== expectedOfficialRq;
    if (hasNonDefaultRole) {
      row.push(actualOfficialRq, role);
    } else if (hasNonDefaultRq) {
      row.push(actualOfficialRq);
    }
    return row;
  });

  const { snapshots: _oldSnaps, ...meta } = expanded;
  return {
    schemaVersion: 2,
    ...meta,
    defaultRole,
    officialCompetitiveRq,
    heroSlugs,
    snapshots: compactSnapshots,
  };
}

/**
 * Expand a v2 compact payload back to v1 shape, or pass v1 payloads through unchanged.
 */
export function expandSnapshotPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  if (raw.schemaVersion !== 2) return raw;

  const heroSlugs = Array.isArray(raw.heroSlugs) ? raw.heroSlugs : [];
  const defaultRole = typeof raw.defaultRole === "string" && raw.defaultRole ? raw.defaultRole : "All";
  const defaultOfficialCompRq =
    typeof raw.officialCompetitiveRq === "string" && raw.officialCompetitiveRq
      ? raw.officialCompetitiveRq
      : CANONICAL_WEB_RQ;
  const sourceBase = typeof raw.source === "string" && raw.source ? raw.source : DEFAULT_SOURCE_BASE;

  const snapshots = (Array.isArray(raw.snapshots) ? raw.snapshots : []).map((row) => {
    if (!Array.isArray(row)) return row;
    const [input, map, region, rq, tier, heroTuples, officialRqOverride, roleOverride] = row;
    const role = typeof roleOverride === "string" && roleOverride ? roleOverride : defaultRole;
    const filters = { input, map, region, role, rq, tier };
    const officialRq =
      typeof officialRqOverride === "string" && officialRqOverride
        ? officialRqOverride
        : rq === CANONICAL_WEB_RQ
          ? defaultOfficialCompRq
          : String(rq ?? "");
    const heroes = {};
    let heroCount = 0;
    if (Array.isArray(heroTuples)) {
      for (let i = 0; i < heroSlugs.length; i++) {
        const tuple = heroTuples[i];
        if (!Array.isArray(tuple)) continue;
        heroes[heroSlugs[i]] = {
          win: tuple[0] ?? null,
          pick: tuple[1] ?? null,
          ban: tuple[2] ?? null,
        };
        heroCount += 1;
      }
    }
    return {
      filters,
      url: buildOfficialDataUrl(sourceBase, filters, officialRq),
      heroCount,
      heroes,
    };
  });

  const {
    schemaVersion: _sv,
    defaultRole: _dr,
    officialCompetitiveRq: _orq,
    heroSlugs: _hs,
    snapshots: _snaps,
    ...rest
  } = raw;
  return {
    ...rest,
    snapshots,
  };
}

function normalizeHeroesMap(heroesObj) {
  const out = {};
  if (!heroesObj || typeof heroesObj !== "object" || Array.isArray(heroesObj)) return out;
  for (const [slug, hero] of Object.entries(heroesObj)) {
    out[slug] = {
      win: normalizeHeroRate(hero?.win),
      pick: normalizeHeroRate(hero?.pick),
      ban: normalizeHeroRate(hero?.ban),
    };
  }
  return out;
}

export function isDegenerateHeroStatsFile(file) {
  const expanded = expandSnapshotPayload(file);
  const ranked = (Array.isArray(expanded?.snapshots) ? expanded.snapshots : []).filter(
    (snapshot) => snapshot?.filters?.rq === CANONICAL_WEB_RQ
  );
  if (ranked.length === 0) return false;
  const withBan = ranked.filter((snapshot) =>
    Object.values(snapshot.heroes ?? {}).some((hero) => (normalizeHeroRate(hero?.ban) ?? 0) > 0)
  );
  return withBan.length < ranked.length / 2;
}

/**
 * Extract the canonical web slice (Asia / rq=2 / PC) from a single daily snapshot payload (v1 or v2).
 */
export function extractWebDayFromPayload(date, rawPayload) {
  const expanded = expandSnapshotPayload(rawPayload);
  if (!expanded || !Array.isArray(expanded.snapshots)) {
    return { date, empty: true };
  }
  if (isDegenerateHeroStatsFile(expanded)) {
    return { date, degenerate: true };
  }

  const allMaps = {};
  const maps = {};
  for (const snap of expanded.snapshots) {
    const f = snap?.filters;
    if (
      !f ||
      f.region !== CANONICAL_WEB_REGION ||
      f.rq !== CANONICAL_WEB_RQ ||
      f.input !== CANONICAL_WEB_INPUT
    ) {
      continue;
    }
    if (f.map === "all-maps" && CANONICAL_WEB_TIERS.includes(f.tier)) {
      allMaps[f.tier] = normalizeHeroesMap(snap.heroes);
    } else if (f.map && f.map !== "all-maps" && f.tier === "All") {
      maps[f.map] = normalizeHeroesMap(snap.heroes);
    }
  }

  if (Object.keys(allMaps).length === 0 && Object.keys(maps).length === 0) {
    return { date, empty: true };
  }

  return {
    date,
    capturedAt: typeof expanded.capturedAt === "string" ? expanded.capturedAt : `${date}T00:00:00.000Z`,
    allMaps,
    maps,
  };
}

function encodeHeroTable(heroesMap, heroSlugs) {
  return heroSlugs.map((slug) => {
    if (!Object.hasOwn(heroesMap, slug)) return null;
    const h = heroesMap[slug];
    return [h.win ?? null, h.pick ?? null, h.ban ?? null];
  });
}

function decodeHeroTable(tuples, heroSlugs) {
  const out = {};
  if (!Array.isArray(tuples)) return out;
  for (let i = 0; i < heroSlugs.length; i++) {
    const t = tuples[i];
    if (!Array.isArray(t)) continue;
    out[heroSlugs[i]] = {
      win: normalizeHeroRate(t[0]),
      pick: normalizeHeroRate(t[1]),
      ban: normalizeHeroRate(t[2]),
    };
  }
  return out;
}

/**
 * Build projections/web-summary.json from extracted daily records.
 * Keeps allMaps (all tiers) for every valid day and per-map snapshots for the latest valid day only.
 */
export function buildWebSummaryFromExtracted(extractedDays, { generatedAt = new Date().toISOString() } = {}) {
  const byDate = new Map();
  const degradedSet = new Set();

  for (const entry of extractedDays) {
    if (!entry?.date) continue;
    if (entry.degenerate) {
      degradedSet.add(entry.date);
      byDate.delete(entry.date);
    } else if (!entry.empty) {
      degradedSet.delete(entry.date);
      byDate.set(entry.date, entry);
    }
  }

  const sortedDays = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const latestDay = sortedDays.length > 0 ? sortedDays[sortedDays.length - 1] : null;

  const slugSet = new Set();
  for (const day of sortedDays) {
    for (const heroesMap of Object.values(day.allMaps ?? {})) {
      for (const slug of Object.keys(heroesMap)) slugSet.add(slug);
    }
  }
  if (latestDay?.maps) {
    for (const heroesMap of Object.values(latestDay.maps)) {
      for (const slug of Object.keys(heroesMap)) slugSet.add(slug);
    }
  }
  const heroSlugs = [...slugSet].sort();

  const days = sortedDays.map((day) => {
    const encodedAllMaps = {};
    for (const tier of CANONICAL_WEB_TIERS) {
      if (day.allMaps?.[tier]) {
        encodedAllMaps[tier] = encodeHeroTable(day.allMaps[tier], heroSlugs);
      }
    }
    return {
      date: day.date,
      capturedAt: day.capturedAt,
      allMaps: encodedAllMaps,
    };
  });

  const latestMapsEncoded = {};
  if (latestDay?.maps) {
    for (const mapSlug of Object.keys(latestDay.maps).sort()) {
      latestMapsEncoded[mapSlug] = encodeHeroTable(latestDay.maps[mapSlug], heroSlugs);
    }
  }

  return {
    schemaVersion: 1,
    generatedAt,
    source: DEFAULT_SOURCE_BASE,
    note: "Blizzard 公式データ (overwatch.blizzard.com/rates) をもとに作成。数値のみ使用。",
    tiers: [...CANONICAL_WEB_TIERS],
    heroSlugs,
    degradedDates: [...degradedSet].sort(),
    days,
    latestMaps: latestDay
      ? {
          date: latestDay.date,
          maps: latestMapsEncoded,
        }
      : { date: "", maps: {} },
  };
}

/**
 * Incrementally merge one daily snapshot into an existing web-summary.json without needing full history on disk.
 */
export function mergeSnapshotIntoWebSummary(existingSummary, date, rawPayload, opts = {}) {
  const extracted = [];

  if (existingSummary && existingSummary.schemaVersion === 1 && Array.isArray(existingSummary.days)) {
    const prevSlugs = Array.isArray(existingSummary.heroSlugs) ? existingSummary.heroSlugs : [];
    const latestMapsDate = existingSummary.latestMaps?.date ?? "";
    const latestMapsDecoded = {};
    if (existingSummary.latestMaps?.maps && typeof existingSummary.latestMaps.maps === "object") {
      for (const [mapSlug, tuples] of Object.entries(existingSummary.latestMaps.maps)) {
        latestMapsDecoded[mapSlug] = decodeHeroTable(tuples, prevSlugs);
      }
    }
    for (const d of existingSummary.degradedDates ?? []) {
      extracted.push({ date: d, degenerate: true });
    }
    for (const day of existingSummary.days) {
      const allMaps = {};
      for (const [tier, tuples] of Object.entries(day.allMaps ?? {})) {
        allMaps[tier] = decodeHeroTable(tuples, prevSlugs);
      }
      extracted.push({
        date: day.date,
        capturedAt: day.capturedAt,
        allMaps,
        maps: day.date === latestMapsDate ? latestMapsDecoded : {},
      });
    }
  }

  extracted.push(extractWebDayFromPayload(date, rawPayload));
  return buildWebSummaryFromExtracted(extracted, opts);
}

/**
 * Extract all 6 slices (PC/Console x Asia/Americas/Europe) for competitive (rq=2)
 * from a single daily snapshot payload (v1 or v2).
 */
export function extractWebLatestDayFromPayload(date, rawPayload) {
  const expanded = expandSnapshotPayload(rawPayload);
  if (!expanded || !Array.isArray(expanded.snapshots)) {
    return { date, empty: true };
  }
  if (isDegenerateHeroStatsFile(expanded)) {
    return { date, degenerate: true };
  }

  const slices = {};
  for (const input of WEB_LATEST_INPUTS) {
    for (const region of WEB_LATEST_REGIONS) {
      slices[webLatestSliceKey(input, region)] = { allMaps: {}, maps: {} };
    }
  }

  let matchedCount = 0;
  for (const snap of expanded.snapshots) {
    const f = snap?.filters;
    if (
      !f ||
      f.rq !== CANONICAL_WEB_RQ ||
      !WEB_LATEST_INPUTS.includes(f.input) ||
      !WEB_LATEST_REGIONS.includes(f.region) ||
      !CANONICAL_WEB_TIERS.includes(f.tier) ||
      !f.map
    ) {
      continue;
    }
    const key = webLatestSliceKey(f.input, f.region);
    const heroesMap = normalizeHeroesMap(snap.heroes);
    if (f.map === "all-maps") {
      slices[key].allMaps[f.tier] = heroesMap;
    } else {
      if (!slices[key].maps[f.tier]) slices[key].maps[f.tier] = {};
      slices[key].maps[f.tier][f.map] = heroesMap;
    }
    matchedCount += 1;
  }

  if (matchedCount === 0) {
    return { date, empty: true };
  }

  return {
    date,
    capturedAt: typeof expanded.capturedAt === "string" ? expanded.capturedAt : `${date}T00:00:00.000Z`,
    slices,
  };
}

function selectPrevWeekDate(sortedDates, latestDate) {
  if (!latestDate || sortedDates.length < 2) return null;
  const weekAgoDate = new Date(Date.parse(latestDate) - 7 * 86400000).toISOString().slice(0, 10);
  for (let i = sortedDates.length - 2; i >= 0; i--) {
    if (sortedDates[i] <= weekAgoDate) return sortedDates[i];
  }
  return sortedDates[sortedDates.length - 2];
}

function pruneHistoryDays(sortedHistoryDays, latestDate, maxDays = 14) {
  if (sortedHistoryDays.length <= maxDays) return sortedHistoryDays;
  const recent = sortedHistoryDays.slice(-maxDays);
  const weekAgoDate = latestDate ? new Date(Date.parse(latestDate) - 7 * 86400000).toISOString().slice(0, 10) : "";
  if (weekAgoDate && !recent.some((d) => d.date <= weekAgoDate)) {
    const olderCandidate = [...sortedHistoryDays].reverse().find((d) => d.date <= weekAgoDate);
    if (olderCandidate) {
      return [olderCandidate, ...recent.slice(1)];
    }
  }
  return recent;
}

/**
 * Build 6 per-slice latest projections (latest full maps x tiers + prevWeek all-maps x tiers),
 * an index manifest, and a compact rolling history file for incremental updates.
 */
export function buildWebLatestProjections(
  extractedLatestDays,
  { generatedAt = new Date().toISOString(), maxHistoryDays = 14 } = {}
) {
  const byDate = new Map();
  for (const entry of extractedLatestDays) {
    if (!entry?.date) continue;
    if (entry.degenerate) {
      byDate.delete(entry.date);
    } else if (!entry.empty && entry.slices) {
      byDate.set(entry.date, entry);
    }
  }

  const sortedDays = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const latestDay = sortedDays.length > 0 ? sortedDays[sortedDays.length - 1] : null;
  const latestDate = latestDay?.date ?? "";
  const prevDate = selectPrevWeekDate(
    sortedDays.map((d) => d.date),
    latestDate
  );
  const prevDay = prevDate ? byDate.get(prevDate) ?? null : null;

  const slugSet = new Set();
  for (const day of sortedDays) {
    for (const slice of Object.values(day.slices ?? {})) {
      for (const heroesMap of Object.values(slice.allMaps ?? {})) {
        for (const slug of Object.keys(heroesMap)) slugSet.add(slug);
      }
      if (day === latestDay) {
        for (const tierMaps of Object.values(slice.maps ?? {})) {
          for (const heroesMap of Object.values(tierMaps ?? {})) {
            for (const slug of Object.keys(heroesMap)) slugSet.add(slug);
          }
        }
      }
    }
  }
  const heroSlugs = [...slugSet].sort();

  const files = {};
  const sliceMeta = [];
  for (const input of WEB_LATEST_INPUTS) {
    for (const region of WEB_LATEST_REGIONS) {
      const key = webLatestSliceKey(input, region);
      const latestSlice = latestDay?.slices?.[key] ?? { allMaps: {}, maps: {} };
      const prevSlice = prevDay?.slices?.[key] ?? { allMaps: {} };

      const mapSet = new Set(["all-maps"]);
      const latestEncoded = {};
      for (const tier of CANONICAL_WEB_TIERS) {
        const tierObj = {};
        if (latestSlice.allMaps?.[tier]) {
          tierObj["all-maps"] = encodeHeroTable(latestSlice.allMaps[tier], heroSlugs);
        }
        const tierMaps = latestSlice.maps?.[tier] ?? {};
        for (const mapSlug of Object.keys(tierMaps).sort()) {
          mapSet.add(mapSlug);
          tierObj[mapSlug] = encodeHeroTable(tierMaps[mapSlug], heroSlugs);
        }
        if (Object.keys(tierObj).length > 0) {
          latestEncoded[tier] = tierObj;
        }
      }

      const prevAllEncoded = {};
      for (const tier of CANONICAL_WEB_TIERS) {
        if (prevSlice.allMaps?.[tier]) {
          prevAllEncoded[tier] = encodeHeroTable(prevSlice.allMaps[tier], heroSlugs);
        }
      }

      const maps = ["all-maps", ...[...mapSet].filter((m) => m !== "all-maps").sort()];
      files[`${key}.json`] = {
        schemaVersion: 1,
        generatedAt,
        source: DEFAULT_SOURCE_BASE,
        note: "Blizzard 公式データ (overwatch.blizzard.com/rates) をもとに作成。数値のみ使用。",
        input,
        region,
        latestDate,
        prevDate: prevDate ?? "",
        tiers: [...CANONICAL_WEB_TIERS],
        heroSlugs,
        maps,
        latest: latestEncoded,
        prevAll: prevAllEncoded,
      };
      sliceMeta.push({
        key,
        file: `${key}.json`,
        input,
        region,
        mapCount: Math.max(0, maps.length - 1),
      });
    }
  }

  const keptHistory = pruneHistoryDays(sortedDays, latestDate, maxHistoryDays);
  const historyDaysEncoded = keptHistory.map((day) => {
    const encodedSlices = {};
    for (const input of WEB_LATEST_INPUTS) {
      for (const region of WEB_LATEST_REGIONS) {
        const key = webLatestSliceKey(input, region);
        const allMaps = day.slices?.[key]?.allMaps ?? {};
        const encodedAll = {};
        for (const tier of CANONICAL_WEB_TIERS) {
          if (allMaps[tier]) encodedAll[tier] = encodeHeroTable(allMaps[tier], heroSlugs);
        }
        encodedSlices[key] = encodedAll;
      }
    }
    return {
      date: day.date,
      capturedAt: day.capturedAt,
      slices: encodedSlices,
    };
  });

  const history = {
    schemaVersion: 1,
    generatedAt,
    tiers: [...CANONICAL_WEB_TIERS],
    heroSlugs,
    days: historyDaysEncoded,
  };

  const index = {
    schemaVersion: 1,
    generatedAt,
    latestDate,
    prevDate: prevDate ?? "",
    inputs: [...WEB_LATEST_INPUTS],
    regions: [...WEB_LATEST_REGIONS],
    tiers: [...CANONICAL_WEB_TIERS],
    slices: sliceMeta,
  };

  return { files, index, history };
}

/**
 * Incrementally update web-latest 6-slice projections using rolling history + current daily snapshot.
 */
export function mergeSnapshotIntoWebLatest(existingHistory, date, rawPayload, opts = {}) {
  const extracted = [];
  if (existingHistory && existingHistory.schemaVersion === 1 && Array.isArray(existingHistory.days)) {
    const prevSlugs = Array.isArray(existingHistory.heroSlugs) ? existingHistory.heroSlugs : [];
    for (const day of existingHistory.days) {
      if (!day?.date || day.date === date) continue;
      const slices = {};
      for (const input of WEB_LATEST_INPUTS) {
        for (const region of WEB_LATEST_REGIONS) {
          const key = webLatestSliceKey(input, region);
          const allMaps = {};
          const rawAll = day.slices?.[key] ?? {};
          for (const tier of CANONICAL_WEB_TIERS) {
            if (rawAll[tier]) allMaps[tier] = decodeHeroTable(rawAll[tier], prevSlugs);
          }
          slices[key] = { allMaps, maps: {} };
        }
      }
      extracted.push({
        date: day.date,
        capturedAt: day.capturedAt ?? `${day.date}T00:00:00.000Z`,
        slices,
      });
    }
  }
  extracted.push(extractWebLatestDayFromPayload(date, rawPayload));
  return buildWebLatestProjections(extracted, opts);
}
