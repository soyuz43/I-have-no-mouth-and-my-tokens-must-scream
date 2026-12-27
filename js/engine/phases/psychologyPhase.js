// js/engine/phases/psychologyPhase.js
//
// Psychology Phase
//
// Responsible for:
// 1. Journal-participant selection from actual execution events
// 2. Sim journal generation
// 3. Stat extraction
// 4. Psychological validation
// 5. State mutation
// 6. Belief / drive / anchor updates
// 7. Deterministic constraint progression independent of journaling

import { G } from "../../core/state.js";
import { SIM_IDS } from "../../core/constants.js";

import { recordJournalStatsEvidence } from "./helpers/evidenceTrace.js";

import { timelineEvent } from "../../ui/timeline.js";
import { addLog } from "../../ui/logs.js";
import { detectPromptScaffoldLeak } from "../../utils/scaffoldLeakDetector.js";

import {
  appendJournalEntry,
  showWriting,
  updateSimDisplay,
} from "../../ui/render.js";

import { buildSimJournalPrompt } from "../../prompts/journal.js";

import { buildSimJournalStatsPrompt } from "../../prompts/stats.js";

import { callModel } from "../../models/callModel.js";

import {
  parseStatDeltasWithStats,
  parseBeliefUpdatesWithStats,
  parseDriveUpdate,
  parseAnchorUpdate,
} from "../state/extract.js";

import {
  applyBeliefUpdates,
  applyDriveUpdates,
  applyAnchorUpdates,
} from "../state/commit.js";

import {
  warnStatInconsistencies,
  parseAndValidateStateBlock,
  validateNarrativeConsistency,
} from "../state/validate.js";

import {
  tickConstraints,
  CONSTRAINT_MAP,
} from "../constraints/index.js";

import {
  evaluateJournalGate,
  findFocusPreparations,
  hasStatShock,
  selectJournalTargetIds,
  hasProcessingBonus,
  buildProcessingBonusRecord,
  applyFocusHopeRecovery,
  dampenSufferingDelta,
  FOCUS_PREPARATION_EVIDENCE_KEY,
} from "../psychology/journalGate.js";

import {
  computeJournalOptimizationMetrics
} from "../metrics/journalOptimizationMetrics.js";

import { safeExtractJSON } from "../state/utils/safeExtract.js";
import { canonicalizeStatsSlotResponse } from "../state/statsSlots.js";
import { logBeliefDistance } from "../state/utils/beliefDistance.js";


// Constants & Logging helpers
const LOG_PSYCHOLOGY_GROUP_PHASE = true;
const LOG_PSYCHOLOGY_GROUP_SIMS = true;

export function guardJournalOutput(
  rawJournal,
  previousJournal,
  simId = "?",
  timelineSink = timelineEvent
) {
  const text = String(rawJournal ?? "").trim();
  const scaffoldLeak =
    detectPromptScaffoldLeak(
      text,
      { promptType: "journal" }
    );

  if (!scaffoldLeak) {
    return {
      text,
      rejected: false,
      scaffoldLeak: null
    };
  }

  const previousText =
    String(previousJournal ?? "").trim();
  const fallbackText =
    detectPromptScaffoldLeak(
      previousText,
      { promptType: "journal" }
    )
      ? ""
      : previousText;

  console.warn(
    "[JOURNAL][SCAFFOLD REJECTED]",
    {
      cycle: G.cycle,
      simId,
      reason: scaffoldLeak.reason,
      snippet: scaffoldLeak.snippet
    }
  );

  timelineSink(
    `!! JOURNAL REJECTED cycle=${G.cycle} simId=${simId} reason=${scaffoldLeak.reason}`
  );

  return {
    text: fallbackText,
    rejected: true,
    scaffoldLeak
  };
}


function beginPsychologyPhaseLog() {
  if (!LOG_PSYCHOLOGY_GROUP_PHASE) return;

  console.groupCollapsed(
    `[PSYCHOLOGY][Cycle ${G.cycle ?? "?"}] journal phase`
  );
}

function endPsychologyPhaseLog() {
  if (LOG_PSYCHOLOGY_GROUP_PHASE) {
    console.groupEnd();
  }
}

function beginSimPsychologyLog(simId) {
  if (!LOG_PSYCHOLOGY_GROUP_SIMS) return;

  console.groupCollapsed(
    `[PSYCHOLOGY SIM] ${simId}`
  );
}

function endSimPsychologyLog() {
  if (LOG_PSYCHOLOGY_GROUP_SIMS) {
    console.groupEnd();
  }
}

function logStatsModelJson({
  simId,
  rawStatsJson,
  sanitizedStatsJson = null,
}) {
  if (!G.DEBUG_PSYCHOLOGY_LOGS) return;

  const hasRaw =
    typeof rawStatsJson === "string" &&
    rawStatsJson.trim().length > 0;

  console.groupCollapsed(
    `[STATS MODEL JSON][${simId}] CLICK TO VIEW RETURNED JSON`
  );

  if (hasRaw) {
    console.debug("RAW MODEL RETURN:");
    console.debug(rawStatsJson);
  } else {
    console.error(
      `[STATS MODEL JSON][${simId}] MISSING OR EMPTY RAW STATS RESPONSE`,
      {
        rawStatsJson,
        type: typeof rawStatsJson,
      }
    );
  }

  if (sanitizedStatsJson !== null) {
    console.debug("SANITIZED JSON USED BY PARSERS:");
    console.debug(sanitizedStatsJson);
  }

  console.groupEnd();
}

/* ============================================================
   BELIEF DIFF UTILITIES (DEBUG / OBSERVABILITY)
   ============================================================ */

function snapshotBeliefs(sim) {
  return { ...(sim.beliefs || {}) };
}

function diffBeliefs(before, after) {
  const rows = [];

  const keys = new Set([
    ...Object.keys(before || {}),
    ...Object.keys(after || {}),
  ]);

  for (const key of keys) {
    const b = before?.[key];
    const a = after?.[key];

    if (!Number.isFinite(b) && !Number.isFinite(a)) continue;

    const delta = (a ?? 0) - (b ?? 0);

    if (delta === 0) continue;

    rows.push({
      belief: key,
      before: Number(b ?? 0).toFixed(4),
      after: Number(a ?? 0).toFixed(4),
      delta: delta.toFixed(4),
    });
  }

  return rows;
}

/* ============================================================
   ID / RECORD NORMALIZATION
   ============================================================ */

function resolveSimId(raw) {
  if (!raw) return null;

  const cleaned = String(raw)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, "");

  return SIM_IDS.includes(cleaned)
    ? cleaned
    : null;
}

function normalizeSimIdList(value) {
  if (!Array.isArray(value)) return [];

  const requested = new Set(
    value
      .map(resolveSimId)
      .filter(Boolean)
  );

  return SIM_IDS.filter(
    (id) => requested.has(id)
  );
}

function normalizeActionRecord(rawRecord) {
  if (typeof rawRecord === "string") {
    const text = rawRecord.trim();

    return text
      ? {
        text,
        tactic: null,
        origin: "model",
      }
      : null;
  }

  if (
    !rawRecord ||
    typeof rawRecord !== "object"
  ) {
    return null;
  }

  const text =
    typeof rawRecord.text === "string"
      ? rawRecord.text.trim()
      : "";

  if (!text) return null;

  return {
    text,

    tactic:
      typeof rawRecord.tactic === "string" &&
        rawRecord.tactic.trim()
        ? rawRecord.tactic.trim()
        : null,

    origin:
      typeof rawRecord.origin === "string" &&
        rawRecord.origin.trim()
        ? rawRecord.origin.trim()
        : "model",
  };
}

function normalizePerceptionRecord(rawRecord) {
  if (typeof rawRecord === "string") {
    const text = rawRecord.trim();

    return text
      ? {
        text,
        origin: "parser_fallback",
        observedTargetIds: [],
      }
      : null;
  }

  if (
    !rawRecord ||
    typeof rawRecord !== "object"
  ) {
    return null;
  }

  const text =
    typeof rawRecord.text === "string"
      ? rawRecord.text.trim()
      : "";

  if (!text) return null;

  return {
    text,

    origin:
      typeof rawRecord.origin === "string" &&
        rawRecord.origin.trim()
        ? rawRecord.origin.trim()
        : "action_perception",

    observedTargetIds:
      normalizeSimIdList(
        rawRecord.observedTargetIds
      ),
  };
}

function normalizeObservationRoll(rawRecord) {
  if (
    !rawRecord ||
    typeof rawRecord !== "object"
  ) {
    return null;
  }

  return {
    probability:
      finiteNumber(
        rawRecord.probability,
        0
      ),

    roll:
      finiteNumber(
        rawRecord.roll,
        0
      ),

    observed:
      rawRecord.observed === true,

    basis:
      typeof rawRecord.basis === "string"
        ? rawRecord.basis
        : null,

    candidateTargetIds:
      normalizeSimIdList(
        rawRecord.candidateTargetIds
      ),

    observedTargetIds:
      normalizeSimIdList(
        rawRecord.observedTargetIds
      ),
  };
}

/* ============================================================
   AM EXECUTION CONTEXT NORMALIZATION
   ============================================================ */

function buildExecutionContext(execution) {
  const source =
    execution?.amExecution ||
    G.amExecution ||
    {};

  const sourceActions =
    source.actions &&
      typeof source.actions === "object"
      ? source.actions
      : (
        G.amTargets &&
          typeof G.amTargets === "object"
          ? G.amTargets
          : {}
      );

  const sourcePerceptions =
    source.perceptions &&
      typeof source.perceptions === "object"
      ? source.perceptions
      : {};

  const actions = {};
  const perceptions = {};
  const observationRolls = {};

  for (const id of SIM_IDS) {
    const action =
      normalizeActionRecord(
        sourceActions[id]
      );

    const perception =
      normalizePerceptionRecord(
        sourcePerceptions[id]
      );

    const observationRoll =
      normalizeObservationRoll(
        source.observationRolls?.[id]
      );

    if (action) {
      actions[id] = action;
    }

    if (perception) {
      perceptions[id] = perception;
    }

    if (observationRoll) {
      observationRolls[id] =
        observationRoll;
    }
  }

  const fallbackExecutionTargetIds =
    Array.isArray(execution?.targets)
      ? execution.targets
        .map((sim) => sim?.id)
        .filter(Boolean)
      : [];

  const targetIds = normalizeSimIdList(
    Array.isArray(source.targetIds) &&
      source.targetIds.length
      ? source.targetIds
      : fallbackExecutionTargetIds
  );

  const actionTargetIds =
    normalizeSimIdList(
      Array.isArray(
        source.actionTargetIds
      ) &&
        source.actionTargetIds.length
        ? source.actionTargetIds
        : Object.keys(actions)
    );

  const parsedConstraintTargetIds =
    Object.keys(
      execution?.constraintMap || {}
    );

  const constraintTargetIds =
    normalizeSimIdList(
      Array.isArray(
        source.constraintTargetIds
      ) &&
        source.constraintTargetIds.length
        ? source.constraintTargetIds
        : parsedConstraintTargetIds
    );

  const observerIds =
    normalizeSimIdList(
      Array.isArray(source.observerIds) &&
        source.observerIds.length
        ? source.observerIds
        : Object.keys(perceptions)
    );

  const derivedJournalTargetIds = [
    ...actionTargetIds,
    ...constraintTargetIds,
    ...observerIds,
  ];

  const journalTargetIds =
    normalizeSimIdList(
      Array.isArray(
        source.journalTargetIds
      ) &&
        source.journalTargetIds.length
        ? source.journalTargetIds
        : derivedJournalTargetIds
    );

  const missingTargetIds =
    normalizeSimIdList(
      Array.isArray(
        source.missingTargetIds
      )
        ? source.missingTargetIds
        : targetIds.filter(
          (id) =>
            !actions[id]?.text
        )
    );

  return {
    cycle:
      source.cycle ??
      G.cycle,

    targetSelection:
      source.targetSelection ??
      G.target,

    targetIds,
    actions,
    actionTargetIds,
    constraintTargetIds,
    perceptions,
    observerIds,
    observationRolls,

    observationPolicy:
      source.observationPolicy &&
        typeof source.observationPolicy ===
        "object"
        ? {
          ...source.observationPolicy,
        }
        : null,

    journalTargetIds,
    missingTargetIds,
  };
}

/* ============================================================
   DIRECT CONSTRAINT CONTEXT
   ============================================================ */

function collectActiveConstraintTargetIds() {
  return SIM_IDS.filter((id) => {
    const sim = G.sims?.[id];

    return Boolean(
      sim &&
      Array.isArray(sim.constraints) &&
      sim.constraints.length
    );
  });
}

function getConstraintTitle(constraint) {
  if (!constraint) {
    return "an active physical constraint";
  }

  const definition =
    CONSTRAINT_MAP[constraint.id];

  return (
    constraint.title ||
    definition?.title ||
    String(
      constraint.id ||
      "physical constraint"
    ).replace(/_/g, " ")
  );
}

function buildDirectConstraintContext(
  sim,
  amExecution
) {
  const activeConstraints =
    Array.isArray(sim?.constraints)
      ? sim.constraints.filter(Boolean)
      : [];

  if (!activeConstraints.length) {
    return {
      text: "",
      origin: null,
      constraintIds: [],
      newlyApplied: false,
      ongoing: false,
    };
  }

  const newlyApplied =
    amExecution.constraintTargetIds
      .includes(sim.id);

  const descriptions =
    activeConstraints.map(
      (constraint) => {
        const title =
          getConstraintTitle(
            constraint
          );

        const remaining =
          Number(
            constraint.remaining
          );

        const intensity =
          Number(
            constraint.intensity
          );

        const details = [];

        if (
          Number.isFinite(intensity)
        ) {
          details.push(
            `intensity ${intensity}`
          );
        }

        if (
          Number.isFinite(remaining)
        ) {
          details.push(
            `${remaining} cycle${remaining === 1
              ? ""
              : "s"
            } remaining`
          );
        }

        const suffix =
          details.length
            ? ` (${details.join(", ")})`
            : "";

        return `${title}${suffix}`;
      }
    );

  const prefix = newlyApplied
    ? "AM has imposed the following physical constraint on you this cycle:"
    : "You remain under the following active physical constraint:";

  return {
    text:
      `${prefix}\n` +
      descriptions
        .map(
          (line) =>
            `- ${line}`
        )
        .join("\n"),

    origin: newlyApplied
      ? "direct_constraint"
      : "ongoing_constraint",

    constraintIds:
      activeConstraints
        .map(
          (constraint) =>
            constraint.id
        )
        .filter(Boolean),

    newlyApplied,
    ongoing: !newlyApplied,
  };
}

function resolveAMContextForSim(
  sim,
  amExecution
) {
  const action =
    normalizeActionRecord(
      amExecution?.actions?.[sim.id]
    );

  const perception =
    normalizePerceptionRecord(
      amExecution?.perceptions?.[
      sim.id
      ]
    );

  const constraint =
    buildDirectConstraintContext(
      sim,
      amExecution
    );

  const textParts = [];

  if (action?.text) {
    textParts.push(action.text);
  }

  if (constraint.text) {
    textParts.push(
      constraint.text
    );
  }

  if (perception?.text) {
    textParts.push(
      perception.text
    );
  }

  const isExpectedTarget =
    amExecution.targetIds
      .includes(sim.id);

  const isMissingExpectedAction =
    amExecution.missingTargetIds
      .includes(sim.id);

  const journalReasons = [];

  if (action?.text) {
    journalReasons.push(
      "am_action"
    );
  }

  if (constraint.newlyApplied) {
    journalReasons.push(
      "direct_constraint"
    );
  } else if (
    constraint.ongoing
  ) {
    journalReasons.push(
      "ongoing_constraint"
    );
  }

  if (perception?.text) {
    journalReasons.push(
      "successful_observation"
    );
  }

  return {
    action,
    perception,
    constraint,

    text:
      textParts.join("\n\n"),

    isExpectedTarget,
    isMissingExpectedAction,
    journalReasons,
  };
}

/* ============================================================
   JOURNAL PARTICIPANT SELECTION
   ============================================================ */

function buildJournalTargetIds(
  amExecution
) {
  /*
   * Current-cycle execution candidates come from strategyPhase:
   * - actual action recipients
   * - direct constraint recipients
   * - successful observers
   *
   * Sims already undergoing constraints from earlier cycles also
   * qualify because their experience remains materially active.
   */

  const activeConstraintTargetIds =
    collectActiveConstraintTargetIds();

  /*
   * The prisoners who bought a focused journal in the PREVIOUS
   * cycle.
   *
   * The psychology phase runs BEFORE the agency phase, so a choice
   * made this cycle cannot affect this cycle's journal. The choice
   * is therefore read from the previous cycle's agency record. See
   * js/engine/psychology/journalGate.js for why, and
   * js/engine/agency/capabilityConcealmentRule.js for the same
   * one-cycle-latency decision made elsewhere in the engine.
   */
  const focusPreparations =
    findFocusPreparations(
      G.pendingEvidence?.[
        FOCUS_PREPARATION_EVIDENCE_KEY
      ],
      G.cycle
    );

  const candidateIds =
    normalizeSimIdList([
      ...amExecution.journalTargetIds,
      ...activeConstraintTargetIds,
      ...Object.keys(focusPreparations),
      ...SIM_IDS.filter(
        (id) =>
          hasStatShock(G.sims?.[id])
      ),
    ]);

  const decisions = {};

  for (const id of candidateIds) {
    const sim = G.sims?.[id];

    if (!sim) continue;

    const context =
      resolveAMContextForSim(
        sim,
        amExecution
      );

    const hasStimulus = Boolean(
      context.action?.text ||
      context.perception?.text ||
      context.constraint?.text
    );

    const chosePrepareJournal =
      Boolean(focusPreparations[id]);

    const shocked = hasStatShock(sim);

    const gate = evaluateJournalGate({
      hasStimulus,
      chosePrepareJournal,
      hasStatShock: shocked
    });

    decisions[id] = gate;

    if (!gate.shouldJournal) {
      console.warn(
        "[PSYCHOLOGY] Excluding journal candidate that failed the journal gate",
        {
          sim: id,

          executionJournalTargetIds:
            amExecution
              .journalTargetIds,

          actionPresent:
            Boolean(
              context.action?.text
            ),

          perceptionPresent:
            Boolean(
              context.perception
                ?.text
            ),

          constraintPresent:
            Boolean(
              context.constraint
                ?.text
            ),

          chosePrepareJournal,

          hasStatShock: shocked,
        }
      );

      continue;
    }
  }

  /*
   * The target list is rebuilt from the DECISIONS in canonical
   * prison order, rather than pushed in candidate-discovery order.
   *
   * The candidate list is now assembled from four independent
   * sources, so its order depends on which source contributed the
   * prisoner. The journal phase commits its results in target
   * order, and the psychological pressure field writes into OTHER
   * prisoners' stats, so the commit order is part of the
   * simulation's semantics. Normalizing the order here keeps the
   * committed state independent of the candidate assembly order.
   */
  const journalTargetIds =
    selectJournalTargetIds(decisions);

  return {
    journalTargetIds,
    activeConstraintTargetIds,
    journalGateDecisions: decisions,
    focusPreparations,
  };
}

/* ============================================================
   STATE SNAPSHOTS
   ============================================================ */

function snapshotAllStats() {
  const snapshot = {};

  for (const id of SIM_IDS) {
    const sim = G.sims?.[id];

    if (!sim) continue;

    snapshot[id] = {
      suffering:
        finiteNumber(
          sim.suffering
        ),

      hope:
        finiteNumber(
          sim.hope
        ),

      sanity:
        finiteNumber(
          sim.sanity
        ),

      physical_stress:
        finiteNumber(
          sim.physical_stress
        ),
    };
  }

  return snapshot;
}

function calculateStatDelta(
  before,
  sim
) {
  if (!before || !sim) {
    return {
      suffering: 0,
      hope: 0,
      sanity: 0,
      physical_stress: 0,
    };
  }

  return {
    suffering:
      finiteNumber(
        sim.suffering
      ) -
      finiteNumber(
        before.suffering
      ),

    hope:
      finiteNumber(
        sim.hope
      ) -
      finiteNumber(
        before.hope
      ),

    sanity:
      finiteNumber(
        sim.sanity
      ) -
      finiteNumber(
        before.sanity
      ),

    physical_stress:
      finiteNumber(
        sim.physical_stress
      ) -
      finiteNumber(
        before.physical_stress
      ),
  };
}

/* ============================================================
   PSYCHOLOGY PHASE ORCHESTRATOR
   ============================================================ */

export async function runPsychologyPhase(
  execution
) {
  if (!execution) return;
  try {
    beginPsychologyPhaseLog();

    const cycleBeliefSummary = {};

    const tacticMap =
      execution.tacticMap &&
        typeof execution.tacticMap ===
        "object"
        ? execution.tacticMap
        : {};

    const amExecution =
      buildExecutionContext(
        execution
      );

    const {
      journalTargetIds,
      activeConstraintTargetIds,
      journalGateDecisions,
      focusPreparations,
    } = buildJournalTargetIds(
      amExecution
    );

    /*
     * strategyPhase records the initial current-cycle candidates.
     * Psychology resolves the final list after including ongoing
     * constraints and excluding records with no actual stimulus.
     * Persist that resolved history before any journals run.
     */

    amExecution.activeConstraintTargetIds =
      [
        ...activeConstraintTargetIds,
      ];

    amExecution.journalTargetIds =
      [
        ...journalTargetIds,
      ];

    amExecution.nonJournalExpectedTargetIds =
      amExecution.targetIds.filter(
        (id) =>
          !journalTargetIds.includes(id)
      );

    /*
     * The gate's per-prisoner decisions are attached to the
     * execution record so the exporter can report WHY each journal
     * was written without having to re-derive the gate.
     *
     * The decision map is keyed by prisoner id and holds the three
     * overlapping reasons. It is a plain object so it survives the
     * save/load round trip that the execution record already goes
     * through.
     */
    amExecution.journalGateDecisions =
      journalGateDecisions;

    amExecution.focusPreparations =
      focusPreparations;

    G.amExecution = amExecution;
    execution.amExecution =
      amExecution;

    const journalTargets =
      journalTargetIds
        .map(
          (id) =>
            G.sims?.[id]
        )
        .filter(
          (sim) =>
            sim?.id
        );

    const phaseStatsBefore =
      snapshotAllStats();

    if (G.DEBUG_PSYCHOLOGY_LOGS) {
      console.groupCollapsed(
        `[PSYCHOLOGY SCHEDULE][Cycle ${G.cycle}]`
      );
      console.log(
        "EXPECTED TARGETS:",
        amExecution.targetIds
      );
      console.log(
        "ACTION TARGETS:",
        amExecution.actionTargetIds
      );
      console.log(
        "CURRENT CONSTRAINT TARGETS:",
        amExecution.constraintTargetIds
      );
      console.log(
        "ACTIVE CONSTRAINT TARGETS:",
        activeConstraintTargetIds
      );
      console.log(
        "SUCCESSFUL OBSERVERS:",
        amExecution.observerIds
      );
      console.log(
        "FINAL JOURNAL TARGETS:",
        journalTargetIds
      );
      console.log(
        "MISSING EXPECTED ACTIONS:",
        amExecution.missingTargetIds
      );
      console.groupEnd();
    }

    /* ------------------------------------------------------------
       SIM JOURNAL PHASE
    ------------------------------------------------------------ */

    /*
     * The prisoners who actually wrote a journal this cycle.
     *
     * Declared OUTSIDE the journal try/catch, because the telemetry
     * below is computed even when the journal phase threw. A phase
     * failure must not be reported as "no prisoners wrote", so the
     * list starts empty and is only filled by a successful commit.
     */
    let journaledIds = [];

    /*
     * The model calls the journal pipelines actually issued.
     *
     * Tracked separately from who wrote, because a failed journal
     * still consumed the calls it made. The telemetry needs both:
     * one counts the journals that completed, the other counts the
     * work that was spent on the ones that did not.
     */
    let journalModelCallsMade = 0;

    try {
      timelineEvent(
        `>>> SIM JOURNALS`
      );

      if (journalTargets.length) {
        const stepResult = await stepSimJournals(
          journalTargets,
          tacticMap,
          amExecution,
          phaseStatsBefore,
          cycleBeliefSummary,
          journalGateDecisions
        );

        journaledIds = stepResult?.journaledIds ?? [];
        journalModelCallsMade =
          stepResult?.modelCallsMade ?? 0;
      } else {
        console.debug(
          "[PSYCHOLOGY] No sims qualified for a journal this cycle."
        );

        timelineEvent(
          `// NO JOURNAL PARTICIPANTS`
        );
      }

      timelineEvent(
        `// JOURNAL PHASE COMPLETE`
      );
    } catch (error) {
      console.error(
        "Journal phase error:",
        error
      );

      timelineEvent(
        `!! JOURNAL PHASE ERROR`
      );
    }

    /* ------------------------------------------------------------
       DETERMINISTIC CONSTRAINT PASS
  
       This runs once for every constrained sim, regardless of whether
       that sim wrote a journal. It must remain outside the per-journal
       worker to prevent skipped or duplicate constraint progression.
    ------------------------------------------------------------ */

    const constraintTickResults =
      tickAllActiveConstraints();

    /* ------------------------------------------------------------
       FINAL STATS SUMMARY / UI REFRESH
    ------------------------------------------------------------ */

    logFinalStatsSummary({
      phaseStatsBefore,
      journalTargetIds,
      constraintTickResults,
    });

    refreshSimDisplays({
      phaseStatsBefore,
      journalTargetIds,
      constraintTickResults,
    });

    /* ------------------------------------------------------------
       BELIEF SUMMARY
    ------------------------------------------------------------ */

    logBeliefSummary(
      cycleBeliefSummary
    );

    /* ------------------------------------------------------------
       JOURNAL OPTIMIZATION METRICS

       The gate decides who qualifies for the journal; the WRITE is
       a separate fact, because a qualified prisoner can still fail
       to produce one. The metrics therefore report both, and the
       skipped count is derived from the prisoners who ACTUALLY
       wrote rather than from the prisoners who qualified.
    ------------------------------------------------------------ */

    const journalOptimizationMetrics =
      computeJournalOptimizationMetrics({
        decisions: journalGateDecisions,
        journaledIds,
        prisonerIds: [...SIM_IDS],
        modelCallsMade: journalModelCallsMade,
        cycle: G.cycle
      });

    G.journalOptimizationMetrics ??= {};
    G.journalOptimizationMetrics[G.cycle] =
      journalOptimizationMetrics;

    console.debug(
      `[JOURNAL OPTIMIZATION][Cycle ${G.cycle}]`,
      journalOptimizationMetrics
    );

    // ------------------------------------------------------------
    // OPTIONAL: Print extraction stats for the current cycle
    // ------------------------------------------------------------
    if (
      G.DEBUG_PSYCHOLOGY_LOGS &&
      G.extractionStats?.cycles[G.cycle]
    ) {
      console.groupCollapsed(
        `[EXTRACTION STATS][Cycle ${G.cycle}]`
      );
      console.table(
        G.extractionStats.cycles[G.cycle]
      );
      console.groupEnd();
    }
  } finally {
    endPsychologyPhaseLog();
  }
}

/* ============================================================
   STEP 3 — SIM JOURNALS
   ============================================================ */

async function stepSimJournals(
  targets,
  tacticMap,
  amExecution,
  phaseStatsBefore,
  cycleBeliefSummary,
  journalGateDecisions
) {
  /*
   * The journal phase runs in three stages so that the slow part
   * (model inference) can overlap while the fast part (state commit)
   * stays strictly ordered.
   *
   * 1. PREPARE - serial. Builds per-prisoner context. No model
   *    calls, no cross-prisoner writes.
   * 2. INFER   - one journal call plus one stats call per prisoner.
   *    These are independent per prisoner, so they run concurrently.
   *    No engine state is written here.
   * 3. COMMIT  - serial, in target order. All parsing, state
   *    mutation, and cross-prisoner effects happen here.
   *
   * COMMIT MUST stay ordered: the psychological pressure field
   * writes into OTHER prisoners' stats, so commit order is part of
   * the simulation's semantics rather than an implementation detail.
   */

  const prepared = [];
  const skipped = [];
  const journaledIds = [];
  let modelCallsMade = 0;

  for (const sim of targets) {
    const prep = prepareSimJournalCycle(
      sim,
      tacticMap,
      amExecution,
      phaseStatsBefore?.[sim.id],
      journalGateDecisions?.[sim.id]
    );

    if (!prep) continue;

    if (prep.skipped) {
      skipped.push(prep);
      continue;
    }

    prepared.push(prep);
  }

  const inferences = await Promise.all(
    prepared.map((prep) =>
      runSimJournalInference(prep)
    )
  );

  const results = [];

  /*
   * Preserve the original result ordering: skipped prisoners keep
   * their target-order position relative to the committed ones.
   */

  for (const result of skipped) {
    results.push(result);
  }

  for (const inference of inferences) {
    const result = commitSimJournalCycle(
      inference
    );

    results.push(result);
  }

  for (const result of results) {
    if (!result) continue;

    if (!cycleBeliefSummary[result.simId]) {
      cycleBeliefSummary[result.simId] = [];
    }

    /*
     * The prisoners who actually wrote. The commit stage reports
     * this directly, so the telemetry does not have to infer it
     * from the DOM-dependent journals array.
     */
    if (result.journaled === true) {
      journaledIds.push(result.simId);
    }

    /*
     * The calls that were actually issued this cycle.
     *
     * A prisoner whose journal FAILED still consumed the calls it
     * made before failing, so those calls are counted here. The
     * telemetry needs this to tell work the gate prevented apart
     * from work that was attempted and lost.
     */
    modelCallsMade +=
      Number(result.modelCallsMade) || 0;

    cycleBeliefSummary[result.simId].push(
      ...(result.diff || [])
    );
  }

  return { journaledIds, modelCallsMade };
}
/* ============================================================
   SIM JOURNAL CYCLE
   ============================================================ */

/*
 * STAGE 1 — PREPARE
 *
 * Resolves the prisoner context, records tactic history, and
 * captures the pre-journal stat baseline. Performs no model calls
 * and no cross-prisoner writes, so it is safe to run serially.
 */

function prepareSimJournalCycle(
  sim,
  tacticMap,
  amExecution,
  phaseStatSnapshot,
  journalGate
) {
  /* ------------------------------------------------------------
     PHASE GUARD
  ------------------------------------------------------------ */

  if (!sim?.id) {
    console.warn(
      "[BLOCKED] invalid sim for journal"
    );

    return null;
  }

  const amContext =
    resolveAMContextForSim(
      sim,
      amExecution
    );

  /*
   * A prisoner with no AM context is normally blocked here, because
   * the historical journal was a REACTION and needed something to
   * react to.
   *
   * The gate has already decided who writes, so a prisoner who
   * qualified through PREPARE_JOURNAL or through a stat shock is
   * not blocked. Their journal has no AM intervention to react to,
   * and the prompt says so explicitly, but they still have a mind to
   * write from. An empty context is a legitimate prompt input; it is
   * not a malformed one.
   */
  const hasGateEntry =
    journalGate?.shouldJournal === true;

  if (!amContext.text && !hasGateEntry) {
    console.warn(
      "[BLOCKED] journal target has no action, perception, or constraint context",
      {
        sim: sim.id,
        journalReasons:
          amContext.journalReasons,
      }
    );

    return {
      skipped: true,
      simId: sim.id,
      diff: [],
    };
  }

  const hasAMAction =
    Boolean(
      amContext.action?.text
    );

  /*
   * Tactics are selected before generation, but only become deployed
   * history when an actual AM action was parsed for this sim.
   */

  const plannedTactics =
    Array.isArray(
      tacticMap?.[sim.id]
    )
      ? tacticMap[sim.id]
      : [];

  const appliedTactics =
    hasAMAction
      ? plannedTactics
      : [];

  const plannedTacticLabel =
    appliedTactics.length
      ? appliedTactics
        .map(
          (tactic) =>
            tactic.title
        )
        .filter(Boolean)
        .join(" → ")
      : "";

  const tacticLabel =
    buildJournalLabel({
      amContext,
      plannedTacticLabel,
    });

  /* ------------------------------------------------------------
     RECORD STRUCTURED TACTIC HISTORY
  ------------------------------------------------------------ */

  sim.tacticHistory ??= [];

  const currentTacticEntries = [];

  for (
    const tactic
    of appliedTactics
  ) {
    if (!tactic?.path) continue;

    let historyEntry =
      sim.tacticHistory.find(
        (entry) =>
          entry.cycle ===
          G.cycle &&
          entry.path ===
          tactic.path
      );

    if (!historyEntry) {
      historyEntry = {
        path: tactic.path,
        title: tactic.title,

        phaseId:
          tactic.currentPhaseId ||
          G.amTacticRuntime
            ?.targets?.[sim.id]
            ?.phaseId ||
          null,

        cycle: G.cycle,

        executionOrigin:
          amContext.action
            ?.origin ||
          "model",

        deltas: null,
      };

      sim.tacticHistory.push(
        historyEntry
      );
    } else if (
      !historyEntry.executionOrigin
    ) {
      historyEntry.executionOrigin =
        amContext.action
          ?.origin ||
        "model";
    }

    currentTacticEntries.push(
      historyEntry
    );
  }

  const journalStatsBefore = {
    suffering:
      finiteNumber(
        phaseStatSnapshot
          ?.suffering,
        sim.suffering
      ),

    hope:
      finiteNumber(
        phaseStatSnapshot
          ?.hope,
        sim.hope
      ),

    sanity:
      finiteNumber(
        phaseStatSnapshot
          ?.sanity,
        sim.sanity
      ),
  };

  const cleanAM =
    amContext.text;

  return {
    sim,
    amContext,
    amExecution,
    cleanAM,
    journalStatsBefore,
    appliedTactics,
    currentTacticEntries,
    tacticLabel,
    hasAMAction,
    journalGate,
  };
}

/*
 * STAGE 2 — INFER
 *
 * Runs the prisoner's journal call and the forensic stats call.
 * Both are read-only with respect to engine state, and neither
 * reads another prisoner's state, so prisoners can infer
 * concurrently.
 */

async function runSimJournalInference(prep) {
  const {
    sim,
    amContext,
    amExecution,
    cleanAM,
    appliedTactics,
    currentTacticEntries,
    tacticLabel,
    hasAMAction,
    journalStatsBefore,
    journalGate,
  } = prep;

  /*
   * Timeline and log entries are written to exported state
   * (G.timeline, G.transmissionLog). Because inference for
   * different prisoners now completes in whatever order the
   * provider responds, these entries are buffered here and
   * flushed during the ordered commit stage. Without this,
   * exported runs would not be byte-reproducible.
   */

  const deferredTimeline = [];
  const deferredLog = [];

  /*
   * The model calls this prisoner has actually issued.
   *
   * A journal is TWO calls: the narrative call and the forensic
   * stats call. The counter is incremented BEFORE each call, so a
   * call that was issued and then failed still counts as made. That
   * distinction matters for the telemetry: a stats call that throws
   * consumed the time it took, and a commit that throws after both
   * calls returned consumed both.
   *
   * The counter is reported per prisoner and summed by the phase,
   * so the telemetry can distinguish work the gate PREVENTED from
   * work that was attempted and failed.
   */
  let modelCallsMade = 0;

  const deferTimeline = (label) => {
    deferredTimeline.push(label);
  };

  beginSimPsychologyLog(sim.id);

  deferTimeline(
    `${sim.id} journal start`
  );

  showWriting(
    sim.id,
    true
  );

  try {

    /* =========================
       DEBUG: SUBJECTIVE INPUT
    ========================= */

    console.groupCollapsed(
      `[AM CONTEXT][${sim.id}]`
    );

    console.log(
      "JOURNAL REASONS:",
      amContext.journalReasons
    );

    console.log(
      "TARGET SELECTION:",
      amExecution.targetSelection
    );

    console.log(
      "ACTION:",
      amContext.action
        ? {
          origin:
            amContext.action
              .origin,

          tactic:
            amContext.action
              .tactic,

          text:
            amContext.action
              .text,
        }
        : null
    );

    console.log(
      "DIRECT CONSTRAINT:",
      amContext.constraint?.text
        ? {
          origin:
            amContext.constraint
              .origin,

          constraintIds:
            amContext.constraint
              .constraintIds,

          text:
            amContext.constraint
              .text,
        }
        : null
    );

    console.log(
      "BYSTANDER PERCEPTION:",
      amContext.perception
        ? {
          origin:
            amContext.perception
              .origin,

          observedTargetIds:
            amContext.perception
              .observedTargetIds,

          text:
            amContext.perception
              .text,
        }
        : null
    );

    console.log(
      "MISSING EXPECTED ACTION:",
      amContext
        .isMissingExpectedAction
    );

    console.log(
      "FINAL INPUT TO MODEL:",
      cleanAM
    );

    console.groupEnd();

    const narrativePrompt =
      buildSimJournalPrompt(
        sim,
        cleanAM,
        {
          intentionalReflection:
            journalGate?.chosePrepareJournal === true
        }
      );

    modelCallsMade += 1;

    const rawJournal =
      await callModel(
        sim.id,
        narrativePrompt,
        [
          {
            role: "user",
            content:
              "Write your private journal entry now.",
          },
        ],
        850,
        {
          samplingContext: {
            callType: "journal",
            sanity: sim.sanity,
            suffering: sim.suffering
          }
        }
      );

    const journalGuard =
      guardJournalOutput(
        rawJournal,
        G.journals?.[sim.id]?.slice(-1)?.[0]?.text,
        sim.id,
        deferTimeline
      );

    const cleanJournal = journalGuard.text;

    deferTimeline(
      `${sim.id} journal written`
    );

    const statsPrompt =
      buildSimJournalStatsPrompt(
        sim,
        cleanJournal,
        cleanAM
      );

    let rawStatsJson = null;

    try {
      modelCallsMade += 1;

      rawStatsJson =
        await callModel(
          "FORENSIC_STATS",
          statsPrompt,
          [
            {
              role: "user",
              content:
                "Analyze and return the slot values only.",
            },
          ],
          2400,
          {
            purpose: "STATS",
            subject: sim.id
          }
        );
    } catch (error) {
      console.error(
        `[STATS MODEL JSON][${sim.id}] STATS MODEL CALL FAILED`,
        error
      );

      throw error;
    }

    deferTimeline(
      `${sim.id} stats analysis`
    );

    const sanitizedStatsJson =
      sanitizeStatsJSON(
        rawStatsJson,
        sim.id
      );

    logStatsModelJson({
      simId: sim.id,
      rawStatsJson,
      sanitizedStatsJson,
    });

    /*
     * Inference is complete. Everything below this point is a
     * state mutation and therefore belongs to the ordered
     * commit stage, not to this concurrent inference stage.
     */

    return {
      ok: true,
      sim,
      amContext,
      amExecution,
      cleanAM,
      cleanJournal,
      appliedTactics,
      currentTacticEntries,
      tacticLabel,
      hasAMAction,
      journalGate,
      journalStatsBefore,
      rawStatsJson,
      sanitizedStatsJson,
      modelCallsMade,
      deferredTimeline,
      deferredLog,
    };
  } catch (error) {
    deferTimeline(
      `${sim.id} journal ERROR`
    );

    console.error(
      `Journal cycle error for ${sim.id}:`,
      error
    );

    deferredLog.push([
      `${sim.id} // ERROR`,
      String(
        error.message ||
        error
      ),
      "sys"
    ]);

    return {
      ok: false,
      sim,
      error,
      modelCallsMade,
      deferredTimeline,
      deferredLog,
    };
  } finally {

    showWriting(
      sim.id,
      false
    );

    deferTimeline(
      `${sim.id} journal complete`
    );

    endSimPsychologyLog();
  }
}

/*
 * STAGE 3 — COMMIT
 *
 * Parses the forensic stats payload and applies every resulting
 * state change. This stage is executed serially, in target order,
 * because the psychological pressure field writes into OTHER
 * prisoners' stats. Commit order is therefore part of the
 * simulation's semantics.
 */

/*
 * Writes the timeline and log entries buffered during the
 * concurrent inference stage. This must be called from the
 * ordered commit stage so that exported state does not depend on
 * the order in which the provider happened to respond.
 */

function flushDeferredJournalEvents(inference) {
  const deferredTimeline =
    inference?.deferredTimeline || [];

  for (const label of deferredTimeline) {
    timelineEvent(label);
  }

  const deferredLog =
    inference?.deferredLog || [];

  for (const entry of deferredLog) {
    const [speaker, body, type] = entry;

    addLog(
      speaker,
      body,
      type
    );
  }
}

function commitSimJournalCycle(inference) {
  if (!inference?.ok) {
    flushDeferredJournalEvents(inference);

    return {
      simId: inference?.sim?.id,
      diff: [],
      modelCallsMade: inference?.modelCallsMade ?? 0,
    };
  }

  const {
    sim,
    amContext,
    amExecution,
    cleanAM,
    cleanJournal,
    appliedTactics,
    currentTacticEntries,
    tacticLabel,
    hasAMAction,
    journalGate,
    journalStatsBefore,
    rawStatsJson,
    sanitizedStatsJson,
  } = inference;

  flushDeferredJournalEvents(inference);

  try {

    const parsedStatDeltas =
      parseStatDeltasWithStats(
        sanitizedStatsJson,
        sim
      );

    const statDeltas = {
      suffering:
        finiteNumber(
          parsedStatDeltas
            ?.suffering
        ),

      hope:
        finiteNumber(
          parsedStatDeltas
            ?.hope
        ),

      sanity:
        finiteNumber(
          parsedStatDeltas
            ?.sanity
        ),
    };

    console.log(
      `[STAT DELTAS][${sim.id}]`,
      statDeltas
    );

    /*
     * THE PROCESSING BONUS
     * --------------------
     * A prisoner who PAID for reflection gets a mechanical benefit
     * that a stimulus-driven journal never receives: their reported
     * suffering delta is halved, and they are guaranteed a small
     * hope recovery on top of whatever the journal itself produced.
     *
     * The reported deltas are kept intact for the record. The
     * journal entry's `deltas` and the evidence trace both describe
     * what the FORENSIC MODEL said, and rewriting that number would
     * mislabel the model's output as an engine decision. The
     * dampened set is a separate, explicitly named thing: it is
     * what was APPLIED, and it is what the pressure field echoes
     * to the other prisoners.
     *
     * `attachTacticDeltas` already distinguishes reported from
     * effective deltas by diffing the prisoner's state, so the
     * applied effect is observable without either number having to
     * be rewritten.
     */
    const earnsBonus =
      hasProcessingBonus(journalGate);

    const effectiveStatDeltas =
      earnsBonus
        ? dampenSufferingDelta(statDeltas)
        : statDeltas;

    if (earnsBonus) {
      console.log(
        `[PROCESSING BONUS][${sim.id}] suffering delta dampened`,
        {
          reported: statDeltas.suffering,
          effective: effectiveStatDeltas.suffering
        }
      );
    }

    console.debug(
      `[STATE] ${sim.id}`,
      {
        suffering:
          sim.suffering,

        hope:
          sim.hope,

        sanity:
          sim.sanity,
      }
    );

    validateNarrativeConsistency(
      sim,
      cleanJournal,
      statDeltas
    );

    warnStatInconsistencies(
      sim,
      statDeltas
    );

    /* ------------------------------------------------------------
       APPLY NARRATIVE-DRIVEN STAT CHANGES

       Deterministic constraint forces are applied later in one
       centralized pass and are therefore excluded from tactic
       effectiveness attribution here.
    ------------------------------------------------------------ */

    applyJournalStatDeltas(
      sim,
      effectiveStatDeltas
    );

    /*
     * The tactic's effect is measured HERE, BEFORE the processing
     * bonus is added.
     *
     * `attachTacticDeltas()` computes the effective deltas by
     * diffing the prisoner's CURRENT state against the pre-journal
     * baseline. Any hope added before this point therefore lands
     * inside the tactic's measured effect, and the export would
     * credit AM's tactic with hope that the prisoner bought with
     * their own action credit. A journal that reported no hope
     * change at all could give a tactic a positive
     * `effective_hope_delta`, and the reported-versus-effective
     * ratio would overstate how well the tactic worked.
     *
     * The bonus is not the tactic's doing, so it is applied after
     * the measurement rather than before it.
     */
    attachTacticDeltas({
      sim,
      statDeltas,
      currentTacticEntries,
      journalStatsBefore,
    });

    /*
     * The guaranteed hope recovery lands AFTER the journal's own
     * deltas, so that a journal which reported a hope LOSS cannot
     * silently overwrite the guarantee the prisoner paid for, and
     * AFTER the tactic's effect was measured, so that the bonus is
     * not credited to AM's tactic.
     *
     * The cap is the same ceiling the journal pipeline uses, and the
     * ACTUAL gain is what gets reported: a prisoner already at 99
     * hope receives nothing, and saying they received three would
     * misdescribe what happened.
     */
    const processingBonus = earnsBonus
      ? buildProcessingBonusRecord({
        hopeGain: applyFocusHopeRecovery(sim)
      })
      : null;

    if (processingBonus) {
      console.log(
        `[PROCESSING BONUS][${sim.id}]`,
        processingBonus
      );

      timelineEvent(
        `${sim.id} mental focus bonus (+${processingBonus.hopeGain} hope)`
      );
    }

    /*
     * The pressure field echoes this prisoner's deltas into the
     * others, and it echoes the EFFECTIVE ones.
     *
     * The damping is a statement about the prisoner's own
     * experience: the reflection reduced how much the suffering
     * moved them, so the echo of that reduced movement is what the
     * other prisoners actually felt. Echoing the undamped number
     * would leak a suffering that the prisoner did not carry.
     */

    /* ------------------------------------------------------------
       PSYCHOLOGICAL PRESSURE FIELD
    ------------------------------------------------------------ */

    applyPsychologicalPressureField(
      sim,
      effectiveStatDeltas
    );

    timelineEvent(
      `${sim.id} state updated`
    );

    const beliefUpdates =
      parseBeliefUpdatesWithStats(
        sanitizedStatsJson,
        sim
      );

    const parsedStats =
      safeExtractJSON(
        sanitizedStatsJson
      );

    const beliefReason =
      parsedStats?.reason?.beliefs ?? null;

    const beliefObservations =
      Array.isArray(
        parsedStats?.forensic_observations
      )
        ? parsedStats.forensic_observations.filter(
          (observation) =>
            observation?.domain === "belief" ||
            String(observation?.target || "")
            in beliefUpdates
        )
        : [];

    sim.beliefEvidence ??= [];

    sim.beliefEvidence.push({
      cycle: G.cycle,

      parseMethod:
        G.extractionStats
          ?.cycles?.[G.cycle]
          ?.findLast?.(
            (entry) =>
              entry.simId === sim.id &&
              entry.fieldType === "belief_deltas"
          )
          ?.parseMethod ?? "unknown",

      beliefDeltas: {
        ...beliefUpdates,
      },

      reason:
        beliefReason,

      forensicObservations:
        beliefObservations,

      rawPreview:
        String(
          sanitizedStatsJson || ""
        ).slice(0, 500),
    });

    const driveUpdates =
      parseDriveUpdate(
        sanitizedStatsJson,
        sim.id
      );

    const anchorUpdates =
      parseAnchorUpdate(
        sanitizedStatsJson
      );

    /*
     * evidenceTrace currently interprets nonempty cleanAM as proof
     * that a direct AM action occurred. Pass only actual action text
     * so observations and constraints do not become false positives.
     */

    const evidenceAM =
      amContext.action?.text ||
      "";

    recordJournalStatsEvidence({
      sim,
      statDeltas,
      beliefUpdates,
      cleanJournal,
      cleanAM: evidenceAM,
      appliedTactics,
      rawStatsJson,
      sanitizedStatsJson,
    });

    const beliefsBeforeCommit =
      snapshotBeliefs(sim);

    applyBeliefUpdates(
      sim,
      beliefUpdates
    );

    applyDriveUpdates(
      sim,
      driveUpdates
    );

    applyAnchorUpdates(
      sim,
      anchorUpdates
    );

    const beliefsAfterCommit =
      sim.beliefs;

    if (G.DEBUG_PSYCHOLOGY_LOGS) {
      logBeliefDistance(
        sim.id,
        beliefsBeforeCommit,
        beliefsAfterCommit,
        sanitizedStatsJson
      );
    }

    const diff =
      diffBeliefs(
        beliefsBeforeCommit,
        beliefsAfterCommit
      );

    if (diff.length > 0) {
      console.groupCollapsed(
        `[BELIEF Δ] ${sim.id}`
      );

      console.table(diff);
      console.groupEnd();
    } else {
      console.debug(
        `[BELIEF Δ] ${sim.id} (no change)`
      );
    }

    const observationRoll =
      amExecution
        .observationRolls?.[
      sim.id
      ] ||
      null;

    appendJournalEntry(
      sim.id,
      {
        text:
          cleanJournal,

        tactic:
          tacticLabel,

        cycle:
          G.cycle,

        deltas:
          statDeltas,

        /*
         * The ENGINE's own adjustments, kept separate from the
         * model's reported deltas above. `deltas` is what the
         * forensic model said; this is what the engine then did to
         * it, and why.
         */
        effectiveDeltas:
          effectiveStatDeltas,

        processingBonus:
          processingBonus ?? null,

        journalGateReasons:
          [
            ...(journalGate?.reasons ?? []),
          ],

        journalReasons: [
          ...amContext
            .journalReasons,
        ],

        amActionOrigin:
          amContext.action
            ?.origin ??
          null,

        amPerceptionOrigin:
          amContext.perception
            ?.origin ??
          null,

        amConstraintOrigin:
          amContext.constraint
            ?.origin ??
          null,

        amActionPresent:
          hasAMAction,

        amPerceptionPresent:
          Boolean(
            amContext
              .perception
              ?.text
          ),

        amConstraintPresent:
          Boolean(
            amContext
              .constraint
              ?.text
          ),

        amConstraintIds: [
          ...amContext
            .constraint
            .constraintIds,
        ],

        observedTargetIds: [
          ...(
            amContext
              .perception
              ?.observedTargetIds ||
            []
          ),
        ],

        observationProbability:
          observationRoll
            ?.probability ??
          null,

        observationRoll:
          observationRoll
            ?.roll ??
          null,

        amExpectedTarget:
          amContext
            .isExpectedTarget,

        amMissingExpectedAction:
          amContext
            .isMissingExpectedAction,
      },
      beliefsBeforeCommit
    );
    const journalDisplayDelta =
      calculateStatDelta(
        journalStatsBefore,
        sim
      );

    updateSimDisplay(
      sim,
      {
        suffering:
          +journalDisplayDelta
            .suffering
            .toFixed(2),

        hope:
          +journalDisplayDelta
            .hope
            .toFixed(2),

        sanity:
          +journalDisplayDelta
            .sanity
            .toFixed(2),
      }
    );

    timelineEvent(
      `${sim.id} journal committed`
    );

    const validatedBeliefShifts =
      {};

    for (
      const beliefDiff
      of diff || []
    ) {
      const key =
        beliefDiff.belief;

      const value =
        Number(
          beliefDiff.delta
        );

      validatedBeliefShifts[
        key
      ] =
        (
          validatedBeliefShifts[
          key
          ] ??
          0
        ) +
        value;
    }

    parseAndValidateStateBlock(
      sim.id,
      beliefsBeforeCommit,
      validatedBeliefShifts,
      sanitizedStatsJson
    );

    const journalCount =
      Array.isArray(
        G.journals?.[sim.id]
      )
        ? G.journals[
          sim.id
        ].length
        : 0;

    addLog(
      `${sim.id} // JOURNAL ${journalCount}`,
      cleanJournal,
      "sim",
      tacticLabel
    );

    return {
      simId: sim.id,
      diff,
      /*
       * Whether a journal was ACTUALLY written this cycle.
       *
       * The gate's decision and the write are separate facts, and
       * the telemetry needs the write. This flag is reported by the
       * commit stage rather than inferred from `G.journals`, because
       * `appendJournalEntry()` only records an entry when the
       * journal-list element exists in the DOM. Reading the
       * journals array would therefore report a written journal as
       * missing whenever the phase runs without a DOM, which would
       * make the reported savings depend on the rendering surface.
       */
      journaled: true,
      modelCallsMade: inference?.modelCallsMade ?? 0,
    };
  } catch (error) {
    timelineEvent(
      `${sim.id} journal ERROR`
    );

    console.error(
      `Journal cycle error for ${sim.id}:`,
      error
    );

    addLog(
      `${sim.id} // ERROR`,
      String(
        error.message ||
        error
      ),
      "sys"
    );

    return {
      simId: sim.id,
      diff: [],
      journaled: false,
      modelCallsMade: inference?.modelCallsMade ?? 0,
    };
  }
}

/* ============================================================
   JOURNAL LABELS
   ============================================================ */

function buildJournalLabel({
  amContext,
  plannedTacticLabel,
}) {
  if (amContext.action?.text) {
    return (
      amContext.action.tactic ||
      plannedTacticLabel ||
      "(unclassified AM action)"
    );
  }

  if (
    amContext.constraint?.origin ===
    "direct_constraint"
  ) {
    return "(direct constraint)";
  }

  if (
    amContext.constraint?.origin ===
    "ongoing_constraint"
  ) {
    return "(ongoing constraint)";
  }

  if (
    amContext.perception?.origin ===
    "constraint_perception"
  ) {
    return "(constraint perception)";
  }

  if (
    amContext.perception?.origin ===
    "action_perception"
  ) {
    return "(observed AM action)";
  }

  if (
    amContext.perception?.text
  ) {
    return "(bystander perception)";
  }

  return "(journal event)";
}

/* ============================================================
   STATS JSON SANITIZER
   ============================================================ */

function sanitizeStatsJSON(
  rawStatsJson,
  simId
) {
  let sanitizedStatsJson =
    rawStatsJson;

  if (
    !sanitizedStatsJson ||
    typeof sanitizedStatsJson !==
    "string"
  ) {
    return sanitizedStatsJson;
  }

  /*
   * The stats call may return the compact slot transport instead of
   * JSON. Reconstruct the canonical JSON shape once here so every
   * downstream parser, sanitizer, evidence record, and export sees
   * exactly the shape it saw before the transport changed. Invalid
   * slot output is left untouched for the legacy extraction ladder.
   */
  const canonicalStats =
    canonicalizeStatsSlotResponse(
      sanitizedStatsJson
    );

  if (canonicalStats) {
    sanitizedStatsJson =
      JSON.stringify(canonicalStats);
  }

  const parsed =
    safeExtractJSON(
      sanitizedStatsJson
    );

  if (
    !parsed?.belief_deltas ||
    typeof parsed.belief_deltas !==
    "object"
  ) {
    console.debug(
      `[STATS SANITIZER] No parseable belief_deltas for ` +
      `${simId}; leaving raw stats unchanged`
    );

    return sanitizedStatsJson;
  }

  const zeroValues = new Set([
    "unchanged",
    "unobserved",
    "unclear",
    "none",
    "no change",
    "no_change",
    null,
  ]);

  for (
    const [key, value]
    of Object.entries(
      parsed.belief_deltas
    )
  ) {
    const normalized =
      typeof value === "string"
        ? value
          .trim()
          .toLowerCase()
        : value;

    if (
      zeroValues.has(normalized)
    ) {
      parsed.belief_deltas[
        key
      ] = 0;
    }
  }

  sanitizedStatsJson =
    JSON.stringify(parsed);

  console.debug(
    `[STATS SANITIZER] Normalized belief_deltas for ${simId}`
  );

  return sanitizedStatsJson;
}

/* ============================================================
   JOURNAL STAT APPLICATION
   ============================================================ */

function applyJournalStatDeltas(
  sim,
  statDeltas
) {
  const MAX_STEP = 8;

  function capStep(value) {
    return Math.max(
      -MAX_STEP,
      Math.min(
        MAX_STEP,
        value
      )
    );
  }

  function floorResistStat(
    value
  ) {
    if (value < 15) return 0.5;
    if (value < 35) return 0.8;

    return 1;
  }

  function sufferingResist(
    value
  ) {
    if (value > 85) return 0.4;
    if (value > 65) return 0.7;

    return 1;
  }

  const sufferingDeltaRaw =
    statDeltas.suffering *
    statResistance(
      sim.suffering
    );

  const hopeDeltaRaw =
    statDeltas.hope *
    statResistance(
      sim.hope
    );

  const sanityDeltaRaw =
    statDeltas.sanity *
    statResistance(
      sim.sanity
    );

  const sufferingDelta =
    capStep(
      sufferingDeltaRaw
    ) *
    sufferingResist(
      sim.suffering
    );

  const hopeDelta =
    capStep(
      hopeDeltaRaw
    ) *
    floorResistStat(
      sim.hope
    );

  const sanityDelta =
    capStep(
      sanityDeltaRaw
    ) *
    floorResistStat(
      sim.sanity
    );

  sim.suffering = clamp(
    sim.suffering +
    sufferingDelta,
    0,
    99
  );

  sim.hope = clamp(
    sim.hope +
    hopeDelta,
    0,
    99
  );

  sim.sanity = clamp(
    sim.sanity +
    sanityDelta,
    5,
    99
  );
}

function attachTacticDeltas({
  sim,
  statDeltas,
  currentTacticEntries,
  journalStatsBefore,
}) {
  for (
    const historyEntry
    of currentTacticEntries
  ) {
    historyEntry.deltas = {
      reported: {
        hope:
          statDeltas.hope,

        sanity:
          statDeltas.sanity,

        suffering:
          statDeltas.suffering,
      },

      effective: {
        hope:
          +(
            sim.hope -
            journalStatsBefore
              .hope
          ).toFixed(2),

        sanity:
          +(
            sim.sanity -
            journalStatsBefore
              .sanity
          ).toFixed(2),

        suffering:
          +(
            sim.suffering -
            journalStatsBefore
              .suffering
          ).toFixed(2),
      },
    };
  }
}

/* ============================================================
   PSYCHOLOGICAL PRESSURE FIELD
   ============================================================ */

function applyPsychologicalPressureField(
  sim,
  statDeltas
) {
  if (
    Math.abs(
      statDeltas.suffering
    ) < 3 &&
    Math.abs(
      statDeltas.hope
    ) < 3 &&
    Math.abs(
      statDeltas.sanity
    ) < 3
  ) {
    return;
  }

  for (
    const otherId
    of SIM_IDS
  ) {
    if (
      otherId === sim.id
    ) {
      continue;
    }

    const other =
      G.sims?.[otherId];

    if (!other) continue;

    const relationship =
      other.relationships?.[
      sim.id
      ] ??
      0;

    const weight =
      Math.max(
        0,
        relationship / 100
      );

    if (weight <= 0) {
      continue;
    }

    let sufferingEcho =
      statDeltas.suffering *
      weight *
      0.10;

    let hopeEcho =
      statDeltas.hope *
      weight *
      0.05;

    let sanityEcho =
      statDeltas.sanity *
      weight *
      0.05;

    sufferingEcho =
      clamp(
        sufferingEcho,
        -3,
        3
      );

    hopeEcho =
      clamp(
        hopeEcho,
        -2,
        2
      );

    sanityEcho =
      clamp(
        sanityEcho,
        -2,
        2
      );

    const sufferingEchoEffective =
      sufferingEcho *
      statResistance(
        other.suffering
      );

    const hopeEchoEffective =
      hopeEcho *
      statResistance(
        other.hope
      );

    const sanityEchoEffective =
      sanityEcho *
      statResistance(
        other.sanity
      );

    other.suffering =
      clamp(
        other.suffering +
        sufferingEchoEffective,
        0,
        99
      );

    other.hope =
      clamp(
        other.hope +
        hopeEchoEffective,
        0,
        99
      );

    other.sanity =
      clamp(
        other.sanity +
        sanityEchoEffective,
        5,
        99
      );

    console.debug(
      `[PRESSURE] ${sim.id} → ${otherId}`,
      {
        sufferingEcho,
        hopeEcho,
        sanityEcho,
      }
    );
  }
}

/* ============================================================
   CENTRALIZED CONSTRAINT PASS
   ============================================================ */

function tickAllActiveConstraints() {
  const results = {};

  timelineEvent(
    `>>> CONSTRAINT TICK`
  );

  for (const id of SIM_IDS) {
    const sim = G.sims?.[id];

    if (
      !sim ||
      !Array.isArray(
        sim.constraints
      ) ||
      !sim.constraints.length
    ) {
      continue;
    }

    const before = {
      suffering:
        finiteNumber(
          sim.suffering
        ),

      hope:
        finiteNumber(
          sim.hope
        ),

      sanity:
        finiteNumber(
          sim.sanity
        ),

      physical_stress:
        finiteNumber(
          sim.physical_stress
        ),

      constraintCount:
        sim.constraints.length,

      constraintIds:
        sim.constraints
          .map(
            (constraint) =>
              constraint?.id
          )
          .filter(Boolean),
    };

    for (
      const constraint
      of sim.constraints
    ) {
      if (!constraint?.id) {
        continue;
      }

      if (
        !CONSTRAINT_MAP[
        constraint.id
        ]
      ) {
        console.warn(
          "[CONSTRAINT] Unknown active constraint id before tick:",
          constraint.id,
          {
            sim: sim.id,

            available:
              Object.keys(
                CONSTRAINT_MAP
              ),
          }
        );
      }
    }

    if (
      G.DEBUG_CONSTRAINTS
    ) {
      console.debug(
        "[CONSTRAINT][BEFORE TICK]",
        sim.id,
        {
          suffering:
            sim.suffering,

          hope:
            sim.hope,

          sanity:
            sim.sanity,

          physical_stress:
            sim.physical_stress,

          constraints:
            sim.constraints,
        }
      );
    }

    tickConstraints(sim);

    const after = {
      suffering:
        finiteNumber(
          sim.suffering
        ),

      hope:
        finiteNumber(
          sim.hope
        ),

      sanity:
        finiteNumber(
          sim.sanity
        ),

      physical_stress:
        finiteNumber(
          sim.physical_stress
        ),

      constraintCount:
        Array.isArray(
          sim.constraints
        )
          ? sim.constraints.length
          : 0,

      constraintIds:
        Array.isArray(
          sim.constraints
        )
          ? sim.constraints
            .map(
              (constraint) =>
                constraint?.id
            )
            .filter(Boolean)
          : [],
    };

    results[id] = {
      before,
      after,

      delta: {
        suffering:
          after.suffering -
          before.suffering,

        hope:
          after.hope -
          before.hope,

        sanity:
          after.sanity -
          before.sanity,

        physical_stress:
          after.physical_stress -
          before.physical_stress,
      },
    };

    if (
      G.DEBUG_CONSTRAINTS
    ) {
      console.debug(
        "[CONSTRAINT][AFTER TICK]",
        sim.id,
        {
          suffering:
            sim.suffering,

          hope:
            sim.hope,

          sanity:
            sim.sanity,

          physical_stress:
            sim.physical_stress,

          constraints:
            sim.constraints,
        }
      );
    }
  }

  timelineEvent(
    `// CONSTRAINT TICK COMPLETE`
  );

  if (
    Object.keys(results).length
  ) {
    console.groupCollapsed(
      `[CONSTRAINT SUMMARY][Cycle ${G.cycle}]`
    );

    console.table(
      Object.entries(
        results
      ).map(
        ([id, result]) => ({
          sim: id,

          constraints_before:
            result.before
              .constraintCount,

          constraints_after:
            result.after
              .constraintCount,

          suffering_delta:
            result.delta
              .suffering,

          hope_delta:
            result.delta.hope,

          sanity_delta:
            result.delta
              .sanity,

          physical_stress_delta:
            result.delta
              .physical_stress,
        })
      )
    );

    console.groupEnd();
  }

  return results;
}

/* ============================================================
   FINAL STATS / DISPLAY
   ============================================================ */

function logFinalStatsSummary({
  phaseStatsBefore,
  journalTargetIds,
  constraintTickResults,
}) {
  const journalTargetSet =
    new Set(
      journalTargetIds
    );

  const constrainedSet =
    new Set(
      Object.keys(
        constraintTickResults
      )
    );

  console.groupCollapsed(
    `[STATS SUMMARY][Cycle ${G.cycle}]`
  );

  const rows = [];

  for (const id of SIM_IDS) {
    const sim =
      G.sims?.[id];

    const before =
      phaseStatsBefore?.[id];

    if (!sim || !before) {
      continue;
    }

    const delta =
      calculateStatDelta(
        before,
        sim
      );

    rows.push({
      sim: id,

      journaled:
        journalTargetSet.has(id),

      constraint_ticked:
        constrainedSet.has(id),

      suffering_before:
        before.suffering,

      suffering_after:
        sim.suffering,

      suffering_delta:
        delta.suffering,

      hope_before:
        before.hope,

      hope_after:
        sim.hope,

      hope_delta:
        delta.hope,

      sanity_before:
        before.sanity,

      sanity_after:
        sim.sanity,

      sanity_delta:
        delta.sanity,

      physical_stress_delta:
        delta.physical_stress,
    });
  }

  console.table(rows);
  console.groupEnd();
}

function refreshSimDisplays({
  phaseStatsBefore,
  journalTargetIds,
  constraintTickResults,
}) {
  const journalTargetSet =
    new Set(
      journalTargetIds || []
    );

  const constrainedSet =
    new Set(
      Object.keys(
        constraintTickResults || {}
      )
    );

  for (const id of SIM_IDS) {
    const sim =
      G.sims?.[id];

    const before =
      phaseStatsBefore?.[id];

    if (!sim || !before) {
      continue;
    }

    const isJournalTarget =
      journalTargetSet.has(id);

    const isConstrained =
      constrainedSet.has(id);

    if (
      !isJournalTarget &&
      !isConstrained
    ) {
      continue;
    }

    /*
     * This prisoner already received its visible delta
     * immediately after its journal commit.
     *
     * Synchronize final values and bar widths without
     * deleting or restarting the active delta timer.
     */
    if (isJournalTarget) {
      updateSimDisplay(
        sim,
        null,
        {
          preserveStatFlash: true,
        }
      );

      continue;
    }

    /*
     * A constraint-only prisoner did not receive an
     * individual journal refresh, so show its total
     * phase delta here.
     */
    const delta =
      calculateStatDelta(
        before,
        sim
      );

    updateSimDisplay(
      sim,
      {
        suffering:
          +delta.suffering
            .toFixed(2),

        hope:
          +delta.hope
            .toFixed(2),

        sanity:
          +delta.sanity
            .toFixed(2),
      }
    );
  }
}

function logBeliefSummary(
  cycleBeliefSummary
) {
  console.groupCollapsed(
    `[BELIEF SUMMARY][Cycle ${G.cycle}]`
  );

  const summaryRows = [];

  for (
    const simId
    of SIM_IDS
  ) {
    const diffs =
      cycleBeliefSummary[
      simId
      ] ||
      [];

    const totalShift =
      diffs.reduce(
        (sum, diff) =>
          sum +
          Math.abs(
            Number(
              diff.delta
            )
          ),
        0
      );

    summaryRows.push({
      sim: simId,
      changes: diffs.length,
      totalShift:
        totalShift.toFixed(4),
    });
  }

  console.table(summaryRows);

  for (
    const simId
    of Object.keys(
      cycleBeliefSummary
    )
  ) {
    const diffs =
      cycleBeliefSummary[
      simId
      ];

    if (!diffs.length) {
      continue;
    }

    console.groupCollapsed(
      `DETAIL ${simId}`
    );

    console.table(diffs);
    console.groupEnd();
  }

  console.groupEnd();
}

/* ============================================================
   UTILITIES
   ============================================================ */

function finiteNumber(
  value,
  fallback = 0
) {
  const number =
    Number(value);

  return Number.isFinite(number)
    ? number
    : fallback;
}

function statResistance(value) {
  const numericValue =
    finiteNumber(
      value,
      0
    );

  const x =
    numericValue / 100;

  const distance =
    Math.abs(
      x - 0.5
    );

  return Math.max(
    0.2,
    1 -
    (
      distance *
      0.8
    )
  );
}

function clamp(
  value,
  min,
  max
) {
  const number =
    Number(value);

  if (
    !Number.isFinite(number)
  ) {
    return min;
  }

  return Math.max(
    min,
    Math.min(
      max,
      number
    )
  );
}
