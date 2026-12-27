// js/tests/scratchpadCommsSlots.test.mjs
//
// Coverage for the engine-owned scratchpad comms slot transport.
//
// The model emits only semantic slot values joined by a reserved
// delimiter. The canonicalizer reassembles the XML-like
// SCRATCHPAD_UPDATES transport so the existing repair -> parse ->
// validate -> commit pipeline sees the shape it saw before.

import { strict as assert } from "node:assert";
import test from "node:test";

import {
  SCRATCHPAD_SLOT_DELIMITER,
  SCRATCHPAD_SLOT_OPERATION_FIELDS,
  canonicalizeScratchpadCommsSlotResponse,
} from "../engine/scratchpad/comms/slots.js";
import {
  repairScratchpadCommsOutput,
} from "../engine/scratchpad/comms/repair.js";
import {
  parseScratchpadCommsOutput,
} from "../engine/scratchpad/comms/parse.js";
import {
  validateScratchpadCommsOperations,
} from "../engine/scratchpad/comms/validate.js";

function slot(values) {
  return values.join(SCRATCHPAD_SLOT_DELIMITER);
}

function parseViaRepair(input) {
  const repairResult = repairScratchpadCommsOutput(input);
  const parsedResult = parseScratchpadCommsOutput(repairResult.repaired);
  return { repairResult, parsedResult };
}

test("slot operation field table matches the documented per-operation order", () => {
  assert.deepEqual({
    NOTE: [...SCRATCHPAD_SLOT_OPERATION_FIELDS.NOTE],
    OTHER: [...SCRATCHPAD_SLOT_OPERATION_FIELDS.OTHER],
    SCORE: [...SCRATCHPAD_SLOT_OPERATION_FIELDS.SCORE],
    QUESTION: [...SCRATCHPAD_SLOT_OPERATION_FIELDS.QUESTION],
    QUESTION_RESOLVE: [...SCRATCHPAD_SLOT_OPERATION_FIELDS.QUESTION_RESOLVE],
    PREDICTION: [...SCRATCHPAD_SLOT_OPERATION_FIELDS.PREDICTION],
    PREDICTION_RESOLVE: [...SCRATCHPAD_SLOT_OPERATION_FIELDS.PREDICTION_RESOLVE],
    CHANNEL: [...SCRATCHPAD_SLOT_OPERATION_FIELDS.CHANNEL],
    RESOURCE_CLAIM: [...SCRATCHPAD_SLOT_OPERATION_FIELDS.RESOURCE_CLAIM],
  }, {
    NOTE: ["ref", "confidence", "text"],
    OTHER: ["target", "field", "confidence", "refs", "text"],
    SCORE: ["target", "field", "value", "confidence", "refs", "text"],
    QUESTION: ["about", "priority", "refs", "text"],
    QUESTION_RESOLVE: ["about", "resolution", "refs", "text"],
    PREDICTION: ["about", "confidence", "withinCycles", "refs", "text"],
    PREDICTION_RESOLVE: ["about", "withinCycles", "outcome", "rationale", "refs", "text"],
    CHANNEL: ["channel", "field", "value", "confidence", "refs", "text"],
    RESOURCE_CLAIM: ["about", "definition", "quantity", "confidence", "ref"],
  });
});

test("operation_count 0 canonicalizes to NO_UPDATE", () => {
  assert.equal(
    canonicalizeScratchpadCommsSlotResponse("0"),
    "<SCRATCHPAD_UPDATES><NO_UPDATE/></SCRATCHPAD_UPDATES>"
  );
  assert.equal(
    canonicalizeScratchpadCommsSlotResponse(slot(["0"])),
    "<SCRATCHPAD_UPDATES><NO_UPDATE/></SCRATCHPAD_UPDATES>"
  );

  const { parsedResult } = parseViaRepair("0");
  assert.equal(parsedResult.status, "success");
  assert.equal(parsedResult.noUpdate, true);
  assert.deepEqual(
    parsedResult.operations.map((operation) => operation.tag),
    ["NO_UPDATE"]
  );
});

test("NOTE slot transport round-trips attributes, text, and XML escaping", () => {
  const text = slot([
    "1",
    "NOTE",
    "C0-M000001",
    "0.5",
    "Literal <tag> & \"quoted\" text.",
  ]);

  const canonical = canonicalizeScratchpadCommsSlotResponse(text);
  assert.ok(canonical.includes("<NOTE ref=\"C0-M000001\" confidence=\"0.5\">"));
  assert.ok(canonical.includes("&lt;tag&gt;"));
  assert.ok(canonical.includes("&amp;"));
  assert.ok(canonical.includes("&quot;quoted&quot;"));

  const { repairResult, parsedResult } = parseViaRepair(text);
  assert.deepEqual(repairResult.changes, ["canonicalized_slot_transport"]);
  assert.equal(parsedResult.status, "success");
  assert.equal(parsedResult.operations.length, 1);

  const [operation] = parsedResult.operations;
  assert.equal(operation.tag, "NOTE");
  assert.equal(operation.attributes.ref, "C0-M000001");
  assert.equal(operation.attributes.confidence, "0.5");
  assert.equal(operation.text, "Literal <tag> & \"quoted\" text.");
});

test("every substantive operation maps its slots to the legacy XML shape", () => {
  const text = slot([
    "8",
    "OTHER", "ELLEN", "perceivedGoal", "0.7", "C0-M000001, C0-M000002", "She wants to leave.",
    "SCORE", "ELLEN", "predictability", "0.4", "0.6", "C0-M000001", "She reacts consistently.",
    "QUESTION", "ELLEN", "medium", "C0-M000001", "Did Ellen receive the message?",
    "QUESTION_RESOLVE", "ELLEN", "She confirmed it.", "C0-M000001", "Did Ellen receive the message?",
    "PREDICTION", "ELLEN", "0.8", "3", "C0-M000001", "She will answer.",
    "PREDICTION_RESOLVE", "ELLEN", "3", "confirmed", "She answered.", "C0-M000001", "She will answer.",
    "CHANNEL", "private", "visibleToAM", "true", "0.6", "C0-M000001", "AM read the message.",
    "RESOURCE_CLAIM", "TED", "cigarette", "2", "0.9", "C0-M000001",
  ]);

  const { parsedResult } = parseViaRepair(text);
  assert.equal(parsedResult.status, "success");
  assert.equal(parsedResult.operations.length, 8);

  const byTag = Object.fromEntries(
    parsedResult.operations.map((operation) => [operation.tag, operation])
  );

  assert.equal(byTag.OTHER.attributes.target, "ELLEN");
  assert.equal(byTag.OTHER.attributes.field, "perceivedGoal");
  assert.equal(byTag.OTHER.attributes.refs, "C0-M000001, C0-M000002");
  assert.equal(byTag.OTHER.text, "She wants to leave.");

  assert.equal(byTag.SCORE.attributes.value, "0.4");
  assert.equal(byTag.SCORE.text, "She reacts consistently.");

  assert.equal(byTag.QUESTION.attributes.priority, "medium");
  assert.equal(byTag.QUESTION.text, "Did Ellen receive the message?");

  assert.equal(byTag.QUESTION_RESOLVE.attributes.resolution, "She confirmed it.");
  assert.equal(byTag.QUESTION_RESOLVE.text, "Did Ellen receive the message?");

  assert.equal(byTag.PREDICTION.attributes.withinCycles, "3");
  assert.equal(byTag.PREDICTION.text, "She will answer.");

  assert.equal(byTag.PREDICTION_RESOLVE.attributes.outcome, "confirmed");
  assert.equal(byTag.PREDICTION_RESOLVE.attributes.rationale, "She answered.");
  assert.equal(byTag.PREDICTION_RESOLVE.text, "She will answer.");

  assert.equal(byTag.CHANNEL.attributes.channel, "private");
  assert.equal(byTag.CHANNEL.attributes.value, "true");
  assert.equal(byTag.CHANNEL.text, "AM read the message.");

  assert.equal(byTag.RESOURCE_CLAIM.attributes.about, "TED");
  assert.equal(byTag.RESOURCE_CLAIM.attributes.definition, "cigarette");
  assert.equal(byTag.RESOURCE_CLAIM.attributes.quantity, "2");
  assert.equal(byTag.RESOURCE_CLAIM.attributes.ref, "C0-M000001");
  assert.equal(byTag.RESOURCE_CLAIM.text, "");
});

test("canonicalizer rejects malformed slot transports", () => {
  const valid = slot([
    "1",
    "NOTE",
    "C0-M000001",
    "0.5",
    "Note text.",
  ]);
  const fields = valid.split(SCRATCHPAD_SLOT_DELIMITER);

  assert.equal(canonicalizeScratchpadCommsSlotResponse(""), null);
  assert.equal(canonicalizeScratchpadCommsSlotResponse("plain prose"), null);
  assert.equal(canonicalizeScratchpadCommsSlotResponse("not-a-number<<<|>>>x"), null);

  // Unknown operation selector.
  assert.equal(
    canonicalizeScratchpadCommsSlotResponse(
      slot(["1", "NOT_AN_OPERATION", "x"])
    ),
    null
  );

  // Missing field slots.
  assert.equal(
    canonicalizeScratchpadCommsSlotResponse(
      fields.slice(0, -1).join(SCRATCHPAD_SLOT_DELIMITER)
    ),
    null
  );

  // Extra trailing slot.
  assert.equal(
    canonicalizeScratchpadCommsSlotResponse(
      [...fields, "surplus"].join(SCRATCHPAD_SLOT_DELIMITER)
    ),
    null
  );

  // Operation count above the protocol cap.
  assert.equal(
    canonicalizeScratchpadCommsSlotResponse(
      slot(["11", "NOTE"])
    ),
    null
  );

  // Delimiter injection in free text breaks the slot count.
  assert.equal(
    canonicalizeScratchpadCommsSlotResponse(
      slot([
        "1",
        "NOTE",
        "C0-M000001",
        "0.5",
        `Note ${SCRATCHPAD_SLOT_DELIMITER} extra`,
      ])
    ),
    null
  );
});

test("curly quotes in slot attribute values survive repair, parsing, and validation", () => {
  const resolution = "She said “yes” to me.";
  const rationale = "She said “yes” at once.";
  const questionText = "Did Ellen receive the message?";
  const predictionText = "She will answer.";

  const text = slot([
    "2",
    "QUESTION_RESOLVE", "ELLEN", resolution, "C0-M000001", questionText,
    "PREDICTION_RESOLVE", "ELLEN", "3", "confirmed", rationale, "C0-M000001", predictionText,
  ]);

  const { parsedResult } = parseViaRepair(text);
  assert.equal(parsedResult.status, "success");

  const questionResolve = parsedResult.operations.find(
    (operation) => operation.tag === "QUESTION_RESOLVE"
  );
  const predictionResolve = parsedResult.operations.find(
    (operation) => operation.tag === "PREDICTION_RESOLVE"
  );

  assert.equal(questionResolve.attributes.resolution, resolution);
  assert.equal(questionResolve.text, questionText);
  assert.equal(predictionResolve.attributes.rationale, rationale);
  assert.equal(predictionResolve.text, predictionText);

  const evidence = [{
    messageId: "C0-M000001",
    sequence: 1,
    cycle: 0,
    kind: "MESSAGE",
    from: "ELLEN",
    to: ["TED"],
    text: "hello",
    visibility: "public",
    intent: null,
    rawIntent: null,
    normalizedIntent: null,
    intentParseStatus: null,
    autonomous: false,
    rumor: false,
  }];

  const validationResult = validateScratchpadCommsOperations({
    simId: "TED",
    parsedResult,
    evidence,
  });

  assert.equal(validationResult.status, "success");
  assert.equal(validationResult.rejected.length, 0);
  assert.equal(validationResult.accepted.length, 2);

  const acceptedQuestion = validationResult.accepted.find(
    (operation) => operation.type === "question_resolve"
  );
  const acceptedPrediction = validationResult.accepted.find(
    (operation) => operation.type === "prediction_resolve"
  );

  assert.equal(acceptedQuestion.resolution, resolution);
  assert.equal(acceptedPrediction.rationale, rationale);
});

test("legacy XML remains supported as the repair-ladder fallback", () => {
  const legacy =
    "<SCRATCHPAD_UPDATES>" +
    "<NOTE ref=\"C0-M000001\" confidence=\"0.5\">Legacy note.</NOTE>" +
    "</SCRATCHPAD_UPDATES>";

  const { repairResult, parsedResult } = parseViaRepair(legacy);

  assert.equal(repairResult.changed, false);
  assert.equal(parsedResult.status, "success");
  assert.equal(parsedResult.operations[0].tag, "NOTE");
  assert.equal(parsedResult.operations[0].text, "Legacy note.");
});
