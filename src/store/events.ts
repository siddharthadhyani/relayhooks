/** Persistence for inbound events, the things being delivered. */
import type { Database } from '../db/database.js';
import type { EventRecord } from '../domain.js';

interface EventRow {
  id: string;
  type: string;
  payload: string;
  created_at: string;
}

function toEvent(row: EventRow): EventRecord {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = row.payload;
  }
  return { id: row.id, type: row.type, payload, createdAt: row.created_at };
}

export interface CreateEventInput {
  id: string;
  type: string;
  payload: unknown;
  createdAt: string;
}

export class EventRepository {
  constructor(private readonly db: Database) {}

  create(input: CreateEventInput): EventRecord {
    const serialized = JSON.stringify(input.payload ?? null);
    this.db
      .prepare('INSERT INTO events (id, type, payload, created_at) VALUES (?, ?, ?, ?)')
      .run(input.id, input.type, serialized, input.createdAt);

    const created = this.findById(input.id);
    if (!created) throw new Error('event insert did not persist');
    return created;
  }

  findById(id: string): EventRecord | null {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as
      | EventRow
      | undefined;
    return row ? toEvent(row) : null;
  }

  list(limit = 50): EventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM events ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as EventRow[];
    return rows.map(toEvent);
  }
}
