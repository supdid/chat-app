const path = require('path');
const Database = require('better-sqlite3');

const db = new Database(path.join(__dirname, 'valk.db'));
db.pragma('journal_mode = WAL');

// Schema for the whole feature batch is created up front, even though only
// rooms/messages get populated right away — later phases (reactions, pins,
// read receipts, whiteboard) reuse these tables instead of adding their own.
db.exec(`
  CREATE TABLE IF NOT EXISTS rooms (
    code TEXT PRIMARY KEY,
    name TEXT,
    created_at INTEGER,
    last_active_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    room_code TEXT,
    name TEXT,
    text TEXT,
    media_url TEXT,
    media_type TEXT,
    reply_to_id TEXT,
    at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_messages_room_at ON messages(room_code, at);

  CREATE TABLE IF NOT EXISTS reactions (
    message_id TEXT,
    emoji TEXT,
    name TEXT,
    at INTEGER,
    PRIMARY KEY (message_id, emoji, name)
  );

  CREATE TABLE IF NOT EXISTS pins (
    room_code TEXT PRIMARY KEY,
    message_id TEXT,
    pinned_by TEXT,
    at INTEGER
  );

  CREATE TABLE IF NOT EXISTS read_receipts (
    room_code TEXT,
    name TEXT,
    last_read_message_id TEXT,
    at INTEGER,
    PRIMARY KEY (room_code, name)
  );

  CREATE TABLE IF NOT EXISTS whiteboard_strokes (
    id TEXT PRIMARY KEY,
    room_code TEXT,
    stroke_json TEXT,
    at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_wb_room ON whiteboard_strokes(room_code);

  CREATE TABLE IF NOT EXISTS bc_worlds (
    room_code TEXT PRIMARY KEY,
    seed INTEGER,
    created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS bc_overrides (
    room_code TEXT,
    cell_key TEXT,
    type INTEGER,
    PRIMARY KEY (room_code, cell_key)
  );

  -- Land claims (see server.js's BC_MAX_CLAIMS_PER_PLAYER) -- previously in-memory only
  -- (room.bc.claims), which silently vanished the moment a Build Craft room emptied out (unlike
  -- world overrides, which persist here) since a fresh bc-join always rehydrates from bc_worlds/
  -- bc_overrides but had nothing to load claims back from. No unclaim exists (claims are purely
  -- additive, capped per player), so no id/removal machinery is needed here.
  CREATE TABLE IF NOT EXISTS bc_claims (
    room_code TEXT,
    x INTEGER,
    z INTEGER,
    radius INTEGER,
    owner TEXT,
    created_at INTEGER
  );

  -- Every sibling per-room table gets room_code as a PK prefix or an explicit index (see
  -- idx_wb_room, idx_blueprints_room, idx_room_bans_room, ...) — this one was missed, so
  -- getBcClaims/deleteBcClaims (called on bc-join, a hot path) full-scanned the entire
  -- cross-room table instead of an indexed lookup.
  CREATE INDEX IF NOT EXISTS idx_bc_claims_room ON bc_claims(room_code);

  CREATE TABLE IF NOT EXISTS profiles (
    name TEXT PRIMARY KEY,
    avatar_url TEXT,
    status TEXT,
    updated_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS leaderboard (
    room_code TEXT,
    game TEXT,
    name TEXT,
    score INTEGER,
    updated_at INTEGER,
    PRIMARY KEY (room_code, game, name)
  );

  -- Fight for Glory PvP win streak — global (not room_code-scoped, see bumpBbWinStreak's own
  -- comment), and needs a live mutable current_streak alongside the display-only best_streak, so
  -- it's a dedicated table rather than shoehorned into the generic leaderboard table above.
  CREATE TABLE IF NOT EXISTS bb_win_streaks (
    name TEXT PRIMARY KEY,
    current_streak INTEGER DEFAULT 0,
    best_streak INTEGER DEFAULT 0,
    updated_at INTEGER
  );

  -- Firefight weapon-unlock progress. Deliberately separate from the generic leaderboard table
  -- above: that one only ever keeps the best score a name has achieved (a high-score board), not
  -- a running total, so it can't answer "how many kills has this player earned, ever" — exactly
  -- what unlocking weapons needs. total_kills only ever increases (see bumpFgKills in server.js's
  -- call site), one row per (room, name), same identity convention every other per-room stat here
  -- already uses.
  CREATE TABLE IF NOT EXISTS fg_stats (
    room_code TEXT,
    name TEXT,
    total_kills INTEGER DEFAULT 0,
    updated_at INTEGER,
    PRIMARY KEY (room_code, name)
  );

  CREATE TABLE IF NOT EXISTS bc_blueprints (
    id TEXT PRIMARY KEY,
    room_code TEXT,
    name TEXT,
    author TEXT,
    size_x INTEGER,
    size_y INTEGER,
    size_z INTEGER,
    blocks_json TEXT,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_blueprints_room ON bc_blueprints(room_code);
`);

// Idempotent column additions for tables that already existed before this feature —
// CREATE TABLE IF NOT EXISTS above won't add columns to a table that's already on disk from
// an earlier run, so new columns on existing tables go through this instead.
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
ensureColumn('messages', 'edited', 'INTEGER DEFAULT 0');
ensureColumn('messages', 'deleted', 'INTEGER DEFAULT 0');
// See insertMessage's comment — a signed-in poster's account_id, not just their display name.
ensureColumn('messages', 'account_id', 'TEXT');
// 'roll' (server-rolled /roll /flip /8ball — can't be faked) or 'me' (/me action), else NULL.
ensureColumn('messages', 'kind', 'TEXT');
// Small JSON extras for special kinds, e.g. a /countdown's {"endsAt": ms}.
ensureColumn('messages', 'meta', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_messages_account ON messages(account_id)');
ensureColumn('rooms', 'host_name', 'TEXT');
ensureColumn('rooms', 'host_account_id', 'TEXT');
ensureColumn('rooms', 'announcement', 'TEXT');
ensureColumn('rooms', 'pin_required', 'TEXT');
ensureColumn('rooms', 'wallpaper_url', 'TEXT');
// Land claims were keyed purely by display name (owner) — two players sharing a name (plausible
// with the default "Player" or common names) treated each other's claims as their own. New claims
// also get a stable per-browser owner_id; existing pre-migration rows keep owner_id NULL and fall
// back to the old name-based check (see isClaimedByOther in server.js), so nothing already placed
// silently loses its protection.
ensureColumn('bc_claims', 'owner_id', 'TEXT');
// Found by an unbounded-memory-growth audit: bc_overrides had no cap and no timestamp column to
// even evict by — see BC_MAX_OVERRIDES in server.js and setBcOverrides below. Existing
// pre-migration rows get NULL here, which sorts before every real timestamp in ORDER BY ... ASC,
// so they're evicted first if a cap-trim is ever needed on an old install — a reasonable default
// (they're the oldest changes anyway) needing no backfill.
ensureColumn('bc_overrides', 'updated_at', 'INTEGER');
// Leaderboard rows used to be keyed only by the typed name, so anyone could type a signed-in
// player's name and post onto their row. The first signed-in account to score under a name now
// owns that row; see bumpLeaderboard.
ensureColumn('leaderboard', 'owner_account_id', 'TEXT');
// Host-set slow mode: minimum seconds between messages per person (0 = off).
ensureColumn('rooms', 'slow_mode', 'INTEGER DEFAULT 0');
// Host word filter: filter_default = use the built-in bad-word list; filter_words = JSON array of
// the host's own extra words.
ensureColumn('rooms', 'filter_default', 'INTEGER DEFAULT 0');
// Disappearing messages: seconds after which a room's messages are deleted for good (0 = keep).
ensureColumn('rooms', 'disappear_after', 'INTEGER DEFAULT 0');
ensureColumn('rooms', 'filter_words', 'TEXT');
ensureColumn('rooms', 'welcome_text', 'TEXT');
// 1 = announcement-only: just the host and co-hosts can post.
ensureColumn('rooms', 'hosts_only', 'INTEGER DEFAULT 0');
ensureColumn('rooms', 'snow', 'INTEGER DEFAULT 0'); // ❄️ host's /letitsnow
ensureColumn('rooms', 'accent', 'TEXT');
ensureColumn('rooms', 'icon', 'TEXT');
// 1 = the host chose to show this room in the public room list.
ensureColumn('rooms', 'listed', 'INTEGER DEFAULT 0');
// One-line "what this room is about", set by the host.
ensureColumn('rooms', 'topic', 'TEXT');

// One-time migration: pins used to be single-pin-per-room (PK: room_code) — multi-pin needs a
// composite PK (room_code, message_id) instead, which ALTER TABLE can't change in place.
// Guarded by checking the actual PK columns on disk so this only ever runs once — but that guard
// only protects against re-running a *completed* migration, not a crash *during* one. This isn't
// only a legacy-upgrade path either: the CREATE TABLE IF NOT EXISTS above always creates pins with
// the old single-column PK, so this block runs on every brand-new database too, including every
// disposable instance the test suite spins up. Wrapped in an explicit transaction (SQLite allows
// DDL inside one) so a crash between any of these four statements can't leave the table renamed
// away with no replacement — either the whole reshape lands, or none of it does, and the next boot
// finds pins exactly as it left it.
{
  const pinsInfo = db.prepare('PRAGMA table_info(pins)').all();
  const pinsHasCompositeKey = pinsInfo.filter((c) => c.pk > 0).length > 1;
  if (!pinsHasCompositeKey) {
    db.exec(`
      BEGIN;
      ALTER TABLE pins RENAME TO pins_old;
      CREATE TABLE pins (
        room_code TEXT,
        message_id TEXT,
        pinned_by TEXT,
        at INTEGER,
        PRIMARY KEY (room_code, message_id)
      );
      INSERT INTO pins (room_code, message_id, pinned_by, at) SELECT room_code, message_id, pinned_by, at FROM pins_old;
      DROP TABLE pins_old;
      COMMIT;
    `);
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS poll_votes (
    message_id TEXT,
    name TEXT,
    option_index INTEGER,
    PRIMARY KEY (message_id, name)
  );
  -- Votes on "pick as many as you like" polls (one row per chosen option).
  CREATE TABLE IF NOT EXISTS poll_multi_votes (
    message_id TEXT,
    name TEXT,
    option_index INTEGER,
    PRIMARY KEY (message_id, name, option_index)
  );

  CREATE TABLE IF NOT EXISTS dms (
    id TEXT PRIMARY KEY,
    room_code TEXT,
    from_name TEXT,
    to_name TEXT,
    text TEXT,
    at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_dms_room_pair ON dms(room_code, from_name, to_name);

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    room_code TEXT,
    name TEXT,
    subscription_json TEXT,
    at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_push_room ON push_subscriptions(room_code);

  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE COLLATE NOCASE,
    password_hash TEXT,
    salt TEXT,
    created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    account_id TEXT,
    created_at INTEGER,
    last_seen_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);

  -- One row per (requester, addressee) pair. status is 'pending' (requester asked, not yet
  -- accepted), 'accepted' (mutual friends — the pair reads the same regardless of who initiated),
  -- or 'blocked' (requester has blocked addressee; direction matters here, unlike accepted).
  CREATE TABLE IF NOT EXISTS friendships (
    requester_id TEXT,
    addressee_id TEXT,
    status TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    PRIMARY KEY (requester_id, addressee_id)
  );
  CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id, status);
  CREATE INDEX IF NOT EXISTS idx_friendships_requester ON friendships(requester_id, status);

  CREATE TABLE IF NOT EXISTS account_recent_rooms (
    account_id TEXT,
    room_code TEXT,
    room_name TEXT,
    at INTEGER,
    PRIMARY KEY (account_id, room_code)
  );
  CREATE INDEX IF NOT EXISTS idx_account_recent_rooms ON account_recent_rooms(account_id, at);

  -- Group DMs are account-id based (unlike the room-scoped 'dms' table above, which is keyed
  -- by ephemeral display names) so membership and history stay valid across renames and survive
  -- independent of anyone being currently connected to a room.
  CREATE TABLE IF NOT EXISTS group_dms (
    id TEXT PRIMARY KEY,
    name TEXT,
    created_by TEXT,
    created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS group_dm_members (
    group_id TEXT,
    account_id TEXT,
    joined_at INTEGER,
    PRIMARY KEY (group_id, account_id)
  );
  CREATE INDEX IF NOT EXISTS idx_group_dm_members_account ON group_dm_members(account_id);

  CREATE TABLE IF NOT EXISTS group_dm_messages (
    id TEXT PRIMARY KEY,
    group_id TEXT,
    from_account_id TEXT,
    from_name TEXT,
    text TEXT,
    at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_group_dm_messages_group ON group_dm_messages(group_id, at);

  -- Saved 1-on-1 friend DMs (friend DMs used to be fire-and-forget pokes with no history).
  -- pair_key = the two account ids sorted and joined, so either side finds the same conversation.
  CREATE TABLE IF NOT EXISTS direct_messages (
    id TEXT PRIMARY KEY,
    pair_key TEXT,
    from_account_id TEXT,
    to_account_id TEXT,
    text TEXT,
    at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_direct_messages_pair ON direct_messages(pair_key, at);
  CREATE INDEX IF NOT EXISTS idx_direct_messages_to ON direct_messages(to_account_id, at);
  -- Saved (bookmarked) chat messages, synced to the account so they follow you across devices.
  -- data = the client's own snapshot JSON (name/text/media/room), so a save survives the original
  -- message being deleted.
  CREATE TABLE IF NOT EXISTS account_saved_messages (
    account_id TEXT,
    message_id TEXT,
    data TEXT,
    saved_at INTEGER,
    PRIMARY KEY (account_id, message_id)
  );
  -- Co-hosts: signed-in members the host trusts to help moderate (kick/mute/ban, delete
  -- messages, announcement, slow mode). Keyed by account so a display name can't fake it.
  CREATE TABLE IF NOT EXISTS room_cohosts (
    room_code TEXT,
    account_id TEXT,
    name TEXT,
    added_by TEXT,
    at INTEGER,
    PRIMARY KEY (room_code, account_id)
  );
  -- Per-room notification setting: mode 'mentions' or 'off' (no row = all). until = 0 means
  -- until changed; otherwise it lapses back to "all" at that time. key = acct:<id> or ep:<endpoint>.
  CREATE TABLE IF NOT EXISTS room_notify_prefs (
    key TEXT,
    room_code TEXT,
    mode TEXT,
    until INTEGER,
    PRIMARY KEY (key, room_code)
  );
  -- 💌 Time capsules: a sealed message (its text is the message secret) that opens later.
  CREATE TABLE IF NOT EXISTS capsules (
    message_id TEXT PRIMARY KEY,
    room_code TEXT NOT NULL,
    opens_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_capsules_due ON capsules(opens_at);
  -- 🎅 Secret Santa: who's in, and (after the draw) who each person gives to.
  CREATE TABLE IF NOT EXISTS santa_entries (
    room_code TEXT NOT NULL,
    who_key TEXT NOT NULL,
    name TEXT NOT NULL,
    receiver_key TEXT,
    joined_at INTEGER,
    PRIMARY KEY (room_code, who_key)
  );
  -- 🐣 Room pet: one per room. Grows with xp from chatting / feeding / patting.
  CREATE TABLE IF NOT EXISTS room_pets (
    room_code TEXT PRIMARY KEY,
    species TEXT,
    name TEXT,
    xp INTEGER DEFAULT 0,
    last_fed_at INTEGER,
    last_pat_at INTEGER,
    created_at INTEGER
  );
  -- 📝 Shared room notes: one editable text per room. version goes up on every save so two
  -- people editing at once can be told instead of one silently overwriting the other.
  CREATE TABLE IF NOT EXISTS room_notes (
    room_code TEXT PRIMARY KEY,
    text TEXT,
    updated_at INTEGER,
    updated_by TEXT,
    version INTEGER
  );
  -- What hosts/co-hosts did in a room (kicks, mutes, bans, deletions, setting changes).
  CREATE TABLE IF NOT EXISTS mod_log (
    room_code TEXT,
    actor TEXT,
    action TEXT,
    target TEXT,
    detail TEXT,
    at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_mod_log_room ON mod_log(room_code, at);
  -- Stickers people made from their own photos (🙂 picker → My stickers).
  CREATE TABLE IF NOT EXISTS account_stickers (
    account_id TEXT,
    url TEXT,
    at INTEGER,
    PRIMARY KEY (account_id, url)
  );
  CREATE TABLE IF NOT EXISTS message_secrets (
    message_id TEXT PRIMARY KEY,
    secret TEXT
  );

  -- "/later 30m text": a message that posts itself at send_at.
  CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY,
    room_code TEXT,
    name TEXT,
    account_id TEXT,
    text TEXT,
    send_at INTEGER,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled_messages(send_at);
  -- Earlier versions of edited room messages (newest edit = messages.text).
  CREATE TABLE IF NOT EXISTS message_edits (
    message_id TEXT,
    text TEXT,
    edited_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_message_edits_msg ON message_edits(message_id);
  -- Host-uploaded custom emojis for a room, used as :name: in messages and as reactions.
  CREATE TABLE IF NOT EXISTS room_emojis (
    room_code TEXT,
    name TEXT,
    url TEXT,
    added_by TEXT,
    at INTEGER,
    PRIMARY KEY (room_code, name)
  );
  -- Scheduled room events ("Block Battle tournament Saturday 3pm") with RSVPs and reminders.
  -- reminder_stage: 0 = none sent, 1 = "starts in 15 min" sent, 2 = "starting now" sent.
  CREATE TABLE IF NOT EXISTS room_events (
    id TEXT PRIMARY KEY,
    room_code TEXT,
    title TEXT,
    description TEXT,
    starts_at INTEGER,
    created_by_name TEXT,
    created_by_account TEXT,
    created_at INTEGER,
    reminder_stage INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_room_events_room ON room_events(room_code, starts_at);
  CREATE TABLE IF NOT EXISTS room_event_rsvps (
    event_id TEXT,
    name TEXT,
    account_id TEXT,
    at INTEGER,
    PRIMARY KEY (event_id, name)
  );
  CREATE TABLE IF NOT EXISTS group_dm_reads (
    group_id TEXT,
    account_id TEXT,
    read_at INTEGER,
    PRIMARY KEY (group_id, account_id)
  );
  -- /remind reminders. account_id for signed-in people, else delivered by name in room_code.
  CREATE TABLE IF NOT EXISTS reminders (
    id TEXT PRIMARY KEY,
    account_id TEXT,
    name TEXT,
    room_code TEXT,
    text TEXT,
    due_at INTEGER,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(due_at);
  -- Do Not Disturb. key = 'acct:<account id>' (all of an account's devices) or 'ep:<push endpoint>'
  -- (one device, for people without an account). Schedule times are minutes after midnight in tz.
  CREATE TABLE IF NOT EXISTS dnd_settings (
    key TEXT PRIMARY KEY,
    until INTEGER,
    sched_start INTEGER,
    sched_end INTEGER,
    tz TEXT
  );
  -- Invite links: let people into a room without its PIN; can expire and/or have a use limit.
  CREATE TABLE IF NOT EXISTS room_invites (
    token TEXT PRIMARY KEY,
    room_code TEXT,
    created_by TEXT,
    created_at INTEGER,
    expires_at INTEGER,
    max_uses INTEGER,
    uses INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_room_invites_room ON room_invites(room_code);
  CREATE TABLE IF NOT EXISTS room_invite_uses (
    token TEXT,
    who TEXT,
    at INTEGER,
    PRIMARY KEY (token, who)
  );
  CREATE TABLE IF NOT EXISTS direct_message_reads (
    account_id TEXT,
    other_account_id TEXT,
    read_at INTEGER,
    PRIMARY KEY (account_id, other_account_id)
  );

  CREATE TABLE IF NOT EXISTS error_reports (
    id TEXT PRIMARY KEY,
    source TEXT,
    message TEXT,
    stack TEXT,
    context_json TEXT,
    status TEXT DEFAULT 'new',
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_error_reports_status ON error_reports(status, created_at);

  CREATE TABLE IF NOT EXISTS patch_proposals (
    id TEXT PRIMARY KEY,
    error_report_id TEXT,
    target_file TEXT,
    old_string TEXT,
    new_string TEXT,
    explanation TEXT,
    status TEXT DEFAULT 'pending',
    created_at INTEGER,
    decided_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_patch_proposals_status ON patch_proposals(status, created_at);

  -- Scorpture (account-based video sharing app, standalone from the room system — videos aren't
  -- scoped to a room_code at all, just to the uploader's account, same as friendships).
  CREATE TABLE IF NOT EXISTS scorpture_videos (
    id TEXT PRIMARY KEY,
    uploader_id TEXT,
    uploader_username TEXT,
    title TEXT,
    description TEXT,
    video_url TEXT,
    thumbnail_url TEXT,
    views INTEGER DEFAULT 0,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_scorpture_videos_created ON scorpture_videos(created_at);
  CREATE INDEX IF NOT EXISTS idx_scorpture_videos_uploader ON scorpture_videos(uploader_id);

  CREATE TABLE IF NOT EXISTS scorpture_comments (
    id TEXT PRIMARY KEY,
    video_id TEXT,
    account_id TEXT,
    username TEXT,
    text TEXT,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_scorpture_comments_video ON scorpture_comments(video_id, created_at);

  CREATE TABLE IF NOT EXISTS scorpture_likes (
    video_id TEXT,
    account_id TEXT,
    created_at INTEGER,
    PRIMARY KEY (video_id, account_id)
  );

  -- Live chat saved alongside a stream replay, played back in sync with the video.
  CREATE TABLE IF NOT EXISTS scorpture_chat_replay (
    video_id TEXT,
    t_ms INTEGER,
    username TEXT,
    text TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_chat_replay_video ON scorpture_chat_replay(video_id, t_ms);

  -- People a streamer banned from chatting in their live streams.
  CREATE TABLE IF NOT EXISTS scorpture_chat_bans (
    channel_id TEXT,
    account_id TEXT,
    username TEXT,
    at INTEGER,
    PRIMARY KEY (channel_id, account_id)
  );

  CREATE TABLE IF NOT EXISTS scorpture_subscriptions (
    subscriber_id TEXT,
    channel_id TEXT,
    created_at INTEGER,
    PRIMARY KEY (subscriber_id, channel_id)
  );
  CREATE INDEX IF NOT EXISTS idx_scorpture_subs_channel ON scorpture_subscriptions(channel_id);

  -- Abuse reports (message or user), reviewed in the admin panel alongside error_reports/patch
  -- proposals — same "logged, nothing auto-acted-on, a human decides" shape as the self-healing
  -- pipeline, just for people-moderation instead of code-moderation.
  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    room_code TEXT,
    reporter_name TEXT,
    reporter_account_id TEXT,
    target_name TEXT,
    message_id TEXT,
    message_text TEXT,
    reason TEXT,
    status TEXT DEFAULT 'new',
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at);

  -- Persistent mute, keyed by account when the muted person is signed in so it survives a
  -- restart and re-applies even if they rejoin the room under a different display name.
  -- Anonymous (no-account) mutes stay purely in-memory (room.muted Set in server.js), same as
  -- before this table existed — there's no stable identity to persist them against.
  CREATE TABLE IF NOT EXISTS room_mutes (
    room_code TEXT,
    target_account_id TEXT,
    target_name TEXT,
    muted_by TEXT,
    created_at INTEGER,
    PRIMARY KEY (room_code, target_account_id)
  );

  -- Bans a person from rejoining a room outright (kick-user only disconnects them once).
  -- Same account-vs-name split as room_mutes: an account-keyed row is real enforcement (checked
  -- on join-room regardless of display name), a name-only row (target_account_id NULL, for an
  -- anonymous target) is the same "weak by design" trust level as kick/host powers already are
  -- elsewhere in this codebase — trivially dodged by picking a new name, but stops casual
  -- re-entry. id is a real primary key (not room+account) so anonymous name-bans, which can't
  -- rely on a unique account_id, don't collide with each other.
  CREATE TABLE IF NOT EXISTS room_bans (
    id TEXT PRIMARY KEY,
    room_code TEXT,
    target_account_id TEXT,
    target_name TEXT,
    banned_by TEXT,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_room_bans_room ON room_bans(room_code);

  -- Lets an admin (bearer admin-key.json, no account system of its own) opt a device into push
  -- notifications for new reports — separate from the per-account push_subscriptions table since
  -- there's no account to key it on, just possession of the admin key at subscribe time.
  CREATE TABLE IF NOT EXISTS admin_push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    subscription_json TEXT,
    created_at INTEGER
  );

  -- Scorpture (account-based, not room-scoped — see scorpture_videos comment above) equivalent
  -- of the chat reports table.
  CREATE TABLE IF NOT EXISTS scorpture_reports (
    id TEXT PRIMARY KEY,
    video_id TEXT,
    reporter_account_id TEXT,
    reporter_username TEXT,
    uploader_username TEXT,
    reason TEXT,
    status TEXT DEFAULT 'new',
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_scorpture_reports_status ON scorpture_reports(status, created_at);
`);

// These three ensureColumn calls (and the indexes below) reference the accounts/push_subscriptions
// tables created in the db.exec() block just above — must run after it, not before, or a
// brand-new database (no accounts table on disk yet) throws "no such table: accounts".
ensureColumn('accounts', 'email', 'TEXT');
ensureColumn('accounts', 'google_id', 'TEXT');
ensureColumn('accounts', 'bio', 'TEXT');
// Birthday as 'MM-DD' (no year — nobody's age is stored or shown).
ensureColumn('accounts', 'birthday', 'TEXT');
// 1 (default) = OBS streams on Scorpture are saved as a replay video when they end.
ensureColumn('accounts', 'save_stream_replays', 'INTEGER DEFAULT 1');
// Stream extras (JSON): nowPlaying, goal, commands, startsAt — see /api/scorpture/stream-settings.
ensureColumn('accounts', 'stream_settings', 'TEXT');
ensureColumn('accounts', 'scorpture_banner_url', 'TEXT');
ensureColumn('accounts', 'scorpture_avatar_url', 'TEXT');
ensureColumn('accounts', 'scorpture_description', 'TEXT');
// 💸 Fake Robux: a just-for-fun pretend balance (NOT real Roblox Robux, can't be bought or cashed out).
ensureColumn('accounts', 'robux', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'robux_daily_at', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'robux_chat_day', 'TEXT');
ensureColumn('accounts', 'robux_chat_n', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'scorpture_bonus_subscribers', 'INTEGER DEFAULT 0');
ensureColumn('accounts', 'scorpture_overlay_json', 'TEXT');
// Premium plan (see TIERS in server.js). No real billing yet — only the admin panel sets these.
// premium_until NULL = no end date. Cosmetics are stored even if the plan lapses, so re-upgrading
// brings back what the user picked; accountFlair below only shows them while the plan is active.
ensureColumn('accounts', 'premium_tier', 'TEXT');
ensureColumn('accounts', 'premium_until', 'INTEGER');
ensureColumn('accounts', 'premium_name_color', 'TEXT');
ensureColumn('accounts', 'premium_bubble', 'TEXT');
// 'admin' (turned on from the admin panel) or 'stripe' (a paid subscription). A cancelled Stripe
// subscription only ever ends a plan Stripe itself started, never an admin-granted one.
ensureColumn('accounts', 'premium_source', 'TEXT');
ensureColumn('accounts', 'stripe_customer_id', 'TEXT');
ensureColumn('accounts', 'stripe_subscription_id', 'TEXT');
ensureColumn('scorpture_comments', 'edited', 'INTEGER DEFAULT 0');
ensureColumn('dms', 'from_account_id', 'TEXT');
ensureColumn('dms', 'to_account_id', 'TEXT');
ensureColumn('scorpture_videos', 'category', 'TEXT');
ensureColumn('push_subscriptions', 'account_id', 'TEXT');
// Was a UNIQUE index (one account per email) — relaxed to allow up to MAX_ACCOUNTS_PER_EMAIL
// (see server.js signup handler) accounts sharing one email, so drop the old unique index
// before recreating it as a plain lookup index; on a fresh DB the DROP is a harmless no-op.
db.exec('DROP INDEX IF EXISTS idx_accounts_email');
db.exec('CREATE INDEX IF NOT EXISTS idx_accounts_email ON accounts(email COLLATE NOCASE) WHERE email IS NOT NULL');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_google_id ON accounts(google_id) WHERE google_id IS NOT NULL');
db.exec('CREATE INDEX IF NOT EXISTS idx_push_account ON push_subscriptions(account_id)');

// ---- direct messages (per-room, between two display names) ----

function insertDm(entry) {
  db.prepare(
    `INSERT INTO dms (id, room_code, from_name, to_name, text, at, from_account_id, to_account_id)
     VALUES (@id, @roomCode, @fromName, @toName, @text, @at, @fromAccountId, @toAccountId)`
  ).run({ ...entry, fromAccountId: entry.fromAccountId || null, toAccountId: entry.toAccountId || null });
}

// nameA is always "the requester" here (see get-dm-thread) — requesterAccountId is whoever is
// actually asking right now. Display names have no persistent identity (see insertMessage's
// account_id comment for the same issue), so someone who reconnects under a name a signed-in
// account previously used in this thread must not be able to read that account's side of it
// just by matching the name. A row is only excluded when its "requester side" was posted by a
// *different* signed-in account than the one asking now — anonymous-only threads (both sides
// never signed in) are untouched, exactly as name-based as they always were.
function getDmThread(code, nameA, nameB, requesterAccountId, limit = 200) {
  // DESC + reverse, not a direct ASC query — same reasoning as getRecentMessages above: LIMIT on
  // an ASC-ordered query keeps the OLDEST rows, not the most recent ones. A thread past `limit`
  // messages would otherwise be stuck showing only its ancient beginning forever on every reload,
  // silently hiding everything sent more recently (this was live for a while before being caught).
  const rows = db
    .prepare(
      `SELECT * FROM dms WHERE room_code = ? AND ((from_name = ? AND to_name = ?) OR (from_name = ? AND to_name = ?)) ORDER BY at DESC LIMIT ?`
    )
    .all(code, nameA, nameB, nameB, nameA, limit)
    .reverse();
  return rows
    .filter((r) => {
      const requesterSideAccountId = r.from_name === nameA ? r.from_account_id : r.to_account_id;
      return !requesterSideAccountId || requesterSideAccountId === requesterAccountId;
    })
    .map((r) => ({ id: r.id, fromName: r.from_name, toName: r.to_name, text: r.text, at: r.at }));
}

// ---- rooms ----

function upsertRoom(code, name) {
  const now = Date.now();
  const existing = db.prepare('SELECT code FROM rooms WHERE code = ?').get(code);
  if (existing) {
    if (name !== undefined) {
      db.prepare('UPDATE rooms SET name = ?, last_active_at = ? WHERE code = ?').run(name, now, code);
    } else {
      db.prepare('UPDATE rooms SET last_active_at = ? WHERE code = ?').run(now, code);
    }
  } else {
    db.prepare('INSERT INTO rooms (code, name, created_at, last_active_at) VALUES (?, ?, ?, ?)').run(
      code,
      name || null,
      now,
      now
    );
  }
}

// ---- Premium ----

// The account's tier if it's still active, else null — every perk check goes through this so an
// expired plan stops working everywhere at once without a sweep job.
function getActivePremium(accountId) {
  if (!accountId) return null;
  const row = db.prepare('SELECT premium_tier, premium_until, premium_name_color, premium_bubble FROM accounts WHERE id = ?').get(accountId);
  if (!row || !row.premium_tier) return null;
  if (row.premium_until && row.premium_until <= Date.now()) return null;
  return { tier: row.premium_tier, until: row.premium_until || null, nameColor: row.premium_name_color || null, bubble: row.premium_bubble || null };
}

function setPremium(accountId, tier, until, source = 'admin') {
  db.prepare('UPDATE accounts SET premium_tier = ?, premium_until = ?, premium_source = ? WHERE id = ?')
    .run(tier, until || null, tier ? source : null, accountId);
}

// Guest premium passes: a promo code redeemed by someone with no Valk account. The random token
// lives in that browser's localStorage and is sent back with requests/join-server; it's the guest's
// whole "account" for premium purposes, so it only ever grants a tier until a fixed end time.
db.exec(`CREATE TABLE IF NOT EXISTS guest_passes (
  token TEXT PRIMARY KEY,
  tier TEXT,
  until INTEGER,
  source TEXT,
  created_at INTEGER
)`);

function createGuestPass(tier, until, source) {
  const token = require('crypto').randomBytes(24).toString('hex');
  db.prepare('INSERT INTO guest_passes (token, tier, until, source, created_at) VALUES (?, ?, ?, ?, ?)').run(token, tier, until, source || null, Date.now());
  return token;
}

// Same contract as getActivePremium: null once expired, so every perk check stops at once.
function getGuestPass(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const row = db.prepare('SELECT tier, until FROM guest_passes WHERE token = ?').get(token);
  if (!row || !row.tier || (row.until && row.until <= Date.now())) return null;
  return { tier: row.tier, until: row.until || null };
}

function setStripeCustomer(accountId, customerId) {
  db.prepare('UPDATE accounts SET stripe_customer_id = ? WHERE id = ?').run(customerId, accountId);
}

function setStripeSubscription(accountId, subscriptionId) {
  db.prepare('UPDATE accounts SET stripe_subscription_id = ? WHERE id = ?').run(subscriptionId || null, accountId);
}

function getAccountByStripeCustomer(customerId) {
  return db.prepare('SELECT * FROM accounts WHERE stripe_customer_id = ?').get(customerId) || null;
}

function setPremiumCosmetics(accountId, nameColor, bubble) {
  db.prepare('UPDATE accounts SET premium_name_color = ?, premium_bubble = ? WHERE id = ?').run(nameColor || null, bubble || null, accountId);
}

function listPremiumAccounts() {
  return db.prepare('SELECT id, username, email, premium_tier, premium_until, premium_source FROM accounts WHERE premium_tier IS NOT NULL ORDER BY username COLLATE NOCASE').all();
}

// What other people see next to a premium user's name. Kept tiny (it rides on every message).
// The site owner's (and asher's) accounts get an ADMIN tag on their avatar. Keyed by account (never by
// display name), so typing the same name as a guest can't fake it.
// Valk developers get a DEV tag the same way, plus the Page Builder and Fight for Glory hacks.
// The developer list lives in the site_devs table, so `node set-dev.js add <username>` (the
// `supdid67` command on the owner's computer runs it on the server) changes it instantly.
const SITE_ADMIN_USERNAMES = new Set(['supdid67', 'asher']);   // ADMIN tag + owner powers
const STARTING_DEVS = ['asher', 'aadibhangoat67'];   // put in the table once, the first time it's made
{
  const existed = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'site_devs'").get();
  db.exec('CREATE TABLE IF NOT EXISTS site_devs (username TEXT PRIMARY KEY COLLATE NOCASE, added_at INTEGER NOT NULL)');
  if (!existed) for (const u of STARTING_DEVS) db.prepare('INSERT OR IGNORE INTO site_devs (username, added_at) VALUES (?, ?)').run(u, Date.now());
}
function isSiteAdmin(username) { return SITE_ADMIN_USERNAMES.has(String(username || '').toLowerCase()); }
function isSiteDev(username) {
  return !!username && !!db.prepare('SELECT 1 FROM site_devs WHERE username = ?').get(String(username));
}
// 🚫 Site-wide account bans (admins type /ban <username> in chat). A banned account can't sign in,
// its sessions are wiped, and getSessionAccount treats any token it still has as signed out.
db.exec('CREATE TABLE IF NOT EXISTS site_bans (account_id TEXT PRIMARY KEY, username TEXT NOT NULL, banned_by TEXT, created_at INTEGER NOT NULL)');
function banAccount(accountId, username, bannedBy) {
  db.prepare('INSERT OR REPLACE INTO site_bans (account_id, username, banned_by, created_at) VALUES (?, ?, ?, ?)').run(accountId, username, bannedBy || null, Date.now());
  db.prepare('DELETE FROM sessions WHERE account_id = ?').run(accountId);
}
function unbanAccount(accountId) { return db.prepare('DELETE FROM site_bans WHERE account_id = ?').run(accountId).changes > 0; }
function isAccountBanned(accountId) { return !!accountId && !!db.prepare('SELECT 1 FROM site_bans WHERE account_id = ?').get(accountId); }
function listAccountBans() { return db.prepare('SELECT * FROM site_bans ORDER BY created_at DESC').all(); }
// Owner or developer: allowed into the dev-only tools.
function hasDevPowers(username) { return isSiteAdmin(username) || isSiteDev(username); }
function accountFlair(accountId) {
  const p = getActivePremium(accountId);
  const acct = accountId ? db.prepare('SELECT username FROM accounts WHERE id = ?').get(accountId) : null;
  const uname = acct ? String(acct.username).toLowerCase() : '';
  const admin = !!(acct && SITE_ADMIN_USERNAMES.has(uname));
  const dev = !admin && !!(acct && isSiteDev(acct.username));
  if (!p && !admin && !dev) return null;
  const out = p ? { tier: p.tier, nameColor: p.nameColor, bubble: p.bubble } : { tier: null, nameColor: null, bubble: null };
  if (admin) out.admin = true;
  if (dev) out.dev = true;
  return out;
}

function getRoom(code) {
  return db.prepare('SELECT * FROM rooms WHERE code = ?').get(code) || null;
}

// Set only the first time a room gets a host (room creation) — never overwritten by a later
// upsertRoom call (e.g. renaming), so the host stays whoever actually created the room.
// accountId (when the creator was signed in) is stored alongside host_name so authorization can be
// checked against a durable identity instead of the display-name string alone — see
// isRoomHost/the host-identity-spoofing audit note in server.js for why host_name alone isn't
// enough: it's client-supplied and has no uniqueness enforcement, so anyone who types the exact
// same display name as the host would otherwise pass a host_name-only check.
function setRoomHostIfUnset(code, name, accountId = null) {
  db.prepare("UPDATE rooms SET host_name = ?, host_account_id = ? WHERE code = ? AND (host_name IS NULL OR host_name = '')").run(name, accountId, code);
}

// Keeps host privileges attached to whoever the host actually is across a display-name rename
// (see 'set-name' in server.js). When the host is signed in, host_account_id is the real
// authorization key (see isRoomHost in server.js) — host_name is then just a display value, so
// this updates it across every room that account hosts, not only the room the rename happened in
// (previously scoped to one room via a code+oldName match, which left every OTHER room that
// account hosts pointing at a now-stale host_name, locking the real host out of it and leaving it
// squattable by name). A guest host (no accountId) has no durable identity to key off, so falls
// back to the original room-scoped, exact-name-match update — unavoidable given no account exists,
// same accepted trust model as everywhere else guest identity is handled in this app.
function renameRoomHostIfMatches(code, oldName, newName, accountId = null) {
  if (accountId) {
    db.prepare('UPDATE rooms SET host_name = ? WHERE host_account_id = ?').run(newName, accountId);
  } else {
    db.prepare('UPDATE rooms SET host_name = ? WHERE code = ? AND host_name = ?').run(newName, code, oldName);
  }
}

// ---- Room events ----
const EVENT_SHOW_AFTER_START_MS = 3 * 60 * 60 * 1000; // still listed for 3h after it starts

function insertRoomEvent(e) {
  db.prepare(
    `INSERT INTO room_events (id, room_code, title, description, starts_at, created_by_name, created_by_account, created_at, reminder_stage)
     VALUES (@id, @roomCode, @title, @description, @startsAt, @createdByName, @createdByAccount, @createdAt, @reminderStage)`
  ).run(e);
}

function getRoomEvent(id) {
  return db.prepare('SELECT * FROM room_events WHERE id = ?').get(id) || null;
}

function deleteRoomEvent(id) {
  db.prepare('DELETE FROM room_event_rsvps WHERE event_id = ?').run(id);
  db.prepare('DELETE FROM room_events WHERE id = ?').run(id);
}

function getUpcomingRoomEvents(code) {
  const events = db
    .prepare('SELECT * FROM room_events WHERE room_code = ? AND starts_at > ? ORDER BY starts_at ASC LIMIT 50')
    .all(code, Date.now() - EVENT_SHOW_AFTER_START_MS);
  const rsvp = db.prepare('SELECT name FROM room_event_rsvps WHERE event_id = ? ORDER BY at ASC');
  return events.map((e) => ({
    id: e.id,
    title: e.title,
    description: e.description || '',
    startsAt: e.starts_at,
    createdBy: e.created_by_name,
    going: rsvp.all(e.id).map((r) => r.name),
  }));
}

function setRoomEventRsvp(eventId, name, accountId, going) {
  if (going) {
    db.prepare(
      `INSERT INTO room_event_rsvps (event_id, name, account_id, at) VALUES (?, ?, ?, ?)
       ON CONFLICT(event_id, name) DO UPDATE SET account_id = excluded.account_id`
    ).run(eventId, name, accountId || null, Date.now());
  } else {
    db.prepare('DELETE FROM room_event_rsvps WHERE event_id = ? AND name = ?').run(eventId, name);
  }
}

function getRoomEventRsvps(eventId) {
  return db.prepare('SELECT name, account_id FROM room_event_rsvps WHERE event_id = ?').all(eventId);
}

// Events whose next reminder is due: stage 0 -> 1 at 15 minutes before, 1 -> 2 at the start.
function getDueEventReminders(now) {
  return db
    .prepare(
      `SELECT * FROM room_events WHERE
         (reminder_stage = 0 AND starts_at - 15 * 60 * 1000 <= ? AND starts_at > ?)
         OR (reminder_stage < 2 AND starts_at <= ? AND starts_at > ? - 10 * 60 * 1000)`
    )
    .all(now, now, now, now);
}

function setRoomEventReminderStage(id, stage) {
  db.prepare('UPDATE room_events SET reminder_stage = ? WHERE id = ?').run(stage, id);
}

function countUpcomingRoomEvents(code) {
  return db.prepare('SELECT COUNT(*) AS n FROM room_events WHERE room_code = ? AND starts_at > ?').get(code, Date.now()).n;
}

function getRoomEmojis(code) {
  return db.prepare('SELECT name, url FROM room_emojis WHERE room_code = ? ORDER BY at ASC').all(code);
}

function hasRoomEmoji(code, name) {
  return !!db.prepare('SELECT 1 FROM room_emojis WHERE room_code = ? AND name = ?').get(code, name);
}

function addRoomEmoji(code, name, url, addedBy) {
  db.prepare(
    `INSERT INTO room_emojis (room_code, name, url, added_by, at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(room_code, name) DO UPDATE SET url = excluded.url, added_by = excluded.added_by, at = excluded.at`
  ).run(code, name, url, addedBy, Date.now());
}

function removeRoomEmoji(code, name) {
  db.prepare('DELETE FROM room_emojis WHERE room_code = ? AND name = ?').run(code, name);
}

// ---- Profile cards + badges ----
// The account behind a display name in a room, from that room's saved messages.
function getAccountIdForNameInRoom(code, name) {
  const row = db
    .prepare('SELECT account_id FROM messages WHERE room_code = ? AND name = ? AND account_id IS NOT NULL ORDER BY at DESC LIMIT 1')
    .get(code, name);
  return row ? row.account_id : null;
}

const BADGES = [
  { id: 'first_message', emoji: '💬', label: 'First Words', desc: 'Sent a first message' },
  { id: 'chatterbox', emoji: '🗣️', label: 'Chatterbox', desc: 'Sent 500 messages' },
  { id: 'friendly', emoji: '🤝', label: 'Friendly', desc: 'Has 5 friends' },
  { id: 'popular', emoji: '🌟', label: 'Popular', desc: 'Has 20 friends' },
  { id: 'gamer', emoji: '🎮', label: 'Gamer', desc: 'Got on a game leaderboard' },
  { id: 'champion', emoji: '🏆', label: 'Champion', desc: 'Holds a #1 leaderboard spot' },
  { id: 'host', emoji: '🏠', label: 'Host', desc: 'Hosts a room' },
  { id: 'planner', emoji: '📅', label: 'Planner', desc: 'Scheduled an event' },
  { id: 'party', emoji: '🎟️', label: 'Party Goer', desc: 'Said "I\'m going" to 3 events' },
  { id: 'creator', emoji: '🎬', label: 'Creator', desc: 'Uploaded a Scorpture video' },
  { id: 'regular', emoji: '🗓️', label: 'Regular', desc: 'Account is 30+ days old' },
  { id: 'supporter', emoji: '⭐', label: 'Supporter', desc: 'Has Valk Premium' },
  { id: 'typist', emoji: '⌨️', label: 'Type Racer', desc: 'Finished a Type Race' },
  { id: 'speedster', emoji: '⚡', label: 'Speedster', desc: 'Typed 60+ WPM in Type Race' },
  { id: 'cohost', emoji: '🛡️', label: 'Co-host', desc: 'Trusted to help run a room' },
  { id: 'sticker_artist', emoji: '🎨', label: 'Sticker Artist', desc: 'Made a sticker' },
  { id: 'pollster', emoji: '📊', label: 'Pollster', desc: 'Started 5 polls' },
  { id: 'on_fire', emoji: '🔥', label: 'On Fire', desc: 'Chatted 7 days in a row' },
  { id: 'quiz_whiz', emoji: '🧠', label: 'Quiz Whiz', desc: 'Won 10 chat quizzes' },
  { id: 'bingo', emoji: '🅱️', label: 'Bingo!', desc: 'Won a game of Bingo' },
  { id: 'board_champ', emoji: '🎲', label: 'Board Game Champ', desc: 'Won 3 different board games' },
  { id: 'builder', emoji: '🏙️', label: 'Master Builder', desc: 'Stacked 25 floors in Skyline Stack' },
  { id: 'holiday_spirit', emoji: '🎄', label: 'Holiday Spirit', desc: 'Did 3 different holiday things in December (presents, time capsules, cards, snowballs, Secret Santa)' },
  { id: 'snowball_champ', emoji: '☃️', label: 'Snowball Champ', desc: 'Won 3 Snowball Duels' },
];

function getAccountBadges(accountId) {
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const count = (sql, ...args) => (one(sql, ...args) || { n: 0 }).n;
  const account = one('SELECT created_at FROM accounts WHERE id = ?', accountId);
  if (!account) return [];
  const messages = count('SELECT COUNT(*) AS n FROM messages WHERE account_id = ?', accountId);
  const friends = count(
    `SELECT COUNT(*) AS n FROM friendships WHERE status = 'accepted' AND (requester_id = ? OR addressee_id = ?)`, accountId, accountId);
  const earned = new Set();
  if (messages >= 1) earned.add('first_message');
  if (messages >= 500) earned.add('chatterbox');
  if (friends >= 5) earned.add('friendly');
  if (friends >= 20) earned.add('popular');
  if (count('SELECT COUNT(*) AS n FROM leaderboard WHERE owner_account_id = ?', accountId)) earned.add('gamer');
  if (one(
    `SELECT 1 AS x FROM leaderboard l WHERE l.owner_account_id = ? AND l.score > 0
       AND l.score = (SELECT MAX(score) FROM leaderboard WHERE room_code = l.room_code AND game = l.game) LIMIT 1`, accountId)) earned.add('champion');
  if (one('SELECT 1 AS x FROM rooms WHERE host_account_id = ? LIMIT 1', accountId)) earned.add('host');
  if (one('SELECT 1 AS x FROM room_events WHERE created_by_account = ? LIMIT 1', accountId)) earned.add('planner');
  if (count('SELECT COUNT(*) AS n FROM room_event_rsvps WHERE account_id = ?', accountId) >= 3) earned.add('party');
  if (one('SELECT 1 AS x FROM scorpture_videos WHERE uploader_id = ? LIMIT 1', accountId)) earned.add('creator');
  if (account.created_at && Date.now() - account.created_at >= 30 * 24 * 60 * 60 * 1000) earned.add('regular');
  if (getActivePremium(accountId)) earned.add('supporter');
  const bestWpm = one("SELECT MAX(score) AS s FROM leaderboard WHERE owner_account_id = ? AND game = 'typerace'", accountId);
  if (bestWpm && bestWpm.s != null) earned.add('typist');
  if (bestWpm && bestWpm.s >= 60) earned.add('speedster');
  if (one('SELECT 1 AS x FROM room_cohosts WHERE account_id = ? LIMIT 1', accountId)) earned.add('cohost');
  if (one('SELECT 1 AS x FROM account_stickers WHERE account_id = ? LIMIT 1', accountId)) earned.add('sticker_artist');
  if (count("SELECT COUNT(*) AS n FROM messages WHERE account_id = ? AND media_type = 'poll'", accountId) >= 5) earned.add('pollster');
  if (getChatStreak(accountId) >= 7) earned.add('on_fire');
  const quizWins = one("SELECT SUM(score) AS s FROM leaderboard WHERE owner_account_id = ? AND game = 'chatquiz'", accountId);
  if (quizWins && quizWins.s >= 10) earned.add('quiz_whiz');
  if (one("SELECT 1 AS x FROM leaderboard WHERE owner_account_id = ? AND game = 'bingo' AND score > 0 LIMIT 1", accountId)) earned.add('bingo');
  if (count(`SELECT COUNT(DISTINCT game) AS n FROM leaderboard WHERE owner_account_id = ? AND score > 0
      AND game IN ('dots', 'reversi', 'battleship', 'checkers', 'mancala', 'snakes', 'snowball', 'chess', 'tictactoe-tictactoe', 'tictactoe-connect4')`, accountId) >= 3) earned.add('board_champ');
  const tower = one("SELECT MAX(score) AS s FROM leaderboard WHERE owner_account_id = ? AND game = 'stack'", accountId);
  if (tower && tower.s >= 25) earned.add('builder');
  // 🎄 holiday things, any December: a /gift, a /capsule, a card from the card maker, a /snowball, Secret Santa
  const inDecember = "strftime('%m', at / 1000, 'unixepoch') = '12'";
  const did = [
    one(`SELECT 1 AS x FROM messages WHERE account_id = ? AND kind = 'gift' AND ${inDecember} LIMIT 1`, accountId),
    one(`SELECT 1 AS x FROM messages WHERE account_id = ? AND kind = 'capsule' AND ${inDecember} LIMIT 1`, accountId),
    one(`SELECT 1 AS x FROM messages WHERE account_id = ? AND text LIKE '💌 A holiday card%' AND ${inDecember} LIMIT 1`, accountId),
    one(`SELECT 1 AS x FROM messages WHERE account_id = ? AND kind = 'roll' AND text LIKE '☃️ %snowball%' AND ${inDecember} LIMIT 1`, accountId),
    one('SELECT 1 AS x FROM santa_entries WHERE who_key = ? LIMIT 1', `acct:${accountId}`),
  ].filter(Boolean).length;
  if (did >= 3) earned.add('holiday_spirit');
  const snow = one("SELECT SUM(score) AS s FROM leaderboard WHERE owner_account_id = ? AND game = 'snowball'", accountId);
  if (snow && snow.s >= 3) earned.add('snowball_champ');
  return BADGES.filter((b) => earned.has(b.id));
}

// ---- /remind reminders ----
function reminderOwnerWhere(accountId, name, roomCode) {
  return accountId
    ? { sql: 'account_id = ?', args: [accountId] }
    : { sql: 'account_id IS NULL AND name = ? AND room_code = ?', args: [name, roomCode] };
}

function insertReminder(r) {
  db.prepare(
    'INSERT INTO reminders (id, account_id, name, room_code, text, due_at, created_at) VALUES (@id, @accountId, @name, @roomCode, @text, @dueAt, @createdAt)'
  ).run(r);
}

function listReminders(accountId, name, roomCode) {
  const w = reminderOwnerWhere(accountId, name, roomCode);
  return db.prepare(`SELECT id, text, due_at AS dueAt FROM reminders WHERE ${w.sql} ORDER BY due_at ASC`).all(...w.args);
}

function clearReminders(accountId, name, roomCode) {
  const w = reminderOwnerWhere(accountId, name, roomCode);
  return db.prepare(`DELETE FROM reminders WHERE ${w.sql}`).run(...w.args).changes;
}

function takeDueReminders(now) {
  const due = db.prepare('SELECT * FROM reminders WHERE due_at <= ? ORDER BY due_at ASC LIMIT 200').all(now);
  const del = db.prepare('DELETE FROM reminders WHERE id = ?');
  for (const r of due) del.run(r.id);
  return due;
}

function setDisappearAfter(code, seconds) {
  db.prepare('UPDATE rooms SET disappear_after = ? WHERE code = ?').run(seconds, code);
}

function getRoomsWithDisappearing() {
  return db.prepare('SELECT code, disappear_after FROM rooms WHERE disappear_after > 0').all();
}

// Permanently removes a room's messages older than `before` (and their reactions/votes/pins).
// Returns [{ id, mediaUrl }] so the caller can delete uploaded files and tell clients.
const expireRoomMessages = db.transaction((code, before) => {
  const rows = db.prepare('SELECT id, media_url FROM messages WHERE room_code = ? AND at < ? LIMIT 2000').all(code, before);
  if (!rows.length) return [];
  const delReactions = db.prepare('DELETE FROM reactions WHERE message_id = ?');
  const delVotes = db.prepare('DELETE FROM poll_votes WHERE message_id = ?');
  const delMultiVotes = db.prepare('DELETE FROM poll_multi_votes WHERE message_id = ?');
  const delMsg = db.prepare('DELETE FROM messages WHERE id = ?');
  const delPin = db.prepare('DELETE FROM pins WHERE room_code = ? AND message_id = ?');
  const delEdits = db.prepare('DELETE FROM message_edits WHERE message_id = ?');
  for (const r of rows) {
    delEdits.run(r.id);
    delReactions.run(r.id);
    delVotes.run(r.id);
    delMultiVotes.run(r.id);
    delPin.run(code, r.id);
    delMsg.run(r.id);
  }
  return rows.map((r) => ({ id: r.id, mediaUrl: r.media_url }));
});

function getAllDndSettings() {
  return db.prepare('SELECT * FROM dnd_settings').all();
}

function saveDndSetting(key, s) {
  if (!s) {
    db.prepare('DELETE FROM dnd_settings WHERE key = ?').run(key);
    return;
  }
  db.prepare(
    `INSERT INTO dnd_settings (key, until, sched_start, sched_end, tz) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET until = excluded.until, sched_start = excluded.sched_start, sched_end = excluded.sched_end, tz = excluded.tz`
  ).run(key, s.until || 0, s.schedStart ?? null, s.schedEnd ?? null, s.tz || null);
}

function getPushSubscriptionAccountId(endpoint) {
  const row = db.prepare('SELECT account_id FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
  return row ? row.account_id || null : null;
}

// ---- Room invite links ----
function createRoomInvite(inv) {
  db.prepare(
    'INSERT INTO room_invites (token, room_code, created_by, created_at, expires_at, max_uses, uses) VALUES (@token, @roomCode, @createdBy, @createdAt, @expiresAt, @maxUses, 0)'
  ).run(inv);
}

function getRoomInvite(token) {
  return db.prepare('SELECT * FROM room_invites WHERE token = ?').get(token) || null;
}

function listRoomInvites(code) {
  return db
    .prepare('SELECT token, created_by AS createdBy, created_at AS createdAt, expires_at AS expiresAt, max_uses AS maxUses, uses FROM room_invites WHERE room_code = ? ORDER BY created_at DESC')
    .all(code);
}

function deleteRoomInvite(token) {
  db.prepare('DELETE FROM room_invite_uses WHERE token = ?').run(token);
  db.prepare('DELETE FROM room_invites WHERE token = ?').run(token);
}

function hasRedeemedInvite(token, who) {
  return !!db.prepare('SELECT 1 FROM room_invite_uses WHERE token = ? AND who = ?').get(token, who);
}

const redeemRoomInvite = db.transaction((token, who) => {
  const r = db.prepare('INSERT OR IGNORE INTO room_invite_uses (token, who, at) VALUES (?, ?, ?)').run(token, who, Date.now());
  if (r.changes) db.prepare('UPDATE room_invites SET uses = uses + 1 WHERE token = ?').run(token);
});

function setWordFilter(code, useDefault, words) {
  db.prepare('UPDATE rooms SET filter_default = ?, filter_words = ? WHERE code = ?').run(useDefault ? 1 : 0, JSON.stringify(words || []), code);
}

function setSlowMode(code, seconds) {
  db.prepare('UPDATE rooms SET slow_mode = ? WHERE code = ?').run(seconds, code);
}

function setAnnouncement(code, text) {
  db.prepare('UPDATE rooms SET announcement = ? WHERE code = ?').run(text || null, code);
}

function setRoomPin(code, pin) {
  db.prepare('UPDATE rooms SET pin_required = ? WHERE code = ?').run(pin || null, code);
}

function setWallpaper(code, url) {
  db.prepare('UPDATE rooms SET wallpaper_url = ? WHERE code = ?').run(url || null, code);
}

// ---- messages ----

function insertMessage(entry) {
  db.prepare(
    `INSERT INTO messages (id, room_code, name, text, media_url, media_type, reply_to_id, at, account_id, kind, meta)
     VALUES (@id, @roomCode, @name, @text, @mediaUrl, @mediaType, @replyToId, @at, @accountId, @kind, @meta)`
  ).run({
    id: entry.id,
    roomCode: entry.roomCode,
    name: entry.name,
    text: entry.text || '',
    mediaUrl: entry.mediaUrl || null,
    mediaType: entry.mediaType || null,
    replyToId: entry.replyToId || null,
    at: entry.at,
    // Display names are just a self-reported string with no persistent identity — a signed-in
    // poster's own account_id is a much sturdier "who actually owns this" check than name alone,
    // since a name can be picked up by someone else the moment the original holder disconnects
    // (see edit-message/delete-message's use of this column). Null for anonymous posters, who
    // have no such identity to bind to — unchanged, name-only behavior for them.
    accountId: entry.accountId || null,
    kind: entry.kind || null,
    meta: entry.meta ? JSON.stringify(entry.meta) : null,
  });
}

function getMessage(id) {
  return db.prepare('SELECT * FROM messages WHERE id = ?').get(id) || null;
}

// ---- Delete my account ----
// Removes the account and everything personal tied to it, in one transaction. Room messages
// stay (other people's conversations would have holes otherwise) but lose their account link,
// so they're just text under the old display name. Rooms they hosted get a new host (the next
// person to join — same as a room that never had one). Returns uploaded file URLs to delete.
const deleteAccountCascade = db.transaction((accountId) => {
  const acct = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!acct) return null;
  const files = [];
  const pushUrl = (u) => { if (typeof u === 'string' && u.startsWith('/uploads/')) files.push(u); };
  pushUrl(acct.scorpture_banner_url);
  pushUrl(acct.scorpture_avatar_url);
  const videos = db.prepare('SELECT id, video_url, thumbnail_url FROM scorpture_videos WHERE uploader_id = ?').all(accountId);
  for (const v of videos) {
    pushUrl(v.video_url);
    pushUrl(v.thumbnail_url);
    db.prepare('DELETE FROM scorpture_comments WHERE video_id = ?').run(v.id);
    db.prepare('DELETE FROM scorpture_chat_replay WHERE video_id = ?').run(v.id);
    db.prepare('DELETE FROM scorpture_likes WHERE video_id = ?').run(v.id);
    db.prepare('DELETE FROM scorpture_reports WHERE video_id = ?').run(v.id);
  }
  db.prepare('DELETE FROM scorpture_videos WHERE uploader_id = ?').run(accountId);
  db.prepare('DELETE FROM scorpture_comments WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM scorpture_likes WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM scorpture_subscriptions WHERE subscriber_id = ? OR channel_id = ?').run(accountId, accountId);
  db.prepare('UPDATE scorpture_reports SET reporter_account_id = NULL WHERE reporter_account_id = ?').run(accountId);

  for (const c of db.prepare('SELECT id, banner_url, icon FROM communities WHERE owner_id = ?').all(accountId)) {
    pushUrl(c.banner_url);
    pushUrl(c.icon);
    for (const p of db.prepare('SELECT id, image_url FROM community_posts WHERE community_id = ?').all(c.id)) {
      pushUrl(p.image_url);
      db.prepare('DELETE FROM community_post_likes WHERE post_id = ?').run(p.id);
    }
    db.prepare('DELETE FROM community_posts WHERE community_id = ?').run(c.id);
    db.prepare('DELETE FROM community_members WHERE community_id = ?').run(c.id);
    db.prepare('DELETE FROM communities WHERE id = ?').run(c.id);
  }
  for (const p of db.prepare('SELECT id, image_url FROM community_posts WHERE author_id = ?').all(accountId)) {
    pushUrl(p.image_url);
    db.prepare('DELETE FROM community_post_likes WHERE post_id = ?').run(p.id);
  }
  db.prepare('DELETE FROM community_posts WHERE author_id = ?').run(accountId);
  db.prepare('DELETE FROM community_members WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM community_post_likes WHERE account_id = ?').run(accountId);

  db.prepare('DELETE FROM valkmail WHERE from_id = ? OR to_id = ?').run(accountId, accountId);
  db.prepare('DELETE FROM direct_messages WHERE from_account_id = ? OR to_account_id = ?').run(accountId, accountId);
  db.prepare('DELETE FROM direct_message_reads WHERE account_id = ? OR other_account_id = ?').run(accountId, accountId);
  db.prepare('DELETE FROM dms WHERE from_account_id = ? OR to_account_id = ?').run(accountId, accountId);
  db.prepare('DELETE FROM group_dm_messages WHERE from_account_id = ?').run(accountId);
  db.prepare('DELETE FROM group_dm_members WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM group_dm_reads WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM friendships WHERE requester_id = ? OR addressee_id = ?').run(accountId, accountId);

  db.prepare('DELETE FROM sessions WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM account_recent_rooms WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM account_saved_messages WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM account_stickers WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM push_subscriptions WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM reminders WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM dnd_settings WHERE key = ?').run(`acct:${accountId}`);
  db.prepare('DELETE FROM room_notify_prefs WHERE key = ?').run(`acct:${accountId}`);
  db.prepare('DELETE FROM room_cohosts WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM scheduled_messages WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM room_event_rsvps WHERE account_id = ?').run(accountId);
  db.prepare('UPDATE room_events SET created_by_account = NULL WHERE created_by_account = ?').run(accountId);
  db.prepare('UPDATE reports SET reporter_account_id = NULL WHERE reporter_account_id = ?').run(accountId);
  db.prepare('UPDATE leaderboard SET owner_account_id = NULL WHERE owner_account_id = ?').run(accountId);
  db.prepare('UPDATE messages SET account_id = NULL WHERE account_id = ?').run(accountId);
  db.prepare('UPDATE rooms SET host_account_id = NULL, host_name = NULL WHERE host_account_id = ?').run(accountId);
  db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
  return { username: acct.username, files };
});

// ---- Co-hosts ----
function getRoomCohosts(code) {
  return db.prepare('SELECT account_id AS accountId, name FROM room_cohosts WHERE room_code = ? ORDER BY at ASC').all(code);
}
function isRoomCohost(code, accountId) {
  if (!code || !accountId) return false;
  return !!db.prepare('SELECT 1 FROM room_cohosts WHERE room_code = ? AND account_id = ?').get(code, accountId);
}
function addRoomCohost(code, accountId, name, addedBy) {
  db.prepare(
    `INSERT INTO room_cohosts (room_code, account_id, name, added_by, at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(room_code, account_id) DO UPDATE SET name = excluded.name`
  ).run(code, accountId, name, addedBy, Date.now());
}
function removeRoomCohost(code, accountId) {
  db.prepare('DELETE FROM room_cohosts WHERE room_code = ? AND account_id = ?').run(code, accountId);
}
function countRoomCohosts(code) {
  return db.prepare('SELECT COUNT(*) AS n FROM room_cohosts WHERE room_code = ?').get(code).n;
}

// ---- Welcome message (shown once to each new member) ----
// ---- Scheduled messages ----
function addScheduledMessage(m) {
  db.prepare('INSERT INTO scheduled_messages (id, room_code, name, account_id, text, send_at, created_at) VALUES (@id, @roomCode, @name, @accountId, @text, @sendAt, @createdAt)').run(m);
}
// Account-owned if signed in, otherwise by display name in that room.
function listScheduledMessages(code, accountId, name) {
  return accountId
    ? db.prepare('SELECT id, text, send_at AS sendAt FROM scheduled_messages WHERE room_code = ? AND account_id = ? ORDER BY send_at').all(code, accountId)
    : db.prepare('SELECT id, text, send_at AS sendAt FROM scheduled_messages WHERE room_code = ? AND account_id IS NULL AND name = ? ORDER BY send_at').all(code, name);
}
function deleteScheduledMessage(id, code, accountId, name) {
  return accountId
    ? db.prepare('DELETE FROM scheduled_messages WHERE id = ? AND room_code = ? AND account_id = ?').run(id, code, accountId).changes
    : db.prepare('DELETE FROM scheduled_messages WHERE id = ? AND room_code = ? AND account_id IS NULL AND name = ?').run(id, code, name).changes;
}
const takeDueScheduledMessages = db.transaction((now) => {
  const rows = db.prepare('SELECT * FROM scheduled_messages WHERE send_at <= ? ORDER BY send_at LIMIT 200').all(now);
  const del = db.prepare('DELETE FROM scheduled_messages WHERE id = ?');
  for (const r of rows) del.run(r.id);
  return rows;
});

function getAllRoomNotifyPrefs() {
  return db.prepare('SELECT * FROM room_notify_prefs').all();
}
function saveRoomNotifyPref(key, code, mode, until) {
  if (mode === 'all') {
    db.prepare('DELETE FROM room_notify_prefs WHERE key = ? AND room_code = ?').run(key, code);
    return;
  }
  db.prepare(
    `INSERT INTO room_notify_prefs (key, room_code, mode, until) VALUES (?, ?, ?, ?)
     ON CONFLICT(key, room_code) DO UPDATE SET mode = excluded.mode, until = excluded.until`
  ).run(key, code, mode, until || 0);
}

// New messages since this name's read receipt in a room (others' only), capped at 100.
// null if they've never read anything there.
function countUnreadSince(code, name) {
  const r = db.prepare('SELECT last_read_message_id AS id FROM read_receipts WHERE room_code = ? AND name = ?').get(code, name);
  if (!r) return null;
  const m = db.prepare('SELECT at FROM messages WHERE id = ?').get(r.id);
  if (!m) return null;
  return db.prepare('SELECT COUNT(*) AS n FROM (SELECT 1 FROM messages WHERE room_code = ? AND at > ? AND name != ? AND deleted = 0 LIMIT 100)').get(code, m.at, name).n;
}

function setAccountBirthday(accountId, mmdd) {
  db.prepare('UPDATE accounts SET birthday = ? WHERE id = ?').run(mmdd, accountId);
}

function setAccountBio(accountId, bio) {
  db.prepare('UPDATE accounts SET bio = ? WHERE id = ?').run(bio, accountId);
}

// Room stats panel. Hour buckets are UTC; the browser shifts them to local time.
function getRoomStats(code, now = Date.now()) {
  const DAY = 24 * 60 * 60 * 1000;
  const q = (sql, ...a) => db.prepare(sql).get(...a);
  const total = q('SELECT COUNT(*) AS n FROM messages WHERE room_code = ? AND deleted = 0', code).n;
  const today = q('SELECT COUNT(*) AS n FROM messages WHERE room_code = ? AND deleted = 0 AND at > ?', code, now - DAY).n;
  const week = q('SELECT COUNT(*) AS n FROM messages WHERE room_code = ? AND deleted = 0 AND at > ?', code, now - 7 * DAY).n;
  const topChatters = db.prepare(
    'SELECT name, COUNT(*) AS n FROM messages WHERE room_code = ? AND deleted = 0 AND at > ? GROUP BY name ORDER BY n DESC LIMIT 5'
  ).all(code, now - 7 * DAY);
  const people30 = q('SELECT COUNT(DISTINCT name) AS n FROM messages WHERE room_code = ? AND at > ?', code, now - 30 * DAY).n;
  const hours = Array(24).fill(0);
  for (const r of db.prepare(
    "SELECT CAST(strftime('%H', at / 1000, 'unixepoch') AS INTEGER) AS h, COUNT(*) AS n FROM messages WHERE room_code = ? AND at > ? GROUP BY h"
  ).all(code, now - 30 * DAY)) hours[r.h] = r.n;
  const topReactions = db.prepare(
    `SELECT r.emoji, COUNT(*) AS n FROM reactions r WHERE r.message_id IN (SELECT id FROM messages WHERE room_code = ? AND at > ?)
     GROUP BY r.emoji ORDER BY n DESC LIMIT 5`
  ).all(code, now - 30 * DAY);
  const first = q('SELECT MIN(at) AS at FROM messages WHERE room_code = ?', code).at;
  const mostLoved = db.prepare(
    `SELECT m.id, m.name, m.text, m.media_type AS mediaType, COUNT(r.emoji) AS n
     FROM messages m JOIN reactions r ON r.message_id = m.id
     WHERE m.room_code = ? AND m.at > ? AND m.deleted = 0
     GROUP BY m.id ORDER BY n DESC, m.at DESC LIMIT 3`
  ).all(code, now - 7 * DAY).map((m) => {
    let text = m.text || '';
    if (m.mediaType === 'poll') { try { text = `📊 ${JSON.parse(m.text).question}`; } catch { text = '📊 Poll'; } }
    else if (!text && m.mediaType) text = m.mediaType === 'image' ? '🖼️ Photo' : m.mediaType === 'video' ? '🎬 Video' : '🔊 Audio';
    return { id: m.id, name: m.name, text: text.slice(0, 140), n: m.n };
  });
  return { total, today, week, topChatters, people30, hoursUtc: hours, topReactions, mostLoved, firstMessageAt: first || null };
}

// ⭐ Best of a room: the most-reacted messages of all time (at least 2 reactions).
function getRoomBestOf(code, limit = 20) {
  return db.prepare(
    `SELECT m.id, m.name, m.text, m.media_type AS mediaType, m.media_url AS mediaUrl, m.at, m.kind, COUNT(r.emoji) AS n,
            GROUP_CONCAT(DISTINCT r.emoji) AS emojis
     FROM messages m JOIN reactions r ON r.message_id = m.id
     WHERE m.room_code = ? AND m.deleted = 0
     GROUP BY m.id HAVING n >= 2 ORDER BY n DESC, m.at DESC LIMIT ?`
  ).all(code, limit).map((m) => {
    let text = m.text || '';
    if (m.mediaType === 'poll') { try { text = `📊 ${JSON.parse(m.text).question}`; } catch { text = '📊 Poll'; } }
    else if (m.kind === 'checklist') text = `☑️ ${text}`;
    else if (!text && m.mediaType) text = m.mediaType === 'image' ? '🖼️ Photo' : m.mediaType === 'video' ? '🎬 Video' : '🔊 Audio';
    return { id: m.id, name: m.name, text: text.slice(0, 200), at: m.at, n: m.n, emojis: String(m.emojis || '').split(',').filter((e) => !/^:[\w-]+:$/.test(e)).slice(0, 5),
      // Spoiler photos (caption has ||…||) never get a thumbnail here.
      imageUrl: m.mediaType === 'image' && !/\|\|[\s\S]+?\|\|/.test(m.text || '') ? m.mediaUrl : null };
  });
}

// Messages that @mention `name` (or @everyone) in the given rooms since `since`, newest first.
// LIKE pre-filters cheaply; the caller confirms it's a real mention token.
function findMentions(codes, name, since, limit = 60) {
  if (!codes.length) return [];
  const ph = codes.map(() => '?').join(',');
  return db.prepare(
    `SELECT m.id, m.room_code AS roomCode, r.name AS roomName, m.name, m.text, m.at,
            CASE WHEN p.name = ? THEN 1 ELSE 0 END AS isReplyToMe
     FROM messages m LEFT JOIN rooms r ON r.code = m.room_code
     LEFT JOIN messages p ON p.id = m.reply_to_id
     WHERE m.room_code IN (${ph}) AND m.at > ? AND m.deleted = 0 AND m.name != ?
       AND (m.media_type IS NULL OR m.media_type != 'poll')
       AND (m.text LIKE ? OR m.text LIKE '%@everyone%' OR p.name = ?)
     ORDER BY m.at DESC LIMIT ?`
  ).all(name, ...codes, since, name, `%@${name.replace(/[%_]/g, '')}%`, name, limit);
}

// "Recently here": names with a read receipt in this room, most recent first.
function getRecentRoomVisitors(code, since, limit = 40) {
  return db.prepare('SELECT name, at FROM read_receipts WHERE room_code = ? AND at > ? ORDER BY at DESC LIMIT ?').all(code, since, limit);
}

function setRoomTopic(code, topic) {
  db.prepare('UPDATE rooms SET topic = ? WHERE code = ?').run(topic, code);
}

function setRoomListed(code, on) {
  db.prepare('UPDATE rooms SET listed = ? WHERE code = ?').run(on ? 1 : 0, code);
}

// Rooms whose host listed them publicly: must have a name, no PIN, and been active in 30 days.
function getListedRooms(limit = 60) {
  return db.prepare(
    `SELECT code, name, icon, topic, last_active_at as lastActiveAt FROM rooms
     WHERE listed = 1 AND name IS NOT NULL AND name <> '' AND (pin_required IS NULL OR pin_required = '')
       AND last_active_at > ? ORDER BY last_active_at DESC LIMIT ?`
  ).all(Date.now() - 30 * 24 * 60 * 60 * 1000, limit);
}

function setRoomIcon(code, icon) {
  db.prepare('UPDATE rooms SET icon = ? WHERE code = ?').run(icon, code);
}

function setRoomAccent(code, accent) {
  db.prepare('UPDATE rooms SET accent = ? WHERE code = ?').run(accent, code);
}

// Consecutive days (UTC) this account posted a room message, counting back from today — or from
// yesterday, so a streak isn't shown as broken before you've had a chance to chat today.
function getChatStreak(accountId, now = Date.now()) {
  if (!accountId) return 0;
  const DAY = 24 * 60 * 60 * 1000;
  const days = new Set(db.prepare(
    'SELECT DISTINCT CAST(at / 86400000 AS INTEGER) AS d FROM messages WHERE account_id = ? AND at > ?'
  ).all(accountId, now - 400 * DAY).map((r) => r.d));
  let d = Math.floor(now / DAY);
  if (!days.has(d)) d -= 1;
  let streak = 0;
  while (days.has(d)) { streak++; d--; }
  return streak;
}

const MOD_LOG_KEEP = 300;
function addModLog(code, actor, action, target = null, detail = null) {
  db.prepare('INSERT INTO mod_log (room_code, actor, action, target, detail, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(code, String(actor).slice(0, 40), action, target ? String(target).slice(0, 60) : null, detail ? String(detail).slice(0, 200) : null, Date.now());
  const n = db.prepare('SELECT COUNT(*) AS n FROM mod_log WHERE room_code = ?').get(code).n;
  if (n > MOD_LOG_KEEP) {
    db.prepare('DELETE FROM mod_log WHERE rowid IN (SELECT rowid FROM mod_log WHERE room_code = ? ORDER BY at ASC LIMIT ?)').run(code, n - MOD_LOG_KEEP);
  }
}
function getModLog(code, limit = 100) {
  return db.prepare('SELECT actor, action, target, detail, at FROM mod_log WHERE room_code = ? ORDER BY at DESC, rowid DESC LIMIT ?').all(code, limit);
}

// Admin panel "Activity" card.
function getAdminActivity(now = Date.now()) {
  const DAY = 24 * 60 * 60 * 1000;
  const q = (sql, ...a) => db.prepare(sql).get(...a).n;
  const busiest = db.prepare(
    `SELECT m.room_code AS code, r.name AS name, COUNT(*) AS n FROM messages m LEFT JOIN rooms r ON r.code = m.room_code
     WHERE m.at > ? GROUP BY m.room_code ORDER BY n DESC LIMIT 5`
  ).all(now - DAY);
  const daily = [];
  for (let i = 6; i >= 0; i--) {
    const start = now - (i + 1) * DAY;
    daily.push({ daysAgo: i, messages: q('SELECT COUNT(*) AS n FROM messages WHERE at > ? AND at <= ?', start, start + DAY) });
  }
  return {
    messages24h: q('SELECT COUNT(*) AS n FROM messages WHERE at > ?', now - DAY),
    messages7d: q('SELECT COUNT(*) AS n FROM messages WHERE at > ?', now - 7 * DAY),
    activeRooms24h: q('SELECT COUNT(DISTINCT room_code) AS n FROM messages WHERE at > ?', now - DAY),
    activeChatters24h: q('SELECT COUNT(DISTINCT name) AS n FROM messages WHERE at > ?', now - DAY),
    newAccounts7d: q('SELECT COUNT(*) AS n FROM accounts WHERE created_at > ?', now - 7 * DAY),
    totalAccounts: q('SELECT COUNT(*) AS n FROM accounts'),
    totalRooms: q('SELECT COUNT(*) AS n FROM rooms'),
    busiestRooms24h: busiest,
    daily,
  };
}

function getAccountStickers(accountId) {
  return db.prepare('SELECT url FROM account_stickers WHERE account_id = ? ORDER BY at DESC').all(accountId).map((r) => r.url);
}
function addAccountSticker(accountId, url) {
  db.prepare('INSERT OR IGNORE INTO account_stickers (account_id, url, at) VALUES (?, ?, ?)').run(accountId, url, Date.now());
}
function removeAccountSticker(accountId, url) {
  db.prepare('DELETE FROM account_stickers WHERE account_id = ? AND url = ?').run(accountId, url);
}

// { messageId: number of (non-deleted) replies } for the given messages.
function countRepliesFor(ids) {
  if (!ids.length) return {};
  const out = {};
  for (const r of db.prepare(
    `SELECT reply_to_id AS id, COUNT(*) AS n FROM messages WHERE reply_to_id IN (${ids.map(() => '?').join(',')}) AND deleted = 0 GROUP BY reply_to_id`
  ).all(...ids)) out[r.id] = r.n;
  return out;
}

function getRoomLeaderboardAll(code) {
  return db.prepare('SELECT game, name, score FROM leaderboard WHERE room_code = ? ORDER BY game, score DESC').all(code);
}

function setHostsOnly(code, on) {
  db.prepare('UPDATE rooms SET hosts_only = ? WHERE code = ?').run(on ? 1 : 0, code);
}

function setRoomWelcome(code, text) {
  db.prepare('UPDATE rooms SET welcome_text = ? WHERE code = ?').run(text, code);
}

// ---- Edit history ----
function getMessageEdits(messageId) {
  return db.prepare('SELECT text, edited_at AS editedAt FROM message_edits WHERE message_id = ? ORDER BY edited_at ASC, rowid ASC').all(messageId);
}

const MAX_EDITS_KEPT = 20;
function updateMessageText(id, text) {
  const prev = db.prepare('SELECT text FROM messages WHERE id = ?').get(id);
  if (prev && typeof prev.text === 'string' && prev.text !== text) {
    db.prepare('INSERT INTO message_edits (message_id, text, edited_at) VALUES (?, ?, ?)').run(id, prev.text, Date.now());
    const n = db.prepare('SELECT COUNT(*) AS n FROM message_edits WHERE message_id = ?').get(id).n;
    if (n > MAX_EDITS_KEPT) {
      db.prepare('DELETE FROM message_edits WHERE rowid IN (SELECT rowid FROM message_edits WHERE message_id = ? ORDER BY edited_at ASC, rowid ASC LIMIT ?)').run(id, n - MAX_EDITS_KEPT);
    }
  }
  db.prepare('UPDATE messages SET text = ?, edited = 1 WHERE id = ?').run(text, id);
}

// Soft delete — the row stays (reactions, pins, and reply-quotes all reference the message id)
// but its content is cleared and flagged, same idea as every chat app's "message was deleted".
function deleteMessageRow(id) {
  // A deleted message's earlier versions go too — otherwise "delete" would leave its text
  // readable through the edit-history view.
  db.prepare('DELETE FROM message_edits WHERE message_id = ?').run(id);
  db.prepare("UPDATE messages SET text = '', media_url = NULL, media_type = NULL, deleted = 1 WHERE id = ?").run(id);
}

// `, rowid DESC` breaks ties deterministically when two messages land in the same millisecond
// (plausible under rapid sends — this table has no INTEGER PRIMARY KEY, so SQLite's own implicit
// rowid is a real, independent, monotonically-increasing insertion-order column here) — without
// it, `ORDER BY at DESC` alone leaves tied rows in SQLite's own implementation-defined order,
// which isn't guaranteed stable across calls. This alone doesn't fully close the gap in
// getMessagesBefore below (see its own comment) but keeps this function's own output consistent.
function getRecentMessages(code, limit) {
  const rows = db
    .prepare('SELECT * FROM messages WHERE room_code = ? ORDER BY at DESC, rowid DESC LIMIT ?')
    .all(code, limit);
  return rows.reverse().map(rowToHistoryEntry);
}

// Paginated backward scroll — getRecentMessages only ever returns the newest `limit` messages,
// with no way to reach anything older once that window's been shown. beforeAt is the `at`
// timestamp of the oldest message currently rendered on the client; strictly-less-than so the
// boundary message itself isn't returned twice.
// Known gap: the cursor is a bare timestamp with no tiebreaker, so if the boundary message shares
// its exact millisecond with another message, that other message is silently excluded here (falls
// on the wrong side of `at < beforeAt`) even though it's chronologically tied with what's already
// shown. A fully correct fix needs the client to pass a compound cursor (at + the boundary
// message's own id) instead of a bare timestamp — not done here because, as of this writing, no
// client anywhere actually calls load-older-messages (grepped all of public/*.js) to begin with;
// revisit this gap for real if that ever changes.
// Everything from message `untilId` (inclusive) up to just before beforeId — used to jump to an
// old message (search hit / message link) in one round trip. Capped; null if untilId isn't in
// this room or is newer than the anchor.
function getMessagesBetween(code, untilId, beforeId, cap) {
  const target = db.prepare('SELECT rowid AS rid, at FROM messages WHERE id = ? AND room_code = ?').get(untilId, code);
  const anchor = db.prepare('SELECT rowid AS rid, at FROM messages WHERE id = ? AND room_code = ?').get(beforeId, code);
  if (!target || !anchor) return null;
  const rows = db.prepare(
    `SELECT * FROM messages WHERE room_code = ?
       AND (at < ? OR (at = ? AND rowid < ?))
       AND (at > ? OR (at = ? AND rowid >= ?))
     ORDER BY at DESC, rowid DESC LIMIT ?`
  ).all(code, anchor.at, anchor.at, anchor.rid, target.at, target.at, target.rid, cap + 1);
  if (rows.length > cap) return null;
  // A few messages of context above the target too.
  const above = db.prepare('SELECT * FROM messages WHERE room_code = ? AND (at < ? OR (at = ? AND rowid < ?)) ORDER BY at DESC, rowid DESC LIMIT 10')
    .all(code, target.at, target.at, target.rid);
  return rows.concat(above).reverse().map(rowToHistoryEntry);
}

function getMessagesBefore(code, beforeAt, limit, beforeId) {
  // With beforeId (the oldest message the client already has), messages sharing that exact
  // millisecond but inserted earlier are included too — the compound cursor the note above
  // asked for, now that the client actually pages backward.
  const anchor = beforeId ? db.prepare('SELECT rowid AS rid, at FROM messages WHERE id = ? AND room_code = ?').get(beforeId, code) : null;
  const rows = anchor
    ? db.prepare('SELECT * FROM messages WHERE room_code = ? AND (at < ? OR (at = ? AND rowid < ?)) ORDER BY at DESC, rowid DESC LIMIT ?')
      .all(code, anchor.at, anchor.at, anchor.rid, limit)
    : db.prepare('SELECT * FROM messages WHERE room_code = ? AND at < ? ORDER BY at DESC, rowid DESC LIMIT ?')
      .all(code, beforeAt, limit);
  return rows.reverse().map(rowToHistoryEntry);
}

function getReactionsForMessages(ids) {
  if (!ids.length) return [];
  return db
    .prepare(`SELECT message_id as messageId, emoji, name FROM reactions WHERE message_id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids);
}

function getAllMessagesForExport(code) {
  return db.prepare('SELECT * FROM messages WHERE room_code = ? ORDER BY at ASC').all(code).map(rowToHistoryEntry);
}

// query: a string, or { text, from, has, before, after } (see server.js parseSearchQuery).
// `%`/`_` in the typed text are matched literally now (they used to act as LIKE wildcards).
function searchMessages(code, query, limit) {
  const f = typeof query === 'string' ? { text: query } : query;
  const where = ['room_code = ?', 'deleted = 0'];
  const args = [code];
  const likeEsc = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
  if (f.text) {
    where.push("text LIKE ? ESCAPE '\\' COLLATE NOCASE");
    args.push(`%${likeEsc(f.text)}%`);
  }
  if (f.from) { where.push('name = ? COLLATE NOCASE'); args.push(f.from); }
  if (f.has === 'image') where.push("media_type = 'image'");
  else if (f.has === 'video') where.push("media_type = 'video'");
  else if (f.has === 'audio') where.push("media_type = 'audio'");
  else if (f.has === 'poll') where.push("media_type = 'poll'");
  else if (f.has === 'link') where.push("text LIKE '%http%'");
  else if (f.has === 'media') where.push("media_type IN ('image','video','audio')");
  if (f.before) { where.push('at < ?'); args.push(f.before); }
  if (f.after) { where.push('at >= ?'); args.push(f.after); }
  const rows = db.prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY at DESC LIMIT ?`).all(...args, limit);
  return rows.map((r) => {
    let text = r.text;
    if (r.media_type === 'poll') { try { text = `📊 ${JSON.parse(r.text).question}`; } catch { text = '📊 Poll'; } }
    else if (!text && r.media_type) text = r.media_type === 'image' ? '🖼️ Photo' : r.media_type === 'video' ? '🎬 Video' : '🔊 Audio';
    return { id: r.id, name: r.name, text, at: r.at, mediaType: r.media_type || null };
  });
}

function rowToHistoryEntry(r) {
  return {
    type: 'message',
    id: r.id,
    name: r.name,
    text: r.text,
    mediaUrl: r.media_url,
    mediaType: r.media_type,
    replyToId: r.reply_to_id || null,
    at: r.at,
    edited: !!r.edited,
    deleted: !!r.deleted,
    kind: r.kind || null,
    meta: r.meta ? (() => { try { return JSON.parse(r.meta); } catch { return null; } })() : null,
    flair: r.account_id ? accountFlair(r.account_id) : null,
  };
}

// ---- reactions ----

function toggleReaction(messageId, emoji, name) {
  const existing = db
    .prepare('SELECT 1 FROM reactions WHERE message_id = ? AND emoji = ? AND name = ?')
    .get(messageId, emoji, name);
  if (existing) {
    db.prepare('DELETE FROM reactions WHERE message_id = ? AND emoji = ? AND name = ?').run(messageId, emoji, name);
    return false;
  }
  db.prepare('INSERT INTO reactions (message_id, emoji, name, at) VALUES (?, ?, ?, ?)').run(
    messageId,
    emoji,
    name,
    Date.now()
  );
  return true;
}

// Capped to the same window as getRecentMessages (the only messages actually ever rendered
// client-side on join) — this used to join against the room's entire all-time message history
// with no limit, so a long-running room's join cost (and payload size) grew forever even though
// reactions on messages outside the visible window are never shown anyway.
function getReactionsForRoom(code, limit) {
  return db
    .prepare(
      `SELECT r.message_id as messageId, r.emoji, r.name FROM reactions r
       WHERE r.message_id IN (SELECT id FROM messages WHERE room_code = ? ORDER BY at DESC LIMIT ?)`
    )
    .all(code, limit);
}

// ---- pins ----
// Multiple pins per room (composite PK) — see the pins table migration near ensureColumn.

// Found by an unbounded-memory-growth audit: any room member (not just the host) can pin, and
// this had no cap at all — getPins' own JOIN query and the full pins-list broadcast/rehydration-
// on-join it feeds both scale with every pin ever placed in a room's lifetime, with no eviction.
// Same "bounded history, oldest evicted" tradeoff already accepted for whiteboard/Pictionary
// strokes and (this same audit) Build Craft overrides — growth here is at ordinary chat-message
// speed (pin-message already shares isWsMsgRateLimited with every other content-mutating path),
// so this is a much slower-growing gap than those, but still genuinely unbounded without this.
const MAX_PINS_PER_ROOM = 200;
function setPin(code, messageId, pinnedBy) {
  db.prepare('INSERT OR REPLACE INTO pins (room_code, message_id, pinned_by, at) VALUES (?, ?, ?, ?)').run(
    code,
    messageId,
    pinnedBy,
    Date.now()
  );
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM pins WHERE room_code = ?').get(code);
  if (n > MAX_PINS_PER_ROOM) {
    db.prepare(
      `DELETE FROM pins WHERE room_code = ? AND message_id IN (
         SELECT message_id FROM pins WHERE room_code = ? ORDER BY at ASC LIMIT ?
       )`
    ).run(code, code, n - MAX_PINS_PER_ROOM);
  }
}

function unpinMessage(code, messageId) {
  db.prepare('DELETE FROM pins WHERE room_code = ? AND message_id = ?').run(code, messageId);
}

// Was one getMessage() point-query per pin (N+1) — this runs on every join-room AND every
// pin/unpin broadcast to the whole room, with no cap on how many messages a room can have
// pinned (any member can pin, not just the host). A single JOIN replaces N+1 queries with 1;
// the INNER JOIN naturally drops a pin whose message row is missing, same as the old
// .filter(Boolean) did (soft-deleted messages still have a row, so this only ever excludes a
// pin whose message was somehow hard-removed).
function getPins(code) {
  const rows = db
    .prepare(
      `SELECT m.*, p.pinned_by as pinnedBy FROM pins p
       JOIN messages m ON m.id = p.message_id
       WHERE p.room_code = ? ORDER BY p.at ASC`
    )
    .all(code);
  return rows.map((r) => ({ pinnedBy: r.pinnedBy, message: rowToHistoryEntry(r) }));
}

// ---- read receipts ----

function setReadReceipt(code, name, messageId) {
  db.prepare(
    `INSERT INTO read_receipts (room_code, name, last_read_message_id, at) VALUES (?, ?, ?, ?)
     ON CONFLICT(room_code, name) DO UPDATE SET last_read_message_id = excluded.last_read_message_id, at = excluded.at`
  ).run(code, name, messageId, Date.now());
}

function getReadReceipts(code) {
  return db.prepare('SELECT name, last_read_message_id as messageId FROM read_receipts WHERE room_code = ?').all(code);
}

// ---- whiteboard ----

// Matches the in-memory room.wb.strokes cap in server.js (3000) — that cap only ever trimmed
// the in-memory copy, so a long-lived active room's DB rows grew unbounded (the 90-day-inactivity
// purge never reaches a room still in regular use) and a fresh rehydration (server restart, or a
// room reload after being evicted by the activity sweep) re-sent the *entire* unbounded history.
const WB_STROKE_DB_CAP = 3000;
function insertStroke(code, stroke) {
  db.prepare('INSERT INTO whiteboard_strokes (id, room_code, stroke_json, at) VALUES (?, ?, ?, ?)').run(
    stroke.id,
    code,
    JSON.stringify(stroke),
    Date.now()
  );
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM whiteboard_strokes WHERE room_code = ?').get(code);
  if (n > WB_STROKE_DB_CAP) {
    db.prepare(
      `DELETE FROM whiteboard_strokes WHERE room_code = ? AND id IN (
         SELECT id FROM whiteboard_strokes WHERE room_code = ? ORDER BY at ASC LIMIT ?
       )`
    ).run(code, code, n - WB_STROKE_DB_CAP);
  }
}

function getWhiteboardStrokes(code) {
  const rows = db.prepare('SELECT stroke_json FROM whiteboard_strokes WHERE room_code = ? ORDER BY at DESC LIMIT ?').all(code, WB_STROKE_DB_CAP);
  return rows.map((r) => JSON.parse(r.stroke_json)).reverse();
}

function clearStrokes(code) {
  db.prepare('DELETE FROM whiteboard_strokes WHERE room_code = ?').run(code);
}

// ---- Build Craft worlds (seed + per-cell block overrides) ----

function getBcWorld(code) {
  return db.prepare('SELECT * FROM bc_worlds WHERE room_code = ?').get(code) || null;
}

function createBcWorld(code, seed) {
  db.prepare('INSERT OR IGNORE INTO bc_worlds (room_code, seed, created_at) VALUES (?, ?, ?)').run(code, seed, Date.now());
}

const setBcOverrideStmt = db.prepare(
  `INSERT INTO bc_overrides (room_code, cell_key, type, updated_at) VALUES (?, ?, ?, ?)
   ON CONFLICT(room_code, cell_key) DO UPDATE SET type = excluded.type, updated_at = excluded.updated_at`
);
// Building/mining can send up to a couple thousand cell changes in a single batch (e.g. a
// cave-in) — wrapped in one transaction so that doesn't become a couple thousand separate disk syncs.
const setBcOverridesBulk = db.transaction((code, entries, now) => {
  for (const [key, type] of entries) setBcOverrideStmt.run(code, key, type, now);
});

// BC_MAX_OVERRIDES (server.js) is enforced in-memory per bc-block call already — this mirrors the
// same cap here so a room that empties out and later reloads from disk (getBcOverrides below)
// can't resurrect the unbounded pre-cap history the in-memory eviction already trimmed away.
const BC_OVERRIDES_DB_CAP = 50000;
function setBcOverrides(code, entries) {
  if (!entries.length) return;
  setBcOverridesBulk(code, entries, Date.now());
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM bc_overrides WHERE room_code = ?').get(code);
  if (n > BC_OVERRIDES_DB_CAP) {
    db.prepare(
      `DELETE FROM bc_overrides WHERE room_code = ? AND cell_key IN (
         SELECT cell_key FROM bc_overrides WHERE room_code = ? ORDER BY updated_at ASC LIMIT ?
       )`
    ).run(code, code, n - BC_OVERRIDES_DB_CAP);
  }
}

function getBcOverrides(code) {
  return db
    .prepare('SELECT cell_key, type FROM bc_overrides WHERE room_code = ?')
    .all(code)
    .map((r) => [r.cell_key, r.type]);
}

function addBcClaim(code, x, z, radius, owner, ownerId) {
  db.prepare('INSERT INTO bc_claims (room_code, x, z, radius, owner, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(code, x, z, radius, owner, ownerId || null, Date.now());
}

function getBcClaims(code) {
  return db.prepare('SELECT x, z, radius, owner, owner_id AS ownerId FROM bc_claims WHERE room_code = ?').all(code);
}

// ---- Profiles (avatar + status, keyed by display name like rooms are keyed by code — this
// app has no accounts, so "the same name" is the closest thing to an identity to hang these on) ----

function getProfile(name) {
  return db.prepare('SELECT * FROM profiles WHERE name = ?').get(name) || null;
}

function upsertProfile(name, { avatarUrl, status }) {
  db.prepare(
    `INSERT INTO profiles (name, avatar_url, status, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       avatar_url = COALESCE(excluded.avatar_url, profiles.avatar_url),
       status = COALESCE(excluded.status, profiles.status),
       updated_at = excluded.updated_at`
  ).run(name, avatarUrl ?? null, status ?? null, Date.now());
  return getProfile(name);
}

// ---- Leaderboard (per room + game) ----

// accountId = the signed-in account behind the game connection (null for guests). A name is
// "taken" if its row is already owned by an account, or if it IS a registered account's
// username — anyone else scoring under it is recorded as "<name> (guest)" instead, so nobody can
// post onto (or pose as) a signed-in player's row. Returns the name actually recorded.
function bumpLeaderboard(code, game, name, score, accountId = null) {
  let finalName = String(name);
  const row = db.prepare('SELECT owner_account_id FROM leaderboard WHERE room_code = ? AND game = ? AND name = ?').get(code, game, finalName);
  let ownerId = row && row.owner_account_id ? row.owner_account_id : null;
  if (!ownerId) {
    const registered = getAccountByUsername(finalName);
    if (registered) ownerId = registered.id;
  }
  if (ownerId && ownerId !== accountId) {
    finalName = `${finalName.slice(0, 40)} (guest)`;
    accountId = null;
  }
  db.prepare(
    `INSERT INTO leaderboard (room_code, game, name, score, updated_at, owner_account_id) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(room_code, game, name) DO UPDATE SET
       score = CASE WHEN excluded.score > leaderboard.score THEN excluded.score ELSE leaderboard.score END,
       updated_at = excluded.updated_at,
       owner_account_id = COALESCE(leaderboard.owner_account_id, excluded.owner_account_id)`
  ).run(code, game, finalName, score, Date.now(), accountId || null);
  return finalName;
}

// Adds one point to a counting leaderboard (e.g. chat quiz wins) and returns the new total. Uses
// the same name protection as bumpLeaderboard (a guest can't score onto an account's row).
function addLeaderboardPoint(code, game, name, accountId = null) {
  let finalName = String(name);
  const owned = db.prepare('SELECT owner_account_id FROM leaderboard WHERE room_code = ? AND game = ? AND name = ?').get(code, game, finalName);
  let ownerId = owned && owned.owner_account_id ? owned.owner_account_id : null;
  if (!ownerId) {
    const registered = getAccountByUsername(finalName);
    if (registered) ownerId = registered.id;
  }
  if (ownerId && ownerId !== accountId) finalName = `${finalName.slice(0, 40)} (guest)`;
  const row = db.prepare('SELECT score FROM leaderboard WHERE room_code = ? AND game = ? AND name = ?').get(code, game, finalName);
  const next = (row ? row.score : 0) + 1;
  bumpLeaderboard(code, game, String(name), next, accountId);
  return next;
}

// 🗣️ /whosaid: a random ordinary text message from this room (not deleted, not a command/poll/
// media, older than a minute), only if at least 2 different people have talked here.
function pickWhoSaidMessage(code) {
  const authors = db.prepare(`SELECT COUNT(DISTINCT name) AS n FROM messages WHERE room_code = ? AND deleted = 0
    AND (kind IS NULL OR kind = '') AND media_type IS NULL`).get(code).n;
  if (authors < 2) return null;
  return db.prepare(`SELECT name, text FROM messages WHERE room_code = ? AND deleted = 0 AND (kind IS NULL OR kind = '')
    AND media_type IS NULL AND text NOT LIKE '/%' AND length(text) BETWEEN 12 AND 160 AND at < ?
    ORDER BY RANDOM() LIMIT 1`).get(code, Date.now() - (process.env.WHOSAID_MIN_AGE_MS != null ? Number(process.env.WHOSAID_MIN_AGE_MS) : 60 * 1000)) || null;
}

// ---- 🎁 Room Wrapped: a year-in-review for /wrapped ----
// Your own year: by account (all rooms) when signed in, else by name in one room.
function getMyWrapped({ accountId, name, code }, since, until) {
  const who = accountId ? 'account_id = ?' : 'room_code = ? AND name = ?';
  const args = accountId ? [accountId] : [code, name];
  const base = `FROM messages WHERE ${who} AND at >= ? AND at < ? AND COALESCE(deleted, 0) = 0`;
  const total = db.prepare(`SELECT COUNT(*) AS n ${base}`).get(...args, since, until).n;
  const rooms = db.prepare(`SELECT COUNT(DISTINCT room_code) AS n ${base}`).get(...args, since, until).n;
  const media = db.prepare(`SELECT COUNT(*) AS n ${base} AND media_type IN ('image', 'video')`).get(...args, since, until).n;
  const busiest = db.prepare(`SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, COUNT(*) AS n ${base} GROUP BY day ORDER BY n DESC LIMIT 1`).get(...args, since, until) || null;
  const gave = db.prepare(`SELECT emoji, COUNT(*) AS n FROM reactions WHERE name = ? AND at >= ? AND at < ? GROUP BY emoji ORDER BY n DESC LIMIT 1`).get(name, since, until) || null;
  const got = db.prepare(`SELECT COUNT(*) AS n FROM reactions r JOIN messages m ON m.id = r.message_id WHERE m.${accountId ? 'account_id = ?' : 'room_code = ? AND m.name = ?'} AND r.at >= ? AND r.at < ?`).get(...args, since, until).n;
  return { total, rooms, media, busiest, gave, got };
}

function getRoomWrapped(code, since, until) {
  const base = "FROM messages WHERE room_code = ? AND at >= ? AND at < ? AND COALESCE(deleted, 0) = 0";
  const total = db.prepare(`SELECT COUNT(*) AS n ${base}`).get(code, since, until).n;
  const people = db.prepare(`SELECT name, COUNT(*) AS n ${base} AND name IS NOT NULL AND name != '' GROUP BY name ORDER BY n DESC LIMIT 3`).all(code, since, until);
  const chatters = db.prepare(`SELECT COUNT(DISTINCT name) AS n ${base}`).get(code, since, until).n;
  const media = db.prepare(`SELECT COUNT(*) AS n ${base} AND media_type IN ('image', 'video')`).get(code, since, until).n;
  const busiest = db.prepare(`SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, COUNT(*) AS n ${base} GROUP BY day ORDER BY n DESC LIMIT 1`).get(code, since, until) || null;
  const emojis = db.prepare(`SELECT r.emoji AS emoji, COUNT(*) AS n FROM reactions r JOIN messages m ON m.id = r.message_id
    WHERE m.room_code = ? AND r.at >= ? AND r.at < ? GROUP BY r.emoji ORDER BY n DESC LIMIT 3`).all(code, since, until);
  return { total, people, chatters, media, busiest, emojis };
}

function setRoomSnow(code, on) { db.prepare('UPDATE rooms SET snow = ? WHERE code = ?').run(on ? 1 : 0, code); }

// ---- 💌 Time capsules ----
function addCapsule(messageId, code, opensAt) { db.prepare('INSERT OR REPLACE INTO capsules (message_id, room_code, opens_at) VALUES (?, ?, ?)').run(messageId, code, opensAt); }
function takeDueCapsules(now) {
  const rows = db.prepare('SELECT * FROM capsules WHERE opens_at <= ? ORDER BY opens_at LIMIT 100').all(now);
  const del = db.prepare('DELETE FROM capsules WHERE message_id = ?');
  db.transaction(() => { for (const r of rows) del.run(r.message_id); })();
  return rows;
}

// ---- 🎅 Secret Santa ----
try { db.prepare('ALTER TABLE santa_entries ADD COLUMN wish TEXT').run(); } catch (err) { /* already there */ }
function getSanta(code) { return db.prepare('SELECT * FROM santa_entries WHERE room_code = ? ORDER BY joined_at').all(code); }
function joinSanta(code, key, name) {
  db.prepare('INSERT INTO santa_entries (room_code, who_key, name, receiver_key, joined_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(room_code, who_key) DO UPDATE SET name = excluded.name').run(code, key, name, Date.now());
}
function leaveSanta(code, key) { return db.prepare('DELETE FROM santa_entries WHERE room_code = ? AND who_key = ?').run(code, key).changes > 0; }
function setSantaPairs(code, pairs) {
  const st = db.prepare('UPDATE santa_entries SET receiver_key = ? WHERE room_code = ? AND who_key = ?');
  db.transaction(() => { for (const [giver, receiver] of pairs) st.run(receiver, code, giver); })();
}
function setSantaWish(code, key, wish) { return db.prepare('UPDATE santa_entries SET wish = ? WHERE room_code = ? AND who_key = ?').run(wish, code, key).changes > 0; }
function resetSanta(code) { db.prepare('DELETE FROM santa_entries WHERE room_code = ?').run(code); }

// ---- 🐣 Room pet ----
function getRoomPet(code) { return db.prepare('SELECT * FROM room_pets WHERE room_code = ?').get(code) || null; }
function adoptRoomPet(code, species, name) {
  db.prepare('INSERT OR IGNORE INTO room_pets (room_code, species, name, xp, last_fed_at, last_pat_at, created_at) VALUES (?, ?, ?, 0, ?, 0, ?)')
    .run(code, species, name, Date.now(), Date.now());
  return getRoomPet(code);
}
function addRoomPetXp(code, n) { db.prepare('UPDATE room_pets SET xp = xp + ? WHERE room_code = ?').run(n, code); return getRoomPet(code); }
function setRoomPet(code, fields) {
  const keys = Object.keys(fields).filter((k) => ['name', 'last_fed_at', 'last_pat_at'].includes(k));
  if (!keys.length) return getRoomPet(code);
  db.prepare(`UPDATE room_pets SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE room_code = ?`).run(...keys.map((k) => fields[k]), code);
  return getRoomPet(code);
}

// ---- 📝 Room notes ----
function getRoomNotes(code) {
  const row = db.prepare('SELECT text, updated_at, updated_by, version FROM room_notes WHERE room_code = ?').get(code);
  return row ? { text: row.text || '', updatedAt: row.updated_at, updatedBy: row.updated_by, version: row.version } : { text: '', updatedAt: 0, updatedBy: null, version: 0 };
}
// Saves only if nobody else saved since baseVersion (or force). Returns { ok, notes }.
function saveRoomNotes(code, text, name, baseVersion, force = false) {
  const cur = getRoomNotes(code);
  if (!force && baseVersion !== cur.version) return { ok: false, notes: cur };
  const version = cur.version + 1;
  db.prepare(`INSERT INTO room_notes (room_code, text, updated_at, updated_by, version) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(room_code) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at, updated_by = excluded.updated_by, version = excluded.version`)
    .run(code, text, Date.now(), name, version);
  return { ok: true, notes: getRoomNotes(code) };
}

// ---- Fight for Glory PvP win streak (global, not room-scoped — Online Play is always one shared
// lobby across every room, same reasoning as bb-join's own GLOBAL-LOBBY fallback) ----
// Unlike every other leaderboard in this app (client-reported best score, room-scoped), a streak
// needs a LIVE mutable counter that resets to 0 on a loss, not just a monotonic best — the generic
// `leaderboard` table's bumpLeaderboard only ever keeps a higher value, which can't express "you
// lost, so the counter that was climbing is back to zero now." Server-authoritative by
// construction (the caller is server.js's own duel/match resolution, which already knows exactly
// who won and lost — this one genuinely can't be spoofed by a client, unlike the arcade-style
// scores above).
function bumpBbWinStreak(name, won) {
  const row = db.prepare('SELECT current_streak, best_streak FROM bb_win_streaks WHERE name = ?').get(name);
  const current = won ? (row ? row.current_streak : 0) + 1 : 0;
  const best = Math.max(current, row ? row.best_streak : 0);
  db.prepare(
    `INSERT INTO bb_win_streaks (name, current_streak, best_streak, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET current_streak = excluded.current_streak, best_streak = excluded.best_streak, updated_at = excluded.updated_at`
  ).run(name, current, best, Date.now());
}

function getBbWinStreakLeaderboard(limit = 10) {
  return db
    .prepare('SELECT name, best_streak AS score FROM bb_win_streaks WHERE best_streak > 0 ORDER BY best_streak DESC LIMIT ?')
    .all(limit);
}

// One name's own best streak — used at bb-join to show it on that player's own lobby nametag
// (best_streak, not current_streak: the nametag is a bragging-rights badge, same number the
// leaderboard itself displays, not the live-fluctuating "how's their current run going" value).
function getBbWinStreak(name) {
  const row = db.prepare('SELECT best_streak FROM bb_win_streaks WHERE name = ?').get(name);
  return row ? row.best_streak : 0;
}

function getLeaderboard(code, game, limit = 10) {
  return db
    .prepare('SELECT name, score, (owner_account_id IS NOT NULL) AS verified FROM leaderboard WHERE room_code = ? AND game = ? ORDER BY score DESC LIMIT ?')
    .all(code, game, limit)
    .map((r) => ({ name: r.name, score: r.score, verified: !!r.verified }));
}

// ---- Firefight weapon-unlock progress (see fg_stats above) ----

function getFgKills(code, name) {
  const row = db.prepare('SELECT total_kills FROM fg_stats WHERE room_code = ? AND name = ?').get(code, name);
  return row ? row.total_kills : 0;
}

function bumpFgKills(code, name) {
  db.prepare(
    `INSERT INTO fg_stats (room_code, name, total_kills, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT(room_code, name) DO UPDATE SET
       total_kills = fg_stats.total_kills + 1,
       updated_at = excluded.updated_at`
  ).run(code, name, Date.now());
  return getFgKills(code, name);
}

// ---- Build Craft blueprints ----

function saveBlueprint(bp) {
  db.prepare(
    `INSERT INTO bc_blueprints (id, room_code, name, author, size_x, size_y, size_z, blocks_json, created_at)
     VALUES (@id, @roomCode, @name, @author, @sizeX, @sizeY, @sizeZ, @blocksJson, @createdAt)`
  ).run(bp);
}

function getBlueprints(code) {
  return db
    .prepare('SELECT id, name, author, size_x as sizeX, size_y as sizeY, size_z as sizeZ, created_at as createdAt FROM bc_blueprints WHERE room_code = ? ORDER BY created_at DESC')
    .all(code);
}

function getBlueprint(id) {
  const row = db.prepare('SELECT * FROM bc_blueprints WHERE id = ?').get(id);
  if (!row) return null;
  return { ...row, blocks: JSON.parse(row.blocks_json) };
}

// ---- Polls (a poll "lives" as a normal chat message with mediaType 'poll'; this just tracks votes) ----

function setPollVote(messageId, name, optionIndex) {
  db.prepare(
    `INSERT INTO poll_votes (message_id, name, option_index) VALUES (?, ?, ?)
     ON CONFLICT(message_id, name) DO UPDATE SET option_index = excluded.option_index`
  ).run(messageId, name, optionIndex);
}

function togglePollMultiVote(messageId, name, optionIndex) {
  const had = db.prepare('SELECT 1 FROM poll_multi_votes WHERE message_id = ? AND name = ? AND option_index = ?').get(messageId, name, optionIndex);
  if (had) db.prepare('DELETE FROM poll_multi_votes WHERE message_id = ? AND name = ? AND option_index = ?').run(messageId, name, optionIndex);
  else db.prepare('INSERT INTO poll_multi_votes (message_id, name, option_index) VALUES (?, ?, ?)').run(messageId, name, optionIndex);
}

function getPollMultiVotes(messageId) {
  return db.prepare('SELECT name, option_index as optionIndex FROM poll_multi_votes WHERE message_id = ?').all(messageId);
}

// Poll messages keep their definition as JSON in `text`; closing a poll rewrites it without
// marking the message "edited" or saving an edit-history version.
// Hidden answers for message games (e.g. which of "two truths and a lie" is the lie) — kept out
// of messages.meta so they can never be sent to anyone before the reveal.
function setMessageSecret(messageId, secret) {
  db.prepare('INSERT OR REPLACE INTO message_secrets (message_id, secret) VALUES (?, ?)').run(messageId, String(secret));
}
function getMessageSecret(messageId) {
  const r = db.prepare('SELECT secret FROM message_secrets WHERE message_id = ?').get(messageId);
  return r ? r.secret : null;
}

function setMessageMeta(messageId, meta) {
  db.prepare('UPDATE messages SET meta = ? WHERE id = ?').run(meta ? JSON.stringify(meta) : null, messageId);
}

function setPollText(messageId, text) {
  db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(text, messageId);
}

function getPollVotes(messageId) {
  return db.prepare('SELECT name, option_index as optionIndex FROM poll_votes WHERE message_id = ?').all(messageId);
}

// ---- Media gallery (all images/videos ever shared in a room) ----

function getRoomMedia(code, limit = 200) {
  return db
    .prepare(
      `SELECT id, name, media_url as mediaUrl, media_type as mediaType, at FROM messages
       WHERE room_code = ? AND media_url IS NOT NULL AND deleted = 0 AND media_type IN ('image','video')
       ORDER BY at DESC LIMIT ?`
    )
    .all(code, limit);
}

// Links people shared in a room, newest first (one row per link).
function getRoomLinks(code, limit = 100) {
  const rows = db.prepare(
    `SELECT id, name, text, at FROM messages
     WHERE room_code = ? AND deleted = 0 AND (media_type IS NULL OR media_type <> 'poll') AND (text LIKE '%http://%' OR text LIKE '%https://%')
     ORDER BY at DESC LIMIT 400`
  ).all(code);
  const out = [];
  for (const r of rows) {
    const found = String(r.text).match(/https?:\/\/[^\s<>"')\]]+/gi) || [];
    for (let url of found) {
      url = url.replace(/[.,!?;:]+$/, '');
      if (out.length >= limit) return out;
      out.push({ id: r.id, name: r.name, at: r.at, url });
    }
  }
  return out;
}

// ---- Threads (direct replies to a message — one level, not deeply nested) ----

function getThreadReplies(code, messageId, limit = 200) {
  // Same DESC + reverse fix as getDmThread/getGroupDmMessages elsewhere in this file — an
  // ASC-ordered LIMIT kept only the oldest `limit` replies, so a thread past that count would be
  // stuck reshowing its oldest replies on every open and never surfacing anything more recent
  // (get-thread's result fully replaces the client's rendered thread each time, see renderThread).
  return db
    .prepare('SELECT * FROM messages WHERE room_code = ? AND reply_to_id = ? ORDER BY at DESC LIMIT ?')
    .all(code, messageId, limit)
    .reverse()
    .map(rowToHistoryEntry);
}

// ---- Push subscriptions (real OS/browser push, delivered even with the tab/app closed —
// keyed by endpoint since that's what's unique per browser+device, re-saved on every room
// join so it always reflects whichever room/name the subscriber most recently had open) ----

function savePushSubscription(roomCode, name, subscription, accountId) {
  db.prepare(
    `INSERT INTO push_subscriptions (endpoint, room_code, name, subscription_json, account_id, at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET room_code = excluded.room_code, name = excluded.name,
       subscription_json = excluded.subscription_json, account_id = excluded.account_id, at = excluded.at`
  ).run(subscription.endpoint, roomCode, name, JSON.stringify(subscription), accountId || null, Date.now());
}

function removePushSubscription(endpoint) {
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
}

function getPushSubscriptionsForRoom(roomCode) {
  return db
    .prepare('SELECT endpoint, name, account_id, subscription_json FROM push_subscriptions WHERE room_code = ?')
    .all(roomCode)
    .map((r) => ({ endpoint: r.endpoint, name: r.name, accountId: r.account_id || null, subscription: JSON.parse(r.subscription_json) }));
}

// Every device an account has ever subscribed push from, across all rooms — used for direct
// @mention-by-email pushes, which must reach someone regardless of which room (if any) they
// currently have open, unlike getPushSubscriptionsForRoom above which is room-scoped.
function getPushSubscriptionsForAccount(accountId) {
  return db
    .prepare('SELECT endpoint, subscription_json FROM push_subscriptions WHERE account_id = ?')
    .all(accountId)
    .map((r) => ({ endpoint: r.endpoint, accountId, subscription: JSON.parse(r.subscription_json) }));
}

// ---- Accounts (optional — the app still works entirely name-only without one; an account just
// lets recent-rooms sync across devices, see account_recent_rooms below) ----

function createAccount(id, username, email, passwordHash, salt) {
  db.prepare('INSERT INTO accounts (id, username, email, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    username,
    email,
    passwordHash,
    salt,
    Date.now()
  );
}

function getAccountByUsername(username) {
  return db.prepare('SELECT * FROM accounts WHERE username = ? COLLATE NOCASE').get(username) || null;
}

// Returns the oldest account for this email — used both for Google-sign-in account linking and
// (since a follow-up account-recovery/email-flow audit) for mention-notification paging, since
// email ownership is never verified at signup and MAX_ACCOUNTS_PER_EMAIL (server.js) lets up to 10
// accounts share one email string — "oldest wins" is the same ambiguity-resolution this app
// already used for Google linking, reused rather than paging every account sharing the email.
function getAccountByEmail(email) {
  return db.prepare('SELECT * FROM accounts WHERE email = ? COLLATE NOCASE ORDER BY created_at ASC').get(email) || null;
}

function countAccountsByEmail(email) {
  return db.prepare('SELECT COUNT(*) as c FROM accounts WHERE email = ? COLLATE NOCASE').get(email).c;
}

function getAccountById(id) {
  return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) || null;
}

// Caller checks getAccountByUsername for a collision first (see /account/username in server.js),
// but the UNIQUE COLLATE NOCASE constraint is the real backstop against a same-instant race.
function updateAccountUsername(accountId, newUsername) {
  db.prepare('UPDATE accounts SET username = ? WHERE id = ?').run(newUsername, accountId);
}

function updateAccountPassword(accountId, passwordHash, salt) {
  db.prepare('UPDATE accounts SET password_hash = ?, salt = ? WHERE id = ?').run(passwordHash, salt, accountId);
}

// ---- Google sign-in (optional, alongside username/password) — an account created this way has
// no password_hash/salt (both stay NULL; verifyPassword is never called for it) until/unless the
// user later sets one, which no UI for yet exists.
function createAccountWithGoogle(id, username, email, googleId) {
  db.prepare('INSERT INTO accounts (id, username, email, google_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    id,
    username,
    email,
    googleId,
    Date.now()
  );
}

function getAccountByGoogleId(googleId) {
  return db.prepare('SELECT * FROM accounts WHERE google_id = ?').get(googleId) || null;
}

function linkGoogleId(accountId, googleId) {
  db.prepare('UPDATE accounts SET google_id = ? WHERE id = ?').run(googleId, accountId);
}

// ---- Sessions (bearer token handed to the client on signup/login, sent back as
// `Authorization: Bearer <token>` on subsequent requests) ----

function createSession(token, accountId) {
  const now = Date.now();
  db.prepare('INSERT INTO sessions (token, account_id, created_at, last_seen_at) VALUES (?, ?, ?, ?)').run(
    token,
    accountId,
    now,
    now
  );
}

function getSessionAccount(token) {
  const row = db
    .prepare(
      `SELECT a.* FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token = ?`
    )
    .get(token);
  if (row && isAccountBanned(row.id)) return null;
  if (row) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token = ?').run(Date.now(), token);
  return row || null;
}

function deleteSession(token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

// Found by a credential-change-security audit: sessions never expired and the only revocation
// path (deleteSession) could only ever kill the single token the caller already holds — meaning a
// leaked token was a permanent, unrecoverable compromise, since a user had no way to invalidate
// any OTHER session for their own account. Used by the new /account/password route (kills every
// other session on a real password change) and /auth/logout's new "everywhere" mode.
function deleteSessionsForAccount(accountId) {
  db.prepare('DELETE FROM sessions WHERE account_id = ?').run(accountId);
}

// ---- Account recent rooms (server-side mirror of the client's localStorage recent-rooms list,
// only populated for signed-in accounts, so switching devices doesn't lose the room list) ----

function upsertAccountRecentRoom(accountId, code, name) {
  db.prepare(
    `INSERT INTO account_recent_rooms (account_id, room_code, room_name, at) VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, room_code) DO UPDATE SET room_name = excluded.room_name, at = excluded.at`
  ).run(accountId, code, name || null, Date.now());
}

function getAccountRecentRooms(accountId, limit = 10) {
  return db
    .prepare(
      `SELECT room_code as code, room_name as name, at FROM account_recent_rooms
       WHERE account_id = ? ORDER BY at DESC LIMIT ?`
    )
    .all(accountId, limit);
}

// ---- Friends (account-only — needs a stable identity across devices, which anonymous
// per-room display names don't have) ----

// Order-independent lookup: a friendship/block row is stored once, keyed by who initiated it,
// but callers usually just want "is there anything between these two accounts".
function getFriendshipBetween(userA, userB) {
  return (
    db
      .prepare(
        `SELECT * FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)`
      )
      .get(userA, userB, userB, userA) || null
  );
}

function isBlockedBetween(userA, userB) {
  return !!db
    .prepare(
      `SELECT 1 FROM friendships WHERE status = 'blocked' AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))`
    )
    .get(userA, userB, userB, userA);
}

// Every account id blocked-with `accountId` in either direction (they blocked me, or I blocked
// them) — for filtering a whole list of messages against isBlockedBetween in one query instead of
// one per message. get-group-dm-messages used to call isBlockedBetween per message (up to 200,
// the default history limit) every time a thread was opened; this replaces that N+1 with a single
// query plus an in-memory Set.has() per message.
function getBlockedAccountIds(accountId) {
  const rows = db
    .prepare(
      `SELECT CASE WHEN requester_id = ? THEN addressee_id ELSE requester_id END as otherId
       FROM friendships WHERE status = 'blocked' AND (requester_id = ? OR addressee_id = ?)`
    )
    .all(accountId, accountId, accountId);
  return new Set(rows.map((r) => r.otherId));
}

function upsertFriendRequest(requesterId, addresseeId) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)
     ON CONFLICT(requester_id, addressee_id) DO UPDATE SET status = 'pending', updated_at = excluded.updated_at`
  ).run(requesterId, addresseeId, now, now);
}

// Only flips a genuinely pending (requester -> addressee) row — a stale/mismatched call is a
// silent no-op rather than an error, callers check getFriendshipBetween first anyway.
function acceptFriendRequest(requesterId, addresseeId) {
  db.prepare(
    `UPDATE friendships SET status = 'accepted', updated_at = ? WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'`
  ).run(Date.now(), requesterId, addresseeId);
}

// Unfriend / decline / cancel are all "delete whatever row exists between these two" — but never
// a blocked row, since block/unblock go through their own dedicated functions below.
function removeFriendship(userA, userB) {
  db.prepare(
    `DELETE FROM friendships WHERE status != 'blocked' AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))`
  ).run(userA, userB, userB, userA);
}

// Blocking replaces any prior relationship (pending request, accepted friendship, even a block
// in the other direction) with a fresh one-directional block row from blocker -> blocked.
function setBlocked(blockerId, blockedId) {
  const now = Date.now();
  db.prepare(
    `DELETE FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)`
  ).run(blockerId, blockedId, blockedId, blockerId);
  db.prepare(
    `INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at) VALUES (?, ?, 'blocked', ?, ?)`
  ).run(blockerId, blockedId, now, now);
}

function unblock(blockerId, blockedId) {
  db.prepare(`DELETE FROM friendships WHERE requester_id = ? AND addressee_id = ? AND status = 'blocked'`).run(
    blockerId,
    blockedId
  );
}

// ---- Saved 1-on-1 friend DMs ----
function dmPairKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function insertDirectMessage({ id, fromAccountId, toAccountId, text, at }) {
  db.prepare(
    'INSERT INTO direct_messages (id, pair_key, from_account_id, to_account_id, text, at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, dmPairKey(fromAccountId, toAccountId), fromAccountId, toAccountId, text, at);
}

// Oldest-first, newest `limit` messages, with the sender's current username.
function getDirectMessages(accountA, accountB, limit = 100) {
  return db
    .prepare(
      `SELECT d.id, d.text, d.at, a.username AS fromUsername FROM direct_messages d
       LEFT JOIN accounts a ON a.id = d.from_account_id
       WHERE d.pair_key = ? ORDER BY d.at DESC LIMIT ?`
    )
    .all(dmPairKey(accountA, accountB), limit)
    .reverse();
}

const SAVED_MESSAGES_MAX = 200;

function getAccountSavedMessages(accountId) {
  return db
    .prepare('SELECT data FROM account_saved_messages WHERE account_id = ? ORDER BY saved_at DESC LIMIT ?')
    .all(accountId, SAVED_MESSAGES_MAX)
    .map((r) => { try { return JSON.parse(r.data); } catch { return null; } })
    .filter(Boolean);
}

function saveAccountMessage(accountId, messageId, data, savedAt) {
  db.prepare(
    `INSERT INTO account_saved_messages (account_id, message_id, data, saved_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, message_id) DO UPDATE SET data = excluded.data`
  ).run(accountId, messageId, data, savedAt);
  // Keep only the newest SAVED_MESSAGES_MAX per account.
  db.prepare(
    `DELETE FROM account_saved_messages WHERE account_id = ? AND message_id NOT IN (
       SELECT message_id FROM account_saved_messages WHERE account_id = ? ORDER BY saved_at DESC LIMIT ?)`
  ).run(accountId, accountId, SAVED_MESSAGES_MAX);
}

function unsaveAccountMessage(accountId, messageId) {
  db.prepare('DELETE FROM account_saved_messages WHERE account_id = ? AND message_id = ?').run(accountId, messageId);
}

// When `accountId` last read their chat with `otherAccountId` (0 if never).
function getDirectMessageReadAt(accountId, otherAccountId) {
  const row = db.prepare('SELECT read_at FROM direct_message_reads WHERE account_id = ? AND other_account_id = ?').get(accountId, otherAccountId);
  return row ? row.read_at : 0;
}

function markGroupDmRead(groupId, accountId) {
  const at = Date.now();
  db.prepare(
    `INSERT INTO group_dm_reads (group_id, account_id, read_at) VALUES (?, ?, ?)
     ON CONFLICT(group_id, account_id) DO UPDATE SET read_at = excluded.read_at`
  ).run(groupId, accountId, at);
  return at;
}

function getGroupDmReads(groupId) {
  return db
    .prepare('SELECT a.username, r.read_at AS at FROM group_dm_reads r JOIN accounts a ON a.id = r.account_id WHERE r.group_id = ?')
    .all(groupId);
}

function markDirectMessagesRead(accountId, otherAccountId) {
  db.prepare(
    `INSERT INTO direct_message_reads (account_id, other_account_id, read_at) VALUES (?, ?, ?)
     ON CONFLICT(account_id, other_account_id) DO UPDATE SET read_at = excluded.read_at`
  ).run(accountId, otherAccountId, Date.now());
}

// { otherAccountId: unreadCount } for every conversation with messages this account hasn't read.
function getDirectMessageUnreadCounts(accountId) {
  const rows = db
    .prepare(
      `SELECT d.from_account_id AS other, COUNT(*) AS n FROM direct_messages d
       LEFT JOIN direct_message_reads r ON r.account_id = ? AND r.other_account_id = d.from_account_id
       WHERE d.to_account_id = ? AND d.at > COALESCE(r.read_at, 0)
       GROUP BY d.from_account_id`
    )
    .all(accountId, accountId);
  const out = {};
  for (const r of rows) out[r.other] = r.n;
  return out;
}

function getFriends(accountId) {
  return db
    .prepare(
      `SELECT a.id as accountId, a.username, f.updated_at as since
       FROM friendships f
       JOIN accounts a ON a.id = (CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END)
       WHERE f.status = 'accepted' AND (f.requester_id = ? OR f.addressee_id = ?)
       ORDER BY f.updated_at DESC`
    )
    .all(accountId, accountId, accountId);
}

function getIncomingFriendRequests(accountId) {
  return db
    .prepare(
      `SELECT a.username, f.created_at
       FROM friendships f JOIN accounts a ON a.id = f.requester_id
       WHERE f.addressee_id = ? AND f.status = 'pending'
       ORDER BY f.created_at DESC`
    )
    .all(accountId);
}

function getOutgoingFriendRequests(accountId) {
  return db
    .prepare(
      `SELECT a.username, f.created_at
       FROM friendships f JOIN accounts a ON a.id = f.addressee_id
       WHERE f.requester_id = ? AND f.status = 'pending'
       ORDER BY f.created_at DESC`
    )
    .all(accountId);
}

function getBlockedUsers(accountId) {
  return db
    .prepare(
      `SELECT a.username, f.updated_at
       FROM friendships f JOIN accounts a ON a.id = f.addressee_id
       WHERE f.requester_id = ? AND f.status = 'blocked'
       ORDER BY f.updated_at DESC`
    )
    .all(accountId);
}

// ---- Group DMs ----

function createGroupDm(id, name, createdBy, memberAccountIds) {
  const now = Date.now();
  const insertGroup = db.prepare(`INSERT INTO group_dms (id, name, created_by, created_at) VALUES (?, ?, ?, ?)`);
  const insertMember = db.prepare(
    `INSERT INTO group_dm_members (group_id, account_id, joined_at) VALUES (?, ?, ?)`
  );
  const tx = db.transaction(() => {
    insertGroup.run(id, name || null, createdBy, now);
    for (const accountId of memberAccountIds) insertMember.run(id, accountId, now);
  });
  tx();
}

function getGroupDm(id) {
  return db.prepare('SELECT * FROM group_dms WHERE id = ?').get(id) || null;
}

function getGroupDmMemberIds(groupId) {
  return db.prepare('SELECT account_id FROM group_dm_members WHERE group_id = ?').all(groupId).map((r) => r.account_id);
}

function isGroupDmMember(groupId, accountId) {
  return !!db.prepare('SELECT 1 FROM group_dm_members WHERE group_id = ? AND account_id = ?').get(groupId, accountId);
}

// Every group DM this account belongs to, with its member usernames and last message preview —
// the thread-list view, so one query per field instead of N+1 per thread.
function getGroupDmsForAccount(accountId) {
  const groups = db
    .prepare(
      `SELECT g.* FROM group_dms g
       JOIN group_dm_members m ON m.group_id = g.id
       WHERE m.account_id = ?
       ORDER BY g.created_at DESC`
    )
    .all(accountId);
  const membersStmt = db.prepare(
    `SELECT a.id, a.username FROM group_dm_members m JOIN accounts a ON a.id = m.account_id WHERE m.group_id = ?`
  );
  // Found by a friends/DM authorization audit: block enforcement was added to live delivery
  // (sendGroupDm) and full history (getGroupDmMessages, via getBlockedAccountIds) but this
  // thread-list preview was a separate, unfiltered query — so a group-mate this account has
  // blocked (or who blocked them) could still have their newest message shown here as the
  // preview text, even though it never appears in the actual message list once opened. LIMIT 20
  // (not 1) so there's a real fallback to skip to if the single newest message happens to be from
  // a blocked account; a very inactive group could in principle have >20 consecutive blocked-sender
  // messages and briefly show "No messages yet" instead of an older real one, an acceptable
  // trade-off for a preview line.
  const blockedIds = getBlockedAccountIds(accountId);
  const lastMessagesStmt = db.prepare(
    `SELECT from_account_id, from_name, text, at FROM group_dm_messages WHERE group_id = ? ORDER BY at DESC LIMIT 20`
  );
  return groups.map((g) => ({
    id: g.id,
    name: g.name,
    createdBy: g.created_by,
    createdAt: g.created_at,
    members: membersStmt.all(g.id),
    lastMessage: lastMessagesStmt.all(g.id).find((m) => !blockedIds.has(m.from_account_id)) || null,
  }));
}

function insertGroupDmMessage(entry) {
  db.prepare(
    `INSERT INTO group_dm_messages (id, group_id, from_account_id, from_name, text, at) VALUES (@id, @groupId, @fromAccountId, @fromName, @text, @at)`
  ).run(entry);
}

function getGroupDmMessages(groupId, limit = 200) {
  // Same DESC + reverse fix as getDmThread above — an ASC-ordered LIMIT kept only the oldest
  // `limit` messages, so any group DM past that count was stuck reshowing its ancient start on
  // every reopen and never surfacing anything sent more recently.
  return db
    .prepare(`SELECT * FROM group_dm_messages WHERE group_id = ? ORDER BY at DESC LIMIT ?`)
    .all(groupId, limit)
    .reverse()
    .map((r) => ({ id: r.id, groupId: r.group_id, fromAccountId: r.from_account_id, fromName: r.from_name, text: r.text, at: r.at }));
}

function removeGroupDmMember(groupId, accountId) {
  db.prepare('DELETE FROM group_dm_members WHERE group_id = ? AND account_id = ?').run(groupId, accountId);
}

// ---- Scorpture (video sharing) ----

function insertScorptureVideo(v) {
  db.prepare(
    `INSERT INTO scorpture_videos (id, uploader_id, uploader_username, title, description, video_url, thumbnail_url, category, views, created_at)
     VALUES (@id, @uploaderId, @uploaderUsername, @title, @description, @videoUrl, @thumbnailUrl, @category, 0, @createdAt)`
  ).run(v);
}

function getScorptureVideo(id) {
  return db.prepare('SELECT * FROM scorpture_videos WHERE id = ?').get(id) || null;
}

function listScorptureVideos({ search, uploaderId, category, limit = 60 } = {}) {
  const clauses = [];
  const params = [];
  if (uploaderId) {
    clauses.push('uploader_id = ?');
    params.push(uploaderId);
  }
  if (category) {
    clauses.push('category = ?');
    params.push(category);
  }
  if (search) {
    clauses.push('(title LIKE ? OR description LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit);
  return db.prepare(`SELECT * FROM scorpture_videos ${where} ORDER BY created_at DESC LIMIT ?`).all(...params);
}

// Every video from every channel this account subscribes to, newest first — the whole point of
// subscribing actually mattering day-to-day (see #/subscriptions in videos.js), not just a count
// on someone's channel page.
function getScorptureSubscriptionFeed(subscriberId, limit = 60) {
  return db
    .prepare(
      `SELECT v.* FROM scorpture_videos v
       JOIN scorpture_subscriptions s ON s.channel_id = v.uploader_id
       WHERE s.subscriber_id = ?
       ORDER BY v.created_at DESC LIMIT ?`
    )
    .all(subscriberId, limit);
}

// accountIds of everyone subscribed to this channel — used to fan out "new video"/"went live"
// push notifications, see server.js.
function getScorptureSubscriberIds(channelId) {
  return db
    .prepare('SELECT subscriber_id FROM scorpture_subscriptions WHERE channel_id = ?')
    .all(channelId)
    .map((r) => r.subscriber_id);
}

function bumpScorptureViews(id) {
  db.prepare('UPDATE scorpture_videos SET views = views + 1 WHERE id = ?').run(id);
}

// Metadata only (title/description/category) — the video file itself is immutable once
// published, same as YouTube's own edit flow. Ownership is checked by the caller before this
// runs (unlike updateScorptureComment, since the video row is also needed there to fall back to
// its existing thumbnail_url when no new one was uploaded).
function updateScorptureVideo(id, v) {
  db.prepare(
    `UPDATE scorpture_videos SET title = @title, description = @description, category = @category, thumbnail_url = @thumbnailUrl
     WHERE id = @id`
  ).run({ id, ...v });
}

function deleteScorptureVideo(id) {
  db.prepare('DELETE FROM scorpture_comments WHERE video_id = ?').run(id);
  db.prepare('DELETE FROM scorpture_chat_replay WHERE video_id = ?').run(id);
  db.prepare('DELETE FROM scorpture_likes WHERE video_id = ?').run(id);
  db.prepare('DELETE FROM scorpture_videos WHERE id = ?').run(id);
}

function insertScorptureComment(c) {
  db.prepare(
    `INSERT INTO scorpture_comments (id, video_id, account_id, username, text, created_at)
     VALUES (@id, @videoId, @accountId, @username, @text, @createdAt)`
  ).run(c);
}

// Generous cap, not real pagination (no "load more" UI exists for comments) — purely a safety net
// against the same unbounded-growth-on-a-hot-path shape already fixed once for reactions/whiteboard
// strokes, at a size well beyond anything this app's realistic comment volume would ever reach.
const SCORPTURE_COMMENTS_CAP = 2000;
function getScorptureComments(videoId) {
  const rows = db
    .prepare('SELECT * FROM scorpture_comments WHERE video_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(videoId, SCORPTURE_COMMENTS_CAP);
  // account_id is only needed internally (updateScorptureComment/deleteScorptureComment's ownership
  // check) — this is the only read path, and it's unauthenticated, so the raw row must not go out
  // as-is: it'd hand every viewer a commenter's permanent internal account id, a stable identifier
  // that (unlike the username) survives a name change, letting activity be correlated across one.
  return rows.reverse().map((r) => ({ id: r.id, username: r.username, text: r.text, created_at: r.created_at, edited: !!r.edited }));
}

// The account_id match in the WHERE clause *is* the ownership check — a mismatched id just
// updates zero rows rather than needing a separate lookup-then-compare. Returns whether it
// actually changed anything, so the route can tell "not yours"/"doesn't exist" from a real edit.
function updateScorptureComment(id, accountId, text) {
  const result = db
    .prepare('UPDATE scorpture_comments SET text = ?, edited = 1 WHERE id = ? AND account_id = ?')
    .run(text, id, accountId);
  return result.changes > 0;
}

// Returns the new liked state (true = just liked, false = just unliked) — one call toggles
// either direction, same pattern as reactions.toggleReaction elsewhere in this file.
function toggleScorptureLike(videoId, accountId) {
  const existing = db.prepare('SELECT 1 FROM scorpture_likes WHERE video_id = ? AND account_id = ?').get(videoId, accountId);
  if (existing) {
    db.prepare('DELETE FROM scorpture_likes WHERE video_id = ? AND account_id = ?').run(videoId, accountId);
    return false;
  }
  db.prepare('INSERT INTO scorpture_likes (video_id, account_id, created_at) VALUES (?, ?, ?)').run(videoId, accountId, Date.now());
  return true;
}

function getScorptureLikeCount(videoId) {
  return db.prepare('SELECT COUNT(*) as c FROM scorpture_likes WHERE video_id = ?').get(videoId).c;
}

function hasScorptureLiked(videoId, accountId) {
  if (!accountId) return false;
  return !!db.prepare('SELECT 1 FROM scorpture_likes WHERE video_id = ? AND account_id = ?').get(videoId, accountId);
}

function toggleScorptureSubscription(subscriberId, channelId) {
  const existing = db
    .prepare('SELECT 1 FROM scorpture_subscriptions WHERE subscriber_id = ? AND channel_id = ?')
    .get(subscriberId, channelId);
  if (existing) {
    db.prepare('DELETE FROM scorpture_subscriptions WHERE subscriber_id = ? AND channel_id = ?').run(subscriberId, channelId);
    return false;
  }
  db.prepare('INSERT INTO scorpture_subscriptions (subscriber_id, channel_id, created_at) VALUES (?, ?, ?)').run(
    subscriberId,
    channelId,
    Date.now()
  );
  return true;
}

// The bonus is a purely cosmetic admin-set offset (see setScorptureBonusSubscribers) — added on
// top of the real subscription count wherever it's displayed, not backed by real subscriber rows.
function getScorptureSubscriberCount(channelId) {
  const real = db.prepare('SELECT COUNT(*) as c FROM scorpture_subscriptions WHERE channel_id = ?').get(channelId).c;
  const account = db.prepare('SELECT scorpture_bonus_subscribers FROM accounts WHERE id = ?').get(channelId);
  return real + (account ? account.scorpture_bonus_subscribers || 0 : 0);
}

function setScorptureBonusSubscribers(accountId, count) {
  db.prepare('UPDATE accounts SET scorpture_bonus_subscribers = ? WHERE id = ?').run(count, accountId);
}

function getScorptureBonusSubscribers(accountId) {
  const account = db.prepare('SELECT scorpture_bonus_subscribers FROM accounts WHERE id = ?').get(accountId);
  return account ? account.scorpture_bonus_subscribers || 0 : 0;
}

// Stream overlays (text/image graphics the broadcaster composites onto their own video before
// sending) — a small per-account list, stored as one JSON blob rather than its own table since
// it's just a handful of items at most, edited as a whole list from the overlays settings page.
function getScorptureOverlays(accountId) {
  const account = db.prepare('SELECT scorpture_overlay_json FROM accounts WHERE id = ?').get(accountId);
  if (!account || !account.scorpture_overlay_json) return [];
  try {
    const parsed = JSON.parse(account.scorpture_overlay_json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function setScorptureOverlays(accountId, overlays) {
  db.prepare('UPDATE accounts SET scorpture_overlay_json = ? WHERE id = ?').run(JSON.stringify(overlays), accountId);
}

function isScorptureSubscribed(subscriberId, channelId) {
  if (!subscriberId) return false;
  return !!db
    .prepare('SELECT 1 FROM scorpture_subscriptions WHERE subscriber_id = ? AND channel_id = ?')
    .get(subscriberId, channelId);
}

function setScorptureBanner(accountId, bannerUrl) {
  db.prepare('UPDATE accounts SET scorpture_banner_url = ? WHERE id = ?').run(bannerUrl, accountId);
}

function setScorptureAvatar(accountId, avatarUrl) {
  db.prepare('UPDATE accounts SET scorpture_avatar_url = ? WHERE id = ?').run(avatarUrl, accountId);
}

function setScorptureDescription(accountId, description) {
  db.prepare('UPDATE accounts SET scorpture_description = ? WHERE id = ?').run(description, accountId);
}

// ---- Self-healing: error reports (uncaught server/client errors) and the AI-drafted patch
// proposals generated from them, see patcher.js. Everything here is admin-reviewed — nothing
// in this section ever applies a change to the running app by itself. ----

function insertErrorReport(entry) {
  db.prepare(
    `INSERT INTO error_reports (id, source, message, stack, context_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'new', ?)`
  ).run(entry.id, entry.source, entry.message, entry.stack || null, JSON.stringify(entry.context || {}), Date.now());
}

function getErrorReport(id) {
  return db.prepare('SELECT * FROM error_reports WHERE id = ?').get(id) || null;
}

function setErrorReportStatus(id, status) {
  db.prepare('UPDATE error_reports SET status = ? WHERE id = ?').run(status, id);
}

// Found by the admin-panel functional-correctness audit: this used to cap by RECENCY across every
// status, then admin.html filtered client-side down to status === 'new' — once a table accumulated
// more than 50 rows total (any status), an older still-unresolved report could fall entirely
// outside the top-50-by-recency window and simply never appear in the admin panel again, no matter
// how long it stayed unresolved. Filters by status server-side instead, mirroring
// getPendingPatchProposals's own established "unbounded, status-filtered" pattern just below — an
// unresolved item should never be able to silently age out of view.
function getRecentErrorReports() {
  return db.prepare("SELECT * FROM error_reports WHERE status = 'new' ORDER BY created_at DESC").all();
}

// ---- Abuse reports (message or user) ----

function insertReport(entry) {
  db.prepare(
    `INSERT INTO reports (id, room_code, reporter_name, reporter_account_id, target_name, message_id, message_text, reason, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)`
  ).run(
    entry.id,
    entry.roomCode,
    entry.reporterName,
    entry.reporterAccountId || null,
    entry.targetName,
    entry.messageId || null,
    entry.messageText || null,
    entry.reason || null,
    Date.now()
  );
}

// Same fix as getRecentErrorReports above, same reasoning — see its comment.
function getRecentReports() {
  return db.prepare("SELECT * FROM reports WHERE status = 'new' ORDER BY created_at DESC").all();
}

function setReportStatus(id, status) {
  db.prepare('UPDATE reports SET status = ? WHERE id = ?').run(status, id);
}

// ---- Persistent (account-based) room mutes — see room_mutes table comment above ----

function addPersistentMute(roomCode, targetAccountId, targetName, mutedBy) {
  db.prepare(
    `INSERT INTO room_mutes (room_code, target_account_id, target_name, muted_by, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(room_code, target_account_id) DO UPDATE SET target_name = excluded.target_name, muted_by = excluded.muted_by, created_at = excluded.created_at`
  ).run(roomCode, targetAccountId, targetName, mutedBy, Date.now());
}

function removePersistentMute(roomCode, targetAccountId) {
  db.prepare('DELETE FROM room_mutes WHERE room_code = ? AND target_account_id = ?').run(roomCode, targetAccountId);
}

function isPersistentlyMuted(roomCode, targetAccountId) {
  if (!targetAccountId) return false;
  return !!db.prepare('SELECT 1 FROM room_mutes WHERE room_code = ? AND target_account_id = ?').get(roomCode, targetAccountId);
}

// Fallback for unmuting someone who isn't currently connected (so their live ws.accountId isn't
// available) — looks the mute row up by the display name it was recorded under instead.
function getPersistentMuteByName(roomCode, targetName) {
  return db.prepare('SELECT * FROM room_mutes WHERE room_code = ? AND target_name = ?').get(roomCode, targetName) || null;
}

// Keeps a muted account's row findable by the by-name fallback above after they rename — without
// this, renaming while muted (even once, at any point before an offline unmute is attempted)
// permanently orphans the row: getPersistentMuteByName looks up by whatever name the host
// currently sees, which no longer matches what's stored, so removePersistentMute never fires.
function renamePersistentMuteName(roomCode, targetAccountId, newName) {
  if (!targetAccountId) return;
  db.prepare('UPDATE room_mutes SET target_name = ? WHERE room_code = ? AND target_account_id = ?').run(newName, roomCode, targetAccountId);
}

// ---- Room bans (see room_bans table comment for the account-vs-name enforcement split) ----

function banFromRoom(id, roomCode, targetAccountId, targetName, bannedBy) {
  // One row per (room, account) for signed-in targets — re-banning just refreshes it rather
  // than piling up duplicate rows every time a host re-bans the same account.
  if (targetAccountId) {
    const existing = db.prepare('SELECT id FROM room_bans WHERE room_code = ? AND target_account_id = ?').get(roomCode, targetAccountId);
    if (existing) {
      db.prepare('UPDATE room_bans SET target_name = ?, banned_by = ?, created_at = ? WHERE id = ?').run(targetName, bannedBy, Date.now(), existing.id);
      return;
    }
  }
  db.prepare('INSERT INTO room_bans (id, room_code, target_account_id, target_name, banned_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id, roomCode, targetAccountId || null, targetName, bannedBy, Date.now()
  );
}

// roomCode scopes the delete to the caller's own room — without it, a host of Room A who also
// somehow knew a ban id belonging to Room B (ban ids are random UUIDs never broadcast to anyone
// but a room's own host via get-bans/bans-result, so this was low-exploitability, but every
// sibling id-based handler in server.js — delete-message, pin-message, get-thread, etc. — already
// enforces this same room-ownership check before acting on an id) could unban that row while
// connected to Room A, without ever being validated as Room B's actual host.
function unbanFromRoom(banId, roomCode) {
  db.prepare('DELETE FROM room_bans WHERE id = ? AND room_code = ?').run(banId, roomCode);
}

function getRoomBans(roomCode) {
  return db.prepare('SELECT * FROM room_bans WHERE room_code = ? ORDER BY created_at DESC').all(roomCode);
}

function isBannedFromRoom(roomCode, accountId, name) {
  if (accountId && db.prepare('SELECT 1 FROM room_bans WHERE room_code = ? AND target_account_id = ?').get(roomCode, accountId)) return true;
  if (db.prepare('SELECT 1 FROM room_bans WHERE room_code = ? AND target_account_id IS NULL AND target_name = ?').get(roomCode, name)) return true;
  return false;
}

// ---- Admin push subscriptions (see admin_push_subscriptions table comment) ----

function addAdminPushSubscription(endpoint, subscription) {
  db.prepare(
    `INSERT INTO admin_push_subscriptions (endpoint, subscription_json, created_at) VALUES (?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET subscription_json = excluded.subscription_json`
  ).run(endpoint, JSON.stringify(subscription), Date.now());
}

function removeAdminPushSubscription(endpoint) {
  db.prepare('DELETE FROM admin_push_subscriptions WHERE endpoint = ?').run(endpoint);
}

function getAdminPushSubscriptions() {
  return db.prepare('SELECT endpoint, subscription_json FROM admin_push_subscriptions').all()
    .map((r) => ({ endpoint: r.endpoint, subscription: JSON.parse(r.subscription_json) }));
}

// ---- Scorpture reports (see scorpture_reports table comment) ----

function insertScorptureReport(entry) {
  db.prepare(
    `INSERT INTO scorpture_reports (id, video_id, reporter_account_id, reporter_username, uploader_username, reason, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'new', ?)`
  ).run(entry.id, entry.videoId, entry.reporterAccountId, entry.reporterUsername, entry.uploaderUsername, entry.reason || null, Date.now());
}

// Same fix as getRecentErrorReports above, same reasoning — see its comment.
function getRecentScorptureReports() {
  return db.prepare("SELECT * FROM scorpture_reports WHERE status = 'new' ORDER BY created_at DESC").all();
}

function setScorptureReportStatus(id, status) {
  db.prepare('UPDATE scorpture_reports SET status = ? WHERE id = ?').run(status, id);
}

function insertPatchProposal(entry) {
  db.prepare(
    `INSERT INTO patch_proposals (id, error_report_id, target_file, old_string, new_string, explanation, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
  ).run(entry.id, entry.errorReportId, entry.targetFile, entry.oldString, entry.newString, entry.explanation, Date.now());
}

function getPatchProposal(id) {
  return db.prepare('SELECT * FROM patch_proposals WHERE id = ?').get(id) || null;
}

// Only ever moves a proposal out of 'pending' — unlike approve (patcher.js's applyProposal, which
// checks status itself before doing anything), the /admin/patches/:id/reject route used to call
// this unconditionally with no status check of its own. The admin panel's key is bookmarkable and
// has no polling/refresh, so two tabs open on the same stale pending list is realistic: if tab A
// approves a proposal (real file patched, status -> 'applied') and tab B, still showing the old
// list, then rejects the same id, the row's status would silently become 'rejected' even though
// the file change is real and permanent — a false audit trail for the one record meant to explain
// unattended changes to a production file. Returns whether the row was actually still pending, so
// the reject route can tell a stale click apart from a genuine one.
function setPatchProposalStatus(id, status) {
  const result = db.prepare(`UPDATE patch_proposals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'`).run(status, Date.now(), id);
  return result.changes > 0;
}

function getPendingPatchProposals() {
  return db.prepare(`SELECT * FROM patch_proposals WHERE status = 'pending' ORDER BY created_at DESC`).all();
}

// ---- Room retention cleanup — nothing here ever expired before, so a long-running install's
// DB and public/uploads/ would grow forever. A room counts as inactive by rooms.last_active_at,
// which every message/game action already bumps (see touchRoom-style callers in server.js).
// A room with a missing/zero/corrupted last_active_at (e.g. from an older bug, or a row
// inserted by a raw script that skipped the column) would read as "inactive since 1970" and
// get purged the very next sweep even though it might be in active use — require the
// timestamp to also be *plausible* (after this app could possibly have existed), not just old.
const MIN_PLAUSIBLE_ROOM_TS = 1700000000000; // 2023-11-14 — long before this app existed
// Rooms hosted by an account on an active permanent-rooms plan are skipped entirely.
function getInactiveRoomCodes(cutoffTs, permanentTiers = []) {
  const tierList = permanentTiers.map(() => '?').join(',') || "''";
  return db.prepare(
    `SELECT code FROM rooms WHERE last_active_at < ? AND last_active_at > ?
     AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = rooms.host_account_id
       AND a.premium_tier IN (${tierList}) AND (a.premium_until IS NULL OR a.premium_until > ?))`
  ).all(cutoffTs, MIN_PLAUSIBLE_ROOM_TS, ...permanentTiers, Date.now()).map((r) => r.code);
}

function getAllRoomMessages(code) {
  return db.prepare('SELECT * FROM messages WHERE room_code = ? AND (deleted IS NULL OR deleted = 0) ORDER BY at ASC, rowid ASC')
    .all(code).map(rowToHistoryEntry);
}

function getRoomMediaUrls(code) {
  return db.prepare("SELECT media_url FROM messages WHERE room_code = ? AND media_url IS NOT NULL")
    .all(code).map((r) => r.media_url);
}

// One transaction per room so a crash mid-sweep can't leave a room half-deleted (e.g. messages
// gone but the room row still present, which would resurrect it as an empty room on next visit).
//
// reports/fg_stats/account_recent_rooms/room_mutes/room_bans were missing here (found by a data-
// consistency audit) — reports is the same "stale, unverifiable-but-still-shown" shape as the
// scorpture_reports gap fixed alongside this, but unlike that case a genuinely-flagged fix wasn't
// worth it here: by the time a room is 90 days inactive enough to be swept, any still-open report
// against it has long since blown past any realistic admin response window, so just clearing it
// out (rather than flagging it forever) is the more proportionate choice. fg_stats is unbounded-
// growth-shaped (same class as the reactions/whiteboard-strokes issues fixed earlier this
// session). room_mutes/room_bans are the most important of the five: generateRoomCode() only
// avoids codes currently in `rooms` or with a live `rooms` DB row — neither check survives a
// purge — so a purged room's 5-character code was eligible for reuse by a brand-new, unrelated
// room while its stale bans/mutes lived on, meaning a signed-in account (or matching display
// name) banned/muted in the old room could silently inherit that ban/mute in the new one that
// happens to land on the same recycled code. account_recent_rooms just avoids a user's "recent
// rooms" list silently resurrecting an empty room under a purged code with no explanation.
const deleteRoomCascade = db.transaction((code) => {
  db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE room_code = ?)').run(code);
  db.prepare('DELETE FROM poll_votes WHERE message_id IN (SELECT id FROM messages WHERE room_code = ?)').run(code);
  db.prepare('DELETE FROM message_secrets WHERE message_id IN (SELECT id FROM messages WHERE room_code = ?)').run(code);
  db.prepare('DELETE FROM poll_multi_votes WHERE message_id IN (SELECT id FROM messages WHERE room_code = ?)').run(code);
  db.prepare('DELETE FROM message_edits WHERE message_id IN (SELECT id FROM messages WHERE room_code = ?)').run(code);
  db.prepare('DELETE FROM messages WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM pins WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM read_receipts WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM whiteboard_strokes WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM bc_worlds WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM bc_overrides WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM bc_claims WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM leaderboard WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM room_emojis WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM room_cohosts WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM mod_log WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM room_notes WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM room_pets WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM santa_entries WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM capsules WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM scheduled_messages WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM room_notify_prefs WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM room_invite_uses WHERE token IN (SELECT token FROM room_invites WHERE room_code = ?)').run(code);
  db.prepare('DELETE FROM room_invites WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM room_event_rsvps WHERE event_id IN (SELECT id FROM room_events WHERE room_code = ?)').run(code);
  db.prepare('DELETE FROM room_events WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM bc_blueprints WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM dms WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM push_subscriptions WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM reports WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM fg_stats WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM account_recent_rooms WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM room_mutes WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM room_bans WHERE room_code = ?').run(code);
  db.prepare('DELETE FROM rooms WHERE code = ?').run(code);
});

// ---- Communities — account-owned groups anyone signed in can join and post into (about
// yourself, your game, whatever the community is for). Owner can delete any post or the whole
// community; a member can delete their own posts.
db.exec(`
  CREATE TABLE IF NOT EXISTS communities (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE COLLATE NOCASE,
    description TEXT,
    icon TEXT,
    banner_url TEXT,
    owner_id TEXT,
    created_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS community_members (
    community_id TEXT,
    account_id TEXT,
    joined_at INTEGER,
    PRIMARY KEY (community_id, account_id)
  );
  CREATE INDEX IF NOT EXISTS idx_community_members_account ON community_members(account_id);
  CREATE TABLE IF NOT EXISTS community_posts (
    id TEXT PRIMARY KEY,
    community_id TEXT,
    author_id TEXT,
    text TEXT,
    image_url TEXT,
    created_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_community_posts ON community_posts(community_id, created_at);
  CREATE TABLE IF NOT EXISTS community_post_likes (
    post_id TEXT,
    account_id TEXT,
    PRIMARY KEY (post_id, account_id)
  );

  CREATE TABLE IF NOT EXISTS valkmail (
    id TEXT PRIMARY KEY,
    from_id TEXT,
    to_id TEXT,
    subject TEXT,
    body TEXT,
    created_at INTEGER,
    read_at INTEGER,
    deleted_by_sender INTEGER DEFAULT 0,
    deleted_by_recipient INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_valkmail_to ON valkmail(to_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_valkmail_from ON valkmail(from_id, created_at);
`);
ensureColumn('accounts', 'scorpture_stream_key', 'TEXT');
ensureColumn('accounts', 'scorpture_obs_title', 'TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_stream_key ON accounts(scorpture_stream_key) WHERE scorpture_stream_key IS NOT NULL');

function communityRow(row, viewerId) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    icon: row.icon || '🏘️',
    bannerUrl: row.banner_url || null,
    ownerUsername: row.owner_username,
    createdAt: row.created_at,
    memberCount: row.member_count,
    postCount: row.post_count,
    joined: !!row.joined,
    isOwner: !!viewerId && row.owner_id === viewerId,
  };
}

const COMMUNITY_SELECT = `
  SELECT c.*, a.username AS owner_username,
    (SELECT COUNT(*) FROM community_members m WHERE m.community_id = c.id) AS member_count,
    (SELECT COUNT(*) FROM community_posts p WHERE p.community_id = c.id) AS post_count,
    EXISTS (SELECT 1 FROM community_members m WHERE m.community_id = c.id AND m.account_id = @viewerId) AS joined
  FROM communities c LEFT JOIN accounts a ON a.id = c.owner_id`;

function createCommunity({ id, name, description, icon, ownerId }) {
  const now = Date.now();
  db.transaction(() => {
    db.prepare('INSERT INTO communities (id, name, description, icon, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, name, description, icon, ownerId, now);
    db.prepare('INSERT INTO community_members (community_id, account_id, joined_at) VALUES (?, ?, ?)').run(id, ownerId, now);
  })();
}

function getCommunityByName(name) {
  return db.prepare('SELECT * FROM communities WHERE name = ?').get(name) || null;
}

function getCommunity(id, viewerId) {
  return communityRow(db.prepare(`${COMMUNITY_SELECT} WHERE c.id = @id`).get({ id, viewerId: viewerId || '' }), viewerId);
}

// sort: 'popular' (most members) | 'new'; mine: only communities the viewer has joined.
function listCommunities({ viewerId, query, mine, sort }) {
  const where = [];
  const params = { viewerId: viewerId || '' };
  if (query) {
    where.push('(c.name LIKE @q OR c.description LIKE @q)');
    params.q = `%${query.replace(/[%_]/g, '')}%`;
  }
  if (mine) where.push('EXISTS (SELECT 1 FROM community_members m WHERE m.community_id = c.id AND m.account_id = @viewerId)');
  const order = sort === 'new' ? 'c.created_at DESC' : 'member_count DESC, c.created_at DESC';
  const rows = db.prepare(`${COMMUNITY_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order} LIMIT 100`).all(params);
  return rows.map((r) => communityRow(r, viewerId));
}

function updateCommunity(id, { description, icon, bannerUrl }) {
  db.prepare('UPDATE communities SET description = ?, icon = ?, banner_url = ? WHERE id = ?').run(description, icon, bannerUrl, id);
}

function deleteCommunity(id) {
  db.transaction(() => {
    db.prepare('DELETE FROM community_post_likes WHERE post_id IN (SELECT id FROM community_posts WHERE community_id = ?)').run(id);
    db.prepare('DELETE FROM community_posts WHERE community_id = ?').run(id);
    db.prepare('DELETE FROM community_members WHERE community_id = ?').run(id);
    db.prepare('DELETE FROM communities WHERE id = ?').run(id);
  })();
}

function countCommunitiesOwnedBy(accountId) {
  return db.prepare('SELECT COUNT(*) AS n FROM communities WHERE owner_id = ?').get(accountId).n;
}

function joinCommunity(communityId, accountId) {
  db.prepare('INSERT OR IGNORE INTO community_members (community_id, account_id, joined_at) VALUES (?, ?, ?)').run(communityId, accountId, Date.now());
}

function leaveCommunity(communityId, accountId) {
  db.prepare('DELETE FROM community_members WHERE community_id = ? AND account_id = ?').run(communityId, accountId);
}

function isCommunityMember(communityId, accountId) {
  return !!db.prepare('SELECT 1 FROM community_members WHERE community_id = ? AND account_id = ?').get(communityId, accountId);
}

function getCommunityMembers(communityId) {
  return db.prepare(
    `SELECT a.username, a.scorpture_avatar_url AS avatar_url, m.joined_at FROM community_members m
     JOIN accounts a ON a.id = m.account_id WHERE m.community_id = ? ORDER BY m.joined_at ASC LIMIT 500`
  ).all(communityId).map((r) => ({ username: r.username, avatarUrl: r.avatar_url || null, joinedAt: r.joined_at }));
}

function insertCommunityPost({ id, communityId, authorId, text, imageUrl }) {
  db.prepare('INSERT INTO community_posts (id, community_id, author_id, text, image_url, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, communityId, authorId, text, imageUrl, Date.now());
}

function getCommunityPost(id) {
  return db.prepare('SELECT * FROM community_posts WHERE id = ?').get(id) || null;
}

function getCommunityPosts(communityId, viewerId, before) {
  return db.prepare(
    `SELECT p.*, a.username AS author_username, a.scorpture_avatar_url AS author_avatar_url,
       (SELECT COUNT(*) FROM community_post_likes l WHERE l.post_id = p.id) AS like_count,
       EXISTS (SELECT 1 FROM community_post_likes l WHERE l.post_id = p.id AND l.account_id = @viewerId) AS liked
     FROM community_posts p LEFT JOIN accounts a ON a.id = p.author_id
     WHERE p.community_id = @communityId AND p.created_at < @before
     ORDER BY p.created_at DESC LIMIT 30`
  ).all({ communityId, viewerId: viewerId || '', before: before || Number.MAX_SAFE_INTEGER }).map((r) => ({
    id: r.id,
    authorUsername: r.author_username || 'deleted',
    authorAvatarUrl: r.author_avatar_url || null,
    text: r.text || '',
    imageUrl: r.image_url || null,
    createdAt: r.created_at,
    likeCount: r.like_count,
    liked: !!r.liked,
    isMine: !!viewerId && r.author_id === viewerId,
  }));
}

function deleteCommunityPost(id) {
  db.prepare('DELETE FROM community_post_likes WHERE post_id = ?').run(id);
  db.prepare('DELETE FROM community_posts WHERE id = ?').run(id);
}

// Returns the new liked state.
function toggleCommunityPostLike(postId, accountId) {
  const existing = db.prepare('SELECT 1 FROM community_post_likes WHERE post_id = ? AND account_id = ?').get(postId, accountId);
  if (existing) db.prepare('DELETE FROM community_post_likes WHERE post_id = ? AND account_id = ?').run(postId, accountId);
  else db.prepare('INSERT INTO community_post_likes (post_id, account_id) VALUES (?, ?)').run(postId, accountId);
  return !existing;
}

// ---- ValkMail — persistent account-to-account mail (inbox/sent), unlike friend DMs which are
// deliberately never stored. Each side deletes independently; a row is only truly removed once
// both sender and recipient have deleted it.

function insertValkmail({ id, fromId, toId, subject, body }) {
  db.prepare('INSERT INTO valkmail (id, from_id, to_id, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, fromId, toId, subject, body, Date.now());
}

function valkmailRow(r) {
  return {
    id: r.id,
    from: r.from_username || 'deleted',
    to: r.to_username || 'deleted',
    subject: r.subject || '(no subject)',
    body: r.body,
    createdAt: r.created_at,
    read: !!r.read_at,
  };
}

const VALKMAIL_SELECT = `SELECT v.*, fa.username AS from_username, ta.username AS to_username FROM valkmail v
  LEFT JOIN accounts fa ON fa.id = v.from_id LEFT JOIN accounts ta ON ta.id = v.to_id`;

function getValkmailInbox(accountId) {
  return db.prepare(`${VALKMAIL_SELECT} WHERE v.to_id = ? AND v.deleted_by_recipient = 0 ORDER BY v.created_at DESC LIMIT 200`).all(accountId).map(valkmailRow);
}

function getValkmailSent(accountId) {
  return db.prepare(`${VALKMAIL_SELECT} WHERE v.from_id = ? AND v.deleted_by_sender = 0 ORDER BY v.created_at DESC LIMIT 200`).all(accountId).map(valkmailRow);
}

// Only returns the mail if accountId is its sender or recipient (and hasn't deleted it).
function getValkmailFor(id, accountId) {
  const r = db.prepare(`${VALKMAIL_SELECT} WHERE v.id = ?`).get(id);
  if (!r) return null;
  const isRecipient = r.to_id === accountId && !r.deleted_by_recipient;
  const isSender = r.from_id === accountId && !r.deleted_by_sender;
  if (!isRecipient && !isSender) return null;
  return { ...valkmailRow(r), isRecipient, isSender };
}

function markValkmailRead(id, accountId) {
  db.prepare('UPDATE valkmail SET read_at = ? WHERE id = ? AND to_id = ? AND read_at IS NULL').run(Date.now(), id, accountId);
}

function deleteValkmailFor(id, accountId) {
  db.prepare('UPDATE valkmail SET deleted_by_recipient = 1 WHERE id = ? AND to_id = ?').run(id, accountId);
  db.prepare('UPDATE valkmail SET deleted_by_sender = 1 WHERE id = ? AND from_id = ?').run(id, accountId);
  db.prepare('DELETE FROM valkmail WHERE id = ? AND deleted_by_sender = 1 AND deleted_by_recipient = 1').run(id);
}

function countUnreadValkmail(accountId) {
  return db.prepare('SELECT COUNT(*) AS n FROM valkmail WHERE to_id = ? AND read_at IS NULL AND deleted_by_recipient = 0').get(accountId).n;
}

function countValkmailSentSince(accountId, since) {
  return db.prepare('SELECT COUNT(*) AS n FROM valkmail WHERE from_id = ? AND created_at > ?').get(accountId, since).n;
}

// ---- Scorpture OBS stream keys — one per account, regenerated on demand (which instantly
// invalidates the old one, the same "reset stream key" button Twitch/YouTube have).

function getScorptureStreamKey(accountId) {
  const row = db.prepare('SELECT scorpture_stream_key, scorpture_obs_title, save_stream_replays FROM accounts WHERE id = ?').get(accountId);
  return row ? { key: row.scorpture_stream_key || null, title: row.scorpture_obs_title || '', saveReplays: row.save_stream_replays !== 0 } : null;
}

function setScorptureStreamKey(accountId, key) {
  db.prepare('UPDATE accounts SET scorpture_stream_key = ? WHERE id = ?').run(key, accountId);
}

function saveChatReplay(videoId, rows) {
  const ins = db.prepare('INSERT INTO scorpture_chat_replay (video_id, t_ms, username, text) VALUES (?, ?, ?, ?)');
  db.transaction(() => { for (const r of rows) ins.run(videoId, r.t, r.username, r.text); })();
}
function getChatReplay(videoId) {
  return db.prepare('SELECT t_ms AS t, username, text FROM scorpture_chat_replay WHERE video_id = ? ORDER BY t_ms LIMIT 5000').all(videoId);
}
function setScorptureChatBan(channelId, accountId, username, banned) {
  if (banned) db.prepare('INSERT OR REPLACE INTO scorpture_chat_bans (channel_id, account_id, username, at) VALUES (?, ?, ?, ?)').run(channelId, accountId, username, Date.now());
  else db.prepare('DELETE FROM scorpture_chat_bans WHERE channel_id = ? AND account_id = ?').run(channelId, accountId);
}
function isScorptureChatBanned(channelId, accountId) {
  return !!db.prepare('SELECT 1 FROM scorpture_chat_bans WHERE channel_id = ? AND account_id = ?').get(channelId, accountId);
}
function getScorptureChatBans(channelId) {
  return db.prepare('SELECT username, at FROM scorpture_chat_bans WHERE channel_id = ? ORDER BY at DESC').all(channelId);
}

function getStreamSettings(accountId) {
  const row = db.prepare('SELECT stream_settings FROM accounts WHERE id = ?').get(accountId);
  try { return (row && JSON.parse(row.stream_settings)) || {}; } catch { return {}; }
}
function setStreamSettings(accountId, settings) {
  db.prepare('UPDATE accounts SET stream_settings = ? WHERE id = ?').run(JSON.stringify(settings), accountId);
}

function setSaveStreamReplays(accountId, on) {
  db.prepare('UPDATE accounts SET save_stream_replays = ? WHERE id = ?').run(on ? 1 : 0, accountId);
}

function setScorptureObsTitle(accountId, title) {
  db.prepare('UPDATE accounts SET scorpture_obs_title = ? WHERE id = ?').run(title, accountId);
}

function getAccountByStreamKey(key) {
  if (!key) return null;
  return db.prepare('SELECT * FROM accounts WHERE scorpture_stream_key = ?').get(key) || null;
}


// --- 💸 Fake Robux (pretend money, account-only) ---
const ROBUX_DAILY_MS = 22 * 3600 * 1000; // a bit under a day so the same time each day works
const ROBUX_CHAT_DAILY_CAP = 50;
function getRobux(accountId) {
  const r = accountId ? db.prepare('SELECT robux, robux_daily_at FROM accounts WHERE id = ?').get(accountId) : null;
  return r ? { balance: r.robux || 0, dailyAt: r.robux_daily_at || 0 } : null;
}
const claimDailyRobux = db.transaction((accountId, amount, now) => {
  const r = getRobux(accountId);
  if (!r) return { ok: false };
  if (now - r.dailyAt < ROBUX_DAILY_MS) return { ok: false, nextAt: r.dailyAt + ROBUX_DAILY_MS, balance: r.balance };
  db.prepare('UPDATE accounts SET robux = COALESCE(robux, 0) + ?, robux_daily_at = ? WHERE id = ?').run(amount, now, accountId);
  return { ok: true, balance: r.balance + amount };
});
// +1 per chat message, at most ROBUX_CHAT_DAILY_CAP per UTC day.
function earnChatRobux(accountId, now = Date.now()) {
  if (!accountId) return false;
  const day = new Date(now).toISOString().slice(0, 10);
  const info = db.prepare(`UPDATE accounts SET robux = COALESCE(robux, 0) + 1,
      robux_chat_n = CASE WHEN robux_chat_day = ? THEN COALESCE(robux_chat_n, 0) + 1 ELSE 1 END,
      robux_chat_day = ?
    WHERE id = ? AND NOT (robux_chat_day IS ? AND COALESCE(robux_chat_n, 0) >= ?)`).run(day, day, accountId, day, ROBUX_CHAT_DAILY_CAP);
  return info.changes > 0;
}
const transferRobux = db.transaction((fromId, toId, amount) => {
  const from = getRobux(fromId);
  if (!from || !getRobux(toId)) return { ok: false, reason: 'missing' };
  if (from.balance < amount) return { ok: false, reason: 'poor', balance: from.balance };
  db.prepare('UPDATE accounts SET robux = robux - ? WHERE id = ?').run(amount, fromId);
  db.prepare('UPDATE accounts SET robux = COALESCE(robux, 0) + ? WHERE id = ?').run(amount, toId);
  return { ok: true, balance: from.balance - amount };
});
// Admin grant (negative takes away, never below 0).
function addRobux(accountId, amount) {
  db.prepare('UPDATE accounts SET robux = MAX(0, COALESCE(robux, 0) + ?) WHERE id = ?').run(amount, accountId);
  const r = getRobux(accountId);
  return r ? r.balance : null;
}
function getRobuxLeaderboard(limit = 10) {
  return db.prepare('SELECT username, robux FROM accounts WHERE robux > 0 ORDER BY robux DESC, username LIMIT ?').all(limit);
}

// ---- Page Builder (devs/admins only: builder.html) ----
// Each page is a JSON document of frames ({x, y, w, h} in % of the page, colour, image, text, and
// "move to page" links). Kept as one JSON blob per page: the builder always loads/saves whole pages.
db.exec(`
  CREATE TABLE IF NOT EXISTS builder_pages (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    data TEXT NOT NULL,
    created_by TEXT,
    updated_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )
`);
// Publishing copies the page as it is right now into published_data: later edits stay private until
// the page is published again. Only published pages can be seen by everyone (page.html / /p/<id>).
ensureColumn('builder_pages', 'published_data', 'TEXT');
ensureColumn('builder_pages', 'published_at', 'INTEGER');
function listBuilderPages() {
  return db.prepare(`SELECT id, name, updated_by AS updatedBy, updated_at AS updatedAt, published_at AS publishedAt
    FROM builder_pages ORDER BY created_at`).all();
}
function getBuilderPage(id) {
  const row = db.prepare('SELECT id, name, data, updated_at AS updatedAt, published_at AS publishedAt FROM builder_pages WHERE id = ?').get(id);
  if (!row) return null;
  let data;
  try { data = JSON.parse(row.data); } catch { data = {}; }
  return { id: row.id, name: row.name, data, updatedAt: row.updatedAt, publishedAt: row.publishedAt || null };
}
function publishBuilderPage(id) {
  return db.prepare('UPDATE builder_pages SET published_data = data, published_at = ? WHERE id = ?').run(Date.now(), id).changes > 0;
}
function unpublishBuilderPage(id) {
  return db.prepare('UPDATE builder_pages SET published_data = NULL, published_at = NULL WHERE id = ?').run(id).changes > 0;
}
function getPublishedPage(id) {
  const row = db.prepare('SELECT id, name, published_data AS data, published_at AS publishedAt FROM builder_pages WHERE id = ? AND published_data IS NOT NULL').get(id);
  if (!row) return null;
  let data;
  try { data = JSON.parse(row.data); } catch { data = {}; }
  return { id: row.id, name: row.name, data, publishedAt: row.publishedAt };
}
function listPublishedPages() {
  return db.prepare('SELECT id, name, published_at AS publishedAt FROM builder_pages WHERE published_data IS NOT NULL ORDER BY created_at').all();
}
function createBuilderPage(id, name, data, by) {
  const now = Date.now();
  db.prepare('INSERT INTO builder_pages (id, name, data, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, name, JSON.stringify(data), by, by, now, now);
}
function saveBuilderPage(id, name, data, by) {
  return db.prepare('UPDATE builder_pages SET name = ?, data = ?, updated_by = ?, updated_at = ? WHERE id = ?')
    .run(name, JSON.stringify(data), by, Date.now(), id).changes > 0;
}
function deleteBuilderPage(id) {
  return db.prepare('DELETE FROM builder_pages WHERE id = ?').run(id).changes > 0;
}

module.exports = {
  isSiteAdmin,
  banAccount,
  unbanAccount,
  isAccountBanned,
  listAccountBans,
  isSiteDev,
  hasDevPowers,
  getRobux,
  claimDailyRobux,
  earnChatRobux,
  transferRobux,
  addRobux,
  getRobuxLeaderboard,
  ROBUX_CHAT_DAILY_CAP,
  setRoomSnow,
  addCapsule,
  takeDueCapsules,
  getMyWrapped,
  getRoomWrapped,
  getSanta,
  joinSanta,
  setSantaWish,
  leaveSanta,
  setSantaPairs,
  resetSanta,
  getRoomPet,
  adoptRoomPet,
  addRoomPetXp,
  setRoomPet,
  pickWhoSaidMessage,
  getRoomNotes,
  saveRoomNotes,
  addLeaderboardPoint,
  getRecentRoomVisitors,
  setRoomIcon,
  setRoomListed,
  setRoomTopic,
  getListedRooms,
  getRoomLeaderboardAll,
  countRepliesFor,
  getAccountStickers,
  addAccountSticker,
  removeAccountSticker,
  getAdminActivity,
  addModLog,
  getModLog,
  getChatStreak,
  setRoomAccent,
  findMentions,
  getRoomStats,
  getRoomBestOf,
  setAccountBio,
  setAccountBirthday,
  countUnreadSince,
  getAllRoomNotifyPrefs,
  saveRoomNotifyPref,
  deleteAccountCascade,
  addScheduledMessage,
  listScheduledMessages,
  deleteScheduledMessage,
  takeDueScheduledMessages,
  setHostsOnly,
  togglePollMultiVote,
  getPollMultiVotes,
  setPollText,
  setMessageMeta,
  setMessageSecret,
  getMessageSecret,
  getMessagesBetween,
  getReactionsForMessages,
  getRoomCohosts,
  isRoomCohost,
  addRoomCohost,
  removeRoomCohost,
  countRoomCohosts,
  setRoomWelcome,
  getMessageEdits,
  createRoomInvite,
  getRoomInvite,
  listRoomInvites,
  deleteRoomInvite,
  hasRedeemedInvite,
  redeemRoomInvite,
  getAllDndSettings,
  saveDndSetting,
  getPushSubscriptionAccountId,
  setDisappearAfter,
  getRoomsWithDisappearing,
  expireRoomMessages,
  insertReminder,
  listReminders,
  clearReminders,
  takeDueReminders,
  setWordFilter,
  BADGES,
  getAccountBadges,
  getAccountIdForNameInRoom,
  getDirectMessageReadAt,
  markGroupDmRead,
  getGroupDmReads,
  insertRoomEvent,
  getRoomEvent,
  deleteRoomEvent,
  getUpcomingRoomEvents,
  setRoomEventRsvp,
  getRoomEventRsvps,
  getDueEventReminders,
  setRoomEventReminderStage,
  countUpcomingRoomEvents,
  getRoomEmojis,
  hasRoomEmoji,
  addRoomEmoji,
  removeRoomEmoji,
  getAccountSavedMessages,
  saveAccountMessage,
  unsaveAccountMessage,
  setSlowMode,
  insertDirectMessage,
  getDirectMessages,
  markDirectMessagesRead,
  getDirectMessageUnreadCounts,
  getActivePremium,
  setPremium,
  createGuestPass,
  getGuestPass,
  setPremiumCosmetics,
  setStripeCustomer,
  setStripeSubscription,
  getAccountByStripeCustomer,
  listPremiumAccounts,
  accountFlair,
  getAllRoomMessages,
  createCommunity,
  getCommunityByName,
  getCommunity,
  listCommunities,
  updateCommunity,
  deleteCommunity,
  countCommunitiesOwnedBy,
  joinCommunity,
  leaveCommunity,
  isCommunityMember,
  getCommunityMembers,
  insertCommunityPost,
  getCommunityPost,
  getCommunityPosts,
  deleteCommunityPost,
  toggleCommunityPostLike,
  insertValkmail,
  getValkmailInbox,
  getValkmailSent,
  getValkmailFor,
  markValkmailRead,
  deleteValkmailFor,
  countUnreadValkmail,
  countValkmailSentSince,
  getScorptureStreamKey,
  setScorptureStreamKey,
  setScorptureObsTitle,
  setSaveStreamReplays,
  getStreamSettings,
  saveChatReplay,
  getChatReplay,
  setScorptureChatBan,
  isScorptureChatBanned,
  getScorptureChatBans,
  setStreamSettings,
  getAccountByStreamKey,
  upsertRoom,
  getRoom,
  insertMessage,
  getMessage,
  updateMessageText,
  deleteMessageRow,
  getRecentMessages,
  getMessagesBefore,
  getAllMessagesForExport,
  searchMessages,
  toggleReaction,
  getReactionsForRoom,
  setPin,
  unpinMessage,
  getPins,
  setReadReceipt,
  getReadReceipts,
  insertStroke,
  getWhiteboardStrokes,
  clearStrokes,
  getBcWorld,
  createBcWorld,
  setBcOverrides,
  getBcOverrides,
  addBcClaim,
  getBcClaims,
  getProfile,
  upsertProfile,
  bumpLeaderboard,
  getLeaderboard,
  bumpBbWinStreak,
  getBbWinStreakLeaderboard,
  getBbWinStreak,
  getFgKills,
  bumpFgKills,
  saveBlueprint,
  getBlueprints,
  getBlueprint,
  setRoomHostIfUnset,
  renameRoomHostIfMatches,
  setAnnouncement,
  setRoomPin,
  setWallpaper,
  insertDm,
  getDmThread,
  setPollVote,
  getPollVotes,
  getRoomMedia,
  getRoomLinks,
  getThreadReplies,
  rowToHistoryEntry,
  savePushSubscription,
  removePushSubscription,
  getPushSubscriptionsForRoom,
  getPushSubscriptionsForAccount,
  createAccount,
  getAccountByUsername,
  getAccountByEmail,
  countAccountsByEmail,
  getAccountById,
  updateAccountUsername,
  updateAccountPassword,
  createAccountWithGoogle,
  getAccountByGoogleId,
  linkGoogleId,
  createSession,
  getSessionAccount,
  deleteSession,
  deleteSessionsForAccount,
  upsertAccountRecentRoom,
  getAccountRecentRooms,
  getFriendshipBetween,
  isBlockedBetween,
  getBlockedAccountIds,
  upsertFriendRequest,
  acceptFriendRequest,
  removeFriendship,
  setBlocked,
  unblock,
  getFriends,
  getIncomingFriendRequests,
  getOutgoingFriendRequests,
  getBlockedUsers,
  createGroupDm,
  getGroupDm,
  getGroupDmMemberIds,
  isGroupDmMember,
  getGroupDmsForAccount,
  insertGroupDmMessage,
  getGroupDmMessages,
  removeGroupDmMember,
  insertErrorReport,
  getErrorReport,
  setErrorReportStatus,
  getRecentErrorReports,
  insertReport,
  getRecentReports,
  setReportStatus,
  addPersistentMute,
  removePersistentMute,
  isPersistentlyMuted,
  getPersistentMuteByName,
  renamePersistentMuteName,
  banFromRoom,
  unbanFromRoom,
  getRoomBans,
  isBannedFromRoom,
  addAdminPushSubscription,
  removeAdminPushSubscription,
  getAdminPushSubscriptions,
  insertScorptureReport,
  getRecentScorptureReports,
  setScorptureReportStatus,
  insertPatchProposal,
  getPatchProposal,
  setPatchProposalStatus,
  getPendingPatchProposals,
  getInactiveRoomCodes,
  getRoomMediaUrls,
  deleteRoomCascade,
  insertScorptureVideo,
  getScorptureVideo,
  listScorptureVideos,
  bumpScorptureViews,
  updateScorptureVideo,
  deleteScorptureVideo,
  insertScorptureComment,
  getScorptureComments,
  updateScorptureComment,
  getScorptureSubscriptionFeed,
  getScorptureSubscriberIds,
  toggleScorptureLike,
  getScorptureLikeCount,
  hasScorptureLiked,
  toggleScorptureSubscription,
  getScorptureSubscriberCount,
  isScorptureSubscribed,
  setScorptureBanner,
  setScorptureAvatar,
  setScorptureDescription,
  setScorptureBonusSubscribers,
  getScorptureBonusSubscribers,
  getScorptureOverlays,
  setScorptureOverlays,
  listBuilderPages,
  getBuilderPage,
  createBuilderPage,
  saveBuilderPage,
  deleteBuilderPage,
  publishBuilderPage,
  unpublishBuilderPage,
  getPublishedPage,
  listPublishedPages,
};
