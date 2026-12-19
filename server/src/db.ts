import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type DB = Database.Database;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT,
    is_bot INTEGER NOT NULL DEFAULT 0,
    webhook_url TEXT,
    webhook_secret TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_label TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );
  CREATE TABLE api_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE conversations (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('self', 'direct', 'group')),
    title TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE members (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_message_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, user_id)
  );
  CREATE INDEX members_user ON members(user_id);
  CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    uploader_id INTEGER NOT NULL REFERENCES users(id),
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    path TEXT NOT NULL,
    thumb_path TEXT,
    width INTEGER,
    height INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT NOT NULL DEFAULT '',
    attachment_id TEXT REFERENCES attachments(id),
    created_at INTEGER NOT NULL
  );
  CREATE INDEX messages_conv ON messages(conversation_id, id);
  CREATE UNIQUE INDEX messages_attachment ON messages(attachment_id) WHERE attachment_id IS NOT NULL;
  `,
  `
  ALTER TABLE users ADD COLUMN disabled_at INTEGER;
  ALTER TABLE api_tokens ADD COLUMN last_used_at INTEGER;
  CREATE INDEX sessions_user ON sessions(user_id);
  `,
  `
  CREATE TABLE unknown_routes (
    day TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (day, method, path)
  );
  `,
  `
  -- owner_id NULL: shared with everyone; else a personal list only its owner sees.
  CREATE TABLE todo_lists (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX todo_lists_owner ON todo_lists(owner_id);
  CREATE TABLE todo_items (
    id INTEGER PRIMARY KEY,
    list_id INTEGER NOT NULL REFERENCES todo_lists(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    done_at INTEGER,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX todo_items_list ON todo_items(list_id);

  -- Children and their sleep log are visible to every person (not bots).
  CREATE TABLE children (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    birth_date TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sleeps (
    id INTEGER PRIMARY KEY,
    child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
    start_at INTEGER NOT NULL,
    end_at INTEGER,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX sleeps_child ON sleeps(child_id, start_at);
  `,
  `
  -- Optional person a to-do item is assigned to.
  ALTER TABLE todo_items ADD COLUMN assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL;
  `,
  `
  -- OAuth for AI assistants (Claude, ChatGPT) connecting to /mcp as a person.
  -- Clients register themselves (RFC 7591); a grant is one person's connection of one client.
  CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL, -- JSON array
    created_at INTEGER NOT NULL
  );
  CREATE TABLE oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE oauth_grants (
    id INTEGER PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
  );
  CREATE INDEX oauth_grants_user ON oauth_grants(user_id);
  CREATE TABLE oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX oauth_tokens_grant ON oauth_tokens(grant_id);
  `,
  `
  -- The two baby cameras (Sleep app), shared by everyone. url is the RTSP address, with the camera's password.
  CREATE TABLE cameras (
    slot INTEGER PRIMARY KEY CHECK (slot IN (1, 2)),
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  -- The family's one shopping list (To-do app), shared by every person. Rows stay after they are bought and
  -- cleared from the list: they are the buying history that a newly added item takes its labels from.
  -- name_key is the text lowercased with spaces collapsed, for matching.
  CREATE TABLE shopping_items (
    id INTEGER PRIMARY KEY,
    text TEXT NOT NULL,
    name_key TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '[]', -- JSON array of strings
    bought_at INTEGER,
    cleared_at INTEGER,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX shopping_items_key ON shopping_items(name_key, id);
  CREATE INDEX shopping_items_listed ON shopping_items(cleared_at);
  `,
  `
  -- Optional free-text quantity on a shopping item ("2", "500 g"); '' when not given.
  ALTER TABLE shopping_items ADD COLUMN quantity TEXT NOT NULL DEFAULT '';
  `,
  `
  -- Manual order of to-do items (dragged in the app); lower comes first. Starts as the order added.
  ALTER TABLE todo_items ADD COLUMN position REAL NOT NULL DEFAULT 0;
  UPDATE todo_items SET position = id;
  `,
  `
  -- Manual order of the shopping list (dragged in the app); lower comes first. Starts as the order added.
  ALTER TABLE shopping_items ADD COLUMN position REAL NOT NULL DEFAULT 0;
  UPDATE shopping_items SET position = id;
  `,
  `
  -- Repeating to-do items: every <every> <unit>s from start_date (local YYYY-MM-DD), a new item with this text
  -- and assignee is added to the list, unless the one added last time is still open. last_date is the latest
  -- occurrence already handled. Items keep repeat_id to say which rule added them.
  CREATE TABLE todo_repeats (
    id INTEGER PRIMARY KEY,
    list_id INTEGER NOT NULL REFERENCES todo_lists(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
    every INTEGER NOT NULL,
    unit TEXT NOT NULL CHECK (unit IN ('day', 'week', 'month', 'year')),
    start_date TEXT NOT NULL,
    last_date TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX todo_repeats_list ON todo_repeats(list_id);
  ALTER TABLE todo_items ADD COLUMN repeat_id INTEGER REFERENCES todo_repeats(id) ON DELETE SET NULL;
  CREATE INDEX todo_items_repeat ON todo_items(repeat_id);
  `,
  `
  -- Shopping item priority: 0 low, 1 medium (the default), 2 high. Items still to buy are listed high first.
  ALTER TABLE shopping_items ADD COLUMN priority INTEGER NOT NULL DEFAULT 1 CHECK (priority IN (0, 1, 2));
  `,
  `
  -- Baby crying detected by a camera (Sleep app). Phones forward the camera app's notification with a cry token.
  -- camera_slot is null when the notification named neither camera.
  CREATE TABLE cries (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    camera_slot INTEGER CHECK (camera_slot IN (1, 2)),
    reported_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX cries_at ON cries(at);
  -- One per person: it may only report cries (POST /api/sleep/cries), nothing else.
  CREATE TABLE cry_tokens (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  `,
  `
  -- EatWell (web/recipes): the family's recipes, shared by every person. ingredients and steps are JSON lists
  -- (see server/src/recipeText.ts); steps reference ingredients by key. search is lowercased text for matching.
  -- image is a file name in data/recipes/ (without .webp), never a link.
  CREATE TABLE recipes (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    servings INTEGER NOT NULL DEFAULT 4,
    prep_min INTEGER,
    cook_min INTEGER,
    tags TEXT NOT NULL DEFAULT '[]',
    notes TEXT NOT NULL DEFAULT '',
    ingredients TEXT NOT NULL DEFAULT '[]',
    steps TEXT NOT NULL DEFAULT '[]',
    image TEXT,
    search TEXT NOT NULL DEFAULT '',
    added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- Every edit first keeps the recipe as it was (payload: the full recipe as JSON).
  CREATE TABLE recipe_versions (
    id INTEGER PRIMARY KEY,
    recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    payload TEXT NOT NULL,
    replaced_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    replaced_at INTEGER NOT NULL
  );
  CREATE INDEX recipe_versions_recipe ON recipe_versions(recipe_id, id);
  `,
  `
  -- Gigatron (gigatron.rs, an electronics shop; server/src/gigatron.ts): each person's login session there, so an
  -- assistant can fill their cart. cookies is the shop's cookie jar as JSON {name: value}; pending_* hold a login
  -- that waits for the emailed code. address is the delivery address (JSON) the cart is always pinned to.
  CREATE TABLE gigatron_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    email TEXT,
    cookies TEXT NOT NULL DEFAULT '{}',
    order_form_id TEXT,
    address TEXT,
    pending_email TEXT,
    pending_token TEXT,
    pending_cookies TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  -- Gigatron: the delivery address is left to the shop (the person's profile there), so it is no longer kept here.
  ALTER TABLE gigatron_accounts DROP COLUMN address;
  `,
  `
  -- Repeating to-do items can count from when the last item was done (checked off or deleted while open), instead of
  -- from the start date. done_date is the local date that last happened, kept for every rule.
  ALTER TABLE todo_repeats ADD COLUMN after_done INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE todo_repeats ADD COLUMN done_date TEXT;
  UPDATE todo_repeats SET done_date =
    (SELECT date(MAX(done_at) / 1000, 'unixepoch', 'localtime') FROM todo_items WHERE repeat_id = todo_repeats.id);
  `,
  `
  -- Buttons (server/src/buttons.ts): a person's computers, each running the helper in laptop-buttons/, which connects
  -- with its own token and reports the scripts in its folder (scripts: JSON array of file names).
  CREATE TABLE button_machines (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scripts TEXT NOT NULL DEFAULT '[]',
    last_seen_at INTEGER,
    created_at INTEGER NOT NULL
  );
  -- A button runs one script on one of its owner's computers. Only the owner sees it, unless shared.
  CREATE TABLE buttons (
    id INTEGER PRIMARY KEY,
    machine_id INTEGER NOT NULL REFERENCES button_machines(id) ON DELETE CASCADE,
    script TEXT NOT NULL,
    label TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    shared INTEGER NOT NULL DEFAULT 0,
    confirm INTEGER NOT NULL DEFAULT 0,
    position REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX buttons_machine ON buttons(machine_id);
  -- Every press. status: running, ok (exit 0), failed (other exit), timeout, lost (the computer went away).
  CREATE TABLE button_runs (
    id INTEGER PRIMARY KEY,
    button_id INTEGER REFERENCES buttons(id) ON DELETE SET NULL,
    machine_id INTEGER NOT NULL REFERENCES button_machines(id) ON DELETE CASCADE,
    script TEXT NOT NULL,
    pressed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    exit_code INTEGER,
    output TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX button_runs_button ON button_runs(button_id, id);
  `,
  `
  -- Wake light (server/src/wakeLight.ts): once a child's nap has lasted wake_after_min minutes, press a Buttons button
  -- as wake_set_by (the person who chose it). wake_pressed_at marks the sleep it was pressed for, so it happens once.
  ALTER TABLE children ADD COLUMN wake_button_id INTEGER REFERENCES buttons(id) ON DELETE SET NULL;
  ALTER TABLE children ADD COLUMN wake_after_min INTEGER NOT NULL DEFAULT 75;
  ALTER TABLE children ADD COLUMN wake_set_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
  ALTER TABLE sleeps ADD COLUMN wake_pressed_at INTEGER;
  `,
  `
  -- The Gigatron shop tools are gone, and with them each person's login session at the shop.
  DROP TABLE gigatron_accounts;
  `,
];

export function openDb(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db: DB) {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
