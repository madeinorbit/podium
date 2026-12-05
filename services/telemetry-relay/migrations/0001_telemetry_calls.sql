-- Every telemetry call the relay answers on /v1/u (see src/index.ts `callRow`).
-- No source IP and no request headers, ever. `report` holds the validated
-- report; it is NULL when the call was refused before validation passed.
CREATE TABLE telemetry_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  status INTEGER NOT NULL,
  tier TEXT,
  install_id TEXT,
  version TEXT,
  os TEXT,
  arch TEXT,
  labs TEXT,
  development INTEGER,
  report TEXT
);
CREATE INDEX telemetry_calls_received_at ON telemetry_calls (received_at);
CREATE INDEX telemetry_calls_install ON telemetry_calls (install_id, received_at);
CREATE INDEX telemetry_calls_development ON telemetry_calls (development, received_at);
