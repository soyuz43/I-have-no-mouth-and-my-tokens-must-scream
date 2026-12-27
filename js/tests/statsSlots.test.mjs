// js/tests/statsSlots.test.mjs
//
// Coverage for the engine-owned stats output skeleton.
//
// The model emits only semantic slot values joined by the reserved
// delimiter. The canonicalizer reconstructs the legacy stats JSON
// object so parsers, sanitizers, evidence records, and exports see
// exactly the shape they saw before the transport changed.

import { strict as assert } from "node:assert";
import test from "node:test";

import {
  STATS_SLOT_DELIMITER,
  STATS_BELIEF_DELTA_KEYS,
  canonicalizeStatsSlotResponse,
} from "../engine/state/statsSlots.js";
import {
  parseStatDeltas,
  parseBeliefUpdates,
  parseDriveUpdate,
  parseAnchorUpdate,
} from "../engine/state/extract.js";

function slot(values) {
  return values.join(STATS_SLOT_DELIMITER);
}

function makeStatsSlots(overrides = {}) {
  const observations = overrides.observations ?? [
    [
      "current_journal",
      "No plan for escape was described.",
      "escape_possible",
      "decrease",
      "0.8",
      "The journal describes resignation.",
    ],
  ];
  const values = [String(observations.length)];

  for (const observation of observations) {
    values.push(...observation);
  }

  values.push(
    overrides.suffering_direction ?? "increased",
    overrides.suffering_magnitude ?? "3",
    overrides.hope_direction ?? "decreased",
    overrides.hope_magnitude ?? "2",
    overrides.sanity_direction ?? "unchanged",
    overrides.sanity_magnitude ?? "0",
    overrides.belief_changes ?? "escape_possible=-1",
    overrides.primary_drive ?? "NONE",
    overrides.secondary_drive ?? "NONE",
    String((overrides.anchors ?? []).length),
    ...(overrides.anchors ?? []),
    overrides.belief_reason ?? "The journal conveys resignation."
  );

  return slot(values);
}

test("canonicalizer reconstructs the canonical stats object from slot values", () => {
  const result = canonicalizeStatsSlotResponse(
    makeStatsSlots({
      observations: [
        [
          "current_journal",
          "Signal with newline\nand punctuation.",
          "escape_possible",
          "decrease",
          "0.8",
          "Rationale text.",
        ],
        [
          "goal_history",
          "Second signal.",
          "reality_reliable",
          "unclear",
          "0.4",
          "Second rationale.",
        ],
      ],
      primary_drive: "survive",
      secondary_drive: "NONE",
      anchors: ["keeps a routine"],
      belief_reason: "Synthesis with\nnewline.",
    })
  );

  assert.deepEqual(result, {
    forensic_observations: [
      {
        source: "current_journal",
        signal: "Signal with newline\nand punctuation.",
        target: "escape_possible",
        direction: "decrease",
        confidence: 0.8,
        rationale: "Rationale text.",
      },
      {
        source: "goal_history",
        signal: "Second signal.",
        target: "reality_reliable",
        direction: "unclear",
        confidence: 0.4,
        rationale: "Second rationale.",
      },
    ],
    suffering_direction: "increased",
    suffering_magnitude: 3,
    hope_direction: "decreased",
    hope_magnitude: 2,
    sanity_direction: "unchanged",
    sanity_magnitude: 0,
    belief_deltas: {
      escape_possible: -1,
      others_trustworthy: 0,
      self_worth: 0,
      reality_reliable: 0,
      guilt_deserved: 0,
      resistance_possible: 0,
      am_has_limits: 0,
    },
    drives: { primary: "survive", secondary: null },
    anchors: ["keeps a routine"],
    reason: { beliefs: "Synthesis with\nnewline." },
  });
});

test("canonicalizer accepts an empty observation and anchor list", () => {
  const result = canonicalizeStatsSlotResponse(
    makeStatsSlots({ observations: [], anchors: [] })
  );

  assert.deepEqual(result.forensic_observations, []);
  assert.deepEqual(result.anchors, []);
  assert.deepEqual(result.drives, { primary: null, secondary: null });
});

test("canonicalizer treats NONE drives and NONE belief changes as defaults", () => {
  const result = canonicalizeStatsSlotResponse(
    makeStatsSlots({
      primary_drive: "NONE",
      secondary_drive: "none",
      belief_changes: "NONE",
    })
  );

  assert.equal(result.drives.primary, null);
  assert.equal(result.drives.secondary, null);
  assert.deepEqual(result.belief_deltas, {
    escape_possible: 0,
    others_trustworthy: 0,
    self_worth: 0,
    reality_reliable: 0,
    guilt_deserved: 0,
    resistance_possible: 0,
    am_has_limits: 0,
  });
});

test("canonicalizer parses sparse belief_changes pairs and defaults omitted keys to zero", () => {
  const result = canonicalizeStatsSlotResponse(
    makeStatsSlots({
      belief_changes: "escape_possible=-6, am_has_limits=2",
    })
  );

  assert.equal(result.belief_deltas.escape_possible, -6);
  assert.equal(result.belief_deltas.am_has_limits, 2);
  assert.equal(result.belief_deltas.others_trustworthy, 0);
  assert.equal(result.belief_deltas.reality_reliable, 0);
});

test("canonicalizer rejects malformed slot transports", () => {
  const valid = makeStatsSlots();
  const fields = valid.split(STATS_SLOT_DELIMITER);

  assert.equal(canonicalizeStatsSlotResponse(""), null);
  assert.equal(canonicalizeStatsSlotResponse("plain prose"), null);

  // Missing a middle slot shifts the fixed-order decode and fails.
  assert.equal(
    canonicalizeStatsSlotResponse(
      [...fields.slice(0, 1), ...fields.slice(2)].join(
        STATS_SLOT_DELIMITER
      )
    ),
    null
  );

  // Unknown belief keys are rejected rather than silently ignored.
  const unknownBelief = [...fields];
  unknownBelief[13] = "not_a_belief=1";
  assert.equal(
    canonicalizeStatsSlotResponse(
      unknownBelief.join(STATS_SLOT_DELIMITER)
    ),
    null
  );

  // Extra slots are never silently ignored.
  assert.equal(
    canonicalizeStatsSlotResponse(
      [...fields, "surplus value"].join(STATS_SLOT_DELIMITER)
    ),
    null
  );

  // Non-numeric confidence fails the numeric slot.
  const badConfidence = [...fields];
  badConfidence[5] = "high";
  assert.equal(
    canonicalizeStatsSlotResponse(
      badConfidence.join(STATS_SLOT_DELIMITER)
    ),
    null
  );
});

test("canonicalizer accepts an omitted trailing belief_reason slot", () => {
  const fields = makeStatsSlots().split(STATS_SLOT_DELIMITER);
  const withoutReason = fields.slice(0, -1).join(STATS_SLOT_DELIMITER);

  const result = canonicalizeStatsSlotResponse(withoutReason);

  assert.ok(result);
  assert.deepEqual(result.reason, { beliefs: "" });
});

test("canonicalizer rejects delimiter injection that changes the slot count", () => {
  const injected = makeStatsSlots({
    belief_reason: `reason ${STATS_SLOT_DELIMITER} extra`,
  });

  assert.equal(canonicalizeStatsSlotResponse(injected), null);
});

test("stats parsers accept slot transport directly", () => {
  const text = makeStatsSlots();

  assert.deepEqual(parseStatDeltas(text, { id: "TED" }), {
    suffering: 3,
    hope: -2,
    sanity: 0,
    _parseMethod: "direct",
  });

  const sim = {
    id: "TED",
    beliefs: {
      escape_possible: 0.4,
      others_trustworthy: 0.5,
      self_worth: 0.5,
      reality_reliable: 0.6,
      guilt_deserved: 0.3,
      resistance_possible: 0.5,
      am_has_limits: 0.2,
    },
  };

  const beliefUpdates = parseBeliefUpdates(text, sim);
  assert.ok(Math.abs(beliefUpdates.escape_possible + 0.0085) < 1e-12);
  assert.equal(beliefUpdates.others_trustworthy, 0);

  assert.deepEqual(
    parseDriveUpdate(
      makeStatsSlots({ primary_drive: "survive" }),
      "TED"
    ),
    { primary: "survive", secondary: null }
  );

  assert.deepEqual(
    parseAnchorUpdate(makeStatsSlots({ anchors: ["keeps a routine"] })),
    ["keeps a routine"]
  );
});

test("stats parsers still accept legacy JSON when slot canonicalization does not apply", () => {
  const legacy = JSON.stringify({
    suffering_direction: "increased",
    suffering_magnitude: 3,
    hope_direction: "decreased",
    hope_magnitude: 2,
    sanity_direction: "unchanged",
    sanity_magnitude: 0,
    belief_deltas: Object.fromEntries(
      STATS_BELIEF_DELTA_KEYS.map((key) => [key, 0])
    ),
    drives: { primary: null, secondary: null },
    anchors: [],
  });

  assert.deepEqual(parseStatDeltas(legacy, { id: "TED" }), {
    suffering: 3,
    hope: -2,
    sanity: 0,
    _parseMethod: "direct",
  });
});
