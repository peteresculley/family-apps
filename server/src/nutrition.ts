// The Family app's meals (worker/src/meals.ts): when in the day they are, what is estimated for each item, and adding it up. Shared
// by the server and web/family. Nothing is worked out in advance: any meal, however old, can still change. MEAL_TIMES' keys are
// stored in meals.meal and NUTRIENTS' keys in meals.items: never rename one.

/** In the order of the day. usual: where one without a time goes among the others. */
export const MEAL_TIMES = [
  { key: 'breakfast', label: 'Breakfast', usual: '08:00' },
  { key: 'lunch', label: 'Lunch', usual: '13:00' },
  { key: 'snack', label: 'Snack', usual: '16:00' },
  { key: 'dinner', label: 'Dinner', usual: '19:00' },
  { key: 'late_snack', label: 'Late-night snack', usual: '23:00' },
] as const;

export type MealTime = (typeof MEAL_TIMES)[number]['key'];

export const isMealTime = (v: unknown): v is MealTime => MEAL_TIMES.some((m) => m.key === v);
export const mealTimeLabel = (key: string) => MEAL_TIMES.find((m) => m.key === key)?.label ?? key;
export const mealTimeOrder = (key: string) => MEAL_TIMES.findIndex((m) => m.key === key);

/** What is had after midnight still belongs to the day before, unless it is a (very early) breakfast. time is HH:MM. */
export const isAfterMidnight = (meal: MealTime, time: string | null) => time !== null && time < '05:00' && meal !== 'breakfast';

/** To sort one day's meals by when they started. */
export const startOrder = (meal: MealTime, time: string | null) => `${isAfterMidnight(meal, time) ? 1 : 0} ${time ?? MEAL_TIMES[mealTimeOrder(meal)].usual}`;

/**
 * Calories are kcal, the rest grams, in the order of a nutrition label. `of`: a part of that one, which may be left out when nobody
 * can say. Sugar is part of the carbohydrates; fiber isn't (as on European labels).
 */
export const NUTRIENTS = [
  { key: 'calories', label: 'Calories', unit: 'kcal' },
  { key: 'fat', label: 'Fat', unit: 'g' },
  { key: 'saturated_fat', label: 'Saturated fat', part: 'saturated', unit: 'g', of: 'fat' },
  { key: 'carbs', label: 'Carbs', unit: 'g' },
  { key: 'sugar', label: 'Sugar', part: 'sugar', unit: 'g', of: 'carbs' },
  { key: 'fiber', label: 'Fiber', unit: 'g' },
  { key: 'soluble_fiber', label: 'Soluble fiber', part: 'soluble', unit: 'g', of: 'fiber' },
  { key: 'insoluble_fiber', label: 'Insoluble fiber', part: 'insoluble', unit: 'g', of: 'fiber' },
  { key: 'protein', label: 'Protein', unit: 'g' },
] as const;

type Nutrient = (typeof NUTRIENTS)[number];
export type PartKey = Extract<Nutrient, { of: string }>['key'];
export type MainKey = Exclude<Nutrient['key'], PartKey>;

export const PARTS = NUTRIENTS.filter((n) => 'of' in n);
export const MAINS = NUTRIENTS.filter((n) => !('of' in n)) as Exclude<Nutrient, { of: string }>[];
export const partsOf = (key: MainKey) => PARTS.filter((p) => p.of === key);

export type Nutrition = Record<MainKey, number> &
  Partial<Record<PartKey, number>> & {
    /** How close the numbers probably are, 0 to 1. Of several things together: their average, weighted by calories. */
    confidence?: number;
    /** Only in sums: the parts that aren't known for everything in them, so that there is really more. */
    partial?: PartKey[];
  };

/** One thing eaten: its name, how much ("150 g", "1 slice", or '') and the estimates for that amount. */
export interface MealItem extends Nutrition {
  name: string;
  amount: string;
  /** When it is a dish from the catalog (worker/src/dishes.ts), which the nutrition was worked out from. */
  dish?: { id: number; version: number; portions: number };
}

/** To a tenth, so that adding up leaves no 0.30000000000000004. */
export const tenth = (n: number) => Math.round(n * 10) / 10;
export const hundredth = (n: number) => Math.round(n * 100) / 100;

/** f for every number there is; what is undefined is left out. */
const each = (f: (key: Nutrient['key']) => number | undefined) =>
  Object.fromEntries(NUTRIENTS.map(({ key }) => [key, f(key)]).filter(([, v]) => v !== undefined)) as Nutrition;

function confidenceOf(things: Nutrition[]): number | undefined {
  const rated = things.filter((t) => t.confidence !== undefined);
  if (!rated.length) return undefined;
  const kcal = rated.reduce((sum, t) => sum + t.calories, 0);
  return hundredth(rated.reduce((sum, t) => sum + t.confidence! * (kcal ? t.calories / kcal : 1 / rated.length), 0));
}

/** With the confidence and the partial ones, if any. */
function withNotes(n: Nutrition, confidence: number | undefined, partial: PartKey[]): Nutrition {
  return { ...n, ...(confidence !== undefined && { confidence }), ...(partial.length && { partial }) };
}

export function addUp(things: Nutrition[]): Nutrition {
  const total = (k: Nutrient['key']) => tenth(things.reduce((sum, t) => sum + (t[k] ?? 0), 0));
  // No fat has no saturated fat either, whether someone said so or not.
  const missing = (p: (typeof PARTS)[number]) => things.filter((t) => t[p.key] === undefined && t[p.of] > 0);
  const unknown = new Set<string>(PARTS.filter((p) => missing(p).length && !things.some((t) => t[p.key] !== undefined)).map((p) => p.key));
  const partial = PARTS.filter((p) => !unknown.has(p.key) && (missing(p).length || things.some((t) => t.partial?.includes(p.key)))).map((p) => p.key);
  return withNotes(each((k) => (unknown.has(k) ? undefined : total(k))), confidenceOf(things), partial);
}

export const scale = (n: Nutrition, by: number): Nutrition => withNotes(each((k) => (n[k] === undefined ? undefined : tenth(n[k]! * by))), n.confidence, n.partial ?? []);

/** Of one or more days. A part counts over the days it is known for. */
function average(days: Nutrition[]): Nutrition {
  const sum = addUp(days);
  const numbers = each((k) => (sum[k] === undefined ? undefined : tenth(sum[k]! / days.filter((d) => d[k] !== undefined).length)));
  return withNotes(numbers, sum.confidence, PARTS.map((p) => p.key).filter((k) => days.some((d) => d.partial?.includes(k))));
}

/** What one person's meals of one kind came to on one day. */
export interface MealTotal {
  memberId: number;
  /** Local date (YYYY-MM-DD). */
  date: string;
  meal: MealTime;
  /** How many meals (there can be several snacks). */
  count: number;
  nutrition: Nutrition;
}

/** One person's days with something logged (days without aren't days without food), oldest first, and what an average one came to. */
export function dailyAverage(totals: MealTotal[]) {
  const dates = [...new Set(totals.map((t) => t.date))].sort();
  const days = dates.map((date) => ({ date, nutrition: addUp(totals.filter((t) => t.date === date).map((t) => t.nutrition)) }));
  return { days, average: days.length ? average(days.map((d) => d.nutrition)) : null };
}

/** For each kind of meal had, on how many days and what it came to on those. */
export function averageByMeal(totals: MealTotal[]) {
  return MEAL_TIMES.map(({ key }) => ({ meal: key, ...dailyAverage(totals.filter((t) => t.meal === key)) }))
    .filter((m) => m.average)
    .map(({ meal, days, average }) => ({ meal, days: days.length, average: average! }));
}
