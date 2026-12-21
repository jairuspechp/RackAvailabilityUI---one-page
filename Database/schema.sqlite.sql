CREATE TABLE IF NOT EXISTS rack_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT,
  account_role TEXT NOT NULL DEFAULT 'member',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS rack_placements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rack_type TEXT NOT NULL DEFAULT 'small' CHECK (rack_type IN ('small', 'big')),
  feeder_id TEXT NOT NULL UNIQUE
    CHECK (feeder_id GLOB '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9] [A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]'),
  rack_no INTEGER NOT NULL CHECK (rack_no BETWEEN 1 AND 8),
  layer_no INTEGER NOT NULL CHECK (layer_no BETWEEN 1 AND 8),
  side TEXT NOT NULL CHECK (side IN ('L', 'R')),
  slot_no INTEGER NOT NULL CHECK (slot_no BETWEEN 1 AND 999),
  placed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  placed_by INTEGER,
  CHECK ((rack_type = 'small' AND layer_no <= 8 AND slot_no <= 41) OR (rack_type = 'big' AND layer_no <= 3 AND slot_no <= 999)),
  UNIQUE (rack_type, rack_no, layer_no, side, slot_no),
  FOREIGN KEY (placed_by) REFERENCES rack_users (id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS rack_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rack_type TEXT NOT NULL DEFAULT 'small' CHECK (rack_type IN ('small', 'big')),
  event_action TEXT NOT NULL CHECK (event_action IN ('placed', 'removed')),
  feeder_id TEXT NOT NULL
    CHECK (feeder_id GLOB '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9] [A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]'),
  rack_no INTEGER NOT NULL CHECK (rack_no BETWEEN 1 AND 8),
  layer_no INTEGER NOT NULL CHECK (layer_no BETWEEN 1 AND 8),
  side TEXT NOT NULL CHECK (side IN ('L', 'R')),
  slot_no INTEGER NOT NULL CHECK (slot_no BETWEEN 1 AND 999),
  user_id INTEGER,
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((rack_type = 'small' AND layer_no <= 8 AND slot_no <= 41) OR (rack_type = 'big' AND layer_no <= 3 AND slot_no <= 999)),
  FOREIGN KEY (user_id) REFERENCES rack_users (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS rack_history_feeder_time_idx
  ON rack_history (feeder_id, occurred_at, id);