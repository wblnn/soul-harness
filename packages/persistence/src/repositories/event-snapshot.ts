/**
 * Read-only Event Snapshot boundary for WS v2.
 *
 * Boundary decision (E2): Persistence materializes one bounded snapshot inside a
 * single `withRead` transaction and returns it. Pagination is a pure slice over
 * that materialized result (`pageEventSnapshot`); no read transaction is held
 * across a client's page cadence and no cross-call snapshot state exists.
 *
 * The snapshot contains status/projection fields only. It never reads `summary`,
 * Archive content or stimulus bodies, and never writes any row.
 */

import type {
  EventId,
  EventStatus,
  PersonaId,
  SessionId,
  StatusReason,
} from '@soul-harness/contracts';
import { NON_TERMINAL_EVENT_STATUSES, isPersonaId } from '@soul-harness/contracts';

import { allRows } from '../db/rows.js';
import type { Store } from '../db/store.js';
import { PersistenceError } from '../errors.js';
import { withRead, type ReadTx } from '../tx/coordinator.js';

const TERMINAL_EVENT_STATUSES = ['expired', 'rejected'] as const;

export interface EventSnapshotLimits {
  readonly terminalMaxAgeMs: number;
  readonly terminalMaxItemsPerPersona: number;
  readonly pageSize: number;
  readonly maxItemsPerSnapshot: number;
  readonly maxBytesPerSnapshot: number;
}

export interface ReadEventSnapshotInput {
  readonly personaIds: readonly PersonaId[];
  readonly snapshotLimits: EventSnapshotLimits;
  readonly now: number;
}

export interface EventSnapshotScope {
  readonly complete: boolean;
  readonly terminalCutoffAt: number;
  readonly terminalItems: number;
  readonly olderTerminalOmitted: boolean;
}

/** A status row only; no summary, archive reference or body. */
export interface EventSnapshotRow {
  readonly eventId: EventId;
  readonly personaId: PersonaId;
  readonly sessionId: SessionId | null;
  readonly status: EventStatus;
  readonly statusReason: StatusReason | null;
  readonly sequence: number;
  readonly updatedAt: number;
}

export interface EventSnapshotPersona {
  readonly personaId: PersonaId;
  /** Authoritative Event status sequence high-water at this read boundary. */
  readonly h: number;
  /** Effective P(H) members: active rows plus terminal rows in the bounded scope. */
  readonly members: readonly EventId[];
  readonly active: readonly EventSnapshotRow[];
  readonly terminal: readonly EventSnapshotRow[];
  readonly scope: EventSnapshotScope;
}

export interface EventSnapshot {
  readonly now: number;
  readonly limits: EventSnapshotLimits;
  readonly personas: readonly EventSnapshotPersona[];
  readonly totalItems: number;
  readonly totalBytes: number;
}

export interface PageEventSnapshotInput {
  readonly personaId: PersonaId;
  readonly cursor?: string;
  readonly pageSize: number;
}

export interface EventSnapshotPage {
  readonly personaId: PersonaId;
  readonly rows: readonly EventSnapshotRow[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

interface RawEventRow {
  readonly event_id: string;
  readonly persona_id: string;
  readonly session_id: string | null;
  readonly status: string;
  readonly status_reason: string | null;
  readonly updated_at: number;
  readonly sequence: number | null;
  readonly is_terminal: number;
}

interface HRow {
  readonly persona_id: string;
  readonly last_sequence: number;
}

interface CountRow {
  readonly persona_id: string;
  readonly within_count: number | null;
  readonly older_count: number | null;
}

function invalid(field: string, rule: string): never {
  throw new PersistenceError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertSafeInt(value: unknown, field: string, min: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    invalid(field, `must be a safe integer >= ${min}`);
  }
}

function assertLimits(limits: EventSnapshotLimits): void {
  if (limits === null || typeof limits !== 'object') {
    invalid('snapshotLimits', 'is required');
  }
  assertSafeInt(limits.terminalMaxAgeMs, 'snapshotLimits.terminalMaxAgeMs', 0);
  assertSafeInt(limits.terminalMaxItemsPerPersona, 'snapshotLimits.terminalMaxItemsPerPersona', 0);
  assertSafeInt(limits.pageSize, 'snapshotLimits.pageSize', 1);
  assertSafeInt(limits.maxItemsPerSnapshot, 'snapshotLimits.maxItemsPerSnapshot', 0);
  assertSafeInt(limits.maxBytesPerSnapshot, 'snapshotLimits.maxBytesPerSnapshot', 0);
}

function assertPersonaIds(personaIds: readonly PersonaId[]): void {
  if (!Array.isArray(personaIds) || personaIds.length === 0) {
    invalid('personaIds', 'must contain at least one PersonaId');
  }
  const seen = new Set<string>();
  for (const personaId of personaIds) {
    if (!isPersonaId(personaId)) invalid('personaIds', 'must contain valid PersonaIds');
    if (seen.has(personaId)) invalid('personaIds', 'must not contain duplicates');
    seen.add(personaId);
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function rowOf(raw: RawEventRow): EventSnapshotRow {
  if (raw.sequence === null) {
    throw new PersistenceError('db_error', 'event status sequence is missing', {
      details: { eventId: raw.event_id },
    });
  }
  return {
    eventId: raw.event_id as EventId,
    personaId: raw.persona_id as PersonaId,
    sessionId: raw.session_id === null ? null : (raw.session_id as SessionId),
    status: raw.status as EventStatus,
    statusReason: raw.status_reason === null ? null : (raw.status_reason as StatusReason),
    sequence: Number(raw.sequence),
    updatedAt: Number(raw.updated_at),
  };
}

function rowBytes(row: EventSnapshotRow): number {
  return Buffer.byteLength(JSON.stringify(row), 'utf8');
}

function oldestFirst(a: EventSnapshotRow, b: EventSnapshotRow): number {
  return a.updatedAt - b.updatedAt || a.eventId.localeCompare(b.eventId);
}

function readSnapshot(store: Store, input: ReadEventSnapshotInput): EventSnapshot {
  assertLimits(input.snapshotLimits);
  assertPersonaIds(input.personaIds);
  assertSafeInt(input.now, 'now', 0);

  const personaIds = [...input.personaIds];
  const ids = personaIds.map(() => '?');
  const cutoff = input.now - input.snapshotLimits.terminalMaxAgeMs;
  const active = [...NON_TERMINAL_EVENT_STATUSES];
  const activeIds = active.map(() => '?');
  const terminalIds = TERMINAL_EVENT_STATUSES.map(() => '?');

  return withRead(store, (tx: ReadTx) => {
    const hRows = allRows<HRow>(
      tx.prepare(
        `SELECT persona_id, last_sequence
           FROM event_notification_sequences
          WHERE persona_id IN (${placeholders(personaIds.length)})`,
      ),
      ...personaIds,
    );
    const hByPersona = new Map<string, number>();
    for (const row of hRows) hByPersona.set(String(row.persona_id), Number(row.last_sequence));

    const countRows = allRows<CountRow>(
      tx.prepare(
        `SELECT persona_id,
                SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS within_count,
                SUM(CASE WHEN updated_at < ? THEN 1 ELSE 0 END) AS older_count
           FROM events
          WHERE persona_id IN (${ids.join(', ')})
            AND status IN (${terminalIds.join(', ')})
          GROUP BY persona_id`,
      ),
      cutoff,
      cutoff,
      ...personaIds,
      ...TERMINAL_EVENT_STATUSES,
    );
    const countsByPersona = new Map<string, { within: number; older: number }>();
    for (const row of countRows) {
      countsByPersona.set(String(row.persona_id), {
        within: Number(row.within_count ?? 0),
        older: Number(row.older_count ?? 0),
      });
    }

    const rawRows = allRows<RawEventRow>(
      tx.prepare(
        `WITH latest AS (
           SELECT n.event_id, MAX(n.sequence) AS sequence
             FROM event_status_notifications n
            WHERE n.persona_id IN (${ids.join(', ')})
            GROUP BY n.event_id
         ),
         candidates AS (
           SELECT e.id AS event_id,
                  e.persona_id,
                  e.session_id,
                  e.status,
                  e.status_reason,
                  e.updated_at,
                  latest.sequence,
                  CASE WHEN e.status IN (${terminalIds.join(', ')}) THEN 1 ELSE 0 END AS is_terminal,
                  ROW_NUMBER() OVER (
                    PARTITION BY e.persona_id,
                                 CASE WHEN e.status IN (${terminalIds.join(', ')}) THEN 1 ELSE 0 END
                    ORDER BY e.updated_at DESC, e.id DESC
                  ) AS terminal_rank
             FROM events e
             LEFT JOIN latest ON latest.event_id = e.id
            WHERE e.persona_id IN (${ids.join(', ')})
              AND (
                e.status IN (${activeIds.join(', ')})
                OR (e.status IN (${terminalIds.join(', ')}) AND e.updated_at >= ?)
              )
         )
         SELECT event_id, persona_id, session_id, status, status_reason, updated_at,
                sequence, is_terminal
           FROM candidates
          WHERE is_terminal = 0 OR terminal_rank <= ?
          ORDER BY persona_id ASC, is_terminal ASC, updated_at DESC, event_id DESC`,
      ),
      ...personaIds,
      ...TERMINAL_EVENT_STATUSES,
      ...TERMINAL_EVENT_STATUSES,
      ...personaIds,
      ...active,
      ...TERMINAL_EVENT_STATUSES,
      cutoff,
      input.snapshotLimits.terminalMaxItemsPerPersona,
    );

    const rows = rawRows.map(rowOf);
    const activeRows = rows.filter((row) => row.status !== 'expired' && row.status !== 'rejected');
    let terminalRows = rows.filter((row) => row.status === 'expired' || row.status === 'rejected');

    if (activeRows.length > input.snapshotLimits.maxItemsPerSnapshot) {
      throw new PersistenceError(
        'snapshot_too_large',
        'active events exceed the snapshot item limit',
        { details: { maxItems: input.snapshotLimits.maxItemsPerSnapshot } },
      );
    }

    const terminalBudget = input.snapshotLimits.maxItemsPerSnapshot - activeRows.length;
    if (terminalRows.length > terminalBudget) {
      terminalRows = terminalRows
        .sort((a, b) => b.updatedAt - a.updatedAt || b.eventId.localeCompare(a.eventId))
        .slice(0, terminalBudget);
    }

    let totalBytes = activeRows.reduce((sum, row) => sum + rowBytes(row), 0);
    if (totalBytes > input.snapshotLimits.maxBytesPerSnapshot) {
      throw new PersistenceError(
        'snapshot_too_large',
        'active events exceed the snapshot byte limit',
        { details: { maxBytes: input.snapshotLimits.maxBytesPerSnapshot } },
      );
    }
    totalBytes += terminalRows.reduce((sum, row) => sum + rowBytes(row), 0);
    if (totalBytes > input.snapshotLimits.maxBytesPerSnapshot) {
      terminalRows = terminalRows.sort(oldestFirst);
      while (terminalRows.length > 0 && totalBytes > input.snapshotLimits.maxBytesPerSnapshot) {
        const removed = terminalRows.shift() as EventSnapshotRow;
        totalBytes -= rowBytes(removed);
      }
    }

    const personas: EventSnapshotPersona[] = personaIds.map((personaId) => {
      const personaActive = activeRows.filter((row) => row.personaId === personaId);
      const personaTerminal = terminalRows
        .filter((row) => row.personaId === personaId)
        .sort((a, b) => b.updatedAt - a.updatedAt || b.eventId.localeCompare(a.eventId));
      const counts = countsByPersona.get(personaId) ?? { within: 0, older: 0 };
      const h = hByPersona.get(personaId) ?? 0;
      for (const row of [...personaActive, ...personaTerminal]) {
        if (row.sequence > h) {
          throw new PersistenceError('db_error', 'event sequence exceeds the snapshot high-water', {
            details: { eventId: row.eventId },
          });
        }
      }
      return {
        personaId,
        h,
        members: [...personaActive, ...personaTerminal].map((row) => row.eventId),
        active: personaActive,
        terminal: personaTerminal,
        scope: {
          complete: true,
          terminalCutoffAt: cutoff,
          terminalItems: personaTerminal.length,
          olderTerminalOmitted: counts.within > personaTerminal.length || counts.older > 0,
        },
      };
    });

    return {
      now: input.now,
      limits: input.snapshotLimits,
      personas,
      totalItems: activeRows.length + terminalRows.length,
      totalBytes,
    };
  });
}

/** Materialize one bounded, read-only snapshot. No state survives the call. */
export function readEventSnapshot(store: Store, input: ReadEventSnapshotInput): EventSnapshot {
  return readSnapshot(store, input);
}

function encodeCursor(personaId: PersonaId, offset: number): string {
  return Buffer.from(JSON.stringify({ personaId, offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { personaId: PersonaId; offset: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
  } catch {
    invalid('cursor', 'is not a valid opaque cursor');
  }
  if (parsed === null || typeof parsed !== 'object') {
    invalid('cursor', 'is not a valid opaque cursor');
  }
  const value = parsed as Record<string, unknown>;
  if (!isPersonaId(value['personaId'])) invalid('cursor', 'is not a valid opaque cursor');
  if (typeof value['offset'] !== 'number' || !Number.isSafeInteger(value['offset'])) {
    invalid('cursor', 'is not a valid opaque cursor');
  }
  return { personaId: value['personaId'], offset: value['offset'] };
}

/**
 * Pure page slice over a materialized snapshot.
 *
 * The cursor is opaque and scoped to one Persona. It must be used with the same
 * snapshot object; no read is performed here and no transaction is held.
 */
export function pageEventSnapshot(
  snapshot: EventSnapshot,
  input: PageEventSnapshotInput,
): EventSnapshotPage {
  if (!isPersonaId(input.personaId)) invalid('personaId', 'must be a valid PersonaId');
  assertSafeInt(input.pageSize, 'pageSize', 1);
  const persona = snapshot.personas.find((item) => item.personaId === input.personaId);
  if (persona === undefined) invalid('personaId', 'is not part of this snapshot');
  const rows = [...persona.active, ...persona.terminal];
  let offset = 0;
  if (input.cursor !== undefined) {
    const decoded = decodeCursor(input.cursor);
    if (decoded.personaId !== input.personaId) {
      invalid('cursor', 'does not belong to this persona');
    }
    if (decoded.offset < 0 || decoded.offset > rows.length) {
      invalid('cursor', 'is outside this persona page range');
    }
    offset = decoded.offset;
  }
  const end = Math.min(offset + input.pageSize, rows.length);
  return {
    personaId: input.personaId,
    rows: rows.slice(offset, end),
    nextCursor: end < rows.length ? encodeCursor(input.personaId, end) : null,
    hasMore: end < rows.length,
  };
}
