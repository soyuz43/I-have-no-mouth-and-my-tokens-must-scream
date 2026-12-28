// js/engine/execution/amExecutionSlots.js
//
// AM EXECUTION — ENGINE-OWNED OUTPUT SKELETON
//
// Transport:
//   The model emits ONLY semantic slot values for each authorized target,
//   in the canonical target order, joined by a reserved delimiter. The
//   engine owns the [TARGET: ID] / [/TARGET] block framing, the TACTIC
//   line (derived from the assigned tactic), the CONSTRAINT line syntax,
//   and block separation, then reassembles the legacy block transport so
//   parseAMTargets and extractConstraintsFromText see the same shape as
//   before.
//
// SLOT DECOMPOSITION
// ------------------
// Fixed skeleton (engine-owned):
//   - one block per authorized target, in the engine's canonical order
//   - [TARGET: ID] opener and [/TARGET] closer
//   - TACTIC: <assigned label> line (derived from the assigned tactic)
//   - CONSTRAINT: prefix and CONSTRAINT_NONE / CONSTRAINT_APPLY:<id>
//     DURATION:<n> INTENSITY:<n> formatting
//   - blank line between target blocks
//
// Finite-choice slots:
//   - constraint_mode: NONE | APPLY
//   - constraint_id (only when APPLY): a VALID CONSTRAINT IDS entry
//
// Numeric slots (only when APPLY):
//   - duration: positive integer (empty/DEFAULT lets the existing parser
//     apply its default of 1)
//   - intensity: positive integer (empty/DEFAULT defaults to 1)
//
// Free-text slots:
//   - narrative_text: exactly 2-3 sentences spoken by AM to the target;
//     any text except the reserved delimiter and legacy execution control
//     syntax (may contain newlines)
//
// Derived/default fields (engine fills; model never emits them):
//   - target IDs and their order
//   - assigned TACTIC label
//   - block tags and CONSTRAINT formatting
//   - default duration/intensity when the model emits DEFAULT/empty
//
// Per-target slot order:
//   narrative_text, constraint_mode,
//   then if constraint_mode is APPLY: constraint_id, duration, intensity.
//
// Transport shape validation only (slot counts, selector values, and
// narrative control-syntax rejection); constraint-id resolution, clamping,
// and all downstream target parsing remain in the existing parseAMTargets /
// constraint parser layers.

export const AM_EXECUTION_SLOT_DELIMITER = "<<<|>>>";

const CONSTRAINT_NONE_MODES = new Set([
  "NONE",
  "CONSTRAINT_NONE",
  "NO_CONSTRAINT",
  "SKIP",
  "NULL",
  "EMPTY",
  "DEFAULT",
]);

const CONSTRAINT_APPLY_MODES = new Set([
  "APPLY",
  "CONSTRAINT_APPLY",
]);

export function buildAssignedTacticLabel(tactic) {
  const category = tactic?.category ?? "Uncategorized";
  const subcategory = tactic?.subcategory ?? "General";
  const title = tactic?.title ?? "Untitled";

  return `[${category}/${subcategory}] ${title}`;
}

/*
 * Legacy execution control syntax inside narrative_text would be
 * re-parsed as engine-owned structure after reassembly: bracket target
 * tags can redirect the block, and TACTIC/CONSTRAINT/TARGET lines can
 * override the engine-supplied tactic, mode, or constraint. Reject the
 * slot response instead of allowing the narrative to forge structure.
 */
const LEGACY_CONTROL_SYNTAX_PATTERNS = Object.freeze([
  /\[\s*\/?\s*TARGET\b[^\]]*\]/i,
  /\btarget\s*:/i,
  /\btactic(?:_used)?\s*:/i,
  /\baction\s*:/i,
  /^\s*constraint(?:\s*[:_]\s*|\s+)/i,
]);

function narrativeContainsLegacyControlSyntax(narrative) {
  return String(narrative ?? "")
    .split(/\r?\n/)
    .some((line) =>
      LEGACY_CONTROL_SYNTAX_PATTERNS.some((pattern) => pattern.test(line))
    );
}

function normalizeConstraintInputSlot(raw) {
  const trimmed = String(raw ?? "").trim();
  if (/[\r\n]/.test(trimmed)) return null;
  if (!trimmed) return "1";

  const upper = trimmed.toUpperCase();
  if (
    upper === "DEFAULT" ||
    upper === "NONE" ||
    upper === "NULL" ||
    upper === "EMPTY"
  ) {
    return "1";
  }

  return trimmed;
}

function stripOuterCodeFence(text) {
  const trimmed = String(text ?? "").trim();

  if (
    trimmed.length < 6 ||
    !trimmed.startsWith("```") ||
    !trimmed.endsWith("```")
  ) {
    return trimmed;
  }

  return trimmed
    .replace(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n?/, "")
    .replace(/\r?\n?```$/, "")
    .trim();
}

function rejectSlotResponse(diagnostics, reason, details = {}) {
  if (diagnostics && typeof diagnostics === "object") {
    diagnostics.reason = reason;
    Object.assign(diagnostics, details);
  }

  return null;
}

/**
 * Reconstruct the legacy AM execution block transport from the delimited
 * slot transport. Returns null when input is not valid slot output.
 *
 * Pass a `diagnostics` object to receive a machine-readable `reason` (and
 * target/count details when available) explaining why validation failed.
 */
export function canonicalizeAMExecutionSlotResponse(
  text,
  {
    expectedTargetIds = [],
    tacticLabelsById = {},
    diagnostics = null,
  } = {}
) {
  if (typeof text !== "string") {
    return rejectSlotResponse(diagnostics, "not_string");
  }

  const normalizedText = stripOuterCodeFence(text);

  if (!normalizedText.includes(AM_EXECUTION_SLOT_DELIMITER)) {
    return rejectSlotResponse(diagnostics, "missing_delimiter");
  }

  if (!Array.isArray(expectedTargetIds) || expectedTargetIds.length === 0) {
    return rejectSlotResponse(diagnostics, "no_expected_targets");
  }

  const values = normalizedText
    .split(AM_EXECUTION_SLOT_DELIMITER)
    .map((value) => value.trim());

  // Tolerate a leading delimiter artifact; a delimiter before the first
  // value is forbidden by the prompt but carries no semantic ambiguity.
  if (values.length > 1 && values[0] === "") {
    values.shift();
  }

  let cursor = 0;

  function take() {
    if (cursor >= values.length) return undefined;
    return values[cursor++];
  }

  const blocks = [];

  for (const targetId of expectedTargetIds) {
    const narrative = take();
    const modeRaw = take();

    if (narrative === undefined || modeRaw === undefined) {
      return rejectSlotResponse(diagnostics, "truncated_slots", {
        targetId,
        slotCount: values.length,
      });
    }

    if (narrativeContainsLegacyControlSyntax(narrative)) {
      return rejectSlotResponse(diagnostics, "narrative_control_syntax", {
        targetId,
      });
    }

    const mode = modeRaw.trim().toUpperCase();
    let constraintLine = "CONSTRAINT_NONE";

    if (CONSTRAINT_APPLY_MODES.has(mode)) {
      const constraintIdRaw = take();
      const durationRaw = take();
      const intensityRaw = take();

      if (
        constraintIdRaw === undefined ||
        durationRaw === undefined ||
        intensityRaw === undefined
      ) {
        return rejectSlotResponse(diagnostics, "truncated_apply_slots", {
          targetId,
          slotCount: values.length,
        });
      }

      const constraintId = constraintIdRaw.trim();
      if (!constraintId || /[\r\n]/.test(constraintId)) {
        return rejectSlotResponse(diagnostics, "invalid_constraint_id", {
          targetId,
        });
      }

      const duration = normalizeConstraintInputSlot(durationRaw);
      const intensity = normalizeConstraintInputSlot(intensityRaw);
      if (duration === null || intensity === null) {
        return rejectSlotResponse(
          diagnostics,
          "invalid_duration_or_intensity",
          { targetId }
        );
      }

      constraintLine =
        `CONSTRAINT_APPLY:${constraintId} ` +
        `DURATION:${duration} ` +
        `INTENSITY:${intensity}`;
    } else if (!CONSTRAINT_NONE_MODES.has(mode)) {
      return rejectSlotResponse(diagnostics, "unknown_constraint_mode", {
        targetId,
      });
    }

    const tacticLabel = String(tacticLabelsById[targetId] ?? "");

    blocks.push(
      [
        `[TARGET: ${targetId}]`,
        narrative,
        `TACTIC: ${tacticLabel}`,
        `CONSTRAINT: ${constraintLine}`,
        "[/TARGET]",
      ].join("\n")
    );
  }

  // Tolerate trailing delimiter artifacts. An empty intensity slot is
  // consumed above, so any empty values left here are transport noise.
  while (cursor < values.length && values[cursor] === "") {
    cursor += 1;
  }

  if (cursor !== values.length) {
    return rejectSlotResponse(diagnostics, "slot_count_mismatch", {
      expectedTargetCount: expectedTargetIds.length,
      slotCount: values.length,
    });
  }

  return blocks.join("\n\n");
}
