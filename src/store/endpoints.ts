/** Persistence for webhook endpoints (the receivers). */
import type { Database } from '../db/database.js';
import type { Endpoint } from '../domain.js';

interface EndpointRow {
  id: string;
  url: string;
  description: string | null;
  secret: string;
  event_types: string;
  active: number;
  created_at: string;
}

function parseEventTypes(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function toEndpoint(row: EndpointRow): Endpoint {
  return {
    id: row.id,
    url: row.url,
    description: row.description,
    secret: row.secret,
    eventTypes: parseEventTypes(row.event_types),
    active: row.active === 1,
    createdAt: row.created_at,
  };
}

export interface CreateEndpointInput {
  id: string;
  url: string;
  description?: string | null;
  secret: string;
  eventTypes: string[];
  createdAt: string;
}

export class EndpointRepository {
  constructor(private readonly db: Database) {}

  create(input: CreateEndpointInput): Endpoint {
    this.db
      .prepare(
        `INSERT INTO endpoints (id, url, description, secret, event_types, active, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        input.id,
        input.url,
        input.description ?? null,
        input.secret,
        JSON.stringify(input.eventTypes),
        input.createdAt,
      );

    const created = this.findById(input.id);
    if (!created) throw new Error('endpoint insert did not persist');
    return created;
  }

  findById(id: string): Endpoint | null {
    const row = this.db.prepare('SELECT * FROM endpoints WHERE id = ?').get(id) as
      | EndpointRow
      | undefined;
    return row ? toEndpoint(row) : null;
  }

  list(includeInactive = false): Endpoint[] {
    const sql = includeInactive
      ? 'SELECT * FROM endpoints ORDER BY created_at DESC'
      : 'SELECT * FROM endpoints WHERE active = 1 ORDER BY created_at DESC';
    return (this.db.prepare(sql).all() as unknown as EndpointRow[]).map(toEndpoint);
  }

  /**
   * Active endpoints that subscribe to `type`. An empty subscription list means
   * "all events", which is the common case and keeps fan-out predictable.
   */
  subscribersOf(type: string): Endpoint[] {
    return this.list().filter(
      (endpoint) => endpoint.eventTypes.length === 0 || endpoint.eventTypes.includes(type),
    );
  }

  update(
    id: string,
    changes: { url?: string; description?: string | null; eventTypes?: string[]; active?: boolean },
  ): Endpoint | null {
    const current = this.findById(id);
    if (!current) return null;

    this.db
      .prepare(
        `UPDATE endpoints
            SET url = ?, description = ?, event_types = ?, active = ?
          WHERE id = ?`,
      )
      .run(
        changes.url ?? current.url,
        changes.description === undefined ? current.description : changes.description,
        JSON.stringify(changes.eventTypes ?? current.eventTypes),
        (changes.active ?? current.active) ? 1 : 0,
        id,
      );

    return this.findById(id);
  }

  /** Soft delete: deliveries keep their foreign key and history stays intact. */
  deactivate(id: string): boolean {
    const result = this.db
      .prepare('UPDATE endpoints SET active = 0 WHERE id = ? AND active = 1')
      .run(id);
    return Number(result.changes) > 0;
  }
}
