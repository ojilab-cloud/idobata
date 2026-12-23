-- Idobata initial schema (docs/infrastructure/persistence.md)

CREATE TABLE destinations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  transport_kind TEXT NOT NULL CHECK (
    transport_kind IN ('webhook')
  ),
  encrypted_config TEXT,
  disabled_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (
    (disabled_at_ms IS NULL AND encrypted_config IS NOT NULL)
    OR
    (disabled_at_ms IS NOT NULL AND encrypted_config IS NULL)
  )
);

CREATE TABLE groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE group_members (
  group_id TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (group_id, destination_id),
  FOREIGN KEY (group_id) REFERENCES groups(id),
  FOREIGN KEY (destination_id) REFERENCES destinations(id)
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('destination', 'group')),
  target_destination_id TEXT,
  target_group_id TEXT,
  content TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at_ms INTEGER NOT NULL,
  FOREIGN KEY (target_destination_id) REFERENCES destinations(id),
  FOREIGN KEY (target_group_id) REFERENCES groups(id),
  CHECK (
    (target_type = 'destination' AND target_destination_id IS NOT NULL AND target_group_id IS NULL)
    OR
    (target_type = 'group' AND target_group_id IS NOT NULL AND target_destination_id IS NULL)
  )
);

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'queued', 'delivering', 'retrying', 'delivered', 'failed')
  ),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code TEXT,
  diagnostic_json TEXT,
  lease_expires_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  delivered_at_ms INTEGER,
  FOREIGN KEY (message_id) REFERENCES messages(id),
  FOREIGN KEY (destination_id) REFERENCES destinations(id),
  UNIQUE (message_id, destination_id),
  CHECK (
    (status = 'delivered' AND delivered_at_ms IS NOT NULL)
    OR
    (status != 'delivered' AND delivered_at_ms IS NULL)
  ),
  CHECK (
    (status = 'delivering' AND lease_expires_at_ms IS NOT NULL)
    OR
    (status != 'delivering' AND lease_expires_at_ms IS NULL)
  )
);

CREATE INDEX destinations_page_idx
  ON destinations (created_at_ms DESC, id DESC);

CREATE INDEX destinations_active_page_idx
  ON destinations (disabled_at_ms, created_at_ms DESC, id DESC);

CREATE INDEX groups_page_idx
  ON groups (created_at_ms DESC, id DESC);

CREATE INDEX messages_page_idx
  ON messages (created_at_ms DESC, id DESC);

CREATE INDEX deliveries_page_idx
  ON deliveries (created_at_ms DESC, id DESC);

CREATE INDEX deliveries_message_idx
  ON deliveries (message_id, created_at_ms DESC, id DESC);
