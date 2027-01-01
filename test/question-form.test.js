import { test } from "node:test";
import assert from "node:assert/strict";
import { formContent, readForm } from "../src/question-form.js";

const SCHEMA = { type: "object", properties: {
  q1: { type: "string", title: "Name?", oneOf: [{ const: "1", title: "(Recommended) alpha" }, { const: "2", title: "beta" }] },
  q1_other: { type: "string", title: "Other" },
  q2: { type: "array", title: "Colors?", items: { anyOf: [{ const: "1", title: "red" }, { const: "2", title: "green, dark" }] } },
  q2_other: { type: "string", title: "Other" },
} };

test("agy's form reads as its questions, options and recommendation", () => {
  assert.deepEqual(readForm(SCHEMA)?.map((field) => field.ask), [
    { question: "Name?", options: ["alpha", "beta"], recommended: "alpha" },
    { question: "Colors?", options: ["red", "green, dark"], multiSelect: true },
  ]);
});

test("more than nine questions read in agy's order", () => {
  const keys = ["q1", "q1_other", "q10", "q10_other", "q11", "q2", "q2_other"];
  const fields = readForm({ properties: Object.fromEntries(keys.map((key) => [key, { type: "string", title: key }])) });
  assert.deepEqual(fields?.map((field) => field.key), ["q1", "q2", "q10", "q11"]);
});

test("an answer picks options by their text, and anything else goes to the free-text field", () => {
  const fields = readForm(SCHEMA);
  for (const [answers, content] of [
    [["alpha", "red"], { q1: "1", q2: ["1"] }],
    [[" beta ", "green, dark, red"], { q1: "2", q2: ["2", "1"] }],
    [["delta", "red, purple, thin"], { q1_other: "delta", q2: ["1"], q2_other: "purple, thin" }],
    [["alpha, but short", "purple"], { q1_other: "alpha, but short", q2_other: "purple" }],
  ]) assert.deepEqual(formContent(fields, answers), content);
});

test("a plain text field takes the answer itself, and a form with any other field is not read", () => {
  const fields = readForm({ properties: { name: { type: "string", title: "Name?" } } });
  assert.deepEqual(formContent(fields, ["delta"]), { name: "delta" });
  for (const schema of [undefined, { properties: {} }, { properties: { ok: { type: "boolean" } } }]) assert.equal(readForm(schema), null);
});
