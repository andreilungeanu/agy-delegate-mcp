// agy sends its questions as an ACP form: a field per question, and a "<field>_other" for free text.

const RECOMMENDED = /^\(Recommended\)\s*/;

/** @typedef {{ question: string, options: string[], multiSelect?: true, recommended?: string }} Question */
/** @typedef {{ key: string, other?: string, values: Map<string, string>, ask: Question }} Field */

/**
 * The form's questions, or null for a form with a field that is neither a choice nor text.
 * @param {any} schema @returns {Field[] | null}
 */
export function readForm(schema) {
  const properties = schema?.properties;
  if (!properties || typeof properties !== "object") return null;
  /** @type {Field[]} */
  const fields = [];
  // agy lists its fields as text, so q10 comes ahead of q2.
  const number = (/** @type {string} */ key) => Number(/^q(\d+)$/.exec(key)?.[1] ?? 0);
  for (const [key, field] of Object.entries(properties).sort(([a], [b]) => number(a) - number(b))) {
    if (key.endsWith("_other") && Object.hasOwn(properties, key.slice(0, -"_other".length))) continue;
    const multi = field?.type === "array";
    if (!multi && field?.type !== "string") return null;
    const choices = multi ? field.items : field;
    const listed = choices?.oneOf ?? choices?.anyOf ?? choices?.enum?.map((value) => ({ const: value }));
    /** @type {Map<string, string>} */
    const values = new Map();
    let recommended;
    for (const choice of Array.isArray(listed) ? listed : []) {
      const title = String(choice?.title ?? choice?.const), label = title.replace(RECOMMENDED, "");
      values.set(label, choice?.const);
      if (label !== title) recommended ??= label;
    }
    if (multi && !values.size) return null;
    const other = Object.hasOwn(properties, `${key}_other`) ? `${key}_other` : undefined;
    fields.push({ key, other, values, ask: {
      question: String(field.title ?? field.description ?? key),
      options: [...values.keys()],
      ...(multi ? { multiSelect: true } : {}),
      ...(recommended !== undefined ? { recommended } : {}),
    } });
  }
  return fields.length ? fields : null;
}

// The options a comma-separated answer names, and the rest as text. An option can hold commas itself,
// so the longest run that is one wins.
function splitChoices(answer, values) {
  const parts = answer.split(",").map((part) => part.trim()).filter(Boolean);
  const spaced = new Map([...values].map(([label, value]) => [label.split(",").map((part) => part.trim()).join(","), value]));
  const chosen = new Set(), rest = [];
  for (let i = 0; i < parts.length;) {
    let end = parts.length;
    while (end > i && !spaced.has(parts.slice(i, end).join(","))) end--;
    if (end > i) { chosen.add(spaced.get(parts.slice(i, end).join(","))); i = end; }
    else rest.push(parts[i++]);
  }
  return { chosen: [...chosen], rest: rest.join(", ") };
}

/** The form's content for one answer per field. @param {Field[]} fields @param {string[]} answers */
export function formContent(fields, answers) {
  /** @type {Record<string, string | string[]>} */
  const content = {};
  fields.forEach(({ key, other, values, ask }, i) => {
    const answer = answers[i].trim();
    if (ask.multiSelect) {
      const { chosen, rest } = splitChoices(answer, values);
      if (chosen.length) content[key] = chosen;
      if (rest) content[other ?? key] = other ? rest : [...chosen, rest];
    } else if (values.has(answer)) content[key] = /** @type {string} */ (values.get(answer));
    else content[other ?? key] = answer;
  });
  return content;
}
