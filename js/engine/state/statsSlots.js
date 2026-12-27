// js/engine/state/statsSlots.js
//
// FORENSIC STATS — ENGINE-OWNED OUTPUT SKELETON
//
// Transport:
//   The model emits ONLY semantic slot values, joined by a reserved
//   delimiter. The engine owns every key, quote, brace, bracket,
//   array, and object shape, and reassembles the canonical JSON
//   object before the existing stats parsers and sanitizers run.
//
// SLOT DECOMPOSITION
// ------------------
// Fixed skeleton (engine-owned):
//   - JSON object/array structure, all keys, quotes, braces, brackets
//   - The mapping from fixed key order to belief_deltas keys
//   - Array wrapping for forensic_observations and anchors
//
// Finite-choice slots:
//   - observation source   (5 options)
//   - observation target   (7 options)
//   - observation direction (5 options)
//   - suffering/hope/sanity direction (3 options each)
//   - observation_count    (integer 0..6)
//   - anchors_count        (integer 0..5, matching sanitizeAnchors cap)
//
// Numeric slots:
//   - observation confidence (number)
//   - stat magnitudes (number)
//   - belief_changes: sparse key=value pairs for nonzero belief deltas
//     (NONE when all zero). Engine fills every unmentioned key with 0.
//
// Free-text slots (any text except the reserved delimiter):
//   - observation signal
//   - observation rationale
//   - primary drive / secondary drive (NONE means null)
//   - each anchor
//   - belief_reason -> reason.beliefs
//
// Derived/default fields (engine fills; model never emits them):
//   - All JSON keys/structural tokens
//   - Zero-valued belief_deltas keys for every belief not named in
//     the sparse belief_changes slot
//   - null drive values when the model emits NONE
//   - empty observations array when observation_count is 0
//   - empty anchors array when anchors_count is 0
//   - Empty reason.beliefs when the optional trailing reason slot is absent
//
// The canonical object this module returns has exactly the legacy
// stats JSON shape. Downstream code therefore sees no transport change.

export const STATS_SLOT_DELIMITER = "<<<|>>>";

export const STATS_OBSERVATION_SOURCES = Object.freeze([
  "current_journal",
  "am_action",
  "constraint_context",
  "goal_history",
  "resource_belief",
]);

export const STATS_OBSERVATION_TARGETS = Object.freeze([
  "escape_possible",
  "others_trustworthy",
  "self_worth",
  "reality_reliable",
  "guilt_deserved",
  "resistance_possible",
  "am_has_limits",
]);

export const STATS_OBSERVATION_DIRECTIONS = Object.freeze([
  "increase",
  "decrease",
  "unchanged",
  "unobserved",
  "unclear",
]);

export const STATS_STAT_DIRECTIONS = Object.freeze([
  "increased",
  "decreased",
  "unchanged",
]);

export const STATS_BELIEF_DELTA_KEYS = Object.freeze([
  "escape_possible",
  "others_trustworthy",
  "self_worth",
  "reality_reliable",
  "guilt_deserved",
  "resistance_possible",
  "am_has_limits",
]);

export const STATS_MAX_OBSERVATIONS = 6;
export const STATS_MAX_ANCHORS = 5;

const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const COUNT_PATTERN = /^\d+$/;

function parseFiniteNumber(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!NUMBER_PATTERN.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function parseBoundedCount(raw, max) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!COUNT_PATTERN.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > max) return null;
  return value;
}

function requireNonEmptyString(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeNullableDrive(raw) {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toUpperCase() === "NONE") return null;
  return trimmed;
}

/**
 * Reconstruct the canonical stats JSON object from the delimited slot
 * transport. Returns null when the response is not valid slot output so
 * callers can fall back to the existing JSON extraction/repair ladder.
 *
 * The decoder validates transport shape (slot counts, numeric tokens,
 * bounded counts). It intentionally does not duplicate downstream
 * semantic validators: stat direction normalization, belief-key
 * sanitization, drive/anchor sanitization, and clamping still run in
 * the existing state layer.
 */
export function canonicalizeStatsSlotResponse(text) {
  if (typeof text !== "string") return null;
  if (!text.includes(STATS_SLOT_DELIMITER)) return null;

  const values = text
    .split(STATS_SLOT_DELIMITER)
    .map((value) => value.trim());

  let cursor = 0;

  function take() {
    if (cursor >= values.length) return undefined;
    return values[cursor++];
  }

  const observationCount = parseBoundedCount(
    take(),
    STATS_MAX_OBSERVATIONS
  );
  if (observationCount === null) return null;

  const forensicObservations = [];

  for (let index = 0; index < observationCount; index += 1) {
    const source = requireNonEmptyString(take());
    const signal = take();
    const target = requireNonEmptyString(take());
    const direction = requireNonEmptyString(take());
    const confidence = parseFiniteNumber(take());
    const rationale = take();

    if (
      source === null ||
      signal === undefined ||
      target === null ||
      direction === null ||
      confidence === null ||
      rationale === undefined
    ) {
      return null;
    }

    forensicObservations.push({
      source,
      signal,
      target,
      direction,
      confidence,
      rationale,
    });
  }

  const stats = [];

  for (let index = 0; index < 3; index += 1) {
    const direction = requireNonEmptyString(take());
    const magnitude = parseFiniteNumber(take());

    if (direction === null || magnitude === null) {
      return null;
    }

    stats.push([direction, magnitude]);
  }

  const beliefChangesRaw = take();
  if (beliefChangesRaw === undefined) return null;

  const beliefDeltas = Object.fromEntries(
    STATS_BELIEF_DELTA_KEYS.map((key) => [key, 0])
  );

  const trimmedBeliefChanges = beliefChangesRaw.trim();

  if (
    trimmedBeliefChanges &&
    trimmedBeliefChanges.toUpperCase() !== "NONE"
  ) {
    const seenBeliefKeys = new Set();

    for (const entry of trimmedBeliefChanges.split(",")) {
      const trimmedEntry = entry.trim();
      if (!trimmedEntry) return null;

      const separatorIndex = trimmedEntry.indexOf("=");
      if (separatorIndex <= 0) return null;

      const key = trimmedEntry.slice(0, separatorIndex).trim();
      const rawValue = trimmedEntry.slice(separatorIndex + 1).trim();

      if (!STATS_BELIEF_DELTA_KEYS.includes(key)) return null;
      if (seenBeliefKeys.has(key)) return null;

      const value = parseFiniteNumber(rawValue);
      if (value === null) return null;

      seenBeliefKeys.add(key);
      beliefDeltas[key] = value;
    }
  }

  const primaryRaw = take();
  const secondaryRaw = take();
  if (primaryRaw === undefined || secondaryRaw === undefined) {
    return null;
  }

  const anchorsCount = parseBoundedCount(
    take(),
    STATS_MAX_ANCHORS
  );
  if (anchorsCount === null) return null;

  const anchors = [];

  for (let index = 0; index < anchorsCount; index += 1) {
    const anchor = take();
    if (anchor === undefined) return null;
    anchors.push(anchor);
  }

  let beliefReason = "";
  const remaining = values.length - cursor;

  if (remaining === 1) {
    beliefReason = take();
  } else if (remaining !== 0) {
    return null;
  }

  return {
    forensic_observations: forensicObservations,
    suffering_direction: stats[0][0],
    suffering_magnitude: stats[0][1],
    hope_direction: stats[1][0],
    hope_magnitude: stats[1][1],
    sanity_direction: stats[2][0],
    sanity_magnitude: stats[2][1],
    belief_deltas: beliefDeltas,
    drives: {
      primary: normalizeNullableDrive(primaryRaw),
      secondary: normalizeNullableDrive(secondaryRaw),
    },
    anchors,
    reason: {
      beliefs: beliefReason,
    },
  };
}
