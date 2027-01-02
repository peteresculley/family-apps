import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { resolveUser } from './auth.js';
import { type App, type Ctx, type Services } from './http.js';
import { resourceMetadataUrl } from './oauth.js';
import { ingredientLine, renderStep, type Ingredient, type Step } from '../../server/src/recipeText.js';
import { fromLocal, localDate, localDateTime, localParts } from '../../server/src/localTime.js';
import { COLOURS, describeLight } from '../../server/src/lightText.js';
import { relationshipLabel } from '../../server/src/relationships.js';
import { addUp, averageByMeal, dailyAverage, isAfterMidnight, MEAL_TIMES, mealTimeLabel, type MealItem, type MealTime, type MealTotal } from '../../server/src/nutrition.js';
import { DAY_START_HOUR, dayStats, isNight, windowStart } from '../../server/src/sleepDays.js';
import type { UserRow } from './store.js';
import { IMPROVEMENT_STATES } from './improve.js';
import { recordTool, USAGE_SPLITS } from './usage.js';

// A remote MCP server (Streamable HTTP, stateless) at /mcp, so AI assistants like Claude and ChatGPT can
// use the apps for a person who connected them through OAuth (oauth.ts).
//
// Every tool goes through the app's own REST API (via app.request) with the caller's token, so permissions,
// validation, live updates to open apps and bot webhooks all work exactly as when using the apps.

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const DELETE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

class ToolError extends Error {}

// ---------- the REST API, as the caller ----------

interface Api {
  <T = any>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object): Promise<T>;
}

function apiFor(app: App, authorization: string): Api {
  return async (method, url, payload) => {
    const res = await app.request(url, {
      method,
      headers: { authorization, ...(payload && { 'content-type': 'application/json' }) },
      ...(payload && { body: JSON.stringify(payload) }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new ToolError(body.error ?? `Request failed (${res.status})`);
    return body;
  };
}

// ---------- local time ----------

function duration(ms: number) {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** The most days list_sleeps and list_cries give at once: about as much text as an assistant takes in one answer. */
const MAX_SLEEP_DAYS = 62;

const WITH_OFFSET = /(z|[+-]\d{2}:?\d{2})$/i;

/** Reading and writing times in the family's time zone. */
function clockIn(tz: string) {
  /** "2026-11-25 13:43" */
  const fmt = (t: number | null) => (t === null ? null : localDateTime(t, tz));
  const day = (t: number, options: Intl.DateTimeFormatOptions) => new Date(t).toLocaleDateString('en-US', { ...options, timeZone: tz });
  const nowLine = () => `${day(Date.now(), { weekday: 'long' })} ${fmt(Date.now())} (${tz})`;

  /**
   * A time from the assistant: "HH:MM" (the most recent time it was that o'clock), or a date-time like
   * "2026-11-25 13:40" / ISO 8601 (local time unless it has an offset).
   */
  function parseWhen(s: string): number {
    const v = s.trim();
    const clock = /^(\d{1,2}):(\d{2})$/.exec(v);
    if (clock) {
      const p = localParts(Date.now(), tz);
      const on = (d: number) => fromLocal(p.year, p.month, d, Number(clock[1]), Number(clock[2]), 0, tz);
      return on(p.day) > Date.now() + 60_000 ? on(p.day - 1) : on(p.day);
    }
    const iso = v.replace(' ', 'T');
    const timed = iso.includes('T') && WITH_OFFSET.test(iso);
    const t = Date.parse(timed ? iso : iso.includes('T') ? `${iso}Z` : iso);
    if (Number.isNaN(t)) throw new ToolError(`Can't read the time "${s}". Use HH:MM or YYYY-MM-DD HH:MM.`);
    if (timed) return t;
    const d = new Date(t);
    return fromLocal(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), tz);
  }

  function when(minutesAgo: number | undefined, time: string | undefined): number {
    if (time !== undefined) return parseWhen(time);
    return Date.now() - (minutesAgo ?? 0) * 60_000;
  }

  return { fmt, day, nowLine, parseWhen, when };
}

// ---------- finding things by name ----------

/** Match by id, exact name, then a unique partial match (all case-insensitive). */
function pick<T>(things: T[], query: string, id: (t: T) => number, names: (t: T) => string[], what: string): T {
  const q = query.trim().toLowerCase();
  const byId = /^\d+$/.test(q) ? things.find((t) => id(t) === Number(q)) : undefined;
  if (byId) return byId;
  const exact = things.filter((t) => names(t).some((n) => n.toLowerCase() === q));
  if (exact.length === 1) return exact[0];
  const partial = things.filter((t) => names(t).some((n) => n.toLowerCase().includes(q)));
  if (partial.length === 1) return partial[0];
  const options = things.map((t) => `${names(t)[0]} (id ${id(t)})`).join(', ') || 'none';
  throw new ToolError(
    `${partial.length > 1 || exact.length > 1 ? 'More than one' : 'No'} ${what} matches "${query}". Options: ${options}`,
  );
}

// ---------- results ----------

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 1) }] });

/** Wraps a tool body so expected problems come back as a readable tool error, not a protocol error. */
function tool<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (err) {
      if (err instanceof ToolError) return { content: [{ type: 'text' as const, text: err.message }], isError: true };
      throw err;
    }
  };
}

// ---------- the tools ----------

/** Only used to check answers when a server asks the person something, which ours doesn't. (The default needs eval.) */
const noElicitation = {
  getValidator(): never {
    throw new Error('Not supported');
  },
};

function buildServer(api: Api, me: UserRow, tz: string, used: (tool: string, at: number, failed: boolean) => void) {
  const { fmt, day, nowLine, parseWhen, when } = clockIn(tz);
  const server = new McpServer(
    { name: 'family-apps', title: 'Family apps', version: '1.0.0' },
    {
      jsonSchemaValidator: noElicitation,
      instructions:
        `Family apps for ${me.display_name}: Messages (family chat), To-do (the family shopping list, plus shared and ` +
        `personal to-do lists), Sleep (the children's sleep log), EatWell (the family recipes), Family (the family members, the meals each of them ate with nutrition estimates, the catalog of dishes they have often, and the smart lights at home) and Today (each person's daily tasks: exercise, vitamins, habits; and a calendar of things to do on one day). How the apps themselves are used is tracked too (usage_summary), and used to improve them every night (improvement_report; report_problem writes down what annoys them). You act as ${me.display_name}. Times are local (${tz}); every result ` +
        `includes "now". Lists, items, children and chats can be named instead of using ids.`,
    },
  );
  // Every tool's use is recorded (usage.ts): which one and when, not what it was asked.
  const register = server.registerTool.bind(server) as (name: string, config: object, run: (...args: any[]) => Promise<{ isError?: boolean }>) => any;
  server.registerTool = ((name: string, config: object, run: (...args: any[]) => Promise<{ isError?: boolean }>) =>
    register(name, config, async (...args) => {
      const at = Date.now();
      let failed = true;
      try {
        const result = await run(...args);
        failed = !!result.isError;
        return result;
      } finally {
        used(name, at, failed);
      }
    })) as typeof server.registerTool;

  const people = async () => ((await api('GET', '/api/users')).users as any[]).filter((u) => !u.isBot);
  const nameOf = (users: any[], id: number | null) =>
    id === null ? null : id === me.id ? `${me.display_name} (me)` : (users.find((u) => u.id === id)?.displayName ?? 'someone');
  async function person(query: string) {
    if (/^(me|myself|i)$/i.test(query.trim())) return me.id;
    return pick(await people(), query, (u) => u.id, (u) => [u.displayName, u.username], 'person').id as number;
  }

  // ----- To-do -----

  const lists = async () => (await api('GET', '/api/todo/lists')).lists as any[];
  const findList = async (q: string) => pick(await lists(), q, (l) => l.id, (l) => [l.title], 'list');
  const items = async (listId: number) => (await api('GET', `/api/todo/lists/${listId}/items`)).items as any[];
  const findItem = async (listId: number, q: string) => pick(await items(listId), q, (i) => i.id, (i) => [i.text], 'item');
  const listOut = (l: any) => ({ id: l.id, title: l.title, shared: l.shared, open: l.openCount, done: l.doneCount, ...(l.repeatCount > 0 && { repeating: l.repeatCount }) });
  const itemOut = (users: any[]) => (i: any) => ({
    id: i.id,
    text: i.text,
    done: i.done,
    ...(i.assignedTo !== null && { assignedTo: nameOf(users, i.assignedTo) }),
    ...(i.repeatId !== null && { addedByRepeat: true }),
  });
  const assignee = async (v: string | undefined) => (v === undefined ? undefined : /^(nobody|none|no one)$/i.test(v.trim()) ? null : await person(v));

  server.registerTool(
    'list_todo_lists',
    {
      title: 'List to-do lists',
      description: 'All to-do lists you can see: shared ones (everyone in the family) and your personal ones, with open/done counts.',
      annotations: READ,
    },
    tool(async () => ({ now: nowLine(), lists: (await lists()).map(listOut) })),
  );

  server.registerTool(
    'get_todo_items',
    {
      title: 'Show a to-do list',
      description: 'Items on a to-do list: open items in their order on the list, then done items.',
      inputSchema: { list: z.string().describe('List name or id'), include_done: z.boolean().default(false).describe('Also show done items') },
      annotations: READ,
    },
    tool(async ({ list, include_done }: { list: string; include_done: boolean }) => {
      const l = await findList(list);
      const [all, users] = await Promise.all([items(l.id), people()]);
      return { list: listOut(l), items: all.filter((i) => include_done || !i.done).map(itemOut(users)) };
    }),
  );

  server.registerTool(
    'add_todo_items',
    {
      title: 'Add to-do items',
      description: 'Add one or more items to a to-do list, optionally assigned to a person.',
      inputSchema: {
        list: z.string().describe('List name or id'),
        items: z.array(z.string().min(1).max(500)).min(1).max(50).describe('Item texts, one per item'),
        assign_to: z.string().optional().describe('Person to assign the new items to (name, or "me")'),
      },
      annotations: WRITE,
    },
    tool(async ({ list, items: texts, assign_to }: { list: string; items: string[]; assign_to?: string }) => {
      const l = await findList(list);
      const who = await assignee(assign_to);
      const added = [];
      for (const text of texts) {
        const { item } = await api('POST', `/api/todo/lists/${l.id}/items`, { text });
        added.push(who != null ? (await api('PATCH', `/api/todo/items/${item.id}`, { assignedTo: who })).item : item);
      }
      return { list: l.title, added: added.map(itemOut(await people())) };
    }),
  );

  server.registerTool(
    'update_todo_item',
    {
      title: 'Change a to-do item',
      description: 'Check off or un-check an item, change its text, or (un)assign it.',
      inputSchema: {
        list: z.string().describe('List name or id'),
        item: z.string().describe('Item text (or part of it) or id'),
        done: z.boolean().optional(),
        text: z.string().min(1).max(500).optional().describe('New text'),
        assign_to: z.string().optional().describe('Person name, "me", or "nobody" to unassign'),
      },
      annotations: WRITE,
    },
    tool(async (a: { list: string; item: string; done?: boolean; text?: string; assign_to?: string }) => {
      const l = await findList(a.list);
      const i = await findItem(l.id, a.item);
      const patch = { done: a.done, text: a.text, assignedTo: await assignee(a.assign_to) };
      const { item } = await api('PATCH', `/api/todo/items/${i.id}`, patch);
      return { list: l.title, item: itemOut(await people())(item) };
    }),
  );

  server.registerTool(
    'move_todo_item',
    {
      title: 'Move a to-do item',
      description: 'Change where an open item sits in its list: first, last, or right after another open item.',
      inputSchema: {
        list: z.string().describe('List name or id'),
        item: z.string().describe('Item text (or part of it) or id'),
        to: z.enum(['first', 'last', 'after']).describe('"after" needs after_item'),
        after_item: z.string().optional().describe('The open item it should come right after (text or id)'),
      },
      annotations: WRITE,
    },
    tool(async (a: { list: string; item: string; to: 'first' | 'last' | 'after'; after_item?: string }) => {
      const l = await findList(a.list);
      const all = await items(l.id);
      const i = await findItem(l.id, a.item);
      const open = all.filter((x) => !x.done && x.id !== i.id);
      let afterId: number | null = null;
      if (a.to === 'last') afterId = open.length ? open[open.length - 1].id : null;
      if (a.to === 'after') {
        if (!a.after_item) throw new Error('after_item is needed with to: "after"');
        afterId = pick(open, a.after_item, (x) => x.id, (x) => [x.text], 'open item').id;
      }
      await api('POST', `/api/todo/items/${i.id}/move`, { afterId });
      const users = await people();
      return { list: l.title, items: (await items(l.id)).filter((x) => !x.done).map(itemOut(users)) };
    }),
  );

  server.registerTool(
    'delete_todo_item',
    {
      title: 'Delete a to-do item',
      description: 'Remove an item from a list (to just mark it done, use update_todo_item).',
      inputSchema: { list: z.string(), item: z.string().describe('Item text (or part of it) or id') },
      annotations: DELETE,
    },
    tool(async ({ list, item }: { list: string; item: string }) => {
      const l = await findList(list);
      const i = await findItem(l.id, item);
      await api('DELETE', `/api/todo/items/${i.id}`);
      return { list: l.title, deleted: i.text };
    }),
  );

  server.registerTool(
    'clear_done_items',
    {
      title: 'Clear done items',
      description: 'Remove all done (checked-off) items from a list.',
      inputSchema: { list: z.string() },
      annotations: DELETE,
    },
    tool(async ({ list }: { list: string }) => {
      const l = await findList(list);
      const { removed } = await api('POST', `/api/todo/lists/${l.id}/clear-done`);
      return { list: l.title, removed };
    }),
  );

  server.registerTool(
    'create_todo_list',
    {
      title: 'Create a to-do list',
      description: 'Create a new list. Shared lists are visible to the whole family; personal lists only to you.',
      inputSchema: { title: z.string().min(1).max(100), shared: z.boolean().describe('true = whole family, false = only me') },
      annotations: WRITE,
    },
    tool(async ({ title, shared }: { title: string; shared: boolean }) => listOut((await api('POST', '/api/todo/lists', { title, shared })).list)),
  );

  server.registerTool(
    'update_todo_list',
    {
      title: 'Rename or share a to-do list',
      description: 'Rename a list, or make it shared/personal. Making a shared list personal hides it from everyone else.',
      inputSchema: { list: z.string(), title: z.string().min(1).max(100).optional(), shared: z.boolean().optional() },
      annotations: WRITE,
    },
    tool(async ({ list, title, shared }: { list: string; title?: string; shared?: boolean }) => {
      const l = await findList(list);
      return listOut((await api('PATCH', `/api/todo/lists/${l.id}`, { title, shared })).list);
    }),
  );

  server.registerTool(
    'delete_todo_list',
    {
      title: 'Delete a to-do list',
      description: 'Delete a list and all its items (for everyone, if it is shared).',
      inputSchema: { list: z.string() },
      annotations: DELETE,
    },
    tool(async ({ list }: { list: string }) => {
      const l = await findList(list);
      await api('DELETE', `/api/todo/lists/${l.id}`);
      return { deleted: l.title, items: l.openCount + l.doneCount };
    }),
  );

  // Repeating items: rules that add an item to a list on a schedule.
  const repeats = async (listId: number) => (await api('GET', `/api/todo/lists/${listId}/repeats`)).repeats as any[];
  const findRepeat = async (listId: number, q: string) => pick(await repeats(listId), q, (r) => r.id, (r) => [r.text], 'repeating item');
  const repeatOut = (users: any[]) => (r: any) => ({
    id: r.id,
    text: r.text,
    every: `${r.every} ${r.unit}${r.every === 1 ? '' : 's'}`,
    ...(r.afterDone && { countsFrom: 'when the last item it added was done or deleted' }),
    startDate: r.startDate,
    nextDate: r.nextDate ?? 'one step after the open item is done',
    ...(r.assignedTo !== null && { assignedTo: nameOf(users, r.assignedTo) }),
  });
  const schedule = {
    every: z.number().int().min(1).max(999).optional().describe('Repeat every N units (default 1)'),
    unit: z.enum(['day', 'week', 'month', 'year']).optional().describe('Default week'),
    start_date: z.string().optional().describe('First day it adds the item, YYYY-MM-DD (default today). Weekly repeats fall on this weekday.'),
    after_done: z
      .boolean()
      .optional()
      .describe(
        'Count each repeat from when the last item was checked off or deleted (e.g. "a week after I last did it"), ' +
          'instead of a fixed schedule from start_date (default false)',
      ),
    assign_to: z.string().optional().describe('Person name, "me", or "nobody"'),
  };

  server.registerTool(
    'list_repeating_todo_items',
    {
      title: 'Show repeating to-do items',
      description: 'The repeating items set up on a to-do list, with their schedule and the next date each adds its item.',
      inputSchema: { list: z.string().describe('List name or id') },
      annotations: READ,
    },
    tool(async ({ list }: { list: string }) => {
      const l = await findList(list);
      return { now: nowLine(), list: l.title, repeating: (await repeats(l.id)).map(repeatOut(await people())) };
    }),
  );

  server.registerTool(
    'add_repeating_todo_item',
    {
      title: 'Add a repeating to-do item',
      description:
        'Set up an item that is added to a to-do list on a schedule (e.g. every week). On each date it adds the item, ' +
        'unless the one it added last time is still open. If the start date is today or earlier, the first item is added now. ' +
        'With after_done, it is added again one interval after the last one was checked off or deleted.',
      inputSchema: { list: z.string().describe('List name or id'), text: z.string().min(1).max(500), ...schedule },
      annotations: WRITE,
    },
    tool(async (a: { list: string; text: string; every?: number; unit?: string; start_date?: string; after_done?: boolean; assign_to?: string }) => {
      const l = await findList(a.list);
      const body = { text: a.text, every: a.every, unit: a.unit, startDate: a.start_date, afterDone: a.after_done, assignedTo: await assignee(a.assign_to) };
      const { repeat } = await api('POST', `/api/todo/lists/${l.id}/repeats`, body);
      return { list: l.title, repeating: repeatOut(await people())(repeat) };
    }),
  );

  server.registerTool(
    'update_repeating_todo_item',
    {
      title: 'Change a repeating to-do item',
      description: 'Change the text, schedule or assignee of a repeating item. Its open item, if any, follows text and assignee changes.',
      inputSchema: {
        list: z.string().describe('List name or id'),
        repeating_item: z.string().describe('Its text (or part of it) or id'),
        text: z.string().min(1).max(500).optional(),
        ...schedule,
      },
      annotations: WRITE,
    },
    tool(async (a: { list: string; repeating_item: string; text?: string; every?: number; unit?: string; start_date?: string; after_done?: boolean; assign_to?: string }) => {
      const l = await findList(a.list);
      const r = await findRepeat(l.id, a.repeating_item);
      const body = { text: a.text, every: a.every, unit: a.unit, startDate: a.start_date, afterDone: a.after_done, assignedTo: await assignee(a.assign_to) };
      const { repeat } = await api('PATCH', `/api/todo/repeats/${r.id}`, body);
      return { list: l.title, repeating: repeatOut(await people())(repeat) };
    }),
  );

  server.registerTool(
    'delete_repeating_todo_item',
    {
      title: 'Stop a repeating to-do item',
      description: 'Stop an item repeating. Items it already added stay on the list.',
      inputSchema: { list: z.string(), repeating_item: z.string().describe('Its text (or part of it) or id') },
      annotations: DELETE,
    },
    tool(async ({ list, repeating_item }: { list: string; repeating_item: string }) => {
      const l = await findList(list);
      const r = await findRepeat(l.id, repeating_item);
      await api('DELETE', `/api/todo/repeats/${r.id}`);
      return { list: l.title, stopped: r.text };
    }),
  );

  // ----- Shopping (the To-do app's Shopping section) -----

  const shopping = async () => (await api('GET', '/api/shopping/items')).items as any[];
  const findShopping = async (q: string) => pick(await shopping(), q, (i) => i.id, (i) => [i.text], 'shopping item');
  const shopOut = (i: any) => ({
    id: i.id,
    text: i.text,
    ...(i.quantity && { quantity: i.quantity }),
    labels: i.labels,
    priority: i.priority,
    bought: i.bought,
  });
  const priority = z.enum(['low', 'medium', 'high']);

  server.registerTool(
    'get_shopping_list',
    {
      title: 'Show the shopping list',
      description:
        'The family shopping list (one list, shared by everyone; separate from the to-do lists). Items have labels, ' +
        'e.g. a shop or aisle, and a priority (high, medium or low); items to buy are listed high priority first. ' +
        'Optionally the buying history: everything bought before, most often first.',
      inputSchema: {
        priority: priority.optional().describe('Only items with this priority'),
        include_bought: z.boolean().default(false).describe('Also show items bought but not yet cleared'),
        include_history: z.boolean().default(false).describe('Also show past purchases with their labels'),
      },
      annotations: READ,
    },
    tool(async (a: { priority?: string; include_bought: boolean; include_history: boolean }) => ({
      now: nowLine(),
      items: (await shopping()).filter((i) => (a.include_bought || !i.bought) && (!a.priority || i.priority === a.priority)).map(shopOut),
      ...(a.include_history && {
        history: ((await api('GET', '/api/shopping/history')).items as any[]).map((h) => ({ text: h.text, labels: h.labels, times: h.count })),
      }),
    })),
  );

  server.registerTool(
    'add_shopping_items',
    {
      title: 'Add to the shopping list',
      description:
        'Add things to buy. Leave out labels to reuse the labels the same item had the last time it was bought. ' +
        'Priority is medium unless given. Something already on the list (not yet bought) is not added twice ' +
        '(a quantity or priority given then updates it).',
      inputSchema: {
        items: z
          .array(
            z.object({
              text: z.string().min(1).max(200),
              quantity: z.string().max(30).optional().describe('Optional, free text, e.g. "2" or "500 g"'),
              labels: z.array(z.string().max(30)).max(10).optional(),
              priority: priority.optional(),
            }),
          )
          .min(1)
          .max(50)
          .describe('Things to buy; labels optional'),
      },
      annotations: WRITE,
    },
    tool(async ({ items: things }: { items: { text: string; quantity?: string; labels?: string[]; priority?: string }[] }) => {
      const out = [];
      for (const t of things) {
        const res = await api('POST', '/api/shopping/items', t);
        out.push({ ...shopOut(res.item), ...(res.existing && { alreadyOnList: true }), ...(res.matched && { labelsFromHistory: true }) });
      }
      return { added: out };
    }),
  );

  server.registerTool(
    'update_shopping_item',
    {
      title: 'Change a shopping item',
      description:
        'Mark an item bought (or not), rename it, set its quantity ("" to remove), its priority, or its labels (replaces them all).',
      inputSchema: {
        item: z.string().describe('Item text (or part of it) or id'),
        bought: z.boolean().optional(),
        text: z.string().min(1).max(200).optional(),
        quantity: z.string().max(30).optional(),
        priority: priority.optional(),
        labels: z.array(z.string().max(30)).max(10).optional(),
      },
      annotations: WRITE,
    },
    tool(async (a: { item: string; bought?: boolean; text?: string; quantity?: string; priority?: string; labels?: string[] }) => {
      const i = await findShopping(a.item);
      const { item } = await api('PATCH', `/api/shopping/items/${i.id}`, {
        bought: a.bought,
        text: a.text,
        quantity: a.quantity,
        priority: a.priority,
        labels: a.labels,
      });
      return shopOut(item);
    }),
  );

  server.registerTool(
    'move_shopping_item',
    {
      title: 'Move a shopping item',
      description:
        'Change where an item still to buy sits on the shopping list (the "My order" view, also the order within each ' +
        'label): first, last, or right after another item. The list always shows high priority first, so this orders ' +
        'it among items of its own priority (change the priority with update_shopping_item).',
      inputSchema: {
        item: z.string().describe('Item text (or part of it) or id'),
        to: z.enum(['first', 'last', 'after']).describe('"after" needs after_item'),
        after_item: z.string().optional().describe('The item still to buy it should come right after (text or id)'),
      },
      annotations: WRITE,
    },
    tool(async (a: { item: string; to: 'first' | 'last' | 'after'; after_item?: string }) => {
      const i = await findShopping(a.item);
      // In the manual order (the list shows it grouped by priority).
      const open = (await shopping()).filter((x) => !x.bought && x.id !== i.id).sort((x, y) => x.position - y.position || x.id - y.id);
      let afterId: number | null = null;
      if (a.to === 'last') afterId = open.length ? open[open.length - 1].id : null;
      if (a.to === 'after') {
        if (!a.after_item) throw new Error('after_item is needed with to: "after"');
        afterId = pick(open, a.after_item, (x) => x.id, (x) => [x.text], 'item still to buy').id;
      }
      await api('POST', `/api/shopping/items/${i.id}/move`, { afterId });
      return { items: (await shopping()).filter((x) => !x.bought).map(shopOut) };
    }),
  );

  server.registerTool(
    'delete_shopping_item',
    {
      title: 'Delete a shopping item',
      description: 'Remove a mistaken item from the shopping list and its history (to tick it off, use update_shopping_item).',
      inputSchema: { item: z.string().describe('Item text (or part of it) or id') },
      annotations: DELETE,
    },
    tool(async ({ item }: { item: string }) => {
      const i = await findShopping(item);
      await api('DELETE', `/api/shopping/items/${i.id}`);
      return { deleted: i.text };
    }),
  );

  server.registerTool(
    'clear_bought_items',
    {
      title: 'Clear bought items',
      description: 'Take everything already bought off the shopping list (it stays in the buying history).',
      annotations: WRITE,
    },
    tool(async () => api('POST', '/api/shopping/clear-bought')),
  );

  // ----- Sleep -----

  const children = async () => (await api('GET', '/api/sleep/children')).children as any[];
  async function findChild(q: string | undefined) {
    const all = await children();
    if (q === undefined) {
      if (all.length === 1) return all[0];
      throw new ToolError(all.length ? `Which child? ${all.map((c) => c.name).join(', ')}` : 'No children are set up in the Sleep app yet.');
    }
    return pick(all, q, (c) => c.id, (c) => [c.name], 'child');
  }
  const sleepsSince = async (childId: number, from: number) =>
    (await api('GET', `/api/sleep/children/${childId}/sleeps?from=${from}&to=${Date.now() + 86_400_000}`)).sleeps as any[];
  const rangeArgs = {
    from: z.string().optional().describe('First day, YYYY-MM-DD, any date in the past (default: 2 days before `to`)'),
    to: z.string().optional().describe('Last day, YYYY-MM-DD, included (default: the current day)'),
  };
  const rangeText = `Any range of past days, at most ${MAX_SLEEP_DAYS} days per call (call again for more); by default the last 3 days. `;
  /** The start of each sleep day (7 pm the evening before) from one date to another, oldest first, and the end of the last. */
  function sleepDays(from: string | undefined, to: string | undefined) {
    // Dates are counted as days since 1970, so that summer time doesn't matter.
    const parse = (s: string) => {
      const t = /^\d{4}-\d{2}-\d{2}$/.test(s.trim()) ? Date.parse(s.trim()) : NaN;
      // Some engines move 31 February on to March instead of refusing it.
      if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s.trim()) throw new ToolError(`Can't read the date "${s}". Use YYYY-MM-DD.`);
      return t / 86_400_000;
    };
    const p = localParts(windowStart(Date.now(), tz), tz);
    const current = Date.UTC(p.year, p.month - 1, p.day + 1) / 86_400_000;
    const last = to === undefined ? current : Math.min(parse(to), current);
    const first = from === undefined ? last - 2 : parse(from);
    if (first > current) throw new ToolError('`from` is in the future.');
    if (first > last) throw new ToolError('`from` is after `to`.');
    const count = last - first + 1;
    if (count > MAX_SLEEP_DAYS) {
      throw new ToolError(`That is ${count} days; at most ${MAX_SLEEP_DAYS} fit in one call. Ask for a shorter range, and call again for the rest.`);
    }
    const start = (n: number) => {
      const d = new Date(n * 86_400_000);
      return fromLocal(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate() - 1, DAY_START_HOUR, 0, 0, tz);
    };
    return { starts: Array.from({ length: count }, (_, i) => start(first + i)), end: start(last + 1) };
  }
  const sleepOut = (s: any) => ({
    id: s.id,
    fellAsleep: fmt(s.startAt),
    wokeUp: s.endAt === null ? 'still asleep' : fmt(s.endAt),
    duration: duration((s.endAt ?? Date.now()) - s.startAt),
    kind: isNight(s, tz) ? 'night' : 'nap',
    ...(s.note && { note: s.note }),
    ...(s.resettles.length && { resettled: s.resettles.map((r: any) => fmt(r.at)) }),
  });
  const childArg = z.string().optional().describe('Child name or id (can be left out if there is only one child)');
  const whenArgs = {
    minutes_ago: z.number().int().min(0).max(24 * 60).optional().describe('How many minutes ago (default 0 = now)'),
    time: z.string().optional().describe('Or a clock time "HH:MM" (most recent), or "YYYY-MM-DD HH:MM" local time'),
  };

  async function status(child: any) {
    const now = Date.now();
    const recent = await sleepsSince(child.id, now - 3 * 86_400_000);
    const current = recent.find((s) => s.endAt === null);
    const lastWake = recent.reduce<number | null>((t, s) => (s.endAt && (!t || s.endAt > t) ? s.endAt : t), null);
    const today = dayStats(recent, windowStart(now, tz), now, tz);
    return {
      now: nowLine(),
      child: child.name,
      state: current ? 'asleep' : 'awake',
      since: fmt(current ? current.startAt : lastWake),
      for: current ? duration(now - current.startAt) : lastWake ? duration(now - lastWake) : null,
      today: {
        note: 'A day runs 7 pm to 7 pm, so it includes the night before.',
        night: duration(today.nightMs),
        naps: `${today.naps} (${duration(today.napMs)})`,
        total: duration(today.nightMs + today.napMs),
      },
    };
  }

  server.registerTool(
    'list_children',
    { title: 'List children', description: 'The children in the Sleep app.', annotations: READ },
    tool(async () => ({ children: (await children()).map((c) => ({ id: c.id, name: c.name, birthDate: c.birthDate })) })),
  );

  server.registerTool(
    'sleep_status',
    {
      title: 'Sleep status',
      description: "Whether a child is asleep or awake right now, since when, and today's sleep totals.",
      inputSchema: { child: childArg },
      annotations: READ,
    },
    tool(async ({ child }: { child?: string }) => status(await findChild(child))),
  );

  server.registerTool(
    'log_fell_asleep',
    {
      title: 'Log fell asleep',
      description: 'Record that a child fell asleep now or a little while ago.',
      inputSchema: { child: childArg, ...whenArgs },
      annotations: WRITE,
    },
    tool(async ({ child, minutes_ago, time }: { child?: string; minutes_ago?: number; time?: string }) => {
      const c = await findChild(child);
      await api('POST', `/api/sleep/children/${c.id}/sleeps`, { startAt: when(minutes_ago, time), endAt: null });
      return status(c);
    }),
  );

  server.registerTool(
    'log_woke_up',
    {
      title: 'Log woke up',
      description: 'Record that a sleeping child woke up now or a little while ago.',
      inputSchema: { child: childArg, ...whenArgs },
      annotations: WRITE,
    },
    tool(async ({ child, minutes_ago, time }: { child?: string; minutes_ago?: number; time?: string }) => {
      const c = await findChild(child);
      const current = (await sleepsSince(c.id, Date.now() - 2 * 86_400_000)).find((s) => s.endAt === null);
      if (!current) throw new ToolError(`${c.name} isn't logged as asleep.`);
      await api('PATCH', `/api/sleep/sleeps/${current.id}`, { endAt: when(minutes_ago, time) });
      return status(c);
    }),
  );

  server.registerTool(
    'log_resettled',
    {
      title: 'Log resettled',
      description:
        'Record that a child half woke and was settled again, now or a little while ago, so the same sleep goes on. ' +
        'If they are logged as awake, their last sleep is opened again and the time it ended becomes the resettling (minutes_ago and time are then not used).',
      inputSchema: { child: childArg, ...whenArgs },
      annotations: WRITE,
    },
    tool(async ({ child, minutes_ago, time }: { child?: string; minutes_ago?: number; time?: string }) => {
      const c = await findChild(child);
      const last = (await sleepsSince(c.id, Date.now() - 2 * 86_400_000)).at(-1);
      if (!last) throw new ToolError(`No recent sleep is logged for ${c.name}.`);
      if (last.endAt === null) await api('POST', `/api/sleep/sleeps/${last.id}/resettles`, { at: when(minutes_ago, time) });
      else await api('POST', `/api/sleep/sleeps/${last.id}/resettled`);
      return status(c);
    }),
  );

  server.registerTool(
    'list_sleeps',
    {
      title: 'Sleep log',
      description:
        `Sleeps per day, newest day first, with totals. ${rangeText}` +
        'A day runs from 7 pm the evening before to 7 pm, so it starts with the night before. ' +
        '`resettled` lists the times in a sleep when the child half woke and was settled again.',
      inputSchema: { child: childArg, ...rangeArgs },
      annotations: READ,
    },
    tool(async ({ child, from, to }: { child?: string; from?: string; to?: string }) => {
      const c = await findChild(child);
      const now = Date.now();
      const { starts, end } = sleepDays(from, to);
      const all = (await api('GET', `/api/sleep/children/${c.id}/sleeps?from=${starts[0]}&to=${end}`)).sleeps as any[];
      return {
        now: nowLine(),
        child: c.name,
        days: starts
          .map((start) => dayStats(all, start, now, tz))
          .reverse()
          .map((d) => ({
            day: day(d.date, { weekday: 'short', month: 'short', day: 'numeric' }),
            from: fmt(d.start),
            to: fmt(d.end),
            night: duration(d.nightMs),
            naps: duration(d.napMs),
            sleeps: d.blocks.filter((b) => b.sleep.startAt >= d.start).map((b) => sleepOut(b.sleep)),
          })),
      };
    }),
  );

  server.registerTool(
    'list_cries',
    {
      title: 'Crying log',
      description:
        `When a baby camera detected crying, oldest first. ${rangeText}` +
        'A day runs from 7 pm the evening before to 7 pm. Each cry names the camera it came from, when known.',
      inputSchema: rangeArgs,
      annotations: READ,
    },
    tool(async (a: { from?: string; to?: string }) => {
      const { starts, end } = sleepDays(a.from, a.to);
      const { cries } = await api('GET', `/api/sleep/cries?from=${starts[0]}&to=${end}`);
      return {
        now: nowLine(),
        from: fmt(starts[0]),
        to: fmt(end),
        count: cries.length,
        cries: (cries as any[]).map((c) => ({ id: c.id, at: fmt(c.at), camera: c.cameraName ?? 'unknown' })),
      };
    }),
  );

  server.registerTool(
    'add_sleep',
    {
      title: 'Add a past sleep',
      description: 'Log a whole sleep after the fact, with start and end times.',
      inputSchema: {
        child: childArg,
        fell_asleep: z.string().describe('"YYYY-MM-DD HH:MM" local time, or "HH:MM" for the most recent such time'),
        woke_up: z.string().describe('Same format as fell_asleep'),
        note: z.string().max(500).optional(),
      },
      annotations: WRITE,
    },
    tool(async (a: { child?: string; fell_asleep: string; woke_up: string; note?: string }) => {
      const c = await findChild(a.child);
      const { sleep } = await api('POST', `/api/sleep/children/${c.id}/sleeps`, {
        startAt: parseWhen(a.fell_asleep),
        endAt: parseWhen(a.woke_up),
        note: a.note,
      });
      return { child: c.name, added: sleepOut(sleep) };
    }),
  );

  server.registerTool(
    'edit_sleep',
    {
      title: 'Edit a sleep',
      description: 'Change the times or note of a logged sleep (ids come from list_sleeps).',
      inputSchema: {
        sleep_id: z.number().int(),
        fell_asleep: z.string().optional().describe('"YYYY-MM-DD HH:MM" or "HH:MM"'),
        woke_up: z.string().optional().describe('"YYYY-MM-DD HH:MM" or "HH:MM"'),
        note: z.string().max(500).optional(),
      },
      annotations: WRITE,
    },
    tool(async (a: { sleep_id: number; fell_asleep?: string; woke_up?: string; note?: string }) => {
      const { sleep } = await api('PATCH', `/api/sleep/sleeps/${a.sleep_id}`, {
        startAt: a.fell_asleep === undefined ? undefined : parseWhen(a.fell_asleep),
        endAt: a.woke_up === undefined ? undefined : parseWhen(a.woke_up),
        note: a.note,
      });
      return { updated: sleepOut(sleep) };
    }),
  );

  server.registerTool(
    'delete_sleep',
    {
      title: 'Delete a sleep',
      description: 'Delete a logged sleep (ids come from list_sleeps).',
      inputSchema: { sleep_id: z.number().int() },
      annotations: DELETE,
    },
    tool(async ({ sleep_id }: { sleep_id: number }) => {
      await api('DELETE', `/api/sleep/sleeps/${sleep_id}`);
      return { deleted: sleep_id };
    }),
  );

  // ----- Family and home devices (the Family app) -----

  server.registerTool(
    'list_family',
    {
      title: 'List the family',
      description:
        "The family members in the Family app, each with their relationship, seen from the family's children (\"Our child\" = one of the children the Sleep app tracks).",
      annotations: READ,
    },
    tool(async () => ({
      family: ((await api('GET', '/api/family/members')).members as any[]).map((m) => ({
        id: m.id,
        name: m.name,
        relationship: relationshipLabel(m.relationship),
        birthDate: m.birthDate,
      })),
    })),
  );

  const lights = async () => (await api('GET', '/api/devices/lights')).lights as any[];
  async function findLight(q: string | undefined) {
    const all = await lights();
    if (q === undefined) {
      if (all.length === 1) return all[0];
      throw new ToolError(all.length ? `Which light? ${all.map((l) => l.name).join(', ')}` : 'No lights are set up in the Family app yet.');
    }
    return pick(all, q, (l) => l.id, (l) => [l.name], 'light');
  }
  const lightOut = (l: any) => ({
    id: l.id,
    name: l.name,
    now: !l.watched ? 'unknown: its home helper is offline' : !l.reachable ? 'not answering (switched off at the wall?)' : describeLight(l.state),
    lastReading: fmt(l.seenAt),
  });
  const lightArg = z.string().optional().describe('Light name or id (can be left out if there is only one)');

  server.registerTool(
    'list_lights',
    { title: 'List lights', description: 'The smart lights at home and what each is set to now.', annotations: READ },
    tool(async () => ({ now: nowLine(), lights: (await lights()).map(lightOut) })),
  );

  server.registerTool(
    'set_light',
    {
      title: 'Set a light',
      description:
        'Turn a smart light at home on or off, or change its brightness or colour. Giving a brightness or colour also ' +
        'turns it on. Colours: ' + Object.keys(COLOURS).join(', ') + '; or a white by kelvin (2500 warm – 6500 cool).',
      inputSchema: {
        light: lightArg,
        on: z.boolean().optional(),
        brightness: z.number().int().min(1).max(100).optional().describe('Percent'),
        colour: z.enum(Object.keys(COLOURS) as [string, ...string[]]).optional(),
        white_kelvin: z.number().int().min(2500).max(6500).optional(),
      },
      annotations: WRITE,
    },
    tool(async (a: { light?: string; on?: boolean; brightness?: number; colour?: string; white_kelvin?: number }) => {
      const l = await findLight(a.light);
      const change: Record<string, unknown> = {};
      if (a.colour) Object.assign(change, COLOURS[a.colour]);
      if (a.white_kelvin) change.colorTemp = a.white_kelvin;
      if (a.brightness) change.brightness = a.brightness;
      change.on = a.on ?? true;
      const { light } = await api('POST', `/api/devices/lights/${l.id}`, change);
      return lightOut(light);
    }),
  );

  server.registerTool(
    'light_history',
    {
      title: 'Light history',
      description: 'When a smart light was turned on or off or changed, and by whom, over the last few days.',
      inputSchema: { light: lightArg, days: z.number().int().min(1).max(14).default(1) },
      annotations: READ,
    },
    tool(async ({ light, days }: { light?: string; days: number }) => {
      const l = await findLight(light);
      const from = Date.now() - days * 86_400_000;
      const { events, before } = await api('GET', `/api/devices/lights/${l.id}/events?from=${from}&to=${Date.now() + 60_000}`);
      const what = (e: any) =>
        e.kind === 'unwatched' ? 'not watched (the home helper was offline)' : e.kind === 'unreachable' ? 'not answering' : describeLight(e.state);
      const by = (e: any) => (e.cause === 'wake' ? `wake light${e.childName ? ` for ${e.childName}` : ''}` : e.cause === 'app' ? (e.byName ?? 'the apps') : 'outside the apps');
      return {
        now: nowLine(),
        light: l.name,
        atStart: before ? what(before) : 'unknown',
        changes: (events as any[]).map((e) => ({ at: fmt(e.at), now: what(e), ...(e.kind === 'state' && { by: by(e) }) })),
      };
    }),
  );

  // ----- Today: the daily list -----

  const familyList = async () => (await api('GET', '/api/family/members')).members as any[];
  const findMember = async (q: string) => {
    const all = await familyList();
    if (/^(me|myself|i)$/i.test(q.trim())) {
      const mine = all.find((m) => m.userId === me.id);
      if (mine) return mine;
    }
    return pick(all, q, (m) => m.id, (m) => [m.name], 'family member');
  };
  async function findDaily(item: string, who: string | undefined) {
    const { items } = await api('GET', '/api/daily');
    const member = who === undefined ? undefined : await findMember(who);
    const all = (items as any[]).filter((i) => !member || i.memberId === member.id);
    const names = new Map((await familyList()).map((m) => [m.id, m.name]));
    return pick(all, item, (i) => i.id, (i) => [i.name, `${names.get(i.memberId)} ${i.name}`], 'daily item');
  }

  server.registerTool(
    'get_daily',
    {
      title: 'Daily list',
      description:
        "The Today app's daily list: what each family member takes or does every day (vitamins, exercise), whether " +
        "it's checked off today, and on how many of the last 7 days it was. The list starts fresh at local midnight. " +
        "Also what is on the calendar for today only (onlyToday).",
      annotations: READ,
    },
    tool(async () => {
      const [daily, members, users] = await Promise.all([api('GET', '/api/daily'), familyList(), people()]);
      return {
        now: nowLine(),
        people: members
          .map((m) => ({
            name: m.name,
            items: (daily.items as any[])
              .filter((i) => i.memberId === m.id)
              .map((i) => ({
                id: i.id,
                name: i.name,
                doneToday: i.done ? `${fmt(i.done.at)} by ${nameOf(users, i.done.by)}` : false,
                last7Days: `${i.doneDates.length} of ${(daily.days as string[]).filter((d) => d >= i.since).length} days`,
              })),
            onlyToday: (daily.events as any[]).filter((e) => e.memberId === m.id).map((e) => eventOut(e, members, users)),
          }))
          .filter((p) => p.items.length || p.onlyToday.length)
          .map(({ onlyToday, ...p }) => ({ ...p, ...(onlyToday.length && { onlyToday }) })),
      };
    }),
  );

  server.registerTool(
    'daily_history',
    {
      title: 'Daily list history',
      description:
        "How well each family member kept up with their daily list (vitamins, exercise) over the last days: for each " +
        'item the days checked off out of the days it was on the list, the current streak and the best ever.',
      inputSchema: { days: z.number().int().min(1).max(366).default(30) },
      annotations: READ,
    },
    tool(async ({ days }: { days: number }) => {
      const [h, members] = await Promise.all([api('GET', `/api/daily/history?days=${days}`), familyList()]);
      const onList = (i: any) => (h.days as string[]).filter((d) => d >= i.since && (i.until === null || d <= i.until) && d !== h.today);
      return {
        now: nowLine(),
        from: h.days[0],
        note: 'Today is left out of the counts while it is still going.',
        people: members
          .map((m) => ({
            name: m.name,
            items: (h.items as any[])
              .filter((i) => i.memberId === m.id)
              .map((i) => {
                const counted = onList(i);
                return {
                  name: i.name,
                  ...(i.until !== null && { removedAfter: i.until }),
                  done: `${i.doneDates.filter((d: string) => counted.includes(d)).length} of ${counted.length} days`,
                  doneToday: i.doneDates.includes(h.today),
                  streak: i.streak,
                  bestStreak: i.bestStreak,
                };
              }),
          }))
          .filter((p) => p.items.length),
      };
    }),
  );

  server.registerTool(
    'check_daily_item',
    {
      title: 'Check off a daily item',
      description: 'Check off (or un-check) an item on the daily list for today, or for one of the last 7 days.',
      inputSchema: {
        item: z.string().describe('Item name or id'),
        person: z.string().optional().describe('Whose item, if the name alone is ambiguous ("me" for me)'),
        done: z.boolean().default(true),
        date: z.string().optional().describe('YYYY-MM-DD, default today'),
      },
      annotations: WRITE,
    },
    tool(async (a: { item: string; person?: string; done: boolean; date?: string }) => {
      const i = await findDaily(a.item, a.person);
      const { item } = await api('PUT', `/api/daily/items/${i.id}/done`, { done: a.done, ...(a.date && { date: a.date }) });
      return { now: nowLine(), name: item.name, doneToday: !!item.done, doneDates: item.doneDates };
    }),
  );

  server.registerTool(
    'add_daily_item',
    {
      title: 'Add to the daily list',
      description: 'Add something a family member takes or does every day, e.g. "Vitamin D 1000 IU". The amount goes in the name.',
      inputSchema: { person: z.string().describe('Family member name or id ("me" for me)'), name: z.string() },
      annotations: WRITE,
    },
    tool(async ({ person: who, name }: { person: string; name: string }) => {
      const m = await findMember(who);
      const { item } = await api('POST', '/api/daily/items', { memberId: m.id, name });
      return { id: item.id, person: m.name, name: item.name };
    }),
  );

  // Today's calendar: things to do on one day.

  const eventOut = (e: any, members: any[], users: any[]) => ({
    id: e.id,
    name: e.name,
    date: e.date,
    person: members.find((m) => m.id === e.memberId)?.name ?? '?',
    done: e.done ? `${fmt(e.done.at)} by ${nameOf(users, e.done.by)}` : false,
  });

  server.registerTool(
    'list_calendar',
    {
      title: 'Calendar',
      description: "The Today app's calendar: things a family member has to do on one particular day, from one date to another (both included).",
      inputSchema: {
        from: z.string().describe('YYYY-MM-DD'),
        to: z.string().describe('YYYY-MM-DD, at most 400 days later'),
        person: z.string().optional().describe('Only this family member ("me" for me)'),
      },
      annotations: READ,
    },
    tool(async ({ from, to, person: who }: { from: string; to: string; person?: string }) => {
      const [{ events }, members, users] = await Promise.all([
        api('GET', `/api/daily/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
        familyList(),
        people(),
      ]);
      const member = who === undefined ? undefined : await findMember(who);
      return { now: nowLine(), events: (events as any[]).filter((e) => !member || e.memberId === member.id).map((e) => eventOut(e, members, users)) };
    }),
  );

  server.registerTool(
    'add_calendar_event',
    {
      title: 'Add to the calendar',
      description:
        'Schedule something a family member has to do on one day, e.g. "Dentist 14:30". It shows on their Today list on that day only. ' +
        'A time goes in the name. For something to do every day use add_daily_item.',
      inputSchema: {
        person: z.string().describe('Family member name or id ("me" for me)'),
        name: z.string(),
        date: z.string().describe('YYYY-MM-DD'),
      },
      annotations: WRITE,
    },
    tool(async ({ person: who, name, date }: { person: string; name: string; date: string }) => {
      const m = await findMember(who);
      const { event } = await api('POST', '/api/daily/events', { memberId: m.id, name, date });
      return { now: nowLine(), id: event.id, person: m.name, name: event.name, date: event.date };
    }),
  );

  server.registerTool(
    'update_calendar_event',
    {
      title: 'Change a calendar event',
      description: 'Move, rename, reassign or check off something on the calendar. Get its id from list_calendar or get_daily.',
      inputSchema: {
        id: z.number().int(),
        name: z.string().optional(),
        date: z.string().optional().describe('YYYY-MM-DD, to move it to another day'),
        person: z.string().optional().describe('Family member name or id ("me" for me)'),
        done: z.boolean().optional(),
      },
      annotations: WRITE,
    },
    tool(async (a: { id: number; name?: string; date?: string; person?: string; done?: boolean }) => {
      const memberId = a.person === undefined ? undefined : (await findMember(a.person)).id;
      let { event } = await api('PATCH', `/api/daily/events/${a.id}`, { name: a.name, date: a.date, memberId });
      if (a.done !== undefined) ({ event } = await api('PUT', `/api/daily/events/${a.id}/done`, { done: a.done }));
      return { now: nowLine(), ...eventOut(event, await familyList(), await people()) };
    }),
  );

  // ----- Meals (the Family app) -----

  // Meals are only kept for these. A baby eats something else, so isn't part of "everyone".
  const eaters = async () => (await familyList()).filter((m) => m.relationship === 'parent' || m.relationship === 'child');
  const babyOn = (m: any, date: string) => {
    if (!m.birthDate) return false;
    const [y, rest] = [Number(m.birthDate.slice(0, 4)), m.birthDate.slice(4)];
    return date < `${y + 1}${rest}`;
  };
  async function findEaters(names: string[], date: string): Promise<number[]> {
    const all = await eaters();
    const ids: number[] = [];
    for (const name of names) {
      if (/^(everyone|everybody|all|all of us|family|the family|us|we)$/i.test(name.trim())) ids.push(...all.filter((m) => !babyOn(m, date)).map((m) => m.id));
      else ids.push((await findEater(name, all)).id);
    }
    return [...new Set(ids)];
  }
  async function findEater(name: string, all?: any[]) {
    const from = all ?? (await eaters());
    const mine = /^(me|myself|i)$/i.test(name.trim()) && from.find((m) => m.userId === me.id);
    return mine || pick(from, name, (m) => m.id, (m) => [m.name], 'person whose meals are kept');
  }

  /** The same meal had by several people is one entry, with each person's meal id. */
  function mealsOut(meals: any[], members: any[]) {
    const groups = new Map<string, any[]>();
    for (const m of meals) {
      const key = JSON.stringify([m.date, m.meal, m.time, m.description, m.items]);
      groups.set(key, [...(groups.get(key) ?? []), m]);
    }
    return [...groups.values()].map((g) => ({
      date: g[0].date,
      meal: g[0].meal as MealTime,
      time: (g[0].time ?? 'unknown') as string,
      ...(isAfterMidnight(g[0].meal, g[0].time) && { after_midnight: true }),
      description: g[0].description as string,
      eaten_by: g.map((m) => ({ person: members.find((x) => x.id === m.memberId)?.name ?? '?', meal_id: m.id as number })),
      // Apart, as add_meals and update_meals take them.
      ...(g[0].items.some((i: MealItem) => i.dish) && {
        dishes: (g[0].items as MealItem[]).flatMap(({ dish, name, ...i }) => (dish ? [{ dish: name, dish_id: dish.id, version: dish.version, portions: dish.portions, ...i }] : [])),
      }),
      items: (g[0].items as MealItem[]).filter((i) => !i.dish),
      total_each: addUp(g[0].items),
    }));
  }
  /** What each person had in all on each of the days. */
  function dayTotals(totals: MealTotal[], members: any[]) {
    return members.flatMap((m) =>
      dailyAverage(totals.filter((t) => t.memberId === m.id)).days.map((d) => ({ person: m.name as string, date: d.date, ...d.nutrition })),
    ).sort((a, b) => a.date.localeCompare(b.date));
  }
  const totalsBetween = async (from: string, to: string, member?: number) =>
    api('GET', `/api/meals/totals?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${member === undefined ? '' : `&member=${member}`}`);
  /** What was saved, and what the days it is on come to now for the people concerned. */
  async function savedMeals(meals: any[]) {
    const members = await familyList();
    const dates = [...new Set(meals.map((m) => m.date as string))].sort();
    const touched = new Set(meals.map((m) => `${m.memberId} ${m.date}`));
    const totals: MealTotal[] = [];
    for (const d of dates) totals.push(...((await totalsBetween(d, d)).totals as MealTotal[]).filter((t) => touched.has(`${t.memberId} ${t.date}`)));
    return { now: nowLine(), saved: mealsOut(meals, members), day_totals: dayTotals(totals, members) };
  }

  const grams = (what: string) => z.number().min(0).describe(what);
  const PART_HELP = 'Give it whenever you can estimate it sensibly, 0 when there is none; leave it out when you can\'t tell';
  const CONFIDENCE_HELP =
    'Always give it: how close these numbers probably are, amount and contents together, 0 to 1. About 0.95: a label and a weighed amount; 0.8: a known food, amount well known; ' +
    '0.6: amount or recipe estimated, e.g. from a photo; 0.4 or less: mostly a guess';
  /** For descriptions of tools that give sums. */
  const SUMS_HELP = 'confidence (0 to 1) is how good the estimates are, weighted by calories; `partial` names what is not known for every food, so the real number is higher.';
  type ItemIn = Omit<MealItem, 'amount'> & { amount?: string };
  // Made anew for each use: a shared one becomes a $ref in the schema, which not every assistant follows.
  const mealItem = () => z.object({
    name: z.string().min(1).max(120).describe('One food, e.g. "Brown rice, cooked"'),
    amount: z.string().max(60).optional().describe('How much one person had, e.g. "150 g", "2 slices", "1 cup (240 ml)"'),
    calories: z.number().min(0).describe('kcal'),
    fat: grams('g, all of it'),
    saturated_fat: grams(`g, the part of fat that is saturated. ${PART_HELP}`).optional(),
    carbs: grams('g, without the fiber'),
    sugar: grams(`g, the part of carbs that is sugar. ${PART_HELP}`).optional(),
    fiber: grams('g, all of it'),
    soluble_fiber: grams(`g, the part of fiber that is soluble. ${PART_HELP}`).optional(),
    insoluble_fiber: grams('g, the rest of the fiber: the two add up to it').optional(),
    protein: grams('g'),
    confidence: z.number().min(0).max(1).optional().describe(CONFIDENCE_HELP),
  });
  const mealTime = z.enum(MEAL_TIMES.map((m) => m.key) as [MealTime, ...MealTime[]]);
  const MEAL_TIME_HELP = 'breakfast, lunch or dinner, by the time of day. snack or late_snack (late at night) only if the person says it was a snack';
  const MEAL_START_HELP = 'When they started eating, "HH:MM" local time (24 hours)';
  const MEAL_DESCRIPTION_HELP = 'What the meal was, in a sentence, e.g. "Chicken curry with rice and a side salad". Never when: that goes in `time`';
  const startIn = (time: string | undefined) => (time !== undefined && /^\s*unknown\s*$/i.test(time) ? null : time);
  const ITEMS_HELP = 'Every food that is not from the catalog as its own item (rice, chicken, sauce, oil…), with your best estimates for the amount one person had';
  type DishIn = { dish: string; portions?: number; amount?: string; version?: number };
  const mealDish = () => z.object({
    dish: z.string().min(1).describe('Its name in the catalog, or its id'),
    portions: z.number().min(0.01).max(50).optional().describe("How many of the dish's portions one person had, default 1; a third of a plate is 0.333 when a portion is a plate"),
    amount: z.string().max(60).optional().describe('The same in the person\'s words, e.g. "a third of a plate"'),
    version: z.number().int().optional().describe('Leave out for the way we made it on that date'),
  });
  const DISHES_HELP = 'What came from the catalog (list_dishes). Only linked here: later corrections of the dish count for this meal too';
  /** By name among those in the catalog; by id also one that is only in old meals. */
  async function findDish(q: string): Promise<any> {
    if (/^\d+$/.test(q.trim())) return (await api('GET', `/api/dishes/${q.trim()}`)).dish;
    return pick((await api('GET', '/api/dishes')).dishes as any[], q, (d) => d.id, (d) => [d.name, ...d.aliases], 'dish in the catalog');
  }
  /** Dishes and foods as the API takes them, in one list; undefined when neither was given. */
  async function itemsIn(dishes: DishIn[] | undefined, items: ItemIn[] | undefined) {
    if (!dishes && !items) return undefined;
    const linked = [];
    for (const { dish, ...d } of dishes ?? []) linked.push({ ...d, dishId: (await findDish(dish)).id as number });
    return [...linked, ...(items ?? [])];
  }

  server.registerTool(
    'list_meals',
    {
      title: 'What we ate',
      description:
        'Every meal from one date to another (both included; today by default), complete, in the order of the day: who had it, when they started eating (`time`; after_midnight: in the night after that date), description, all items with amounts and nutrition ' +
        '(kcal, and grams), and what each person had in all per day. ' + SUMS_HELP + ' A meal several people had exactly alike is one entry with each person\'s meal_id in eaten_by. ' +
        'The meal_ids are what update_meals and delete_meals need. For averages over longer times use meal_statistics.',
      inputSchema: {
        from: z.string().optional().describe('YYYY-MM-DD, default today (or `to`)'),
        to: z.string().optional().describe('YYYY-MM-DD, default today; at most 31 days in all'),
        person: z.string().optional().describe('Only this person ("me" for me)'),
      },
      annotations: READ,
    },
    tool(async (a: { from?: string; to?: string; person?: string }) => {
      const member = a.person === undefined ? undefined : (await findEater(a.person)).id;
      const query = new URLSearchParams({ ...(a.from && { from: a.from }), ...(a.to && { to: a.to }), ...(member !== undefined && { member: String(member) }) });
      // Asked of the totals first: they are small, whatever the range.
      const { from, to, totals } = await api('GET', `/api/meals/totals?${query}`);
      if (Date.parse(to) - Date.parse(from) >= 31 * 86_400_000) throw new ToolError('At most 31 days at once; for longer times use meal_statistics, or ask again for the next part.');
      const [{ meals }, members] = await Promise.all([api('GET', `/api/meals?${query}`), familyList()]);
      return { now: nowLine(), from, to, meals: mealsOut(meals, members), day_totals: dayTotals(totals, members) };
    }),
  );

  server.registerTool(
    'add_meals',
    {
      title: 'Record meals',
      description:
        'Record what people in the family ate, today or on any past day; one or more meals at once, each for one or more people (saved separately for each). ' +
        'First look in the catalog with list_dishes: what is in it goes in `dishes`, with how much of it they had. Something ordinary that is missing and they will ' +
        'probably have again: add it with add_dish first (no need to ask, but say so). Only the rest (one-offs, special variations, extras) goes in `items`, ' +
        'split into its separate foods, each with your own estimates; only ask when you can\'t tell what it was. ' +
        'People who had different amounts or foods (a small child\'s portion) need their own entry in `meals`. ' +
        'Water, tea, coffee and other drinks are not tracked as fluids; a drink that is food (smoothie, juice, milk) is an item like any other. ' +
        'Vitamins are not recorded. If it may be recorded already, look with list_meals first, and correct it with update_meals.',
      inputSchema: {
        meals: z
          .array(
            z.object({
              people: z
                .array(z.string())
                .min(1)
                .describe('Who had it: names, "me", or "everyone" (the parents and our children, but no baby under 1: a baby\'s food is only recorded by name)'),
              date: z.string().optional().describe('YYYY-MM-DD, default today. What was had after midnight, before going to bed, belongs to the day before'),
              meal: mealTime.describe(MEAL_TIME_HELP),
              time: z
                .string()
                .describe(
                  `${MEAL_START_HELP}. Now, if they are eating or say they just started; otherwise as they say, also roughly ("around noon" is 12:00). ` +
                    'If they don\'t say and it isn\'t clear, ask; "unknown" only when they don\'t know. People who ate at different times need their own entry',
                ),
              description: z.string().min(1).max(500).describe(MEAL_DESCRIPTION_HELP),
              dishes: z.array(mealDish()).max(60).optional().describe(DISHES_HELP),
              items: z.array(mealItem()).max(60).optional().describe(ITEMS_HELP),
            }),
          )
          .min(1)
          .max(50),
      },
      annotations: WRITE,
    },
    tool(async ({ meals }: { meals: { people: string[]; date?: string; meal: MealTime; time: string; description: string; dishes?: DishIn[]; items?: ItemIn[] }[] }) => {
      const body = [];
      for (const { people: who, dishes, items, ...m } of meals) body.push({ ...m, time: startIn(m.time), items: await itemsIn(dishes, items), memberIds: await findEaters(who, m.date ?? localDate(Date.now(), tz)) });
      return savedMeals((await api('POST', '/api/meals', { meals: body })).meals);
    }),
  );

  server.registerTool(
    'update_meals',
    {
      title: 'Change meals',
      description:
        'Change meals of any day, however long ago. Every meal_id given gets the same change, so for a meal several people had give all their ids, or only one to ' +
        'change it for that person. Leave out what stays the same. To correct one food or dish (how much of it, or its version), remove it and add it again as it should be. ' +
        'When a dish itself is wrong, in every meal, use update_dish instead. ' +
        'To record that someone else had it too, use add_meals.',
      inputSchema: {
        meal_ids: z.array(z.number().int()).min(1).max(100).describe('From list_meals or add_meals'),
        date: z.string().optional().describe('YYYY-MM-DD, to move it to another day'),
        meal: mealTime.optional().describe(MEAL_TIME_HELP),
        time: z.string().optional().describe(`${MEAL_START_HELP}; "unknown" takes it away`),
        description: z.string().min(1).max(500).optional().describe(MEAL_DESCRIPTION_HELP),
        person: z.string().optional().describe('To give it to someone else, when it was recorded for the wrong person (one meal_id only)'),
        items: z.array(mealItem()).min(1).max(60).optional().describe('With `dishes`, everything in the meal, in place of all that was there'),
        dishes: z.array(mealDish()).min(1).max(60).optional().describe('Goes with `items`: giving either replaces all foods and dishes'),
        remove_items: z.array(z.string()).optional().describe('Names of foods or dishes to take out'),
        add_dishes: z.array(mealDish()).min(1).max(60).optional(),
        add_items: z.array(mealItem()).min(1).max(60).optional(),
      },
      annotations: WRITE,
    },
    tool(async (a: { meal_ids: number[]; date?: string; meal?: MealTime; time?: string; description?: string; person?: string; items?: ItemIn[]; dishes?: DishIn[]; remove_items?: string[]; add_items?: ItemIn[]; add_dishes?: DishIn[] }) => {
      const { meal_ids: ids, person: who, remove_items: removeItems, ...given } = a;
      const { items: newItems, dishes, add_items, add_dishes, ...fields } = given;
      const rest = { ...fields, time: startIn(fields.time), items: await itemsIn(dishes, newItems) };
      const addItems = await itemsIn(add_dishes, add_items);
      if (!Object.values({ who, removeItems, addItems, ...rest }).some((v) => v !== undefined)) throw new ToolError('Nothing to change: give at least one field.');
      const memberId = who === undefined ? undefined : (await findEater(who)).id;
      return savedMeals((await api('PATCH', '/api/meals', { ids, ...rest, memberId, removeItems, addItems })).meals);
    }),
  );

  server.registerTool(
    'delete_meals',
    {
      title: 'Delete meals',
      description: 'Delete meals that were recorded by mistake. This cannot be undone; to correct one use update_meals.',
      inputSchema: { meal_ids: z.array(z.number().int()).min(1).max(100).describe('From list_meals; each is one person\'s meal') },
      annotations: DELETE,
    },
    tool(async ({ meal_ids }: { meal_ids: number[] }) => ({
      deleted: mealsOut((await api('DELETE', '/api/meals', { ids: meal_ids })).deleted, await familyList()),
    })),
  );

  server.registerTool(
    'meal_statistics',
    {
      title: 'Meal statistics',
      description:
        "What each person ate on average per day from one date to another (default: the last 30 days), also per kind of meal, and each day's total. " +
        'Only days with something recorded count, and today is left out of the averages while it is still going. A low day can be one that was not recorded in full. ' +
        SUMS_HELP,
      inputSchema: {
        from: z.string().optional().describe('YYYY-MM-DD, default 30 days before `to`'),
        to: z.string().optional().describe('YYYY-MM-DD, default today; at most 366 days in all'),
        person: z.string().optional().describe('Only this person ("me" for me)'),
      },
      annotations: READ,
    },
    tool(async (a: { from?: string; to?: string; person?: string }) => {
      const member = a.person === undefined ? undefined : (await findEater(a.person)).id;
      const today = localDate(Date.now(), tz);
      const to = a.to ?? today;
      const from = a.from ?? (Number.isNaN(Date.parse(to)) ? to : new Date(Date.parse(to) - 30 * 86_400_000).toISOString().slice(0, 10));
      const [{ totals }, members] = await Promise.all([totalsBetween(from, to, member), familyList()]);
      return {
        now: nowLine(),
        from,
        to,
        people: members
          .map((m) => {
            const mine = (totals as MealTotal[]).filter((t) => t.memberId === m.id);
            const over = mine.filter((t) => t.date !== today);
            const { days, average } = dailyAverage(over);
            return {
              name: m.name,
              days_recorded: days.length,
              ...(average && { average_per_day: average, by_meal: averageByMeal(over).map((x) => ({ meal: mealTimeLabel(x.meal), days: x.days, average: x.average })) }),
              each_day: dailyAverage(mine).days.map((d) => ({ date: d.date, ...d.nutrition })),
            };
          })
          .filter((p) => p.each_day.length),
      };
    }),
  );

  // ----- The catalog of dishes -----

  const dishFull = (d: any) => ({
    id: d.id,
    name: d.name,
    aliases: d.aliases,
    notes: d.notes,
    ...(d.removed && { removed: true }),
    // The newest first.
    versions: d.versions.map((v: any) => ({
      version: v.version,
      since: v.since ?? 'the start',
      ...(v.change && { what_changed: v.change }),
      portion: v.portion,
      items: v.items,
      nutrition_per_portion: v.nutrition,
      times_had: v.times,
      last_had: v.lastDate,
    })),
  });
  const ALIASES_HELP = 'Other names people use for it, also how dictation tends to misspell it';
  const PORTION_HELP = 'What one usual portion for an adult is, with its weight or volume, e.g. "1 plate (about 400 g)", "1 slice (45 g)"';
  const DISH_ITEMS_HELP = 'Everything in one portion, each food as its own item with your best estimates';

  server.registerTool(
    'list_dishes',
    {
      title: 'Catalog of dishes',
      description:
        'The catalog of dishes and foods the family has again and again: name, other names, what one portion is and its nutrition, as they make it now. ' +
        'Look here before recording a meal. What is in a dish and its older versions: get_dish. ' + SUMS_HELP,
      inputSchema: {},
      annotations: READ,
    },
    tool(async () => ({
      dishes: ((await api('GET', '/api/dishes')).dishes as any[]).map((d) => ({
        id: d.id,
        name: d.name,
        ...(d.aliases.length && { aliases: d.aliases }),
        portion: d.versions[0].portion,
        ...d.versions[0].nutrition,
        version: d.versions[0].version,
        times_had: d.times,
        last_had: d.lastDate,
      })),
    })),
  );

  server.registerTool(
    'get_dish',
    {
      title: 'One dish',
      description: 'A dish of the catalog in full: what is in a portion, its notes, and all its versions with how often and when last each was had.',
      inputSchema: { dish: z.string().describe('Name or id') },
      annotations: READ,
    },
    tool(async ({ dish }: { dish: string }) => ({ dish: dishFull(await findDish(dish)) })),
  );

  server.registerTool(
    'add_dish',
    {
      title: 'Add a dish to the catalog',
      description:
        'Put a dish, food or drink they will probably have again in the catalog, so that meals can link to it. Not for one-offs or a special variation of something. ' +
        'Look with list_dishes first that it isn\'t there under another name. To link meals recorded before, change them with update_meals (remove their items, add the dish).',
      inputSchema: {
        name: z.string().min(1).max(120).describe('Short, as they call it, e.g. "Lasagna"'),
        aliases: z.array(z.string().min(1).max(120)).max(20).optional().describe(ALIASES_HELP),
        portion: z.string().min(1).max(120).describe(PORTION_HELP),
        items: z.array(mealItem()).min(1).max(60).describe(DISH_ITEMS_HELP),
        notes: z.string().max(2000).optional().describe('How they make it, brands, what the estimates are based on'),
      },
      annotations: WRITE,
    },
    tool(async (a: { name: string; aliases?: string[]; portion: string; items: ItemIn[]; notes?: string }) => ({ saved: dishFull((await api('POST', '/api/dishes', a)).dish) })),
  );

  server.registerTool(
    'update_dish',
    {
      title: 'Change a dish',
      description:
        'Change a dish of the catalog, in one of two ways. new_version false: better information about the same dish (an ingredient that was missing, a more exact amount, a name). ' +
        'It counts at once for every meal that had this version, however old. new_version true: they make it differently from now on; ' +
        'the meals before keep the old version. If it isn\'t clear which one they mean, ask. Leave out what stays the same. For one meal that was different, use update_meals.',
      inputSchema: {
        dish: z.string().describe('Name or id'),
        new_version: z.boolean().describe('Whether the dish itself changed (true), or only what we know about it (false)'),
        version: z.number().int().optional().describe('Which version to correct, default the newest; only with new_version false'),
        since: z.string().optional().describe('Only with new_version true: YYYY-MM-DD, the first day it was made the new way. Meals already recorded from that day on get the new version. Default today, with recorded meals left as they are'),
        what_changed: z.string().max(2000).optional().describe('With new_version true: what is different, in a few words, e.g. "lentils instead of beef"'),
        name: z.string().min(1).max(120).optional(),
        aliases: z.array(z.string().min(1).max(120)).max(20).optional().describe(`All of them, in place of the old ones. ${ALIASES_HELP}`),
        notes: z.string().max(2000).optional().describe('In place of the old ones'),
        portion: z.string().min(1).max(120).optional().describe(`${PORTION_HELP}. Meals count in portions, so describe it better but don't make it bigger or smaller, except in a new version`),
        items: z.array(mealItem()).min(1).max(60).optional().describe(`In place of all the old ones. ${DISH_ITEMS_HELP}`),
        remove_items: z.array(z.string()).optional().describe('Names of items to take out'),
        add_items: z.array(mealItem()).min(1).max(60).optional(),
      },
      annotations: WRITE,
    },
    tool(async (a: {
      dish: string; new_version: boolean; version?: number; since?: string; what_changed?: string; name?: string; aliases?: string[]; notes?: string; portion?: string;
      items?: ItemIn[]; remove_items?: string[]; add_items?: ItemIn[];
    }) => {
      const { id } = await findDish(a.dish);
      const about = { name: a.name, aliases: a.aliases, notes: a.notes };
      const content = { portion: a.portion, items: a.items, removeItems: a.remove_items, addItems: a.add_items };
      const given = (o: object) => Object.values(o).some((v) => v !== undefined);
      if (!a.new_version) {
        if (a.since !== undefined) throw new ToolError('since is only for a new version.');
        if (!given({ ...about, ...content, change: a.what_changed })) throw new ToolError('Nothing to change: give at least one field.');
        const { dish } = await api('PATCH', `/api/dishes/${id}`, { ...about, ...content, version: a.version, change: a.what_changed });
        return { saved: dishFull(dish) };
      }
      if (a.version !== undefined) throw new ToolError('A new version follows the newest one: leave out version, or set new_version to false to correct an old one.');
      if (!given(content)) throw new ToolError('A new version needs something different in it: give items, add_items, remove_items or portion.');
      // The names first: one that is taken must not leave half a change behind.
      if (given(about)) await api('PATCH', `/api/dishes/${id}`, about);
      const { dish, movedMeals } = await api('POST', `/api/dishes/${id}/versions`, { ...content, since: a.since, change: a.what_changed });
      return { saved: dishFull(dish), recorded_meals_moved_to_it: movedMeals };
    }),
  );

  server.registerTool(
    'delete_dish',
    {
      title: 'Remove a dish',
      description:
        'Take a dish out of the catalog. Meals that had it keep it, with its nutrition. With `version`, delete only a version made by mistake, which no meal may have ' +
        '(give those another version first: update_meals, remove the dish and add it with that version).',
      inputSchema: { dish: z.string().describe('Name or id'), version: z.number().int().optional() },
      annotations: DELETE,
    },
    tool(async ({ dish, version }: { dish: string; version?: number }) => {
      const { id } = await findDish(dish);
      if (version !== undefined) return { saved: dishFull((await api('DELETE', `/api/dishes/${id}/versions/${version}`)).dish) };
      return { deleted: dishFull((await api('DELETE', `/api/dishes/${id}`)).deleted) };
    }),
  );

  // ----- How the apps are used -----

  const minutes = (ms: number) => Math.round(ms / 6000) / 10;
  const USAGE_HELP =
    'Kinds: session (an app on screen, until it is left), screen (one page of it, ids as :id), dialog, camera (watching; name is the state: "full screen", "floating window", ' +
    '"screen off" = listening only, "browser window/full screen/hidden"), camera_problem ("connecting", "not live"), camera_action, tap (name is what the button says; ' +
    '"dead" in data: nothing there), longpress, swipe, pinch, scroll (depth in % of the page), key, field (filled in, never what), submit, open (page loaded, with load time), widget, notification, ' +
    'error, change (saved something), failed (a refused or failed request), tool (used by an AI assistant).';
  const usageRange = {
    from: z.string().optional().describe('YYYY-MM-DD, default 7 days in all'),
    to: z.string().optional().describe('YYYY-MM-DD, default today; at most 366 days in all'),
    person: z.string().optional().describe('Only this person ("me" for me)'),
  };
  const usageFilters = {
    ...usageRange,
    app: z.enum(['home', 'messages', 'todo', 'sleep', 'recipes', 'buttons', 'family', 'today', 'assistant']).optional().describe('recipes is EatWell; assistant is what Claude and ChatGPT did'),
    kind: z.string().optional(),
    name: z.string().optional().describe('Exactly, e.g. "screen off"'),
    screen: z.string().optional().describe('Exactly, e.g. "/s/history"'),
  };
  type UsageArgs = { from?: string; to?: string; person?: string; app?: string; kind?: string; name?: string; screen?: string };
  async function usageQuery({ person: who, ...a }: UsageArgs) {
    const to = a.to ?? localDate(Date.now(), tz);
    const from = a.from ?? (Number.isNaN(Date.parse(to)) ? to : new Date(Date.parse(to) - 6 * 86_400_000).toISOString().slice(0, 10));
    const id = who === undefined ? undefined : await person(who);
    return (more: Record<string, string>) => {
      const q = Object.entries({ ...a, from, to, person: id, ...more }).filter(([, v]) => v !== undefined) as [string, string][];
      return new URLSearchParams(q.map(([k, v]) => [k, String(v)]));
    };
  }
  /** A row of counts as an assistant reads it. */
  const usageRow = (users: any[]) => ({ person, n, ms, activeMs, ...r }: any) => ({
    ...(person !== undefined && { person: users.find((u) => u.id === person)?.displayName ?? `user ${person}` }),
    ...r,
    times: n,
    ...(ms > 0 && { minutes: minutes(ms) }),
    ...(activeMs > 0 && { active_minutes: minutes(activeMs) }),
  });

  server.registerTool(
    'usage_summary',
    {
      title: 'How the apps are used',
      description:
        'How the family apps were used, to find what to improve: per person the time in each app, on each screen and in dialogs, what was tapped and swiped, ' +
        'watching the cameras (also with the screen off), when in the day, problems, and use through AI assistants. active_minutes is the part of the time with something done at ' +
        'least every 30 s. For other questions use usage_counts, for single events usage_events. Tracking began on 2026-12-31; the Android apps\' camera and widgets a little later.',
      inputSchema: usageRange,
      annotations: READ,
    },
    tool(async (a: UsageArgs) => {
      const users = await people();
      const q = await usageQuery(a);
      const row = usageRow(users);
      const get = async (by: string, more: Record<string, string> = {}, top = 60) => {
        const { rows } = await api('GET', `/api/usage?${q({ by, ...more })}`);
        return rows.length > top ? [...rows.slice(0, top).map(row), `… and ${rows.length - top} more: usage_counts`] : rows.map(row);
      };
      const { devices } = await api('GET', '/api/usage/devices');
      return {
        now: nowLine(),
        from: q({}).get('from'),
        to: q({}).get('to'),
        apps: await get('person,app', { kind: 'session' }),
        days: await get('person,day', { kind: 'session' }),
        hours_of_day: await get('person,hour', { kind: 'session' }),
        screens: await get('person,app,screen', { kind: 'screen' }),
        dialogs: await get('person,app,name', { kind: 'dialog' }, 40),
        cameras: await get('person,name', { kind: 'camera' }),
        cameras_by_day: await get('person,day,name', { kind: 'camera' }),
        camera_problems: await get('person,name', { kind: 'camera_problem' }),
        camera_actions: await get('person,name', { kind: 'camera_action' }),
        taps: await get('person,app,name', { kind: 'tap' }),
        swipes: await get('person,screen,name', { kind: 'swipe' }, 20),
        widgets: await get('person,app,name', { kind: 'widget' }),
        notifications: await get('person,name', { kind: 'notification' }),
        changes: await get('person,app,name', { kind: 'change' }, 40),
        errors: await get('person,app,name', { kind: 'error' }, 20),
        failed_requests: await get('person,name', { kind: 'failed' }, 20),
        assistant_tools: await get('person,screen,name', { kind: 'tool' }, 40),
        devices: devices.map((d: any) => ({ person: users.find((u) => u.id === d.person)?.displayName, id: d.id, about: d.about, last_used: fmt(d.lastAt) })),
      };
    }),
  );

  server.registerTool(
    'usage_counts',
    {
      title: 'Usage, counted',
      description: `How often things in the family apps happened and how long they lasted, split any way. ${USAGE_HELP}`,
      inputSchema: {
        ...usageFilters,
        split_by: z.array(z.enum(USAGE_SPLITS as [string, ...string[]])).min(1).max(5).describe('e.g. ["person", "hour"]; day, hour and weekday are local, of when it began (long stretches are cut at each full hour)'),
      },
      annotations: READ,
    },
    tool(async ({ split_by, ...a }: UsageArgs & { split_by: string[] }) => {
      const users = await people();
      const q = await usageQuery(a);
      const r = await api('GET', `/api/usage?${q({ by: split_by.join(',') })}`);
      return { now: nowLine(), from: r.from, to: r.to, rows: r.rows.map(usageRow(users)), ...(r.left && { left_out: r.left }) };
    }),
  );

  server.registerTool(
    'usage_events',
    {
      title: 'Usage, one by one',
      description: `Single things that happened in the family apps, the newest first, with all details: to follow what someone did step by step. ${USAGE_HELP}`,
      inputSchema: {
        ...usageFilters,
        limit: z.number().int().min(1).max(500).optional().describe('Default 100'),
        skip: z.number().int().min(0).optional().describe('To see the ones before'),
      },
      annotations: READ,
    },
    tool(async ({ limit, skip, ...a }: UsageArgs & { limit?: number; skip?: number }) => {
      const users = await people();
      const q = await usageQuery(a);
      const r = await api('GET', `/api/usage/events?${q({ limit: String(limit ?? 100), skip: String(skip ?? 0) })}`);
      return {
        now: nowLine(),
        from: r.from,
        to: r.to,
        more: r.more,
        events: r.events.map((e: any) => ({
          at: localDateTime(e.at, tz) + `:${String(Math.floor(e.at / 1000) % 60).padStart(2, '0')}`,
          person: users.find((u) => u.id === e.person)?.displayName,
          ...(e.device && { device: e.device }),
          app: e.app,
          kind: e.kind,
          name: e.name,
          ...(e.screen && { screen: e.screen }),
          ...(e.ms !== null && { seconds: Math.round(e.ms / 100) / 10 }),
          ...(e.activeMs !== null && { active_seconds: Math.round(e.activeMs / 100) / 10 }),
          ...(e.cont && { continued: true }),
          ...(e.data && { details: e.data }),
        })),
      };
    }),
  );

  // ----- The apps improving themselves -----

  const appName = z.enum(['home', 'messages', 'todo', 'sleep', 'recipes', 'buttons', 'family', 'today']);

  server.registerTool(
    'report_problem',
    {
      title: 'Report a problem with the apps',
      description:
        `Writes down something that annoys ${me.display_name} about the family apps themselves (hard to use, slow, broken, missing), for the nightly run in which Claude improves them. ` +
        'Use it when they complain about an app or ask to have it changed. In their own words, with what they were doing and what they would like instead, if they said so. Don\'t make anything up.',
      inputSchema: { text: z.string().min(1).max(4000), app: appName.optional().describe('Which app; recipes is EatWell') },
      annotations: WRITE,
    },
    tool(async ({ text, app: about }: { text: string; app?: string }) => {
      const { complaint } = await api('POST', '/api/complaints', { text, app: about });
      return { reported: { id: complaint.id, text: complaint.text } };
    }),
  );

  server.registerTool(
    'improvement_report',
    {
      title: 'How the apps improve themselves',
      description:
        'What the nightly self-improvement of the family apps found and did: its summary of each night (how the apps were used), the changes it made or proposes, each with the evidence, what was predicted and what came of it, and ' +
        'the complaints from everyone. It runs at 2:00 on a computer at home and decides about changes twice a week, the first time on 2027-01-08. It makes faults and small complaint fixes by itself; anything else is "proposed" and waits for ' +
        'decide_improvement. No nights lately means that it didn\'t run.',
      inputSchema: {
        nights: z.number().int().min(0).max(30).optional().describe('How many nights, default 3'),
        state: z.enum(IMPROVEMENT_STATES).optional().describe('Only improvements like this, e.g. proposed'),
      },
      annotations: READ,
    },
    tool(async ({ nights, state }: { nights?: number; state?: string }) => {
      const [r, users] = await Promise.all([api('GET', '/api/improvements'), people()]);
      const name = (id: number) => users.find((u) => u.id === id)?.displayName ?? `user ${id}`;
      const given = (o: object) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== null && !(Array.isArray(v) && !v.length)));
      return {
        now: nowLine(),
        last_night: r.nights[0]?.night ?? 'It never ran yet',
        nights: r.nights.slice(0, nights ?? 3).map(({ at, ...n }: any) => given(n)),
        improvements: r.improvements
          .filter((i: any) => !state || i.state === state)
          .slice(0, 50)
          .map(({ createdAt, shippedAt, decidedAt, decidedBy, answers, ...i }: any) =>
            given({ ...i, made: localDateTime(createdAt, tz), shipped: shippedAt && localDateTime(shippedAt, tz), decided_by: decidedBy && name(decidedBy), answers: answers.map((a: any) => `${name(a.person)}: ${a.better ? 'better' : 'not better'}`) }),
          ),
        complaints: r.complaints.slice(0, 50).map(({ at, person: who, text, ...x }: any) => given({ ...x, text: text ?? '(a recording that still has to be written down)', person: name(who), at: localDateTime(at, tz) })),
      };
    }),
  );

  server.registerTool(
    'decide_improvement',
    {
      title: 'Decide about a proposed improvement',
      description: 'Approves or turns down a proposed improvement of the apps (ids from improvement_report). Approved ones are built in one of the next nights. Only when the person clearly said so about this proposal.',
      inputSchema: { id: z.number().int(), approve: z.boolean(), note: z.string().max(1000).optional().describe('Their reason or wishes; the improver learns from it') },
      annotations: WRITE,
    },
    tool(async ({ id, ...a }: { id: number; approve: boolean; note?: string }) => {
      const { improvement: i } = await api('POST', `/api/improvements/${id}/decide`, a);
      return { id: i.id, title: i.title, state: i.state };
    }),
  );

  // ----- Messages -----

  const conversations = async (): Promise<{ id: number; name: string; with: string[]; unread: number; last: unknown }[]> => {
    const [convs, { users: all }] = await Promise.all([api('GET', '/api/conversations'), api('GET', '/api/users')]);
    return (convs.conversations as any[]).map((c) => {
      const others = (c.memberIds as number[])
        .filter((id) => id !== me.id)
        .map((id) => (all as any[]).find((u) => u.id === id)?.displayName ?? '?');
      return {
        id: c.id as number,
        name: (c.title as string | null) ?? (others.length ? others.join(', ') : 'Notes to self'),
        with: others,
        unread: c.unread as number,
        last: c.lastMessage ? messageOut(all)(c.lastMessage) : null,
      };
    });
  };
  const messageOut = (users: any[]) => (m: any) => ({
    from: m.senderId === me.id ? `${me.display_name} (me)` : (users.find((u) => u.id === m.senderId)?.displayName ?? '?'),
    at: fmt(m.createdAt),
    text: m.body,
    ...(m.attachment && { attachment: m.attachment.filename }),
  });
  /** By id, chat title, or the name of the person a 1:1 chat is with (1:1 chats win over groups). */
  async function findConversation(q: string) {
    const all = await conversations();
    const direct = all.filter((c) => c.with.length === 1);
    try {
      return pick(direct, q, (c) => c.id, (c) => [c.name, ...c.with], 'chat');
    } catch {
      return pick(all, q, (c) => c.id, (c) => [c.name, ...c.with], 'chat');
    }
  }

  server.registerTool(
    'list_chats',
    {
      title: 'List chats',
      description: 'Your chats in the Messages app, most recent first, with unread counts and the last message.',
      annotations: READ,
    },
    tool(async () => ({
      now: nowLine(),
      chats: await conversations(),
    })),
  );

  server.registerTool(
    'read_messages',
    {
      title: 'Read messages',
      description: "Recent messages in a chat, oldest first. Doesn't mark them as read.",
      inputSchema: {
        chat: z.string().describe('Chat name, the person it is with, or id'),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: READ,
    },
    tool(async ({ chat, limit }: { chat: string; limit: number }) => {
      const c = await findConversation(chat);
      const [{ messages }, { users }] = await Promise.all([
        api('GET', `/api/conversations/${c.id}/messages?limit=${limit}`),
        api('GET', '/api/users'),
      ]);
      return { now: nowLine(), chat: c.name, messages: (messages as any[]).map(messageOut(users)) };
    }),
  );

  server.registerTool(
    'send_message',
    {
      title: 'Send a message',
      description: `Send a text message in a chat, as ${me.display_name}.`,
      inputSchema: {
        chat: z.string().describe('Chat name, the person it is with, or id'),
        text: z.string().min(1).max(20_000),
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    tool(async ({ chat, text }: { chat: string; text: string }) => {
      const c = await findConversation(chat);
      const { message } = await api('POST', `/api/conversations/${c.id}/messages`, { body: text });
      return { chat: c.name, sent: { at: fmt(message.createdAt), text: message.body } };
    }),
  );

  // ----- Recipes (EatWell) -----

  const recipes = async (query: Record<string, string> = {}) =>
    (await api('GET', `/api/recipes?${new URLSearchParams(query)}`)).recipes as any[];
  const findRecipe = async (q: string) => pick(await recipes(), q, (r) => r.id, (r) => [r.title], 'recipe');
  const recipeSummary = (users: any[]) => (r: any) => ({
    id: r.id,
    title: r.title,
    ...(r.description && { description: r.description }),
    servings: r.servings,
    ...(r.prepMin !== null && { prepMin: r.prepMin }),
    ...(r.cookMin !== null && { cookMin: r.cookMin }),
    tags: r.tags,
    hasPicture: r.image !== null,
    addedBy: nameOf(users, r.addedBy),
    added: fmt(r.createdAt)?.slice(0, 10),
  });
  /** The whole recipe, structured (for editing) and as it reads at `servings`. */
  const recipeFull = (users: any[], r: any, servings?: number) => {
    const at = servings ?? r.servings;
    const ratio = at / r.servings;
    return {
      ...recipeSummary(users)(r),
      ...(r.notes && { notes: r.notes }),
      ...(r.updatedAt !== r.createdAt && { lastChanged: fmt(r.updatedAt), lastChangedBy: nameOf(users, r.updatedBy) }),
      ingredients: r.ingredients,
      steps: r.steps,
      readable: {
        servings: at,
        ingredients: r.ingredients.map((i: Ingredient) => (i.group ? `[${i.group}] ` : '') + ingredientLine(i, ratio)),
        steps: r.steps.map(
          (s: Step, n: number) =>
            `${n + 1}. ${renderStep(s.text, r.ingredients, ratio)}${s.durationMin ? ` (${s.durationMin} min${s.passive ? ', waiting' : ''})` : ''}`,
        ),
      },
    };
  };

  const ingredientSchema = z.object({
    key: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]*$/)
      .max(40)
      .describe('Short unique slug that steps use to reference it: "flour", "eggs", "milk-warm"'),
    name: z.string().min(1).max(200).describe('As it should read, plural where natural: "plain flour", "eggs", "red onion"'),
    amount: z.number().positive().optional().describe('Number for the recipe\'s servings; leave out for "to taste" / "for frying"'),
    unit: z.string().max(20).default('').describe('Metric: g, kg, ml, l, tsp, tbsp; "" for a count (3 eggs); or "clove", "can", "pinch"'),
    note: z.string().max(200).default('').describe('"room temperature", "finely chopped", "to taste"'),
    scalable: z.boolean().default(true).describe('false when it must not change with the servings (a 24 cm tin, 1 bay leaf)'),
    group: z.string().max(60).default('').describe('Optional heading for recipes with parts: "Dough", "Filling", "Sauce"'),
  });
  const stepSchema = z.object({
    text: z
      .string()
      .min(1)
      .max(3000)
      .describe(
        "One action (or a few quick ones), short enough to read at a glance while cooking. Never write an ingredient's " +
          'amount or name as plain text: write {{key}} (or {{key|50 g}} for part of it), so it reads naturally once ' +
          'filled in. With flour 300 g and eggs 3, "Whisk the {{eggs}}, then fold in the {{flour}}." reads "Whisk the 3 ' +
          'eggs, then fold in the 300 g plain flour." After a waiting step, say what to do meanwhile ("While the dough rests, …").',
      ),
    durationMin: z.number().min(0).optional().describe('How long the step takes, in minutes, when that matters'),
    passive: z.boolean().default(false).describe('true for waiting: resting, proving, marinating, baking, simmering unattended, chilling'),
  });
  const recipeFields = {
    title: z.string().min(1).max(200),
    description: z.string().max(2000).describe('One or two sentences: what it is and what makes it good'),
    servings: z.number().int().min(1).max(100).describe('How many servings the amounts are for'),
    prep_min: z.number().int().min(0).max(10_000).describe('Hands-on time, minutes (0 = not given)'),
    cook_min: z.number().int().min(0).max(10_000).describe('Cooking/baking/waiting time, minutes (0 = not given)'),
    tags: z
      .array(z.string().max(30))
      .max(20)
      .describe(
        '3–8 lowercase tags you choose so it can be found: course (dinner, dessert, drink, breakfast), main ingredient ' +
          '(chicken, lentils), cuisine (italian, indian), and qualities (quick, vegetarian, vegan, baking, one-pot, make-ahead, kid-friendly)',
      ),
    notes: z.string().max(10_000).describe("The person's own notes: tips, what they changed, how it went"),
    ingredients: z.array(ingredientSchema).max(100),
    steps: z.array(stepSchema).max(60),
    image_url: z
      .string()
      .url()
      .describe(
        'A picture of the dish: a direct https link to an image you showed or generated in this chat. It is downloaded ' +
          'and stored, so links that expire later are fine.',
      ),
  };
  const RECIPE_BODY: [string, string][] = [
    ['title', 'title'],
    ['description', 'description'],
    ['servings', 'servings'],
    ['prep_min', 'prepMin'],
    ['cook_min', 'cookMin'],
    ['tags', 'tags'],
    ['notes', 'notes'],
    ['ingredients', 'ingredients'],
    ['steps', 'steps'],
    ['image_url', 'imageUrl'],
  ];
  const toRecipeBody = (a: any) => {
    const b: any = {};
    for (const [from, to] of RECIPE_BODY) if (a[from] !== undefined) b[to] = a[from];
    // No null values in the tool schemas (ChatGPT can drop tools that allow them): 0 minutes means "not given".
    for (const k of ['prepMin', 'cookMin']) if (b[k] === 0) b[k] = null;
    return b;
  };

  server.registerTool(
    'add_recipe',
    {
      title: 'Save a recipe',
      description:
        `Save a recipe to EatWell, the family recipe app (it records that ${me.display_name} added it). Use it when the ` +
        'person asks to save or keep a recipe, typically the version you worked out together, with every change they ' +
        'asked for. Rules:\n' +
        '- English, metric (g, kg, ml, l, °C; tsp/tbsp for small amounts). Amounts are for `servings`.\n' +
        '- Each ingredient has a short unique `key`. Steps NEVER contain amounts or ingredient names as plain text, only ' +
        '{{key}} or {{key|amount}}: the app fills in the amounts for the servings the cook picks. Use every ingredient.\n' +
        '- Order steps for the shortest total time: slow and passive things first (preheat, soak, marinate, boil ' +
        'water, rest a dough), active work while they wait. Waiting steps: passive true, with durationMin.\n' +
        '- Choose the tags yourself. Pass image_url if the chat has a picture of the dish.\n' +
        'Fix any warnings in the result with update_recipe.',
      inputSchema: {
        ...recipeFields,
        description: recipeFields.description.default(''),
        servings: recipeFields.servings.default(4),
        prep_min: recipeFields.prep_min.optional(),
        cook_min: recipeFields.cook_min.optional(),
        tags: recipeFields.tags.default([]),
        notes: recipeFields.notes.default(''),
        ingredients: recipeFields.ingredients.min(1),
        steps: recipeFields.steps.min(1),
        image_url: recipeFields.image_url.optional(),
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    tool(async (a: any) => {
      const { recipe, warnings } = await api('POST', '/api/recipes', toRecipeBody(a));
      return { saved: recipeFull(await people(), recipe), ...(warnings.length && { warnings }) };
    }),
  );

  server.registerTool(
    'search_recipes',
    {
      title: 'Find recipes',
      description:
        'Recipes in EatWell, newest first. With no filters, all of them. `query` matches words in titles, ' +
        'descriptions, ingredients, tags and notes (every word must match).',
      inputSchema: {
        query: z.string().max(200).optional().describe('e.g. "chicken curry", "lemon"'),
        tag: z.string().max(30).optional().describe('e.g. "dessert", "quick"'),
        added_by: z.string().optional().describe('Person who added it (name, or "me")'),
      },
      annotations: READ,
    },
    tool(async (a: { query?: string; tag?: string; added_by?: string }) => {
      const q: Record<string, string> = {};
      if (a.query) q.q = a.query;
      if (a.tag) q.tag = a.tag;
      if (a.added_by) q.addedBy = String(await person(a.added_by));
      const [found, users] = await Promise.all([recipes(q), people()]);
      return { count: found.length, recipes: found.map(recipeSummary(users)) };
    }),
  );

  server.registerTool(
    'get_recipe',
    {
      title: 'Show a recipe',
      description:
        'A whole recipe: the structured fields (ingredients with keys, steps with {{key}} tokens; what update_recipe ' +
        'takes) and `readable`, the ingredients and steps as they read, optionally scaled to another number of servings.',
      inputSchema: {
        recipe: z.string().describe('Recipe title (or part of it) or id'),
        servings: z.number().int().min(1).max(100).optional().describe('Scale to this many servings'),
      },
      annotations: READ,
    },
    tool(async ({ recipe, servings }: { recipe: string; servings?: number }) => recipeFull(await people(), await findRecipe(recipe), servings)),
  );

  server.registerTool(
    'update_recipe',
    {
      title: 'Change a recipe',
      description:
        'Change a saved recipe: only the fields given change. `ingredients` and `steps` replace the whole list, so ' +
        'get_recipe first and send the full edited list, following the same rules as add_recipe ({{key}} tokens, ' +
        "metric, efficient order). image_url replaces the picture. The previous version is kept in the recipe's " +
        'history in the app. Recipes cannot be deleted from here; that is done in the app.',
      inputSchema: {
        recipe: z.string().describe('Recipe title (or part of it) or id'),
        title: recipeFields.title.optional(),
        description: recipeFields.description.optional(),
        servings: recipeFields.servings.optional(),
        prep_min: recipeFields.prep_min.optional(),
        cook_min: recipeFields.cook_min.optional(),
        tags: recipeFields.tags.optional(),
        notes: recipeFields.notes.optional(),
        ingredients: recipeFields.ingredients.optional(),
        steps: recipeFields.steps.optional(),
        image_url: recipeFields.image_url.optional(),
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    tool(async (a: any) => {
      const r = await findRecipe(a.recipe);
      const body = toRecipeBody(a);
      if (!Object.keys(body).length) throw new ToolError('Nothing to change: give at least one field.');
      const { recipe, warnings } = await api('PATCH', `/api/recipes/${r.id}`, body);
      return { saved: recipeFull(await people(), recipe), ...(warnings.length && { warnings }) };
    }),
  );

  server.registerTool(
    'add_recipe_to_shopping_list',
    {
      title: 'Shop for a recipe',
      description:
        "Put a recipe's ingredients on the family shopping list, with amounts for the given servings. By default every " +
        'ingredient with an amount; leave out what the person already has with `skip`.',
      inputSchema: {
        recipe: z.string().describe('Recipe title (or part of it) or id'),
        servings: z.number().int().min(1).max(100).optional().describe("Defaults to the recipe's servings"),
        skip: z.array(z.string()).optional().describe('Ingredient keys or names not to add, e.g. ["salt", "olive oil"]'),
      },
      annotations: WRITE,
    },
    tool(async ({ recipe, servings, skip }: { recipe: string; servings?: number; skip?: string[] }) => {
      const r = await findRecipe(recipe);
      const skipped = (i: Ingredient) =>
        (skip ?? []).some((s) => {
          const q = s.trim().toLowerCase();
          return q === i.key || i.name.toLowerCase().includes(q);
        });
      const keys = (r.ingredients as Ingredient[]).filter((i) => i.amount !== null && i.scalable && !skipped(i)).map((i) => i.key);
      const { added } = await api('POST', `/api/recipes/${r.id}/shopping`, { servings, keys });
      return { recipe: r.title, servings: servings ?? r.servings, added };
    }),
  );

  return server;
}

// ---------- the endpoint ----------

export function registerMcp(app: App, s: Services) {
  app.post('/mcp', async (c) => {
    const r = await resolveUser(s, c);
    if (!r || r.method !== 'oauth') {
      return c.json({ error: 'Not connected' }, 401, { 'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl(c)}"` });
    }
    // Stateless: a fresh server + transport per request, answering with plain JSON (no streams).
    const server = buildServer(apiFor(app, c.req.header('authorization')!), r.user, s.tz, (tool, at, failed) => {
      try {
        recordTool(s.db, r.user.id, r.credentialHash, tool, at, failed);
      } catch (err) {
        console.error('failed to record the use of a tool', err);
      }
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  });

  // No server-initiated streams or sessions in stateless mode.
  const notAllowed = (c: Ctx) => c.json({ error: 'Method not allowed' }, 405, { allow: 'POST' });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
}
