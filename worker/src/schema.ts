// The database schema, as an ordered list of changes. Add schema changes as a new entry at the end; don't edit entries
// that have shipped. The first entry is the schema as it was when the apps moved to Cloudflare, with people identified by
// email (Cloudflare Access) instead of a password.

export const MIGRATIONS: string[] = [
  `
  -- People and bots. email is how Cloudflare Access (Google sign-in) identifies a person; bots have none.
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    email TEXT UNIQUE COLLATE NOCASE,
    is_bot INTEGER NOT NULL DEFAULT 0,
    webhook_url TEXT,
    webhook_secret TEXT,
    disabled_at INTEGER,
    created_at INTEGER NOT NULL
  );
  -- Emails that Access let through but that belong to no user yet; an admin links them.
  CREATE TABLE unlinked_logins (
    email TEXT PRIMARY KEY COLLATE NOCASE,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );
  CREATE TABLE api_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );

  -- Messages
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
  -- path and thumb_path are keys in the R2 bucket, below uploads/.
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

  CREATE TABLE unknown_routes (
    day TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (day, method, path)
  );

  -- Buttons (buttons.ts): a person's computers, each running the helper in laptop-buttons/, which connects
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

  -- To-do lists. owner_id NULL: shared with everyone; else a personal list only its owner sees.
  CREATE TABLE todo_lists (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX todo_lists_owner ON todo_lists(owner_id);
  -- Repeating to-do items: every <every> <unit>s from start_date (local YYYY-MM-DD), a new item with this text
  -- and assignee is added to the list, unless the one added last time is still open. last_date is the latest
  -- occurrence already handled. With after_done they count from when the last item was done (checked off or deleted
  -- while open) instead; done_date is the local date that last happened, kept for every rule.
  CREATE TABLE todo_repeats (
    id INTEGER PRIMARY KEY,
    list_id INTEGER NOT NULL REFERENCES todo_lists(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
    every INTEGER NOT NULL,
    unit TEXT NOT NULL CHECK (unit IN ('day', 'week', 'month', 'year')),
    start_date TEXT NOT NULL,
    last_date TEXT,
    after_done INTEGER NOT NULL DEFAULT 0,
    done_date TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX todo_repeats_list ON todo_repeats(list_id);
  -- position is the manual order (lower comes first); repeat_id says which rule added the item.
  CREATE TABLE todo_items (
    id INTEGER PRIMARY KEY,
    list_id INTEGER NOT NULL REFERENCES todo_lists(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    done_at INTEGER,
    assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
    position REAL NOT NULL DEFAULT 0,
    repeat_id INTEGER REFERENCES todo_repeats(id) ON DELETE SET NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX todo_items_list ON todo_items(list_id);
  CREATE INDEX todo_items_repeat ON todo_items(repeat_id);

  -- The family's one shopping list (To-do app), shared by every person. Rows stay after they are bought and
  -- cleared from the list: they are the buying history that a newly added item takes its labels from.
  -- name_key is the text lowercased with spaces collapsed, for matching. labels: JSON array of strings.
  -- quantity is free text ("2", "500 g"); position the manual order; priority 0 low, 1 medium, 2 high.
  CREATE TABLE shopping_items (
    id INTEGER PRIMARY KEY,
    text TEXT NOT NULL,
    name_key TEXT NOT NULL,
    labels TEXT NOT NULL DEFAULT '[]',
    quantity TEXT NOT NULL DEFAULT '',
    priority INTEGER NOT NULL DEFAULT 1 CHECK (priority IN (0, 1, 2)),
    position REAL NOT NULL DEFAULT 0,
    bought_at INTEGER,
    cleared_at INTEGER,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX shopping_items_key ON shopping_items(name_key, id);
  CREATE INDEX shopping_items_listed ON shopping_items(cleared_at);

  -- Children and their sleep log are visible to every person (not bots).
  -- Wake light (wakeLight.ts): once a nap has lasted wake_after_min minutes, press a Buttons button as wake_set_by
  -- (the person who chose it). sleeps.wake_pressed_at marks the sleep it was pressed for, so it happens once.
  CREATE TABLE children (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    birth_date TEXT,
    wake_button_id INTEGER REFERENCES buttons(id) ON DELETE SET NULL,
    wake_after_min INTEGER NOT NULL DEFAULT 75,
    wake_set_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sleeps (
    id INTEGER PRIMARY KEY,
    child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
    start_at INTEGER NOT NULL,
    end_at INTEGER,
    note TEXT NOT NULL DEFAULT '',
    wake_pressed_at INTEGER,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX sleeps_child ON sleeps(child_id, start_at);
  -- The two baby cameras (Sleep app), shared by everyone. url is the RTSP address, with the camera's password
  -- (replaced by host below).
  CREATE TABLE cameras (
    slot INTEGER PRIMARY KEY CHECK (slot IN (1, 2)),
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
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

  -- EatWell (web/recipes): the family's recipes, shared by every person. ingredients and steps are JSON lists
  -- (see recipeText.ts); steps reference ingredients by key. search is lowercased text for matching.
  -- image is a name in the R2 bucket below recipes/ (without .webp), never a link.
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

  -- Gigatron (gigatron.rs, an electronics shop; gigatron.ts): each person's login session there, so an assistant can
  -- fill their cart. cookies is the shop's cookie jar as JSON {name: value}; pending_* hold a login that waits for the
  -- emailed code.
  CREATE TABLE gigatron_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    email TEXT,
    cookies TEXT NOT NULL DEFAULT '{}',
    order_form_id TEXT,
    pending_email TEXT,
    pending_token TEXT,
    pending_cookies TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  -- The Family app (family.ts): the family's people. Sleep's children are its members of kind 'child', so the table
  -- keeps the children's ids (sleeps refer to them; renaming moves those references along). user_id links an adult to
  -- their sign-in. The wake light now drives a home device (devices.ts) instead of a Buttons button: wake_button_id is
  -- no longer used (SQLite can't drop a column that has a reference).
  ALTER TABLE children RENAME TO family_members;
  ALTER TABLE family_members ADD COLUMN kind TEXT NOT NULL DEFAULT 'child' CHECK (kind IN ('child', 'adult'));
  ALTER TABLE family_members ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
  UPDATE family_members SET wake_button_id = NULL, wake_set_by = NULL;

  -- Home devices (devices.ts). A hub is a computer at home running laptop-iot/agent.mjs, with its own token. It
  -- reports the devices it watches; every person can see and use them.
  CREATE TABLE iot_hubs (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    last_seen_at INTEGER,
    created_at INTEGER NOT NULL
  );
  -- device_key is the device's own id (Tapo's device_id), so a device stays the same when its address or hub changes.
  -- state is its latest reading as JSON (see LightState in devices.ts).
  CREATE TABLE iot_devices (
    id INTEGER PRIMARY KEY,
    device_key TEXT NOT NULL UNIQUE,
    hub_id INTEGER REFERENCES iot_hubs(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('light')),
    name TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    state TEXT,
    reachable INTEGER NOT NULL DEFAULT 0,
    seen_at INTEGER,
    created_at INTEGER NOT NULL
  );
  -- A device's history: each change of state, and when it couldn't be seen (unreachable: it didn't answer its hub;
  -- unwatched: its hub disconnected). cause: 'app' (someone in the apps, by), 'wake' (a child's wake light) or ''
  -- (outside the apps: the Tapo app, a switch, a schedule).
  CREATE TABLE iot_events (
    id INTEGER PRIMARY KEY,
    device_id INTEGER NOT NULL REFERENCES iot_devices(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('state', 'unreachable', 'unwatched')),
    state TEXT,
    cause TEXT NOT NULL DEFAULT '',
    by_user INTEGER REFERENCES users(id) ON DELETE SET NULL,
    child_id INTEGER REFERENCES family_members(id) ON DELETE SET NULL
  );
  CREATE INDEX iot_events_device ON iot_events(device_id, at);
  -- Commands sent to a hub, so its answer can say who changed the device (the Durable Object forgets in between).
  CREATE TABLE iot_commands (
    id INTEGER PRIMARY KEY,
    device_id INTEGER NOT NULL REFERENCES iot_devices(id) ON DELETE CASCADE,
    cause TEXT NOT NULL,
    by_user INTEGER REFERENCES users(id) ON DELETE SET NULL,
    child_id INTEGER REFERENCES family_members(id) ON DELETE SET NULL,
    sent_at INTEGER NOT NULL,
    done_at INTEGER,
    error TEXT
  );
  ALTER TABLE family_members ADD COLUMN wake_device_id INTEGER REFERENCES iot_devices(id) ON DELETE SET NULL;
  `,
  `
  -- The cameras are played the way the Tapo app plays them, no longer over RTSP: each needs only its address on
  -- the home network (host: an IP address or name), taken from the RTSP address (rtsp://user:password@host:port/…),
  -- whose camera password goes. tapo_account: the Tapo account's password, as the cameras check it (SHA-256, upper
  -- case hex), shared by every phone and computer that plays them.
  ALTER TABLE cameras ADD COLUMN host TEXT NOT NULL DEFAULT '';
  UPDATE cameras SET host = substr((substr((CASE WHEN instr(url, '@') > 0 THEN substr(url, instr(url, '@') + 1) ELSE substr(url, 8) END) || '/', 1, instr((CASE WHEN instr(url, '@') > 0 THEN substr(url, instr(url, '@') + 1) ELSE substr(url, 8) END) || '/', '/') - 1)) || ':', 1, instr((substr((CASE WHEN instr(url, '@') > 0 THEN substr(url, instr(url, '@') + 1) ELSE substr(url, 8) END) || '/', 1, instr((CASE WHEN instr(url, '@') > 0 THEN substr(url, instr(url, '@') + 1) ELSE substr(url, 8) END) || '/', '/') - 1)) || ':', ':') - 1) WHERE url != '';
  ALTER TABLE cameras DROP COLUMN url;
  CREATE TABLE tapo_account (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_sha256 TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  -- The Gigatron shop tools are gone, and with them each person's login session at the shop.
  DROP TABLE gigatron_accounts;
  `,
  `
  -- Family members have a relationship (server/src/relationships.ts, seen from our children) instead of a kind:
  -- Sleep tracks the ones whose relationship is 'child'. Adults with a sign-in were parents; other adults need
  -- setting by hand.
  ALTER TABLE family_members ADD COLUMN relationship TEXT NOT NULL DEFAULT 'other';
  UPDATE family_members SET relationship = CASE WHEN kind = 'child' THEN 'child' WHEN user_id IS NOT NULL THEN 'parent' ELSE 'other' END;
  ALTER TABLE family_members DROP COLUMN kind;
  `,
  `
  -- The Health app's Daily tab: what each family member does every day (vitamins, exercise). Removed items are
  -- archived, not deleted, so their record stays. A check is for one local date (YYYY-MM-DD): each day starts fresh.
  CREATE TABLE daily_items (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES family_members(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    archived_at INTEGER
  );
  CREATE TABLE daily_checks (
    item_id INTEGER NOT NULL REFERENCES daily_items(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    checked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    checked_at INTEGER NOT NULL,
    PRIMARY KEY (item_id, date)
  );
  CREATE INDEX daily_checks_date ON daily_checks(date);
  `,
  `
  -- The Family app's Map (location.ts): the people who share their location with each other (added only with
  -- npm run admin), their phone (token, FCM push token) and whether they paused. location_latest holds only each
  -- one's latest location, overwritten every time: no history, and not in backups (not in TABLES).
  CREATE TABLE location_people (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    paused_at INTEGER,
    token_hash TEXT UNIQUE,
    fcm_token TEXT,
    phone_created_at INTEGER,
    phone_used_at INTEGER,
    refresh_asked_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE location_latest (
    user_id INTEGER PRIMARY KEY REFERENCES location_people(user_id) ON DELETE CASCADE,
    lat REAL,
    lng REAL,
    accuracy REAL,
    fix_at INTEGER,
    battery INTEGER,
    charging INTEGER,
    moving INTEGER,
    contact_at INTEGER NOT NULL
  );
  `,
  `
  -- The Family app's Music (music.ts): the computers that play music, with the songs each has (JSON, as its helper
  -- reported them) and what it was doing (JSON) at state_at.
  CREATE TABLE music_players (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    songs TEXT NOT NULL DEFAULT '[]',
    songs_at INTEGER,
    state TEXT,
    state_at INTEGER
  );
  `,
  `
  -- Sleep: moments in a sleep when the child half woke and was settled again, so the sleep went on.
  CREATE TABLE resettles (
    id INTEGER PRIMARY KEY,
    sleep_id INTEGER NOT NULL REFERENCES sleeps(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX resettles_sleep ON resettles(sleep_id);
  `,
  `
  -- Signed-in browsers and Android apps (signIn.ts): one row each, gone after half a year without use. users.signed_out_at
  -- is when the person last signed out everywhere; sign-ins at Cloudflare Access from before that no longer count.
  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_agent TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  ALTER TABLE users ADD COLUMN signed_out_at INTEGER;
  `,
  `
  -- The Today app's calendar: something to do on one day (a local date, YYYY-MM-DD), for one family member.
  CREATE TABLE daily_events (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES family_members(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    date TEXT NOT NULL,
    done_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    done_at INTEGER,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX daily_events_date ON daily_events(date);
  `,
  `
  -- Where to send notifications of new messages (push.ts): one row per browser, gone when its session ends.
  CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id INTEGER REFERENCES sessions(id) ON DELETE CASCADE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
  CREATE INDEX push_subscriptions_session ON push_subscriptions(session_id);
  `,
  `
  -- The Family app's meals (meals.ts): what one family member ate, on a local date (YYYY-MM-DD). meal is a key of MEAL_TIMES
  -- and items a JSON list of MealItem (server/src/nutrition.ts).
  CREATE TABLE meals (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES family_members(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    meal TEXT NOT NULL,
    description TEXT NOT NULL,
    items TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX meals_date ON meals(date);
  `,
  `
  -- The catalog of meals (dishes.ts): dishes we have again and again. aliases is a JSON list of other names, items a JSON list of
  -- MealItem for one portion. In meals.items a dish is {dish, version, portions, amount}. removed_at: only old meals still have it.
  CREATE TABLE dishes (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    aliases TEXT NOT NULL,
    notes TEXT NOT NULL,
    removed_at INTEGER,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE dish_versions (
    dish_id INTEGER NOT NULL REFERENCES dishes(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    since TEXT,
    change TEXT NOT NULL,
    portion TEXT NOT NULL,
    items TEXT NOT NULL,
    PRIMARY KEY (dish_id, version)
  );
  `,
  `
  -- How the apps are used (usage.ts). usage_events: one thing that happened, or a stretch of time (ms). key is made where it happened.
  -- usage_requests: requests per hour (epoch hours). No references to users, so that putting back a backup doesn't empty these.
  CREATE TABLE usage_events (
    key TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    device TEXT NOT NULL,
    app TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    screen TEXT NOT NULL,
    at INTEGER NOT NULL,
    ms INTEGER,
    active_ms INTEGER,
    cont INTEGER NOT NULL,
    data TEXT
  ) WITHOUT ROWID;
  CREATE INDEX usage_events_at ON usage_events(at);
  CREATE TABLE usage_devices (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    about TEXT NOT NULL,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL
  );
  CREATE TABLE usage_requests (
    hour INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    via TEXT NOT NULL,
    route TEXT NOT NULL,
    status INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (hour, user_id, via, route, status)
  ) WITHOUT ROWID;
  `,
  `
  -- The apps improving themselves (improve.ts). text is NULL while the recording (a file in R2) waits to be written down.
  -- improvement_id: what is done about it. follows_id: the improvement it was a "no, not better" to.
  CREATE TABLE improvements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    title TEXT NOT NULL,
    evidence TEXT NOT NULL,
    plan TEXT NOT NULL,
    prediction TEXT NOT NULL,
    guard TEXT NOT NULL,
    question TEXT NOT NULL,
    check_on TEXT,
    commit_id TEXT,
    result TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    shipped_at INTEGER,
    decided_at INTEGER,
    decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE TABLE complaints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    app TEXT NOT NULL,
    screen TEXT NOT NULL,
    via TEXT NOT NULL,
    text TEXT,
    recording TEXT,
    tries INTEGER NOT NULL,
    state TEXT NOT NULL,
    note TEXT NOT NULL,
    improvement_id INTEGER REFERENCES improvements(id) ON DELETE SET NULL,
    follows_id INTEGER REFERENCES improvements(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE improvement_answers (
    improvement_id INTEGER NOT NULL REFERENCES improvements(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    answer TEXT,
    asked INTEGER NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (improvement_id, user_id)
  );
  CREATE TABLE improvement_nights (
    night TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    decided INTEGER NOT NULL,
    log TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  `,
  `
  -- When a meal started, local time (HH:MM); null: not known. Until now assistants wrote it at the end of the description:
  -- "Pancakes, at 9:00", "Oats, at about 12:30".
  ALTER TABLE meals ADD COLUMN time TEXT;
  UPDATE meals SET time = substr(description, -5), description = substr(description, 1, length(description) - 10)
    WHERE description GLOB '?*, at [0-2][0-9]:[0-5][0-9]' AND substr(description, -5) < '24:00';
  UPDATE meals SET time = '0' || substr(description, -4), description = substr(description, 1, length(description) - 9)
    WHERE description GLOB '?*, at [0-9]:[0-5][0-9]';
  UPDATE meals SET time = substr(description, -5), description = substr(description, 1, length(description) - 16)
    WHERE description GLOB '?*, at about [0-2][0-9]:[0-5][0-9]' AND substr(description, -5) < '24:00';
  UPDATE meals SET time = '0' || substr(description, -4), description = substr(description, 1, length(description) - 15)
    WHERE description GLOB '?*, at about [0-9]:[0-5][0-9]';
  `,
];

/**
 * Every table with data, each after the tables it refers to (the order to import in). Not location_latest: where
 * someone is stays out of backups. Nor sessions: a restored backup mustn't bring back devices that were signed out since
 * (push_subscriptions go with them). Nor the usage_ tables: they grow too big to go through memory at once.
 */
export const TABLES = [
  'users', 'api_tokens', 'conversations', 'members', 'attachments', 'messages',
  'button_machines', 'buttons', 'button_runs',
  'todo_lists', 'todo_repeats', 'todo_items', 'shopping_items',
  'iot_hubs', 'iot_devices', 'family_members', 'sleeps', 'resettles', 'cameras', 'tapo_account', 'cries', 'cry_tokens', 'iot_events', 'iot_commands',
  'oauth_clients', 'oauth_codes', 'oauth_grants', 'oauth_tokens',
  'recipes', 'recipe_versions',
  'daily_items', 'daily_checks', 'daily_events',
  'dishes', 'dish_versions', 'meals',
  'location_people',
  'music_players',
  'improvements', 'complaints', 'improvement_answers', 'improvement_nights',
];
