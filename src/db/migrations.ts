/**
 * Schema migrations, applied in order inside a transaction.
 *
 * SQLite has no enum type, so delivery states are constrained with a CHECK.
 * `event_types` is a JSON array of strings; an empty array means "all events".
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
      CREATE TABLE endpoints (
        id           TEXT PRIMARY KEY,
        url          TEXT NOT NULL,
        description  TEXT,
        secret       TEXT NOT NULL,
        event_types  TEXT NOT NULL DEFAULT '[]',
        active       INTEGER NOT NULL DEFAULT 1,
        created_at   TEXT NOT NULL
      );

      CREATE INDEX idx_endpoints_active ON endpoints (active);

      CREATE TABLE events (
        id          TEXT PRIMARY KEY,
        type        TEXT NOT NULL,
        payload     TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );

      CREATE INDEX idx_events_type_created ON events (type, created_at);

      CREATE TABLE deliveries (
        id                TEXT PRIMARY KEY,
        event_id          TEXT NOT NULL REFERENCES events (id),
        endpoint_id       TEXT NOT NULL REFERENCES endpoints (id),
        status            TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'delivering', 'succeeded', 'failed', 'dead')),
        attempts          INTEGER NOT NULL DEFAULT 0,
        next_attempt_at   TEXT NOT NULL,
        last_status_code  INTEGER,
        last_error        TEXT,
        response_snippet  TEXT,
        latency_ms        INTEGER,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        completed_at      TEXT
      );

      -- Primary worker query: due deliveries in attempt order.
      CREATE INDEX idx_deliveries_due ON deliveries (status, next_attempt_at);
      CREATE INDEX idx_deliveries_endpoint ON deliveries (endpoint_id, created_at);
      CREATE INDEX idx_deliveries_event ON deliveries (event_id);
    `,
  },
];
