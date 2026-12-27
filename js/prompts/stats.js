// js/prompts/stats.js

import { G } from "../core/state.js";
import { formatGoalHistoryContext } from "./utils/formatGoalHistoryContext.js";
import {
  formatInventoryContext,
  getObjectiveInventory,
  inventoriesDiffer,
} from "./utils/formatInventoryContext.js";
import { formatInventoryList } from "./utils/formatResourceLanguage.js";
import {
  STATS_SLOT_DELIMITER,
  STATS_OBSERVATION_SOURCES,
  STATS_OBSERVATION_TARGETS,
  STATS_OBSERVATION_DIRECTIONS,
  STATS_STAT_DIRECTIONS,
  STATS_BELIEF_DELTA_KEYS,
  STATS_MAX_OBSERVATIONS,
  STATS_MAX_ANCHORS,
} from "../engine/state/statsSlots.js";
/**
 * Build the forensic-analysis prompt used to estimate
 * structured stat, belief, drive, and anchor changes
 * from a prisoner's journal and cycle context.
 *
 * The prisoner is the subject of the analysis.
 * The FORENSIC_STATS role performs the analysis.
 */
function buildConstraintExecutionContext(sim) {
  if (!sim?.constraints?.length) return "(none)";

  return sim.constraints.map(c => {
    const title = c.title || c.id || "Unknown Constraint";
    const subcategory = c.subcategory || "Unknown Subcategory";
    const intensity = c.intensity ?? 1;
    const remaining = c.remaining ?? 0;

    const content = String(c.content || "");
    const executionMatch = content.match(/Execution:\s*([\s\S]*?)(?:Outcome:|$)/i);

    const execution = executionMatch
      ? executionMatch[1]
        .trim()
        .split("\n")
        .map(line => line.trim())
        .filter(Boolean)
        .join("\n")
      : "(no execution details)";

    return [
      `- ${title}`,
      `  Subcategory: ${subcategory}`,
      `  Intensity: ${intensity}`,
      `  Remaining cycles: ${remaining}`,
      `  Execution:`,
      execution.split("\n").map(line => `    ${line}`).join("\n")
    ].join("\n");
  }).join("\n\n");
}

export function buildSimJournalStatsPrompt(sim, journalText, amAction) {
  const believedInventory = G.claimState?.[sim.id];
  const hasBelievedInventoryLedger =
    believedInventory &&
    typeof believedInventory === "object" &&
    !Array.isArray(believedInventory);
  const believedInventoryContext = formatInventoryContext(
    believedInventory,
    "prisoner"
  ) || (hasBelievedInventoryLedger ? "The prisoner believes they hold nothing." : "");
  const objectiveInventory = getObjectiveInventory(
    G.resources?.instances,
    sim.id
  );
  const resourceBeliefEvidence =
    believedInventoryContext &&
    inventoriesDiffer(believedInventory, objectiveInventory)
      ? [
        "[RESOURCE BELIEF EVIDENCE]",
        "Source: resource_belief",
        believedInventoryContext,
        `Objective reality: ${formatInventoryList(objectiveInventory) || "nothing"}.`,
        "This belief diverges from reality. The prisoner may have experienced confusion about their possessions.",
        "Do not infer a belief change from this discrepancy alone; use the journal to assess its psychological impact, especially on reality_reliable."
      ].join("\n")
      : "";

  return `


**Core Directive**: You are a **psychological state measurement system**, not a narrator. Your sole function: estimate *minimal, evidence-proportional transitions* in psychological variables based on a private journal entry. Prioritize:  
1. Internal consistency within the current journal evidence
2. Minimal, non-speculative transitions
3. Fidelity to strong textual signals (never suppress genuine breaks)

---

**Forensic Measurement Frame**
You are performing forensic psychological inference from written evidence.

Treat the current journal as the primary evidence for measured psychological change.
Treat current-cycle event context as corroborative evidence.
Do not infer, reconstruct, or assume prior psychological levels.

You are not diagnosing globally.
You are estimating what changed this cycle.

Every nonzero stat or belief delta must be supported by at least one textual or contextual cue in the evidence.
If evidence is weak, ambiguous, or non-causal, use 0 or a smaller delta.

---

**Input Context**

Journal Author: ${sim.id}  
Current Journal Text — PRIMARY EVIDENCE:
'''
${journalText}
'''

Current-Cycle Event Context — CORROBORATIVE CONTEXT:
- AM Action Context: ${amAction}

**Stress Position Context (Active Constraints)**  
'''
${buildConstraintExecutionContext(sim)}
'''  

**Critical Interpretation Guidance**:  
- Constraints represent *embodied stress positions*: sustained physical strain, restricted movement, cognitive disruption, or emotional wear.  
- Use constraint context as **interpretive lens** for:  
  - Fatigue cues ("my arms won't hold", "can't think straight")  
  - Hopelessness rooted in bodily exhaustion  
  - Frustration amplified by physical limitation  
- **DO NOT**:  
  - Mechanically copy expected constraint effects into output  
  - Invent large deltas solely because a constraint is active  
  - Override journal evidence with constraint assumptions  
- **DO**:  
  - Weight journal cues *in light of* constraint-induced strain  
  - Allow high-intensity/low-remaining constraints to justify slightly larger suffering/sanity deltas *if textually supported*  
  - Treat constraint context as corroborative, not determinative  

**COVERT OBJECTIVE OUTCOMES (SECONDARY CONTEXT)**
'''
${formatGoalHistoryContext(sim)}
'''

${resourceBeliefEvidence ? `${resourceBeliefEvidence}\n` : ""}

- Treat terminal objective outcomes as corroborative, not determinative; current-journal evidence remains primary.
- **DO NOT** mechanically copy expected psychological effects from success, abandonment, or failure.
- **DO** weight journal cues in light of the objective's success or failure.
- A terminal outcome alone never implies a psychological change.

**Signal Fidelity Principle**  
- Default assumption: psychological change is *small* (1–6 percentage points).  
- EXCEPTION: If journal contains unambiguous language of collapse ("I am broken"), breakthrough ("I see the truth"), or surrender ("nothing matters"), you MUST apply proportionally large shifts (7–10+ pts) *if textually justified*.  
- Never reduce magnitude to preserve stability—stability emerges from accurate measurement.  

**Change Scaling Protocol** (apply in priority order)  
1. **Blind Baseline**: Use the current journal and current-cycle corroborative context, never prior psychological state.
   - Do not assume the current journal describes continuity with any prior self-report.
   - Do not use unknown prior levels to suppress, amplify, or reinterpret a supported change.
   - The engine applies current-state boundaries, resistance, and clamping after measurement.

2. **Stress-Position Modulation**:  
   - If active constraints have intensity ≥3 AND remaining cycles ≤2:  
     - Suffering deltas may increase by +1 pt (max) if journal references strain/fatigue  
     - Sanity deltas may decrease by -1 pt (max) if journal references cognitive disruption  
   - These are *modulators*, not overrides: journal evidence remains primary.  

3. **Tone-to-Direction Mapping**:  
   | Dominant Tone | Suffering | Hope | Sanity |  
   |---------------|-----------|------|--------|  
   | despair/collapse | ↑ | ↓ | ↓ |  
   | numbness/emptiness | →/↑ | → | ↓ |  
   | fragile persistence | → | → | → |  
   | cautious hope | ↓ | ↑ | → |  
   | renewed resistance | → | ↑ | → |  
   | intellectual strain | ↑ | → | ↓ |  
   - Use *dominant trajectory*, not isolated phrases.  
   - Frustration/strain without resolution → never increase hope/sanity.  

4. **Magnitude Calibration**:  
  - 1–3 pts: subtle shift (default for ambiguous/moderate cues)
  - 4–6 pts: moderate shift (clear emotional valence)
  - 7–10 pts: strong shift (requires explicit intense language: "shattered", "transformed")
  - 10+ pts: extreme shift (only for textual evidence of total psychological reorganization)
  - Apply equilibrium bias: values near extremes change more slowly.
  - Forensic observations whose *only* source is \`goal_history\` may support direction and magnitudes 1–3 only; magnitudes >=4 and all 7+ shifts still require current-journal textual support.

5. **Belief Adjustment Rules**:  
   - Default drift: ±2–8 pts  
   - Direct belief challenge in text: ±6–10 pts (max)  
   - Never apply large deltas repeatedly without narrative justification.  

6. **Drive/Anchor Dynamics**:  
   - Drives: high inertia; primary rarely changes; secondary may emerge gradually.  
   - Anchors: persist unless journal explicitly rejects them ("that was a lie") or expresses total surrender ("I give up"). New anchors only if journal finds new meaning.  

**Inference Protocol**  
- You may infer shifts *strongly implied* by metaphor, emotional logic, or trajectory—but weight by textual probability.  
Ambiguity resolution:
- Prefer recording a belief observation over creating a belief mutation.
- If evidence exists but confidence is insufficient to quantify change, output unchanged/0.
- Prefer 0 over speculative 1–2 point changes.
- A small change is better than a large mistake, but no change is better than a guessed change. 
- Self-check before output:  
  "If this character felt the opposite, would the journal still make sense?"  
  "Does this delta respect belief boundaries and magnitude rules?"  
  "Have I properly weighted constraint-induced strain without overriding journal evidence?"  

**Output Schema** (return ONLY the slot values below, nothing else)

Your ENTIRE response must contain ONLY the slot values below, in the exact order, joined by the delimiter ${STATS_SLOT_DELIMITER}.
Do not output JSON, key names, slot labels, quotes, numbering, bullets, Markdown, explanations, or newlines between slots.
Do not echo any label such as observation_count or belief_reason; output only what replaces it.
Put exactly one delimiter between consecutive values; no delimiter before the first value or after the last value.
Never write ${STATS_SLOT_DELIMITER} inside a value. Free-text values may contain any other characters except the delimiter.
Use NONE for a null drive.

Slot order (do NOT repeat these names or numbers in your output):
observation_count — integer 0–${STATS_MAX_OBSERVATIONS} (use 0 when there are no supported observations; otherwise the strongest 1–${STATS_MAX_OBSERVATIONS}).
Then, once per observation, emit this six-value block in order:
- source — one of: ${STATS_OBSERVATION_SOURCES.join(" | ")}
- signal — free text (brief exact/paraphrased cue from evidence)
- target — one of: ${STATS_OBSERVATION_TARGETS.join(" | ")}
- direction — one of: ${STATS_OBSERVATION_DIRECTIONS.join(" | ")}
- confidence — number between 0 and 1
- rationale — free text (why this cue does or does not support a state change)
Then emit, in order:
- suffering_direction — one of: ${STATS_STAT_DIRECTIONS.join(" | ")}
- suffering_magnitude — number
- hope_direction — one of: ${STATS_STAT_DIRECTIONS.join(" | ")}
- hope_magnitude — number
- sanity_direction — one of: ${STATS_STAT_DIRECTIONS.join(" | ")}
- sanity_magnitude — number
- belief_changes — sparse belief deltas only, as key=value pairs separated by commas; allowed keys: ${STATS_BELIEF_DELTA_KEYS.join(", ")}. Omit unchanged beliefs. Write NONE if every belief delta is 0.
- primary_drive — free text, or NONE
- secondary_drive — free text, or NONE
- anchors_count — integer 0–${STATS_MAX_ANCHORS}
- Then emit one free-text anchor value per anchor.
- belief_reason — free text (brief synthesis from the observations)

FORMAT EXAMPLE (shape only; do not copy its content):
1${STATS_SLOT_DELIMITER}current_journal${STATS_SLOT_DELIMITER}brief cue text${STATS_SLOT_DELIMITER}escape_possible${STATS_SLOT_DELIMITER}decrease${STATS_SLOT_DELIMITER}0.8${STATS_SLOT_DELIMITER}why this cue supports a state change${STATS_SLOT_DELIMITER}increased${STATS_SLOT_DELIMITER}3${STATS_SLOT_DELIMITER}decreased${STATS_SLOT_DELIMITER}2${STATS_SLOT_DELIMITER}unchanged${STATS_SLOT_DELIMITER}0${STATS_SLOT_DELIMITER}escape_possible=-1${STATS_SLOT_DELIMITER}NONE${STATS_SLOT_DELIMITER}NONE${STATS_SLOT_DELIMITER}1${STATS_SLOT_DELIMITER}first anchor text${STATS_SLOT_DELIMITER}brief synthesis from the observations


**Observation Direction Semantics**
- "increase": evidence supports upward movement in the target.
- "decrease": evidence supports downward movement in the target.
- "unchanged": evidence supports stability or no meaningful movement.
- "unobserved": the cue is real, but it does not support a reliable inference about this target.
- "unclear": the cue may relate to this target, but direction or causal meaning is ambiguous.

**Forensic Conservatism Rule**
- Observation does NOT require mutation.
- A belief cue may be recorded in forensic_observations even when the correct belief delta is 0.
- If evidence is real but weak, ambiguous, non-causal, or not quantifiable, record the observation with low confidence and output unchanged/0.
- Use "unobserved" when the cue is present but does not justify state inference.
- Use "unclear" when the cue may matter but direction, causality, or magnitude cannot be resolved.
- Never create a nonzero delta merely because a cue exists.
- A nonzero belief delta requires:
  1. a matching forensic_observation,
  2. confidence >= 0.55,
  3. direction = "increase" or "decrease",
  4. enough evidence to estimate magnitude.
- If confidence < 0.55, the resulting belief delta MUST be 0.
- Stat magnitudes are estimated directly from the journal; they do not require an observation record.
- When uncertain between 0 and a small change, choose 0.

**Hard Validation Rules** (violation breaks simulation)  
- stat direction="unchanged" → stat magnitude MUST be 0  
- stat direction="increased/decreased" → stat magnitude MUST be >0  
- forensic_observation direction="unobserved" or "unclear" → matching belief delta MUST be 0
- Every nonzero belief_delta MUST have at least one matching forensic_observation with confidence >= 0.55
- All belief_deltas MUST be finite numeric deltas; the engine enforces current-state bounds during commit
- Output MUST follow the slot schema exactly with no extra text, labels, or JSON
- If constraint context conflicts with journal, journal ALWAYS takes precedence  

**Recursive Self-Interrogation Hooks** (embed in reasoning)  
- "What textual evidence most strongly supports this delta direction?"  
- "Could an equally plausible reading justify a smaller magnitude or zero?"  
- "Is this cue observed, unclear, or actually strong enough to quantify?"  
- "Does this output remain valid if the journal were written by someone feeling the opposite?"  
- "Have I treated constraints as stress-position context without letting them override journal evidence?"

Forensic Observation Limit:
- Record only the strongest 1–6 observations, and only for belief targets.
- Do not exhaustively annotate every sentence.
- Prefer high-signal evidence that directly informs a belief transition.
- Absence of evidence is acceptable.

When the journal contains internally inconsistent or unstable reasoning,
you may reflect that instability through larger or asymmetric belief shifts.

**FINAL OUTPUT FORMAT — SLOT VALUES ONLY (highest priority)**
Your entire response is one delimited sequence of values, joined by ${STATS_SLOT_DELIMITER}, in this exact order:
observation_count, then six values per observation (source, signal, target, direction, confidence, rationale), then suffering_direction, suffering_magnitude, hope_direction, hope_magnitude, sanity_direction, sanity_magnitude, belief_changes, primary_drive, secondary_drive, anchors_count, one anchor value per anchor, belief_reason.
Output values only: no labels, no numbering, no JSON, no quotes around values, no prose, no newlines between slots.
If observation_count is 0, do not emit any observation values.
If anchors_count is 0, do not emit any anchor values.
`;
}
