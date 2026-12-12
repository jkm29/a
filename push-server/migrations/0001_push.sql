CREATE TABLE subscriptions (
  device_id TEXT PRIMARY KEY,
  subscription TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  type TEXT NOT NULL,
  ledger TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE deliveries (
  event_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(event_id, device_id)
);
CREATE INDEX pending_deliveries ON deliveries(sent, attempts);
