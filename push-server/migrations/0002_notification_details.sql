CREATE TABLE event_details (
  event_id TEXT PRIMARY KEY,
  amount REAL NOT NULL,
  payer TEXT NOT NULL,
  memo TEXT NOT NULL
);
