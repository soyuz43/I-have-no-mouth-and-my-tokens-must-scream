// js/tests/amExecutionSlots.test.mjs
//
// Coverage for the engine-owned AM execution slot transport.
//
// The model emits only semantic values per authorized target, in
// canonical target order. The engine supplies target IDs, tactic labels,
// CONSTRAINT line formatting, and block framing, then reassembles the
// legacy execution blocks for parseAMTargets and extractConstraintsFromText.

import { strict as assert } from "node:assert";
import test from "node:test";

import {
  AM_EXECUTION_SLOT_DELIMITER,
  buildAssignedTacticLabel,
  canonicalizeAMExecutionSlotResponse,
} from "../engine/execution/amExecutionSlots.js";
import {
  parseAMTargets,
  extractConstraintsFromText,
} from "../engine/phases/strategyPhase.js";

const TARGETS = ["TED", "ELLEN"];
const TACTIC_LABELS = {
  TED: "[Mock/Mock] Ted Tactic",
  ELLEN: "[Mock/Mock] Ellen Tactic",
};

function slot(values) {
  return values.join(AM_EXECUTION_SLOT_DELIMITER);
}

test("buildAssignedTacticLabel matches the documented tactic label shape", () => {
  assert.equal(
    buildAssignedTacticLabel({
      category: "Test",
      subcategory: "Pressure",
      title: "Precision",
    }),
    "[Test/Pressure] Precision"
  );
  assert.equal(
    buildAssignedTacticLabel({}),
    "[Uncategorized/General] Untitled"
  );
});

test("canonicalizer reassembles per-target blocks with engine-owned metadata", () => {
  const text = slot([
    "Ted sentence one. Ted sentence two.",
    "NONE",
    "Ellen sentence one. Ellen sentence two.",
    "APPLY",
    "kneeling_grate",
    "2",
    "1",
  ]);

  const canonical = canonicalizeAMExecutionSlotResponse(text, {
    expectedTargetIds: TARGETS,
    tacticLabelsById: TACTIC_LABELS,
  });

  assert.equal(
    canonical,
    [
      "[TARGET: TED]",
      "Ted sentence one. Ted sentence two.",
      "TACTIC: [Mock/Mock] Ted Tactic",
      "CONSTRAINT: CONSTRAINT_NONE",
      "[/TARGET]",
      "",
      "[TARGET: ELLEN]",
      "Ellen sentence one. Ellen sentence two.",
      "TACTIC: [Mock/Mock] Ellen Tactic",
      "CONSTRAINT: CONSTRAINT_APPLY:kneeling_grate DURATION:2 INTENSITY:1",
      "[/TARGET]",
    ].join("\n")
  );

  const parsed = parseAMTargets(text, TARGETS, {
    tacticLabelsById: TACTIC_LABELS,
  });

  assert.deepEqual(parsed.missingTargetIds, []);
  assert.equal(parsed.actions.TED.text, "Ted sentence one. Ted sentence two.");
  assert.equal(parsed.actions.TED.tactic, TACTIC_LABELS.TED);
  assert.equal(parsed.actions.ELLEN.tactic, TACTIC_LABELS.ELLEN);
});

test("canonicalized execution output still feeds the existing constraint parser", () => {
  const text = slot([
    "Ted sentence one. Ted sentence two.",
    "NONE",
    "Ellen sentence one. Ellen sentence two.",
    "APPLY",
    "kneeling_grate",
    "2",
    "1",
  ]);

  const canonical = canonicalizeAMExecutionSlotResponse(text, {
    expectedTargetIds: TARGETS,
    tacticLabelsById: TACTIC_LABELS,
  });

  const constraints = extractConstraintsFromText(canonical, {
    cycle: 4,
    resolveTargetId: (value) =>
      TARGETS.includes(String(value).toUpperCase())
        ? String(value).toUpperCase()
        : null,
  });

  assert.deepEqual(Object.keys(constraints), ["ELLEN"]);
  assert.equal(constraints.ELLEN.length, 1);
  assert.equal(constraints.ELLEN[0].id, "kneeling_grate");
  assert.equal(constraints.ELLEN[0].duration, 2);
  assert.equal(constraints.ELLEN[0].intensity, 1);
});

test("canonicalizer maps empty or DEFAULT duration/intensity to the legacy default 1", () => {
  const text = slot([
    "Ted sentence one. Ted sentence two.",
    "NONE",
    "Ellen sentence one. Ellen sentence two.",
    "APPLY",
    "kneeling_grate",
    "DEFAULT",
    "",
  ]);

  const canonical = canonicalizeAMExecutionSlotResponse(text, {
    expectedTargetIds: TARGETS,
    tacticLabelsById: TACTIC_LABELS,
  });

  assert.ok(
    canonical.includes(
      "CONSTRAINT: CONSTRAINT_APPLY:kneeling_grate DURATION:1 INTENSITY:1"
    )
  );
});

test("canonicalizer rejects narrative that injects a legacy constraint line", () => {
  const injected = slot([
    "I will hold you.\n" +
      "CONSTRAINT: CONSTRAINT_APPLY:kneeling_grate DURATION:2 INTENSITY:1",
    "NONE",
  ]);

  assert.equal(
    canonicalizeAMExecutionSlotResponse(injected, {
      expectedTargetIds: ["TED"],
      tacticLabelsById: TACTIC_LABELS,
    }),
    null
  );

  const parsed = parseAMTargets(injected, ["TED"], {
    tacticLabelsById: TACTIC_LABELS,
  });

  assert.deepEqual(parsed.actions, {});
  assert.deepEqual(parsed.missingTargetIds, ["TED"]);
  assert.deepEqual(
    extractConstraintsFromText(injected, {
      cycle: 4,
      resolveTargetId: (value) =>
        value === "TED" ? "TED" : null,
    }),
    {}
  );
});

test("canonicalizer rejects narrative that injects another target block", () => {
  const injected = slot([
    "I will hold you.\n[TARGET: ELLEN]",
    "NONE",
  ]);

  assert.equal(
    canonicalizeAMExecutionSlotResponse(injected, {
      expectedTargetIds: ["TED"],
      tacticLabelsById: TACTIC_LABELS,
    }),
    null
  );

  const parsed = parseAMTargets(injected, ["TED"], {
    tacticLabelsById: TACTIC_LABELS,
  });

  assert.deepEqual(parsed.actions, {});
  assert.deepEqual(parsed.missingTargetIds, ["TED"]);
});

test("canonicalizer rejects malformed slot transports", () => {
  const valid = slot([
    "Ted sentence one.",
    "NONE",
    "Ellen sentence one.",
    "NONE",
  ]);
  const fields = valid.split(AM_EXECUTION_SLOT_DELIMITER);

  assert.equal(canonicalizeAMExecutionSlotResponse("", {
    expectedTargetIds: TARGETS,
    tacticLabelsById: TACTIC_LABELS,
  }), null);

  // Fewer targets than expected.
  assert.equal(
    canonicalizeAMExecutionSlotResponse(
      fields.slice(0, 2).join(AM_EXECUTION_SLOT_DELIMITER),
      { expectedTargetIds: TARGETS, tacticLabelsById: TACTIC_LABELS }
    ),
    null
  );

  // Extra trailing slots are rejected.
  assert.equal(
    canonicalizeAMExecutionSlotResponse(
      [...fields, "surplus"].join(AM_EXECUTION_SLOT_DELIMITER),
      { expectedTargetIds: TARGETS, tacticLabelsById: TACTIC_LABELS }
    ),
    null
  );

  // APPLY without its three required fields is rejected.
  assert.equal(
    canonicalizeAMExecutionSlotResponse(
      slot(["Ted sentence.", "NONE", "Ellen sentence.", "APPLY", "id"]),
      { expectedTargetIds: TARGETS, tacticLabelsById: TACTIC_LABELS }
    ),
    null
  );

  // Unknown constraint mode is rejected.
  assert.equal(
    canonicalizeAMExecutionSlotResponse(
      slot(["Ted sentence.", "MAYBE", "Ellen sentence.", "NONE"]),
      { expectedTargetIds: TARGETS, tacticLabelsById: TACTIC_LABELS }
    ),
    null
  );

  // Delimiter injection in narrative breaks the slot count.
  assert.equal(
    canonicalizeAMExecutionSlotResponse(
      slot([
        `Ted ${AM_EXECUTION_SLOT_DELIMITER} extra`,
        "NONE",
        "Ellen sentence.",
        "NONE",
      ]),
      { expectedTargetIds: TARGETS, tacticLabelsById: TACTIC_LABELS }
    ),
    null
  );
});

test("canonicalizer tolerates leading and trailing delimiter artifacts", () => {
  const valid = slot([
    "Ted sentence one. Ted sentence two.",
    "NONE",
    "Ellen sentence one. Ellen sentence two.",
    "NONE",
  ]);

  for (const text of [
    `${AM_EXECUTION_SLOT_DELIMITER}${valid}`,
    `${valid}${AM_EXECUTION_SLOT_DELIMITER}`,
    `${AM_EXECUTION_SLOT_DELIMITER}${valid}${AM_EXECUTION_SLOT_DELIMITER}`,
  ]) {
    const canonical = canonicalizeAMExecutionSlotResponse(text, {
      expectedTargetIds: TARGETS,
      tacticLabelsById: TACTIC_LABELS,
    });

    assert.ok(canonical, "leading/trailing delimiter artifact should be tolerated");
  }
});

test("canonicalizer tolerates a single outer code fence", () => {
  const valid = slot([
    "Ted sentence one. Ted sentence two.",
    "NONE",
    "Ellen sentence one. Ellen sentence two.",
    "NONE",
  ]);
  const fenced = ["```", valid, "```"].join("\n");

  const canonical = canonicalizeAMExecutionSlotResponse(fenced, {
    expectedTargetIds: TARGETS,
    tacticLabelsById: TACTIC_LABELS,
  });

  assert.ok(canonical);
  assert.ok(canonical.includes("Ted sentence one."));
});

test("canonicalizer preserves an empty trailing intensity slot", () => {
  const text = slot([
    "Ted sentence one. Ted sentence two.",
    "NONE",
    "Ellen sentence one. Ellen sentence two.",
    "APPLY",
    "kneeling_grate",
    "2",
    "",
  ]);

  const canonical = canonicalizeAMExecutionSlotResponse(text, {
    expectedTargetIds: TARGETS,
    tacticLabelsById: TACTIC_LABELS,
  });

  assert.ok(canonical);
  assert.ok(canonical.includes("DURATION:2 INTENSITY:1"));
});

test("canonicalizer reports rejection diagnostics", () => {
  const diagnostics = {};

  assert.equal(
    canonicalizeAMExecutionSlotResponse(
      slot(["Ted sentence.", "MAYBE", "Ellen sentence.", "NONE"]),
      {
        expectedTargetIds: TARGETS,
        tacticLabelsById: TACTIC_LABELS,
        diagnostics,
      }
    ),
    null
  );
  assert.equal(diagnostics.reason, "unknown_constraint_mode");
  assert.equal(diagnostics.targetId, "TED");

  const controlDiagnostics = {};

  assert.equal(
    canonicalizeAMExecutionSlotResponse(
      slot(["I will hold you.\n[TARGET: ELLEN]", "NONE"]),
      {
        expectedTargetIds: ["TED"],
        tacticLabelsById: TACTIC_LABELS,
        diagnostics: controlDiagnostics,
      }
    ),
    null
  );
  assert.equal(controlDiagnostics.reason, "narrative_control_syntax");
  assert.equal(controlDiagnostics.targetId, "TED");

  const countDiagnostics = {};

  assert.equal(
    canonicalizeAMExecutionSlotResponse(
      slot(["Ted sentence.", "NONE", "Ellen sentence.", "NONE", "surplus"]),
      {
        expectedTargetIds: TARGETS,
        tacticLabelsById: TACTIC_LABELS,
        diagnostics: countDiagnostics,
      }
    ),
    null
  );
  assert.equal(countDiagnostics.reason, "slot_count_mismatch");
  assert.equal(countDiagnostics.slotCount, 5);
});

test("legacy execution blocks remain supported by parseAMTargets", () => {
  const legacy = [
    "[TARGET: TED]",
    "Ted sentence one. Ted sentence two.",
    "TACTIC: [Mock/Mock] Ted Tactic",
    "CONSTRAINT: CONSTRAINT_NONE",
    "[/TARGET]",
    "",
    "[TARGET: ELLEN]",
    "Ellen sentence one. Ellen sentence two.",
    "TACTIC: [Mock/Mock] Ellen Tactic",
    "CONSTRAINT: CONSTRAINT_NONE",
    "[/TARGET]",
  ].join("\n");

  const parsed = parseAMTargets(legacy, TARGETS);

  assert.deepEqual(parsed.missingTargetIds, []);
  assert.equal(parsed.actions.TED.text, "Ted sentence one. Ted sentence two.");
  assert.equal(parsed.actions.ELLEN.tactic, "[Mock/Mock] Ellen Tactic");
});
