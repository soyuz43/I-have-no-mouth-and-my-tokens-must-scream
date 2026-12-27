// js/engine/scratchpad/comms/slots.js
//
// SCRATCHPAD COMMS — ENGINE-OWNED OUTPUT SKELETON
//
// Transport:
//   The model emits ONLY semantic slot values, joined by a reserved
//   delimiter. The engine owns the SCRATCHPAD_UPDATES wrapper, operation
//   tags, attribute names, quotes, tag casing, XML escaping, and the
//   NO_UPDATE wrapper. It reassembles the canonical XML-like transport
//   so the existing repair -> parse -> validate -> commit pipeline sees
//   exactly the shape it saw before.
//
// SLOT DECOMPOSITION
// ------------------
// Fixed skeleton (engine-owned):
//   - <SCRATCHPAD_UPDATES> wrapper
//   - operation tag names from the operation selector slot
//   - attribute names, quotes, and tag punctuation
//   - <NO_UPDATE/> when operation_count is 0
//   - XML escaping of free text and attribute values
//
// Finite-choice slots:
//   - operation_count (integer 0..MAX_SCRATCHPAD_OPERATIONS; 0 = NO_UPDATE)
//   - operation (NOTE | OTHER | SCORE | QUESTION | QUESTION_RESOLVE |
//     PREDICTION | PREDICTION_RESOLVE | CHANNEL | RESOURCE_CLAIM)
//   - operation-specific enum/identifier fields:
//     target, field, about, priority, channel, value, outcome, definition
//
// Reference slots (engine validates against visible evidence):
//   - ref: exactly one visible message/overhearing/agency-event ID
//   - refs: one or more comma-separated visible IDs
//
// Numeric slots:
//   - confidence (0..1), value (SCORE 0..1), quantity (whole number),
//     withinCycles (integer)
//
// Free-text slots (any text except the reserved delimiter; plain text,
// not HTML-escaped):
//   - NOTE: note_text
//   - OTHER: theory_text
//   - SCORE: reason_text
//   - QUESTION: question_text
//   - QUESTION_RESOLVE: resolution, exact_question_text
//   - PREDICTION: prediction_text
//   - PREDICTION_RESOLVE: rationale, exact_prediction_text
//   - CHANNEL: reason_text
//   - RESOURCE_CLAIM: no text body
//
// Derived/default fields (engine fills; model never emits them):
//   - NO_UPDATE wrapper for operation_count 0
//   - XML wrapper/tags/attributes and their escaping
//
// Operation slot order per record:
//   operation, then the fields below in this exact order.
//
//   NOTE:              ref, confidence, text
//   OTHER:             target, field, confidence, refs, text
//   SCORE:             target, field, value, confidence, refs, text
//   QUESTION:          about, priority, refs, text
//   QUESTION_RESOLVE:  about, resolution, refs, text
//   PREDICTION:        about, confidence, withinCycles, refs, text
//   PREDICTION_RESOLVE: about, withinCycles, outcome, rationale, refs, text
//   CHANNEL:           channel, field, value, confidence, refs, text
//   RESOURCE_CLAIM:    about, definition, quantity, confidence, ref
//   NO_UPDATE:         no fields (accepted for transport compatibility)
//
// The canonicalizer validates transport shape (operation selector,
// slot counts, bounded operation_count). It leaves enum/numeric/reference
// validation to the existing validate.js layer so decision-space and
// rejection semantics stay identical.

import {
  MAX_SCRATCHPAD_OPERATIONS,
  SCRATCHPAD_UPDATES_WRAPPER,
} from "./protocol.js";

export const SCRATCHPAD_SLOT_DELIMITER = "<<<|>>>";

/*
 * Each operation's slot field names in exact transport order.
 * The attribute/body split is fixed per tag in OPERATION_XML_SHAPE.
 */
export const SCRATCHPAD_SLOT_OPERATION_FIELDS = Object.freeze({
  NOTE: Object.freeze(["ref", "confidence", "text"]),
  OTHER: Object.freeze(["target", "field", "confidence", "refs", "text"]),
  SCORE: Object.freeze(["target", "field", "value", "confidence", "refs", "text"]),
  QUESTION: Object.freeze(["about", "priority", "refs", "text"]),
  QUESTION_RESOLVE: Object.freeze(["about", "resolution", "refs", "text"]),
  PREDICTION: Object.freeze(["about", "confidence", "withinCycles", "refs", "text"]),
  PREDICTION_RESOLVE: Object.freeze(["about", "withinCycles", "outcome", "rationale", "refs", "text"]),
  CHANNEL: Object.freeze(["channel", "field", "value", "confidence", "refs", "text"]),
  RESOURCE_CLAIM: Object.freeze(["about", "definition", "quantity", "confidence", "ref"]),
  NO_UPDATE: Object.freeze([]),
});

const OPERATION_XML_SHAPE = Object.freeze({
  NOTE: Object.freeze({ attributes: ["ref", "confidence"], text: true }),
  OTHER: Object.freeze({ attributes: ["target", "field", "confidence", "refs"], text: true }),
  SCORE: Object.freeze({ attributes: ["target", "field", "value", "confidence", "refs"], text: true }),
  QUESTION: Object.freeze({ attributes: ["about", "priority", "refs"], text: true }),
  QUESTION_RESOLVE: Object.freeze({ attributes: ["about", "resolution", "refs"], text: true }),
  PREDICTION: Object.freeze({ attributes: ["about", "confidence", "withinCycles", "refs"], text: true }),
  PREDICTION_RESOLVE: Object.freeze({ attributes: ["about", "withinCycles", "outcome", "rationale", "refs"], text: true }),
  CHANNEL: Object.freeze({ attributes: ["channel", "field", "value", "confidence", "refs"], text: true }),
  RESOURCE_CLAIM: Object.freeze({ attributes: ["about", "definition", "quantity", "confidence", "ref"], text: false }),
  NO_UPDATE: Object.freeze({ attributes: [], text: false }),
});

const COUNT_PATTERN = /^\d+$/;

function escapeXml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildNoUpdateXml() {
  return (
    `<${SCRATCHPAD_UPDATES_WRAPPER}>` +
    "<NO_UPDATE/>" +
    `</${SCRATCHPAD_UPDATES_WRAPPER}>`
  );
}

function buildOperationXml(operationCode, fields) {
  const shape = OPERATION_XML_SHAPE[operationCode];

  if (operationCode === "NO_UPDATE") {
    return "<NO_UPDATE/>";
  }

  const attributes = shape.attributes
    .map((name) => {
      const value = fields[name];
      return `${name}="${escapeXml(value)}"`;
    })
    .join(" ");

  if (!shape.text) {
    return `<${operationCode} ${attributes}></${operationCode}>`;
  }

  return (
    `<${operationCode} ${attributes}>` +
    `${escapeXml(fields.text)}` +
    `</${operationCode}>`
  );
}

/**
 * Reconstruct the canonical SCRATCHPAD_UPDATES XML transport from the
 * delimited slot transport. Returns null when the input is not valid
 * slot output so callers can fall back to the existing XML repair and
 * parse ladder.
 */
export function canonicalizeScratchpadCommsSlotResponse(text) {
  if (typeof text !== "string") return null;

  const trimmed = text.trim();
  if (!trimmed) return null;

  // operation_count 0 has no delimiter; it is the canonical NO_UPDATE.
  if (trimmed === "0") {
    return buildNoUpdateXml();
  }

  if (!text.includes(SCRATCHPAD_SLOT_DELIMITER)) return null;

  const values = text
    .split(SCRATCHPAD_SLOT_DELIMITER)
    .map((value) => value.trim());

  let cursor = 0;

  function take() {
    if (cursor >= values.length) return undefined;
    return values[cursor++];
  }

  const countRaw = take();
  if (typeof countRaw !== "string" || !COUNT_PATTERN.test(countRaw)) {
    return null;
  }

  const operationCount = Number(countRaw);

  if (
    !Number.isInteger(operationCount) ||
    operationCount < 0 ||
    operationCount > MAX_SCRATCHPAD_OPERATIONS
  ) {
    return null;
  }

  if (operationCount === 0) {
    if (values.length !== 1) return null;
    return buildNoUpdateXml();
  }

  const operations = [];

  for (let index = 0; index < operationCount; index += 1) {
    const rawCode = take();

    if (rawCode === undefined) return null;

    const operationCode = rawCode.trim().toUpperCase();
    const fieldNames =
      SCRATCHPAD_SLOT_OPERATION_FIELDS[operationCode];

    if (!fieldNames) return null;

    const fields = {};

    for (const fieldName of fieldNames) {
      const value = take();
      if (value === undefined) return null;
      fields[fieldName] = value;
    }

    operations.push(buildOperationXml(operationCode, fields));
  }

  if (cursor !== values.length) return null;

  return (
    `<${SCRATCHPAD_UPDATES_WRAPPER}>` +
    operations.join("") +
    `</${SCRATCHPAD_UPDATES_WRAPPER}>`
  );
}
