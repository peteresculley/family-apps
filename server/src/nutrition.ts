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

/** Calories are kcal, the rest grams. Sugar is part of the carbohydrates; fiber isn't (as on European labels). */
export const NUTRIENTS = [
  { key: 'calories', label: 'Calories', unit: 'kcal' },
  { key: 'protein', label: 'Protein', unit: 'g' },
  { key: 'fat', label: 'Fat', unit: 'g' },
  { key: 'carbs', label: 'Carbs', unit: 'g' },
  { key: 'sugar', label: 'Sugar', unit: 'g' },
  { key: 'fiber', label: 'Fiber', unit: 'g' },
] as const;

export type Nutrition = Record<(typeof NUTRIENTS)[number]['key'], number>;

/** One thing eaten: its name, how much ("150 g", "1 slice", or '') and the estimates for that amount. */
export interface MealItem extends Nutrition {
  name: string;
  amount: string;
  /** When it is a dish from the catalog (worker/src/dishes.ts), which the nutrition was worked out from. */
  dish?: { id: number; version: number; portions: number };
}

/** To a tenth, so that adding up leaves no 0.30000000000000004. */
export const tenth = (n: number) => Math.round(n * 10) / 10;

const each = (f: (key: keyof Nutrition) => number) => Object.fromEntries(NUTRIENTS.map(({ key }) => [key, f(key)])) as Nutrition;

export const addUp = (things: Nutrition[]) => each((k) => tenth(things.reduce((sum, t) => sum + t[k], 0)));

export const scale = (n: Nutrition, by: number) => each((k) => tenth(n[k] * by));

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
  const sum = addUp(days.map((d) => d.nutrition));
  return { days, average: days.length ? each((k) => tenth(sum[k] / days.length)) : null };
}

/** For each kind of meal had, on how many days and what it came to on those. */
export function averageByMeal(totals: MealTotal[]) {
  return MEAL_TIMES.map(({ key }) => ({ meal: key, ...dailyAverage(totals.filter((t) => t.meal === key)) }))
    .filter((m) => m.average)
    .map(({ meal, days, average }) => ({ meal, days: days.length, average: average! }));
}
