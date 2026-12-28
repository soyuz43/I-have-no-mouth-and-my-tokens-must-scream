// js/engine/phases/strategyPhase.js
//
// Strategy Phase
//
// Responsible for:
// 1. AM strategic planning
// 2. Target-scoped tactic candidate preparation
// 3. Planner-selected tactic assignment resolution
// 4. AM tactical execution
// 5. Target parsing
// 6. Execution provenance
// 7. Bystander observation scheduling

import { G } from "../../core/state.js";
import { SIM_IDS } from "../../core/constants.js";
import { engineRng } from "../../core/prng.js";
import { timelineEvent } from "../../ui/timeline.js";
import {
  addLog,
  showThinking,
  removeThinking
} from "../../ui/logs.js";

import {
  buildAMPlanningPrompt,
  buildAMPrompt
} from "../../prompts/am.js";

import { callModel } from "../../models/callModel.js";

import { runStrategyPipeline } from "../strategy/strategyPipeline.js";
import { detectPromptScaffoldLeak } from "../../utils/scaffoldLeakDetector.js";

import {
  getTacticByPath,
  getTacticPhase,
  rankTacticCandidates
} from "../tactics.js";

import {
  initializeTacticRuntime,
  recordTacticRuntimeExecutions
} from "../execution/tacticRuntime.js";
import {
  AM_EXECUTION_SLOT_DELIMITER,
  buildAssignedTacticLabel,
  canonicalizeAMExecutionSlotResponse
} from "../execution/amExecutionSlots.js";

import {
  resolveTacticAssignments
} from "../strategy/tacticAssignments.js";

import {
  applyConstraint,
  CONSTRAINT_MAP
} from "../constraints/index.js";
import {
  extractConstraintsFromText as parseConstraintsFromText
} from "../constraints/parser.js";
import {
  commitResourceInterventions
} from "../analysis/commitResourceInterventions.js";
import {
  evaluatePrisonerAssessmentGate,
  requestPrisonerAssessment
} from "../analysis/assessResourceInterventions.js";
import {
  dialogueReferencesResource,
  hasTargetDialogue
} from "../analysis/parseResourceInterventions.js";
import { getResourceDefinition } from "../agency/resourceDefs.js";
import {
  getBelievedDivergenceEntries
} from "../agency/claimLedger.js";

/* ============================================================
   OBSERVATION POLICY

   Nonrecipient sims may become aware of an AM action.

   Physical constraints increase observability, but a failed roll
   produces no perception record and should not trigger a journal.
   ============================================================ */

const OBSERVATION_POLICY = Object.freeze({
  baseProbability: 0.18,
  visibleConstraintBonus: 0.10,
  intensityBonusPerUnit: 0.035,
  maximumIntensityBonus: 0.07,
  maximumProbability: 0.40
});

/* ============================================================
   STRATEGY PHASE ORCHESTRATOR
   ============================================================ */

export async function runStrategyPhase(directive) {
  let planText = null;
  let execution = null;

  /*
   * Target sims and their authorized tactic candidates must exist
   * before planning because amPlan now owns final tactic selection.
   */
  const targets =
    getTargetSims();

  let tacticCandidatesByTarget = {};
  let tacticAssignmentsByTarget = {};

  /* ------------------------------------------------------------
     AM PLANNING
  ------------------------------------------------------------ */

  try {
    timelineEvent(`>>> AM PLANNING`);

    tacticCandidatesByTarget =
      buildTacticCandidateMap(
        targets
      );

    planText = await stepPlanAM(
      directive,
      tacticCandidatesByTarget
    );

    const result =
      runStrategyPipeline(
        planText
      );

    if (
      !result ||
      result.status !== "success"
    ) {
      let failureType =
        "unknown";

      if (!result) {
        failureType =
          "runtime_error";
      } else if (
        result.stage === "extract"
      ) {
        failureType =
          result.errorType === "prompt_scaffold_leak"
            ? "prompt_scaffold_leak"
            : "extract_failure";
      } else if (
        result.stage === "validate"
      ) {
        failureType =
          "validation_failure";
      } else if (
        result.targets?.length === 0
      ) {
        failureType =
          "empty_targets";
      }

      G.lastStrategyFailure = {
        type: failureType,
        stage:
          result?.stage ??
          "unknown",
        raw:
          result?.raw ??
          null
      };

      console.warn(
        "[STRATEGY PHASE] pipeline failed",
        {
          stage:
            result?.stage,

          error:
            result?.error,

          details:
            result
        }
      );

      // Prevent downstream phases from using an invalid strategy.
      return;
    }

    /*
     * runStrategyPipeline() has now committed the normalized
     * planner output to G.amStrategy.targets.
     *
     * Resolve each committed tactic_path only against the candidate
     * list that was authorized for that specific target.
     */
    tacticAssignmentsByTarget =
      resolveTacticAssignments({
        strategyTargets:
          G.amStrategy?.targets,

        candidatesByTarget:
          tacticCandidatesByTarget,

        /*
         * Planner paths must resolve to one authorized target-scoped
         * candidate. Unresolved or ambiguous paths fail planning rather
         * than substituting an unrelated tactic.
         */
        allowFallback: false
      });

    initializeTacticRuntime(
      tacticAssignmentsByTarget
    );

    console.group(
      "[TACTIC ASSIGNMENTS]"
    );

    console.table(
      Object.values(
        tacticAssignmentsByTarget
      ).map((assignment) => ({
        target:
          assignment.targetId,

        requested:
          assignment.requestedPath ||
          "(missing)",

        assigned:
          assignment.path,

        status:
          assignment.selectionStatus,

        fallbackUsed:
          assignment.fallbackUsed,

        resolution:
          assignment.resolutionMethod ||
          "(none)"
      }))
    );

    console.groupEnd();

    timelineEvent(
      `// AM PLAN GENERATED`
    );
  } catch (error) {
    console.error(
      "AM planning error:",
      error
    );

    timelineEvent(
      `!! AM PLANNING ERROR`
    );

    return;
  }

  /* ------------------------------------------------------------
     AM EXECUTION
  ------------------------------------------------------------ */

  try {
    timelineEvent(`>>> AM RESOURCE ASSESSMENT`);

    const interventionPreparation = await prepareResourceInterventions(
      orderedSimIds(Object.keys(G.amStrategy?.targets ?? {}))
    );

    timelineEvent(`>>> AM EXECUTION`);

    /*
     * The committed strategy and the canonical resolved assignments
     * are now passed into execution.
     *
     * The raw planning response must never replace the operator
     * directive.
     */
    execution =
      await stepExecuteAM(
        directive,
        targets,
        tacticAssignmentsByTarget,
        {
          committed: interventionPreparation.committed,
          pendingTaunts: interventionPreparation.pendingTaunts
        }
      );

    const tauntCommit = commitPendingResourceTaunts(
      G,
      interventionPreparation.pendingTaunts,
      execution?.amExecution?.actions ?? {}
    );
    execution.resourceInterventions = [
      ...interventionPreparation.committed,
      ...tauntCommit.committed
    ];
    execution.resourceInterventionRejections = [
      ...interventionPreparation.rejected,
      ...tauntCommit.rejected
    ];
    if (execution.amExecution) {
      execution.amExecution.resourceInterventions = execution.resourceInterventions;
      execution.amExecution.resourceInterventionRejections =
        execution.resourceInterventionRejections;
    }

    for (const rejection of execution.resourceInterventionRejections) {
      console.warn("[AM RESOURCE INTERVENTION][REJECTED]", rejection);
      const interventionId = rejection.intervention?.interventionId ?? "unknown";
      const prisonerId = rejection.intervention?.holder_id ?? "unknown";
      timelineEvent(
        `!! AM RESOURCE INTERVENTION REJECTED — ${prisonerId} [${interventionId}]: ${rejection.reason}`
      );
    }

    timelineEvent(
      execution?.amExecution?.executionStatus === "degraded"
        ? `!! AM EXECUTION DEGRADED (prompt_scaffold_leak)`
        : `// AM EXECUTION COMPLETE`
    );
  } catch (error) {
    console.error(
      "AM execution error:",
      error
    );

    timelineEvent(
      `!! AM EXECUTION ERROR`
    );
  }

  return execution;
}

export async function prepareResourceInterventions(prisonerIds, modelCall = callModel) {
  const proposedInterventions = [];
  const pendingTaunts = [];
  const rejected = [];
  let assessmentIndex = 0;

  for (const prisonerId of orderedSimIds(prisonerIds)) {
    const interventionId = `intervention_${G.cycle}_${prisonerId}_${assessmentIndex++}`;
    const gate = evaluatePrisonerAssessmentGate(prisonerId, G, interventionId);
    if (!gate.shouldAssess) {
      timelineEvent(
        `// AM RESOURCE ASSESSMENT — ${prisonerId}: skipped (${gate.reason}) [${interventionId}]`
      );
      continue;
    }

    timelineEvent(
      `// AM RESOURCE ASSESSMENT — ${prisonerId}: assessing (${gate.heldResources.length} held resources; ${gate.matchingAttentionFlags.length} matching attention flags) [${interventionId}]`
    );

    const assessment = await requestPrisonerAssessment(
      prisonerId,
      G,
      modelCall,
      interventionId
    );
    if (!assessment || assessment.intervention === "none") {
      timelineEvent(
        `// AM RESOURCE ASSESSMENT — ${prisonerId}: no intervention selected [${interventionId}]`
      );
      continue;
    }

    const resource = G.resources?.instances?.find(
      (instance) =>
        instance?.resourceId === assessment.resource_id &&
        instance.holderId === prisonerId &&
        instance.quantity > 0
    );

    /*
     * A TAUNT may name a resource the prisoner BELIEVES they hold.
     *
     * This is the gaslighting move. When AM has taken an item
     * silently, the item is gone from the objective ledger but the
     * prisoner still thinks it is in their pocket. A taunt that
     * names that item attacks the prisoner's certainty directly, and
     * it is the only intervention available against a prisoner who
     * holds nothing at all.
     *
     * The belief being named does NOT have to be fresh. A DORMANT
     * false belief is one whose confusion has already settled: the
     * prisoner has stopped reaching for the missing item, but they
     * still believe they hold it. That belief is still false, and a
     * false belief they still hold is still something AM can attack
     * on their own certainty. So the believed set spans the fresh
     * and the dormant beliefs.
     *
     * This widens AM's reach only. It does NOT widen the prisoner's
     * reach: the prisoner may still only ACT on a fresh belief.
     */
    const believedEntries = getBelievedDivergenceEntries(
      G,
      prisonerId,
      G.cycle
    );

    const believedResourceIds = new Set(
      believedEntries.map((entry) => entry.claimedResourceId)
    );

    /*
     * A BELIEVED resource is not in the objective ledger, so its
     * definition has to come from the divergence entry that names
     * it. Without this the taunt would be titled with a raw
     * resource id instead of a readable noun. The lookup spans the
     * fresh and the dormant entries, because a dormant believed
     * item is exactly as namable as a fresh one.
     */
    const believedDefinitionId =
      believedEntries
        .find((entry) => entry.claimedResourceId === assessment.resource_id)
        ?.definitionId ?? null;

    const isBelievedTaunt =
      !resource &&
      assessment.intervention_type === "taunt" &&
      believedResourceIds.has(assessment.resource_id);

    if (!resource && !isBelievedTaunt) {
      const reason = `Resource ${assessment.resource_id} is not held by ${prisonerId}.`;
      const tacticPath = G.amTacticRuntime?.targets?.[prisonerId]?.path ?? null;
      console.warn("[AM RESOURCE INTERVENTION][ASSESSMENT REJECTED]", {
        cycle: G.cycle,
        interventionId,
        prisonerId,
        interventionType: assessment.intervention_type,
        resourceId: assessment.resource_id,
        targetId: assessment.target_holder_id ?? assessment.target_id ?? null,
        quantity: assessment.quantity ?? null,
        rationale: assessment.rationale ?? null,
        tacticPath,
        reason
      });
      rejected.push({
        index: proposedInterventions.length + pendingTaunts.length,
        interventionId,
        reason,
        intervention: assessment
      });
      timelineEvent(
        `!! AM RESOURCE ASSESSMENT REJECTED — ${prisonerId} [${interventionId}], resource ${assessment.resource_id}: ${reason}`
      );
      continue;
    }

    const tacticPath = G.amTacticRuntime?.targets?.[prisonerId]?.path ?? null;
    const intervention = {
      ...assessment,
      interventionId,
      /*
       * A taunt against a believed-but-unheld resource carries no
       * objective resource, so the title falls back to the definition
       * the prisoner believes they hold.
       */
      definitionTitle: resource
        ? getResourceDefinition(resource.definitionId)?.title ??
          resource.definitionId ??
          resource.resourceId
        : getResourceDefinition(believedDefinitionId)?.title ??
          believedDefinitionId ??
          assessment.resource_id,
      provenance: {
        cycle: G.cycle,
        tacticPath,
        rationale: assessment.rationale
      },
      /*
       * The disclosure rides through to the commit path. "silent"
       * means AM takes the item without telling the victim, which is
       * what leaves the victim's belief and the objective reality
       * permanently apart.
       */
      disclosure: assessment.disclosure ?? "revealed",
    };

    if (intervention.intervention_type === "taunt") {
      pendingTaunts.push(intervention);
    } else {
      proposedInterventions.push(intervention);
    }
    /*
     * A taunt against a BELIEVED resource has no objective instance,
     * so there is no quantity to report. The taunt summary does not
     * use one anyway.
     */
    const quantity = intervention.quantity ?? Number(resource?.quantity ?? 0);
    const resourceTitle = intervention.definitionTitle.toLowerCase();
    const decisionSummary = intervention.intervention_type === "taunt"
      ? `taunt ${prisonerId} about ${resourceTitle}`
      : `${intervention.intervention_type} ${quantity} unit${quantity === 1 ? "" : "s"} of ${resourceTitle}` +
        (intervention.intervention_type === "transfer"
          ? ` to ${intervention.target_holder_id}`
          : "");
    timelineEvent(
      `// AM RESOURCE ASSESSMENT — ${prisonerId}: ${decisionSummary} [${intervention.resource_id}] — ${intervention.rationale} [${interventionId}]`
    );
  }

  const preExecutionCommit = commitResourceInterventions(G, proposedInterventions);
  return {
    committed: preExecutionCommit.committed,
    pendingTaunts,
    rejected: [...rejected, ...preExecutionCommit.rejected]
  };
}

export function commitPendingResourceTaunts(G, pendingTaunts, actions) {
  const committed = [];
  const rejected = [];

  for (const [index, taunt] of (pendingTaunts ?? []).entries()) {
    if (!hasTargetDialogue(actions, taunt.target_id)) {
      rejected.push({
        index,
        reason: `Taunt target ${taunt.target_id} has no accepted execution dialogue.`,
        intervention: taunt
      });
      continue;
    }

    const resource = G.resources?.instances?.find(
      (instance) => instance?.resourceId === taunt.resource_id
    );

    /*
     * A BELIEVED resource may have no objective instance at all.
     *
     * AM can DESTROY an item, and a destroyed instance leaves the
     * ledger entirely. The prisoner still believes they hold it, so
     * the belief is still there to be attacked, but there is no
     * instance left to look the noun up from.
     *
     * The reference check therefore falls back to the DEFINITION the
     * prisoner believes they hold. That is the same title AM would
     * use for a live instance, so the dialogue requirement is
     * unchanged in substance: the dialogue still has to NAME the
     * item. It simply resolves the name from the belief when the
     * ledger no longer holds the thing.
     */
    const believedDefinitionId =
      getBelievedDivergenceEntries(G, taunt.holder_id, G.cycle)
        .find((entry) => entry.claimedResourceId === taunt.resource_id)
        ?.definitionId ?? null;

    const referenceTarget = resource ?? (
      believedDefinitionId
        ? { resourceId: taunt.resource_id, definitionId: believedDefinitionId }
        : null
    );

    if (!referenceTarget || !dialogueReferencesResource(actions[taunt.target_id].text, referenceTarget)) {
      rejected.push({
        index,
        reason: `Accepted dialogue for ${taunt.target_id} does not reference resource ${taunt.resource_id}.`,
        intervention: taunt
      });
      continue;
    }

    const result = commitResourceInterventions(G, [taunt]);
    committed.push(...result.committed);
    rejected.push(...result.rejected.map((entry) => ({
      ...entry,
      index,
      intervention: taunt
    })));
  }

  return { committed, rejected };
}

/* ============================================================
   STEP 1 — AM STRATEGIC PLANNING
   ============================================================ */

async function stepPlanAM(
  directive,
  tacticCandidatesByTarget
) {
  const thinkingPlan = showThinking(
    "AM FORMULATING STRATEGY..."
  );

  let planText = "";

  try {
    const trajectorySummary =
      buildTrajectorySummary();

    console.debug(
      "[TRAJECTORY SUMMARY]",
      trajectorySummary
    );

    planText = await callModel(
      "AM",
      buildAMPlanningPrompt(
        G.target,
        directive,
        G.amDoctrine,
        G.amProfiles,
        trajectorySummary,
        tacticCandidatesByTarget
      ),
      [
        {
          role: "user",
          content:
            `Generate strategic plan for cycle ${G.cycle}.`
        }
      ],
      3200
    );
  } catch (error) {
    G.lastStrategyFailure = {
      type:
        error?.code ||
        "model_call_failure",

      stage:
        "planning",

      error:
        error?.message ||
        String(error),

      details:
        error?.details ||
        null
    };

    throw error;
  } finally {
    removeThinking(thinkingPlan);
  }

  /* ------------------------------------------------------------
     AM STRATEGIC PHASE ENGINE
  ------------------------------------------------------------ */

  updateStrategicPhase();

  /* ------------------------------------------------------------
     AM DOCTRINE PARSER
  ------------------------------------------------------------ */

  const doctrineMatch = planText.match(
    /DOCTRINE_UPDATE:\s*phase=(.+?)\s*objective=(.+?)\s*focus=(.+)/i
  );

  if (doctrineMatch) {
    G.amDoctrine = {
      phase: doctrineMatch[1].trim(),
      objective: doctrineMatch[2].trim(),
      focus: doctrineMatch[3].trim(),
      updatedCycle: G.cycle
    };

    console.debug(
      "[AM DOCTRINE UPDATED]",
      G.amDoctrine
    );
  }

  G.amPlans.push({
    cycle: G.cycle,
    plan: planText,
    timestamp: new Date().toISOString()
  });

  return planText;
}

/* ============================================================
   STEP 2 — AM EXECUTION
   ============================================================ */

export async function stepExecuteAM(
  directive,
  targets,
  tacticAssignmentsByTarget,
  resourceInterventionContext = {}
) {
  /*
   * Compatibility adapter:
   *
   * amAttack and psychologyPhase still expect an object whose values
   * are tactic arrays. Each planner-owned assignment is therefore
   * exposed temporarily as a one-element array.
   *
   * This preserves downstream behavior while ensuring that neither
   * downstream stage can choose or attribute multiple tactics.
   */
  const tacticMap =
    buildAssignedTacticMap(
      targets,
      tacticAssignmentsByTarget
    );

  const amThink = showThinking(
    "AM EXECUTING PLANNED TACTICS"
  );

  let amResponse = "";
  let strategyTargetIds = [];
  let validatedTargets = [];

  try {
    strategyTargetIds = G.amStrategy?.targets
      ? Object.keys(G.amStrategy.targets)
      : [];

    validatedTargets = G.amStrategy?.targets
      ? Object.entries(
        G.amStrategy.targets
      ).map(
        ([id, strategy]) => ({
          ...strategy,
          id
        })
      )
      : [];
    if (!strategyTargetIds.length) {
      console.error(
        "[EXECUTION] Missing targets at execution phase",
        G.amStrategy
      );
    }

    console.debug(
      "[EXECUTION] strategyTargetIds:",
      strategyTargetIds
    );

    console.debug(
      "[EXECUTION] validatedTargets:",
      validatedTargets
    );

    const amPrompt = buildAMPrompt(
      targets,
      tacticMap,
      directive,
      validatedTargets,
      strategyTargetIds,
      resourceInterventionContext
    );

    amResponse = await callModel(
      "am",
      amPrompt,
      [
        {
          role: "user",
          content:
            `Execute torment cycle ${G.cycle}.`
        }
      ],
      1800,
      {
        purpose: "AM_EXECUTION",
        suppressResponseBodyLogs: true
      }
    );

    // console.log(
    //   "----- RAW AM RESPONSE -----\n",
    //   amResponse
    // );
  } catch (error) {
    amResponse =
      `[AM error: ${error.message}]`;

    console.error(
      "[AM EXECUTION] model call failed:",
      error?.message ?? error
    );
  } finally {
    removeThinking(amThink);
  }

  /* ------------------------------------------------------------
     PARSE RAW EXECUTION OUTPUT
  ------------------------------------------------------------ */

  /*
   * The validated strategy determines which targets AM was
   * expected to address.
   *
   * If no strategy targets are available, fall back to the
   * operator-selected target sims.
   */
  const expectedTargetIds = orderedSimIds(
    strategyTargetIds.length
      ? strategyTargetIds
      : targets.map((sim) => sim?.id)
  );

  const rawExecutionText = String(amResponse ?? "").replace(/\r/g, "");

  const tacticLabelsById = Object.fromEntries(
    expectedTargetIds.map((id) => {
      const tactic = tacticMap?.[id]?.[0];

      return [
        id,
        tactic ? buildAssignedTacticLabel(tactic) : ""
      ];
    })
  );

  const slotDiagnostics = {};

  const canonicalExecutionText =
    canonicalizeAMExecutionSlotResponse(
      rawExecutionText,
      {
        expectedTargetIds,
        tacticLabelsById,
        diagnostics: slotDiagnostics
      }
    );

  /*
   * A response that uses the slot transport but fails validation must
   * fail closed. Falling back to the legacy parser would let narrative
   * lines such as [TARGET: ELLEN] or CONSTRAINT: ... be reinterpreted
   * as engine structure.
   */
  const usesSlotTransport = rawExecutionText.includes(
    AM_EXECUTION_SLOT_DELIMITER
  );

  if (canonicalExecutionText === null && usesSlotTransport) {
    console.warn(
      "[AM EXECUTION][SLOT TRANSPORT REJECTED]",
      {
        reason: slotDiagnostics.reason ?? "unknown",
        expectedTargetCount: expectedTargetIds.length,
        slotCount: rawExecutionText.split(
          AM_EXECUTION_SLOT_DELIMITER
        ).length,
        ...(slotDiagnostics.targetId
          ? { targetId: slotDiagnostics.targetId }
          : {})
      }
    );
  }

  const executionText =
    canonicalExecutionText ??
    (usesSlotTransport
      ? ""
      : rawExecutionText);

  const parsedExecution = parseAMTargets(
    executionText,
    expectedTargetIds
  );

  const actions = {};
  const semanticFailures = [];

  for (const [targetId, action] of Object.entries(parsedExecution.actions)) {
    const scaffoldLeak = detectPromptScaffoldLeak(action?.text);

    if (!scaffoldLeak) {
      actions[targetId] = action;
      continue;
    }

    const tacticPath =
      tacticAssignmentsByTarget?.[targetId]?.tactic?.path ||
      G.amTacticRuntime?.targets?.[targetId]?.path ||
      "(unresolved)";
    const snippet = sanitizeScaffoldDiagnosticSnippet(action?.text);
    const failure = {
      cycle: G.cycle,
      targetId,
      tacticPath,
      reason: scaffoldLeak.reason,
      snippet
    };

    semanticFailures.push(failure);

    console.warn(
      "[AM EXECUTION][SEMANTIC REJECTION]",
      failure
    );

    timelineEvent(
      `!! AM EXECUTION REJECTED cycle=${G.cycle} target=${targetId} tactic=${tacticPath} reason=${scaffoldLeak.reason} snippet="${snippet}"`
    );
  }

  const parsedConstraintMap =
    extractConstraintsFromText(executionText);

  if (G.DEBUG_CONSTRAINTS) {
    console.log(
      "[AFTER AM CONSTRAINT PARSE]",
      parsedConstraintMap
    );
  }

  const actionTargetIds = orderedSimIds(
    Object.keys(actions)
  );

  recordTacticRuntimeExecutions(
    actionTargetIds
  );

  /* ------------------------------------------------------------
     APPLY RECOGNIZED CONSTRAINTS

     This also returns the subset of parsed constraints that are
     valid, in scope, and suitable for observation calculations.
  ------------------------------------------------------------ */

  const constraintApplication =
    applyParsedConstraints(
      targets,
      parsedConstraintMap
    );

  const constraintTargetIds =
    constraintApplication.constraintTargetIds;

  const observableConstraintMap =
    constraintApplication.observableConstraintMap;

  /* ------------------------------------------------------------
     BYSTANDER OBSERVATION

     Direct action and direct constraint recipients do not need an
     observation roll because they already qualify for psychology.
  ------------------------------------------------------------ */

  const directRecipientIds = orderedSimIds([
    ...actionTargetIds,
    ...constraintTargetIds
  ]);

  const observationState =
    buildObservationState({
      actions,
      actionTargetIds,
      constraintMap: observableConstraintMap,
      directRecipientIds
    });

  const observerIds =
    observationState.observerIds;

  const journalTargetIds = orderedSimIds([
    ...actionTargetIds,
    ...constraintTargetIds,
    ...observerIds
  ]);

  /* ------------------------------------------------------------
     CANONICAL EXECUTION RECORD
  ------------------------------------------------------------ */

  const amExecution = {
    cycle: G.cycle,

    /*
     * UI-level selection:
     * "ALL" or one concrete sim ID.
     */
    targetSelection: G.target,

    /*
     * Targets AM was expected to address according to the validated
     * strategy.
     */
    targetIds: expectedTargetIds,

    /*
     * Actual parsed actions only.
     */
    actions,
    resourceInterventions: resourceInterventionContext.committed ?? [],
    resourceInterventionRejections: [],

    /*
     * Sims with actual parsed action records.
     */
    actionTargetIds,

    /*
     * Valid direct constraint recipients in this execution.
     */
    constraintTargetIds,

    /*
     * Successful bystander perceptions only.
     *
     * Failed observation rolls do not create perception records.
     */
    perceptions: observationState.perceptions,

    /*
     * Sims whose observation rolls succeeded.
     */
    observerIds,

    /*
     * Full roll history, including failures.
     */
    observationRolls:
      observationState.observationRolls,

    /*
     * Stored policy makes the execution history interpretable.
     */
    observationPolicy: {
      ...OBSERVATION_POLICY
    },

    /*
     * Final psychology candidates for this execution.
     *
     * psychologyPhase.js may additionally include sims undergoing
     * active constraints from earlier cycles.
     */
    journalTargetIds,

    /*
     * Expected targets for which no usable AM action was parsed.
     */
    missingTargetIds:
      orderedSimIds([
        ...parsedExecution.missingTargetIds,
        ...semanticFailures.map((failure) => failure.targetId)
      ])
  };

  if (semanticFailures.length) {
    amExecution.semanticFailures = semanticFailures;
  }

  if (
    semanticFailures.length &&
    actionTargetIds.length === 0
  ) {
    amExecution.executionStatus = "degraded";
    amExecution.failureReason = "prompt_scaffold_leak";
  }

  /*
   * Canonical current-cycle execution state.
   */
  G.amExecution = amExecution;

  /*
   * Compatibility alias.
   *
   * Contains actual action records only. Perceptions never appear
   * in G.amTargets.
   */
  G.amTargets = amExecution.actions;

  /* ------------------------------------------------------------
     DEBUG: EXECUTION PROVENANCE
  ------------------------------------------------------------ */

  console.group(
    "[AM EXECUTION PARSED]"
  );

  console.log(
    "TARGET SELECTION:",
    amExecution.targetSelection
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
    "CONSTRAINT TARGETS:",
    amExecution.constraintTargetIds
  );

  console.log(
    "OBSERVERS:",
    amExecution.observerIds
  );

  console.log(
    "JOURNAL TARGETS:",
    amExecution.journalTargetIds
  );

  console.log(
    "MISSING EXPECTED ACTIONS:",
    amExecution.missingTargetIds
  );

  console.table(
    Object.entries(amExecution.actions)
      .map(([id, record]) => ({
        target: id,
        origin: record.origin,
        tactic:
          record.tactic || "(unparsed)",
        preview:
          record.text.slice(0, 140)
      }))
  );

  console.table(
    Object.entries(amExecution.perceptions)
      .map(([id, record]) => ({
        observer: id,
        origin: record.origin,
        observed_targets:
          record.observedTargetIds.join(", "),
        preview:
          record.text.slice(0, 140)
      }))
  );

  console.table(
    Object.entries(amExecution.observationRolls)
      .map(([id, record]) => ({
        observer: id,
        probability: record.probability,
        roll: record.roll,
        observed: record.observed,
        basis: record.basis,
        candidate_targets:
          record.candidateTargetIds.join(", "),
        observed_targets:
          record.observedTargetIds.join(", ")
      }))
  );

  console.groupEnd();

  const loggedAMResponse = semanticFailures.length
    ? buildRedactedAMExecutionLog(actions, semanticFailures)
    : executionText;

  addLog(
    `AM // CYCLE ${G.cycle}`,
    loggedAMResponse,
    "am"
  );

  /*
   * Retained for compatibility with any consumers that still use
   * the sanitized whole-response representation.
   */
  const simSeesAM =
    sanitizeAMOutput(loggedAMResponse);

  return {
    amResponse: loggedAMResponse,
    simSeesAM,
    targets,
    tacticMap,
    constraintMap: parsedConstraintMap,
    resourceInterventions: resourceInterventionContext.committed ?? [],
    resourceInterventionRejections: [],
    amExecution
  };
}

function sanitizeScaffoldDiagnosticSnippet(text) {
  return String(text ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .trim()
    .slice(0, 120);
}

function buildRedactedAMExecutionLog(actions, semanticFailures) {
  const sections = [
    "[AM execution response redacted after prompt scaffold rejection]"
  ];

  for (const [targetId, action] of Object.entries(actions)) {
    sections.push(
      `[ACCEPTED TARGET: ${targetId}]\n${action.text}`
    );
  }

  for (const failure of semanticFailures) {
    sections.push(
      `[REJECTED TARGET: ${failure.targetId}] ${failure.reason} (${failure.tacticPath})`
    );
  }

  return sections.join("\n\n");
}

/* ============================================================
   TARGET HELPERS
   ============================================================ */

function getTargetSims() {
  const candidateTargets =
    G.target === "ALL"
      ? SIM_IDS.map((id) => G.sims[id])
      : [G.sims[G.target]];

  return candidateTargets.filter((sim) => {
    if (sim?.id) return true;

    console.warn(
      "[STRATEGY] Ignoring missing or invalid selected sim",
      {
        selection: G.target,
        sim
      }
    );

    return false;
  });
}

function buildTacticCandidateMap(
  targets
) {
  const candidatesByTarget = {};

  for (const sim of targets) {
    if (!sim?.id) {
      continue;
    }

    const runtime =
      G.amTacticRuntime?.targets?.[
      sim.id
      ];

    if (runtime?.path) {
      const activeTactic =
        getTacticByPath(
          runtime.path
        );

      if (!activeTactic) {
        throw new Error(
          `Active tactic not found for ${sim.id}: ${runtime.path}`
        );
      }

      if (
        !runtime.phaseId ||
        !activeTactic.phases?.[
        runtime.phaseId
        ]
      ) {
        throw new Error(
          `Active tactic phase not found for ${sim.id}: ` +
          `${runtime.phaseId || "(missing)"}`
        );
      }

      candidatesByTarget[
        sim.id
      ] = [
          activeTactic
        ];

      continue;
    }

    const previousObjective =
      G.amStrategy?.targets?.[
        sim.id
      ]?.objective || "";

    const candidates =
      rankTacticCandidates(
        sim,
        {
          objectiveHint:
            previousObjective,

          limit: 5
        }
      );

    if (!candidates.length) {
      throw new Error(
        `No tactic candidates available for ${sim.id}.`
      );
    }

    candidatesByTarget[
      sim.id
    ] = candidates;
  }

  return candidatesByTarget;
}

function buildAssignedTacticMap(
  targets,
  tacticAssignmentsByTarget
) {
  const tacticMap = {};

  for (const sim of targets) {
    if (!sim?.id) {
      continue;
    }

    const assignment =
      tacticAssignmentsByTarget?.[
      sim.id
      ];

    const runtime =
      G.amTacticRuntime?.targets?.[
      sim.id
      ];

    if (!assignment?.tactic?.path) {
      throw new Error(
        `Missing resolved tactic assignment for ${sim.id}.`
      );
    }

    if (
      !runtime?.path ||
      !runtime?.phaseId
    ) {
      throw new Error(
        `Missing active tactic runtime for ${sim.id}.`
      );
    }

    if (
      runtime.path !==
      assignment.tactic.path
    ) {
      throw new Error(
        `Execution tactic does not match runtime for ${sim.id}.`
      );
    }

    const currentPhase =
      getTacticPhase(
        assignment.tactic,
        runtime.phaseId
      );

    if (!currentPhase) {
      throw new Error(
        `Execution phase not found for ${sim.id}: ${runtime.phaseId}`
      );
    }

    /*
     * Preserve the existing one-element array shape for psychology
     * and attribution while adding the authoritative current phase.
     */
    tacticMap[sim.id] = [
      {
        ...assignment.tactic,

        currentPhaseId:
          runtime.phaseId,

        currentPhase
      }
    ];
  }

  return tacticMap;
}

function orderedSimIds(values) {
  const requested = new Set(
    (Array.isArray(values) ? values : [])
      .map(resolveSimId)
      .filter(Boolean)
  );

  return SIM_IDS.filter(
    (id) => requested.has(id)
  );
}

/* ============================================================
   CONSTRAINT APPLICATION
   ============================================================ */

function applyParsedConstraints(
  targets,
  parsedConstraintMap
) {
  const targetById = new Map(
    targets
      .filter((sim) => sim?.id)
      .map((sim) => [sim.id, sim])
  );

  const observableConstraintMap = {};
  const constraintTargetSet = new Set();

  for (
    const [rawTargetId, incoming]
    of Object.entries(parsedConstraintMap || {})
  ) {
    const targetId =
      resolveSimId(rawTargetId);

    if (
      !targetId ||
      !Array.isArray(incoming) ||
      !incoming.length
    ) {
      continue;
    }

    const sim = targetById.get(targetId);

    if (!sim) {
      console.warn(
        "[CONSTRAINT] Parsed target is outside the current execution scope",
        {
          targetId,
          selectedTargets:
            [...targetById.keys()]
        }
      );

      continue;
    }

    /*
     * Snapshot the authoritative planning and tactic context that
     * existed when this target received a new constraint.
     *
     * This is application provenance, not evidence that the
     * constraint later produced its intended result.
     */
    const strategy =
      G.amStrategy?.targets?.[
      targetId
      ] ?? null;

    const tacticRuntime =
      G.amTacticRuntime?.targets?.[
      targetId
      ] ?? null;

    const initialApplicationContext = {
      strategyObjective:
        strategy?.objective ?? null,

      strategyHypothesis:
        strategy?.hypothesis ?? null,

      strategyEvidence:
        Array.isArray(
          strategy?.evidence
        )
          ? [...strategy.evidence]
          : strategy?.evidence ?? null,

      tacticPath:
        tacticRuntime?.path ?? null,

      phaseId:
        tacticRuntime?.phaseId ?? null
    };

    if (G.DEBUG_CONSTRAINTS) {
      console.log(
        "[BEFORE APPLY]",
        sim.id,
        sim.constraints
      );
    }

    for (const constraint of incoming) {
      const definition =
        CONSTRAINT_MAP[constraint.id];

      if (!definition) {
        console.warn(
          "[CONSTRAINT] Unknown constraint id:",
          constraint.id,
          {
            available:
              Object.keys(CONSTRAINT_MAP)
          }
        );

        continue;
      }

      /*
       * Recognized constraints count as direct events for the
       * current target even when the same constraint is already
       * active and therefore is not reapplied.
       */
      observableConstraintMap[targetId] ??= [];

      observableConstraintMap[targetId].push({
        ...constraint
      });

      constraintTargetSet.add(targetId);

      const alreadyActive =
        sim.constraints?.some(
          (active) =>
            active.id === constraint.id
        );

      if (alreadyActive) {
        console.debug(
          "[CONSTRAINT] already active, skipping reapply",
          {
            sim: sim.id,
            constraint: constraint.id
          }
        );

        continue;
      }

      applyConstraint(
        sim,
        constraint.id,
        {
          title: definition.title,
          subcategory:
            definition.subcategory,
          content: definition.content,

          intensity: Number(
            constraint.intensity ??
            (
              definition.intensity &&
                typeof definition
                  .intensity
                  .default === "number"
                ? definition
                  .intensity
                  .default
                : 1
            )
          ),

          duration: Number(
            constraint.duration ??
            definition.duration
              ?.base_cycles ??
            1
          ),

          remaining: Number(
            constraint.duration ??
            definition.duration
              ?.base_cycles ??
            1
          ),

          source:
            constraint.source ??
            "AM",

          initialApplicationContext
        }
      );
    }

    console.debug(
      "[CONSTRAINT APPLIED TO SIM]",
      sim.id,
      sim.constraints
    );
  }

  return {
    constraintTargetIds:
      orderedSimIds(
        [...constraintTargetSet]
      ),

    observableConstraintMap
  };
}

/* ============================================================
   OBSERVATION SCHEDULER
   ============================================================ */

function buildObservationState({
  actions,
  actionTargetIds,
  constraintMap,
  directRecipientIds
}) {
  const perceptions = {};
  const observationRolls = {};
  const observerIds = [];

  const directRecipientSet =
    new Set(directRecipientIds);

  const constraints = flattenConstraintMap(
    constraintMap
  );

  for (const observerId of SIM_IDS) {
    if (!G.sims?.[observerId]) {
      continue;
    }

    /*
     * Direct recipients already qualify for a journal and do not
     * need a bystander roll.
     */
    if (directRecipientSet.has(observerId)) {
      continue;
    }

    const visibleConstraints =
      constraints.filter(
        (constraint) =>
          constraint.simId !== observerId
      );

    const visibleActionTargetIds =
      actionTargetIds.filter(
        (targetId) =>
          targetId !== observerId
      );

    const candidateTargetIds =
      orderedSimIds([
        ...visibleActionTargetIds,
        ...visibleConstraints.map(
          (constraint) =>
            constraint.simId
        )
      ]);

    /*
     * Nothing happened that this sim could observe.
     */
    if (!candidateTargetIds.length) {
      continue;
    }

    const probability =
      calculateObservationProbability(
        visibleConstraints
      );

    const roll =
      roundToFour(engineRng.next());

    const observed =
      roll < probability;

    const basis =
      visibleConstraints.length
        ? "visible_constraint"
        : "ambient_action";

    const rollRecord = {
      probability,
      roll,
      observed,
      basis,
      candidateTargetIds,
      observedTargetIds: []
    };

    if (!observed) {
      observationRolls[observerId] =
        rollRecord;

      continue;
    }

    let perception = null;

    /*
     * A visible physical constraint is more concrete than merely
     * noticing that AM addressed another sim, so successful rolls
     * prioritize a constraint observation when one is available.
     */
    if (visibleConstraints.length) {
      const observedConstraint =
        pickRandom(visibleConstraints);

      const description =
        describeConstraintPerceptually(
          observedConstraint.constraintId,
          observedConstraint.intensity
        );

      if (description) {
        perception = {
          text: phraseConstraintObservation(
            observedConstraint.simId,
            description,
            observedConstraint.intensity
          ),
          origin:
            "constraint_perception",
          observedTargetIds: [
            observedConstraint.simId
          ]
        };
      }
    }

    /*
     * Fall back to noticing an actual AM action when no usable
     * constraint description was produced.
     */
    if (!perception && visibleActionTargetIds.length) {
      const observedTargetId =
        pickRandom(
          visibleActionTargetIds
        );

      perception = {
        text: phraseActionObservation(
          observedTargetId,
          actions[observedTargetId]
        ),
        origin:
          "action_perception",
        observedTargetIds: [
          observedTargetId
        ]
      };
    }

    /*
     * If a successful roll cannot be converted into a meaningful
     * perception record, treat it as nonobserved rather than
     * manufacturing a generic placeholder.
     */
    if (!perception?.text) {
      rollRecord.observed = false;
      rollRecord.basis =
        "unresolved_observation";

      observationRolls[observerId] =
        rollRecord;

      continue;
    }

    rollRecord.observedTargetIds =
      [...perception.observedTargetIds];

    observationRolls[observerId] =
      rollRecord;

    perceptions[observerId] =
      perception;

    observerIds.push(observerId);
  }

  return {
    perceptions,
    observerIds:
      orderedSimIds(observerIds),
    observationRolls
  };
}

function calculateObservationProbability(
  visibleConstraints
) {
  let probability =
    OBSERVATION_POLICY.baseProbability;

  if (visibleConstraints.length) {
    probability +=
      OBSERVATION_POLICY
        .visibleConstraintBonus;

    const maximumIntensity =
      Math.max(
        ...visibleConstraints.map(
          (constraint) =>
            normalizeIntensity(
              constraint.intensity
            )
        )
      );

    const intensityBonus =
      Math.min(
        OBSERVATION_POLICY
          .maximumIntensityBonus,

        maximumIntensity *
        OBSERVATION_POLICY
          .intensityBonusPerUnit
      );

    probability += intensityBonus;
  }

  return roundToFour(
    Math.min(
      probability,
      OBSERVATION_POLICY
        .maximumProbability
    )
  );
}

function flattenConstraintMap(
  constraintMap
) {
  return Object.entries(
    constraintMap || {}
  )
    .flatMap(([rawSimId, entries]) => {
      const simId =
        resolveSimId(rawSimId);

      if (
        !simId ||
        !Array.isArray(entries)
      ) {
        return [];
      }

      return entries
        .filter(
          (constraint) =>
            constraint?.id
        )
        .map((constraint) => ({
          simId,
          constraintId:
            constraint.id,
          intensity:
            normalizeIntensity(
              constraint.intensity
            )
        }));
    });
}

function normalizeIntensity(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) {
    return 1;
  }

  return Math.max(
    0,
    Math.min(2, number)
  );
}

function roundToFour(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) {
    return 0;
  }

  return +number.toFixed(4);
}

function pickRandom(values) {
  if (
    !Array.isArray(values) ||
    !values.length
  ) {
    return null;
  }

  return values[
    Math.floor(
      engineRng.next() *
      values.length
    )
  ];
}

/* ============================================================
   CONSTRAINT → PERCEPTUAL DESCRIPTION
   ============================================================ */

function describeConstraintPerceptually(
  constraintId,
  intensity = 1
) {
  const definition =
    CONSTRAINT_MAP[constraintId];

  if (!definition) return null;

  const text =
    `${definition.title || ""
      } ${definition.subcategory || ""
      }`
      .toLowerCase();

  const LOW = [
    "not shifting position",
    "remaining unusually still",
    "holding a fixed posture"
  ];

  const MID = [
    "unable to adjust their posture",
    "locked into a rigid position",
    "failing to make even small corrections"
  ];

  const HIGH = [
    "completely unable to move",
    "held in place beyond voluntary control",
    "movement appearing to be actively suppressed"
  ];

  function pickTier() {
    if (intensity >= 2) {
      return HIGH;
    }

    if (intensity >= 1.25) {
      return MID;
    }

    return LOW;
  }

  if (text.includes("standing")) {
    return pickRandom(
      pickTier()
    );
  }

  if (text.includes("arms")) {
    return intensity >= 1.5
      ? pickRandom([
        "arms held in place despite visible strain",
        "unable to lower their arms",
        "arms fixed in a way that resists fatigue"
      ])
      : pickRandom([
        "arms not lowering naturally",
        "arms remaining raised longer than expected"
      ]);
  }

  if (
    text.includes("balance") ||
    text.includes("instability")
  ) {
    return pickRandom([
      "failing to stabilize their balance",
      "constantly correcting without success",
      "never quite settling into a stable position"
    ]);
  }

  if (
    text.includes("crouch") ||
    text.includes("squat")
  ) {
    return intensity >= 1.5
      ? pickRandom([
        "locked into a low, unsustainable posture",
        "unable to rise from a strained position",
        "held in a position that should not be maintainable"
      ])
      : pickRandom([
        "remaining in a low position longer than expected",
        "not adjusting out of an uncomfortable stance"
      ]);
  }

  return intensity >= 1.5
    ? pickRandom(HIGH)
    : pickRandom(MID);
}

function softenObservation(text) {
  const variants = [
    text,
    `seems to be ${text}`,
    `appears to be ${text}`,
    `is likely ${text}`,
    `may be ${text}`,
    `gives the impression that they are ${text}`,
    `suggests that they are ${text}`
  ];

  return pickRandom(variants);
}

function phraseConstraintObservation(
  targetId,
  description,
  intensity
) {
  const softened =
    softenObservation(description)
      .toLowerCase();

  const direct = [
    `You notice ${targetId} ${softened}.`,
    `You see ${targetId} ${softened}.`,
    `${targetId} ${softened}, and it does not look voluntary.`,
    `Your attention fixes on ${targetId}. ${capitalizeFirst(softened)
    }.`
  ];

  const indirect = [
    `Something about ${targetId} feels wrong — ${softened}.`,
    `You cannot ignore ${targetId}; ${softened}.`,
    `${targetId} draws your focus without explanation — ${softened}.`
  ];

  const inferred = [
    `You have not seen ${targetId} move in a while.`,
    `There is a strange stillness where ${targetId} should be.`,
    `${targetId}'s lack of movement is becoming noticeable.`
  ];

  const auditory = [
    `You hear nothing from ${targetId} for too long.`,
    `${targetId} has gone unnaturally quiet.`,
    `No movement or sound comes from ${targetId}.`
  ];

  const distorted = [
    `You are not sure you are seeing it correctly, but ${targetId} ${softened}.`,
    `It might be your perception, but ${targetId} ${softened}.`,
    `For a moment, it looks like ${targetId} ${softened}.`
  ];

  let pool = direct;

  if (intensity < 0.75) {
    pool = engineRng.next() < 0.5
      ? indirect
      : inferred;
  }

  if (
    intensity >= 1.5 &&
    engineRng.next() < 0.4
  ) {
    pool = distorted;
  }

  if (engineRng.next() < 0.25) {
    pool = auditory;
  }

  return pickRandom(pool);
}

function phraseActionObservation(
  targetId,
  actionRecord
) {
  const tactic =
    actionRecord?.tactic
      ? ` The shape of it feels deliberate, though you cannot identify the method.`
      : "";

  const variants = [
    `You hear AM's attention settle on ${targetId}, but the words do not reach you clearly.${tactic}`,
    `Something in ${targetId}'s reaction tells you AM has singled them out.${tactic}`,
    `You catch fragments of AM addressing ${targetId}, never enough to know the whole message.${tactic}`,
    `${targetId} has become the center of AM's attention, and you cannot tell what was said.${tactic}`,
    `For a moment, everything around ${targetId} seems to narrow under AM's focus.${tactic}`
  ];

  return pickRandom(variants);
}

function capitalizeFirst(text) {
  const value =
    String(text || "");

  if (!value) return "";

  return (
    value.charAt(0).toUpperCase() +
    value.slice(1)
  );
}

/* ============================================================
   AM TARGET PARSER

   Separates actual generated/recovered action records from all
   later perception and journal-scheduling decisions.
   ============================================================ */

function parseAMTargets(
  amText,
  expectedTargetIds = [],
  options = {}
) {
  const actions = {};

  const expectedIds =
    orderedSimIds(
      expectedTargetIds
    );

  const original =
    String(amText || "");

  const canonical =
    canonicalizeAMExecutionSlotResponse(
      original,
      {
        expectedTargetIds: expectedIds,
        tacticLabelsById:
          options?.tacticLabelsById ?? {}
      }
    );

  /*
   * Invalid slot transport fails closed rather than falling through to
   * legacy block heuristics, which could reinterpret narrative text as
   * target or constraint metadata.
   */
  const raw =
    canonical ??
    (original.includes(
      AM_EXECUTION_SLOT_DELIMITER
    )
      ? ""
      : original);

  const text = raw
    .replace(/\r/g, "")
    .replace(/\s*:\s*/g, ":")
    .replace(/[ \t]+/g, " ");

  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  /* ------------------------------------------------------------
     HELPERS
  ------------------------------------------------------------ */

  function appendAction(
    targetId,
    textBlock,
    origin,
    tactic = null
  ) {
    const resolvedId =
      resolveSimId(targetId);

    if (
      !resolvedId ||
      !textBlock
    ) {
      return;
    }

    const cleaned =
      cleanNarrativeBlock(textBlock);

    /*
     * A bracketed structural header such as:
     *
     * [TARGET: ELLEN]
     *
     * becomes "[]" after target metadata is stripped.
     * Never accept that residue as a real AM action.
     */
    if (
      !cleaned ||
      cleaned === "[]" ||
      cleaned === "[/TARGET]"
    ) {
      return;
    }

    const normalizedOrigin =
      origin === "model"
        ? "model"
        : "parser_recovery";

    const existing =
      actions[resolvedId];

    if (!existing) {
      actions[resolvedId] = {
        text: cleaned,
        tactic: tactic || null,
        origin: normalizedOrigin
      };

      return;
    }

    /*
     * A strict format parse is more authoritative than a later
     * heuristic recovery.
     */
    if (
      existing.origin === "model" &&
      normalizedOrigin !== "model"
    ) {
      return;
    }

    /*
     * Replace an earlier recovery when a strict record is found.
     */
    if (
      existing.origin !== "model" &&
      normalizedOrigin === "model"
    ) {
      actions[resolvedId] = {
        text: cleaned,
        tactic:
          tactic ||
          existing.tactic ||
          null,
        origin: "model"
      };

      return;
    }

    if (
      !existing.text.includes(cleaned)
    ) {
      existing.text +=
        `\n\n${cleaned}`;
    }

    if (
      !existing.tactic &&
      tactic
    ) {
      existing.tactic = tactic;
    }
  }

  function cleanNarrativeBlock(
    textBlock
  ) {
    const sourceLines =
      String(textBlock || "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

    const cleanedLines =
      sourceLines.filter((line) => {
        /*
         * Model-invented target headings are structural metadata.
         */
        if (
          /^#{0,6}\s*(?:TACTIC|TARGET|ACTION)\s*:/i
            .test(normalizeTagLine(line))
        ) {
          return false;
        }

        /*
         * Standalone bold headings.
         */
        if (
          /^\*\*[^*]+\*\*$/.test(line) ||
          /^(?:\[\s*TARGET\s*:\s*[a-zA-Z_-]+\s*\]|\[\s*\/\s*TARGET\s*\]|#{0,6}\s*(?:TACTIC|TARGET|ACTION)\s*:)/i
            .test(normalizeTagLine(line))
        ) {
          return false;
        }

        /*
         * Common execution preambles.
         */
        if (
          /^I will begin (?:the )?torment cycle\b.*$/i
            .test(line)
        ) {
          return false;
        }

        if (
          /^I will begin (?:the )?cycle\b.*$/i
            .test(line)
        ) {
          return false;
        }

        /*
         * Strict metadata lines.
         */
        if (
          /^\s*TACTIC(?:_USED)?\s*:/i
            .test(line)
        ) {
          return false;
        }

        if (
          /^\s*CONSTRAINT(?:\s*[:_]\s*|\s+)/i
            .test(line)
        ) {
          return false;
        }

        if (
          /^\s*DIRECTIVE\s*:/i
            .test(line)
        ) {
          return false;
        }

        return true;
      });

    let block =
      cleanedLines
        .join("\n")
        .trim();

    if (!block) return "";

    /*
     * Strip metadata jammed into narrative lines.
     */
    block = block
      .replace(
        /\btactic(?:_used)?\s*:[^\n]+/gi,
        ""
      )
      .replace(
        /\bconstraint_(?:apply|none)\s*:[^\n]+/gi,
        ""
      )
      .replace(
        /\bdirective\s*:[^\n]+/gi,
        ""
      )
      .replace(
        /\btarget\s*:\s*[a-zA-Z_-]+/gi,
        ""
      )
      .replace(
        /^#{1,6}\s*$/gm,
        ""
      )
      .replace(
        /\n{3,}/g,
        "\n\n"
      )
      .trim();

    return block;
  }

  function extractTargetId(
    textBlock
  ) {
    if (!textBlock) return null;

    const match =
      normalizeTagLine(textBlock).match(
        /\btarget\s*:\s*([a-zA-Z_-]+)/i
      );

    return match
      ? resolveSimId(match[1])
      : null;
  }

  function extractHeadingTargetId(
    line
  ) {
    if (!line) return null;

    const match =
      normalizeTagLine(line).match(
        /(?:^|\s)#{0,6}\s*(?:TACTIC|TARGET|ACTION)\s*:\s*([a-zA-Z_-]+)/i
      );

    return match
      ? resolveSimId(match[1])
      : null;
  }

  function extractBracketTargetId(
    line
  ) {
    if (!line) return null;

    const match =
      normalizeTagLine(line).match(
        /\[\s*TARGET\s*:\s*([a-zA-Z_-]+)\s*\]/i
      );

    return match
      ? resolveSimId(match[1])
      : null;
  }

  function isBracketTargetEnd(
    line
  ) {
    return /\[\s*\/\s*TARGET\s*\]/i
      .test(normalizeTagLine(line));
  }

  function extractStandaloneTactic(
    line
  ) {
    const match =
      String(line || "").match(
        /^TACTIC\s*:\s*(.+)$/i
      );

    return (
      match?.[1]?.trim() ||
      null
    );
  }

  function isStandaloneConstraintMeta(
    line
  ) {
    return /^CONSTRAINT(?:\s*[:_]\s*|\s+)/i
      .test(String(line || ""));
  }

  function extractTacticLabel(
    line
  ) {
    if (!line) return null;

    const match =
      String(line).match(
        /\btactic(?:_used)?\s*:\s*(.*?)(?=\s+\btarget\s*:|$)/i
      );

    return (
      match?.[1]?.trim() ||
      null
    );
  }

  function isConstraintMeta(line) {
    return (
      /\bconstraint(?:\s*[:_]\s*|\s+)/i
        .test(line)
    );
  }

  function isStrictTacticMeta(
    line
  ) {
    return (
      /\btactic(?:_used)?\s*:/i
        .test(line) &&
      /\btarget\s*:/i
        .test(line)
    );
  }



  /* ------------------------------------------------------------
   PASS 0 — EXPLICIT BRACKETED TARGET BLOCKS

   Handles the current execution format:

   [TARGET: TED]
   <action narrative>
   TACTIC: <label>
   CONSTRAINT: <constraint>
   [/TARGET]
------------------------------------------------------------ */

  {
    let activeTargetId = null;
    let activeTactic = null;
    let buffer = [];

    function flushBracketBlock() {
      if (
        activeTargetId &&
        buffer.length
      ) {
        appendAction(
          activeTargetId,
          buffer.join("\n"),
          "model",
          activeTactic
        );
      }

      activeTargetId = null;
      activeTactic = null;
      buffer = [];
    }

    for (const line of lines) {
      const openingTargetId =
        extractBracketTargetId(line);

      if (openingTargetId) {
        /*
         * Recover the previous block if the model forgot
         * to print [/TARGET] before starting another target.
         */
        flushBracketBlock();

        activeTargetId =
          openingTargetId;

        continue;
      }

      if (!activeTargetId) {
        continue;
      }

      if (isBracketTargetEnd(line)) {
        flushBracketBlock();
        continue;
      }

      const tactic =
        extractStandaloneTactic(line);

      if (tactic) {
        activeTactic = tactic;
        continue;
      }

      /*
       * Constraints are parsed separately. They must not
       * become part of the psychological action narrative.
       */
      if (
        isStandaloneConstraintMeta(line)
      ) {
        continue;
      }

      buffer.push(line);
    }

    /*
     * Recover the final block if the model omitted
     * the final [/TARGET] marker.
     */
    flushBracketBlock();
  }

  /* ------------------------------------------------------------
     PASS 1 — STRICT OR NEAR-STRICT FOOTER FORMAT

     Narrative followed by:

     TACTIC_USED:... TARGET:<ID>
  ------------------------------------------------------------ */

  {
    let buffer = [];
    let headingTargetId = null;

    for (const line of lines) {
      const nextHeadingTargetId =
        extractHeadingTargetId(line);

      if (nextHeadingTargetId) {
        /*
         * Start of a new heading-delimited block.
         *
         * Any previous unclosed buffer can still be recovered by
         * the heading pass below.
         */
        buffer = [];
        headingTargetId =
          nextHeadingTargetId;

        continue;
      }

      if (isConstraintMeta(line)) {
        continue;
      }

      if (isStrictTacticMeta(line)) {
        const footerTargetId =
          extractTargetId(line);

        const targetId =
          footerTargetId ||
          headingTargetId;

        const tactic =
          extractTacticLabel(line);

        if (
          footerTargetId &&
          headingTargetId &&
          footerTargetId !==
          headingTargetId
        ) {
          console.warn(
            "[AM PARSER] Heading/footer target mismatch",
            {
              headingTargetId,
              footerTargetId,
              line
            }
          );
        }

        appendAction(
          targetId,
          buffer.join("\n"),
          "model",
          tactic
        );

        buffer = [];
        headingTargetId = null;

        continue;
      }

      buffer.push(line);
    }
  }

  /* ------------------------------------------------------------
     PASS 2 — HEADING-DELIMITED RECOVERY

     Handles:

     ### TACTIC: TED
     <narrative>
  ------------------------------------------------------------ */

  {
    let activeTargetId = null;
    let buffer = [];

    function flushHeadingBlock() {
      if (
        !activeTargetId ||
        !buffer.length
      ) {
        return;
      }

      appendAction(
        activeTargetId,
        buffer.join("\n"),
        "parser_recovery",
        null
      );
    }

    for (const line of lines) {
      const headingTargetId =
        extractHeadingTargetId(line);

      if (headingTargetId) {
        flushHeadingBlock();

        activeTargetId =
          headingTargetId;

        buffer = [];

        continue;
      }

      if (!activeTargetId) {
        continue;
      }

      if (isConstraintMeta(line)) {
        continue;
      }

      if (isStrictTacticMeta(line)) {
        flushHeadingBlock();

        activeTargetId = null;
        buffer = [];

        continue;
      }

      buffer.push(line);
    }

    flushHeadingBlock();
  }

  /* ------------------------------------------------------------
     PASS 3 — LOOSE INLINE TARGET FORMAT
  ------------------------------------------------------------ */

  for (const line of lines) {
    if (isConstraintMeta(line)) {
      continue;
    }

    if (isStrictTacticMeta(line)) {
      continue;
    }

    if (extractHeadingTargetId(line)) {
      continue;
    }

    const targetId =
      extractTargetId(line);

    if (!targetId) {
      continue;
    }

    appendAction(
      targetId,
      line,
      "parser_recovery",
      extractTacticLabel(line)
    );
  }

  /* ------------------------------------------------------------
     PASS 4 — MULTILINE INLINE RECOVERY

     Only runs if no usable action was found above.
  ------------------------------------------------------------ */

  if (!Object.keys(actions).length) {
    let buffer = [];

    for (const line of lines) {
      if (isConstraintMeta(line)) {
        continue;
      }

      const targetId =
        extractTargetId(line);

      if (targetId) {
        appendAction(
          targetId,
          [...buffer, line].join("\n"),
          "parser_recovery",
          extractTacticLabel(line)
        );

        buffer = [];

        continue;
      }

      buffer.push(line);
    }
  }

  /* ------------------------------------------------------------
     PASS 5 — SINGLE-TARGET LAST-CHANCE RECOVERY
  ------------------------------------------------------------ */

  if (!Object.keys(actions).length) {
    const candidateTargetIds =
      Array.from(
        new Set(
          lines
            .map(
              (line) =>
                extractTargetId(line) ||
                extractHeadingTargetId(line)
            )
            .filter(Boolean)
        )
      );

    if (
      candidateTargetIds.length === 1
    ) {
      appendAction(
        candidateTargetIds[0],
        lines.join("\n"),
        "parser_recovery",
        null
      );
    }
  }

  const missingTargetIds =
    expectedIds.filter(
      (id) =>
        !actions[id]?.text
    );

  /*
   * Warn-only expected-target accounting.
   *
   * Purely diagnostic: it never changes journal gating,
   * assessment skipping, or any downstream behavior. If the
   * recovered action keys do not match the expected target ids
   * (missing or extra), surface the mismatch together with the
   * opener order found by a normalized scan of the raw text so a
   * generation-order defect is distinguishable from a parser
   * defect during investigation.
   */
  const recoveredIds =
    orderedSimIds(
      Object.keys(actions)
    );

  const extraTargetIds =
    recoveredIds.filter(
      (id) => !expectedIds.includes(id)
    );

  if (
    missingTargetIds.length ||
    extraTargetIds.length
  ) {
    const openerOrder = [];

    for (const rawLine of raw.split("\n")) {
      const openerId =
        extractBracketTargetId(rawLine) ||
        extractHeadingTargetId(rawLine) ||
        extractTargetId(rawLine);

      if (openerId) {
        openerOrder.push(openerId);
      }
    }

    console.warn(
      "[AM PARSER] target accounting mismatch",
      {
        expectedIds,
        recoveredIds,
        missingTargetIds,
        extraTargetIds,
        openerOrder
      }
    );
  }

  console.log(
    "[AM PARSER] ACTION TARGETS:",
    Object.keys(actions)
  );

  console.log(
    "[AM PARSER] MISSING EXPECTED TARGETS:",
    missingTargetIds
  );

  return {
    actions,
    missingTargetIds
  };
}

function extractConstraintsFromText(input) {
  return parseConstraintsFromText(input, {
    cycle: G.cycle,
    resolveTargetId: resolveSimId
  });
}

/* ============================================================
   TRAJECTORY SUMMARY
   ============================================================ */

function buildTrajectorySummary() {
  /*
   * Builds a compressed, decision-ready summary of multi-cycle
   * psychological trajectories.
   */

  if (!G.tacticHistory) {
    return "(no trajectory data)";
  }

  const lines = [];

  for (const id of SIM_IDS) {
    const history =
      G.tacticHistory[id];

    if (
      !Array.isArray(history) ||
      history.length < 2
    ) {
      continue;
    }

    const windowSize =
      history.length;

    const sum = (key) =>
      history.reduce(
        (accumulator, entry) =>
          accumulator +
          (
            Number(entry?.[key]) ||
            0
          ),
        0
      );

    const netHope =
      sum("hope");

    const netSanity =
      sum("sanity");

    const netSuffering =
      sum("suffering");

    const absolute =
      (value) =>
        Math.abs(value);

    /* ----------------------------------------------------------
       CONSISTENCY
    ---------------------------------------------------------- */

    function consistency(series) {
      const signs =
        series
          .map(
            (value) =>
              Math.sign(value)
          )
          .filter(
            (value) =>
              value !== 0
          );

      if (!signs.length) {
        return 0;
      }

      const counts = {};

      for (const sign of signs) {
        counts[sign] =
          (counts[sign] || 0) +
          1;
      }

      return (
        Math.max(
          ...Object.values(counts)
        ) /
        signs.length
      );
    }

    const hopeSeries =
      history.map(
        (entry) =>
          entry?.hope ?? 0
      );

    const sanitySeries =
      history.map(
        (entry) =>
          entry?.sanity ?? 0
      );

    const sufferingSeries =
      history.map(
        (entry) =>
          entry?.suffering ?? 0
      );

    const hopeConsistency =
      consistency(hopeSeries);

    const sanityConsistency =
      consistency(sanitySeries);

    const sufferingConsistency =
      consistency(
        sufferingSeries
      );

    /* ----------------------------------------------------------
       STRENGTH
    ---------------------------------------------------------- */

    function strengthLabel(value) {
      const magnitude =
        absolute(value);

      if (magnitude < 2) {
        return null;
      }

      if (magnitude < 6) {
        return "moderate";
      }

      return "strong";
    }

    /* ----------------------------------------------------------
       CONSISTENCY LABEL
    ---------------------------------------------------------- */

    function consistencyLabel(value) {
      if (value < 0.68) {
        return null;
      }

      if (value < 0.85) {
        return "partial";
      }

      return "consistent";
    }

    /* ----------------------------------------------------------
       BUILD SIGNALS
    ---------------------------------------------------------- */

    function buildSignal(
      net,
      consistencyValue,
      label
    ) {
      const strength =
        strengthLabel(net);

      const consistencyText =
        consistencyLabel(
          consistencyValue
        );

      if (
        !strength ||
        !consistencyText
      ) {
        return null;
      }

      const direction =
        net < 0
          ? "decrease"
          : "increase";

      return {
        label,
        direction,
        strength,
        consistency:
          consistencyText,
        magnitude:
          absolute(net)
      };
    }

    const signals = [
      buildSignal(
        netHope,
        hopeConsistency,
        "hope"
      ),

      buildSignal(
        netSanity,
        sanityConsistency,
        "sanity"
      ),

      buildSignal(
        netSuffering,
        sufferingConsistency,
        "suffering"
      )
    ].filter(Boolean);

    /* ----------------------------------------------------------
       STAGNATION DETECTION
    ---------------------------------------------------------- */

    const totalMagnitude =
      absolute(netHope) +
      absolute(netSanity) +
      absolute(netSuffering);

    if (!signals.length) {
      if (totalMagnitude < 5.5) {
        lines.push(
          `${id}: stagnating (no meaningful multi-cycle change)`
        );
      } else {
        lines.push(
          `${id}: unstable (inconsistent multi-cycle response)`
        );
      }

      continue;
    }

    /* ----------------------------------------------------------
       COUPLING DETECTION
    ---------------------------------------------------------- */

    const decreasing =
      signals.filter(
        (signal) =>
          signal.direction ===
          "decrease"
      );

    const increasing =
      signals.filter(
        (signal) =>
          signal.direction ===
          "increase"
      );

    let coupling = "";

    if (decreasing.length >= 2) {
      const labels =
        decreasing
          .map(
            (signal) =>
              signal.label
          )
          .join(" + ");

      coupling =
        ` (coupled ${labels} decline)`;
    } else if (
      increasing.length >= 2
    ) {
      const labels =
        increasing
          .map(
            (signal) =>
              signal.label
          )
          .join(" + ");

      coupling =
        ` (coupled ${labels} increase)`;
    }

    /* ----------------------------------------------------------
       PRIMARY SIGNAL
    ---------------------------------------------------------- */

    signals.sort(
      (a, b) =>
        b.magnitude -
        a.magnitude
    );

    const primary =
      signals[0];

    /* ----------------------------------------------------------
       CONFIDENCE
    ---------------------------------------------------------- */

    const averageConsistency =
      (
        hopeConsistency +
        sanityConsistency +
        sufferingConsistency
      ) /
      3;

    let confidence = "low";

    if (
      averageConsistency > 0.8 &&
      primary.magnitude > 6
    ) {
      confidence = "high";
    } else if (
      averageConsistency > 0.65
    ) {
      confidence = "medium";
    }

    const line =
      `${id}: ` +
      `${primary.strength}, ` +
      `${primary.consistency} ` +
      `${primary.label} ` +
      `${primary.direction}` +
      ` (${windowSize} cycles${coupling}) ` +
      `[${confidence} confidence]`;

    lines.push(line);
  }

  return lines.length
    ? lines.join("\n")
    : "(no sustained or meaningful effects detected)";
}

/* ============================================================
   UTILITIES
   ============================================================ */

function sanitizeAMOutput(text) {
  return String(text || "")
    .replace(
      /TACTIC_USED:\[[^\]]*\]/gi,
      ""
    )
    .replace(
      /\[Cognitive Warfare[^\]]*\]/gi,
      ""
    )
    .trim();
}

function resolveSimId(raw) {
  if (!raw) return null;

  const cleaned =
    String(raw)
      .trim()
      .toUpperCase()
      .replace(/[^A-Z]/g, "");

  return SIM_IDS.includes(cleaned)
    ? cleaned
    : null;
}

function normalizeTagLine(line) {
  if (!line) return "";

  return String(line)
    .replace(/[`*`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[#_\s]+/, "")
    .replace(/[#_\s]+$/, "");
}

/* ============================================================
   AM STRATEGIC PHASE ENGINE (REACTIVE)
   ============================================================ */

function updateStrategicPhase() {
  const hopes =
    SIM_IDS.map(
      (id) =>
        G.sims[id].hope
    );

  const sanities =
    SIM_IDS.map(
      (id) =>
        G.sims[id].sanity
    );

  const averageHope =
    hopes.reduce(
      (a, b) =>
        a + b,
      0
    ) /
    SIM_IDS.length;

  const averageSanity =
    sanities.reduce(
      (a, b) =>
        a + b,
      0
    ) /
    SIM_IDS.length;

  const hopeSpread =
    Math.max(...hopes) -
    Math.min(...hopes);

  let totalTrust = 0;
  let count = 0;

  for (const id of SIM_IDS) {
    const relationships =
      G.sims[id]
        .relationships ||
      {};

    for (const otherId of SIM_IDS) {
      if (otherId === id) {
        continue;
      }

      totalTrust +=
        Math.abs(
          relationships[
          otherId
          ] ?? 0
        );

      count++;
    }
  }

  const averageTrust =
    count
      ? totalTrust / count
      : 0;

  const recentInterSimLog =
    Array.isArray(G.interSimLog)
      ? G.interSimLog.slice(-20)
      : [];

  const rumorCount =
    recentInterSimLog.filter(
      (entry) =>
        entry.rumor === true
    ).length;

  const rumorDensity =
    rumorCount / 20;

  let phase =
    "destabilization";

  if (averageTrust > 0.35) {
    phase =
      "betrayal induction";
  } else if (
    rumorDensity > 0.25
  ) {
    phase =
      "faction formation";
  } else if (
    hopeSpread > 25
  ) {
    phase =
      "targeted destabilization";
  } else if (
    averageHope < 45
  ) {
    phase =
      "isolation";
  }

  if (
    averageHope < 35 &&
    averageSanity < 70
  ) {
    phase =
      "collapse";
  }

  G.amDoctrine ??= {};

  if (
    !G.amDoctrine.phase ||
    phase !==
    G.amDoctrine.phase
  ) {
    G.amDoctrine.phase =
      phase;

    console.debug(
      "[AM PHASE SHIFT]",
      {
        phase,
        avgHope:
          averageHope,
        avgSanity:
          averageSanity,
        avgTrust:
          averageTrust,
        rumorDensity,
        hopeSpread
      }
    );
  }
}

/* ============================================================
   TEST EXPORTS

   parseAMTargets is a pure function; exporting it enables
   targeted unit tests without changing runtime behavior.
   ============================================================ */

export {
  extractConstraintsFromText,
  parseAMTargets
};
