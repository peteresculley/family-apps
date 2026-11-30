// How a recipe's amounts scale and how its steps read. Shared by the server (MCP tools, shopping list) and the
// EatWell app (web/recipes), so both show the same numbers.
//
// Steps don't contain amounts as text: they reference ingredients by key, as {{flour}}, and the amount is filled
// in at the chosen number of servings ("Mix the {{flour}} …" → "Mix the 300 g plain flour …"). {{flour|100 g}}
// uses part of an ingredient; that amount scales by the same ratio.

export interface Ingredient {
  /** Stable slug that steps reference, e.g. "flour" or "milk-warm". */
  key: string;
  name: string;
  /** null: no amount ("salt, to taste"). */
  amount: number | null;
  /** "g", "ml", "tbsp", … or '' for a count ("3 eggs"). */
  unit: string;
  /** "room temperature", "finely chopped"; '' when none. */
  note: string;
  /** false: never changes with the servings (a 24 cm tin, a bay leaf). */
  scalable: boolean;
  /** Heading the ingredient sits under ("For the sauce"); '' for none. */
  group: string;
}

export interface Step {
  /** Text with {{key}} / {{key|amount}} tokens. */
  text: string;
  durationMin: number | null;
  /** Waiting rather than working: resting, proving, baking, chilling. */
  passive: boolean;
}

export type Segment = { text: string } | { key: string; amount: string | null; name: string };

const TOKEN = /\{\{\s*([A-Za-z0-9_-]+)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g;

/** "Plain flour (00)" → "plain-flour-00". */
export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'item'
  );
}

/** The ingredient keys a step's text references. */
export function tokenKeys(text: string): string[] {
  return [...text.matchAll(TOKEN)].map((m) => m[1].toLowerCase());
}

// ---------- amounts ----------

const SPOONS = /^(tsp|tbsp|teaspoons?|tablespoons?|cups?)$/i;
const FRACTIONS: [number, string][] = [
  [0.25, '¼'],
  [1 / 3, '⅓'],
  [0.5, '½'],
  [2 / 3, '⅔'],
  [0.75, '¾'],
];

const roundTo = (x: number, step: number) => Math.max(step, Math.round(x / step) * step);

/** Rounds a scaled amount to something you'd measure in a kitchen (no 2.67 eggs). */
export function roundAmount(x: number, unit: string): number {
  const u = unit.trim().toLowerCase();
  if (u === 'g' || u === 'ml') return x < 10 ? roundTo(x, 0.5) : x < 50 ? roundTo(x, 1) : x < 250 ? roundTo(x, 5) : x < 1000 ? roundTo(x, 10) : roundTo(x, 25);
  if (u === 'kg' || u === 'l') return x < 1 ? roundTo(x, 0.05) : roundTo(x, 0.1);
  if (SPOONS.test(u)) return roundTo(x, 0.25);
  // Counts: eggs, cloves, cans, pinches …
  return x < 1 ? roundTo(x, 0.25) : x < 2 ? roundTo(x, 0.5) : Math.round(x);
}

/** 1.5 → "1½" for spoons and counts; 2.5 → "2.5" for metric weights and volumes. */
export function formatNumber(x: number, unit: string): string {
  const metric = /^(g|ml|kg|l|cl|dl|mg)$/i.test(unit.trim());
  const whole = Math.floor(x + 1e-9);
  const frac = x - whole;
  if (frac < 0.01) return String(whole);
  if (!metric) {
    const f = FRACTIONS.find(([v]) => Math.abs(v - frac) < 0.02);
    if (f) return whole ? `${whole}${f[1]}` : f[1];
  }
  return String(Math.round(x * 100) / 100);
}

/** The amount at `ratio` (target servings / the recipe's servings), formatted with its unit; null when it has none. */
export function amountText(amount: number | null, unit: string, ratio: number, scalable = true): string | null {
  if (amount === null) return null;
  const x = scalable && ratio !== 1 ? roundAmount(amount * ratio, unit) : amount;
  const n = formatNumber(x, unit);
  return unit ? `${n} ${unit}` : n;
}

const UNICODE_FRACTIONS: Record<string, number> = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3 };

/** "100 g", "1/2", "1½ tbsp", "2" → amount and unit; null when it doesn't start with a number. */
export function parseAmount(s: string): { amount: number; unit: string } | null {
  const m = /^\s*(\d+(?:[.,]\d+)?)?\s*(?:(\d+)\/(\d+)|([¼½¾⅓⅔]))?\s*(.*?)\s*$/.exec(s);
  if (!m || (m[1] === undefined && m[2] === undefined && m[4] === undefined)) return null;
  let amount = m[1] !== undefined ? Number(m[1].replace(',', '.')) : 0;
  if (m[2] !== undefined) {
    // "1/2" alone, or "1 1/2"
    const f = Number(m[2]) / Number(m[3]);
    if (!Number.isFinite(f)) return null;
    amount += f;
  }
  if (m[4] !== undefined) amount += UNICODE_FRACTIONS[m[4]];
  if (!(amount > 0)) return null;
  return { amount, unit: m[5] };
}

// ---------- steps ----------

/**
 * A step's text split into plain text and ingredient references, with amounts at `ratio`. A reference to an
 * unknown key reads as the key itself ("{{red-onion}}" → "red onion"), so the step stays readable.
 */
export function stepSegments(text: string, ingredients: Ingredient[], ratio: number): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    last = m.index + m[0].length;
    const key = m[1].toLowerCase();
    const ing = ingredients.find((i) => i.key === key);
    if (!ing) {
      out.push({ key, amount: null, name: key.replace(/[-_]+/g, ' ') });
      continue;
    }
    let amount = amountText(ing.amount, ing.unit, ratio, ing.scalable);
    if (m[2] !== undefined && m[2] !== '') {
      const part = parseAmount(m[2]);
      amount = part ? amountText(part.amount, part.unit, ratio, ing.scalable) : m[2];
    }
    out.push({ key, amount, name: ing.name });
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

export const segmentsText = (segments: Segment[]) =>
  segments.map((s) => ('text' in s ? s.text : s.amount ? `${s.amount} ${s.name}` : s.name)).join('');

/** A step as plain text at `ratio`. */
export const renderStep = (text: string, ingredients: Ingredient[], ratio: number) =>
  segmentsText(stepSegments(text, ingredients, ratio));

/** "300 g plain flour, sifted" at `ratio`. */
export function ingredientLine(i: Ingredient, ratio: number): string {
  const amount = amountText(i.amount, i.unit, ratio, i.scalable);
  return `${amount ? `${amount} ` : ''}${i.name}${i.note ? `, ${i.note}` : ''}`;
}

/** Problems worth telling whoever wrote the recipe: references to missing ingredients, ingredients no step uses. */
export function recipeWarnings(ingredients: Ingredient[], steps: Step[]): string[] {
  const keys = new Set(ingredients.map((i) => i.key));
  const used = new Set<string>();
  const warnings: string[] = [];
  steps.forEach((s, n) => {
    for (const k of tokenKeys(s.text)) {
      used.add(k);
      if (!keys.has(k)) warnings.push(`Step ${n + 1} references {{${k}}}, but no ingredient has that key.`);
    }
  });
  for (const i of ingredients)
    if (!used.has(i.key)) warnings.push(`Ingredient "${i.name}" ({{${i.key}}}) is not referenced in any step.`);
  return warnings;
}
