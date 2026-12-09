/**
 * E6 management reads: bounded subscriber listing and unresolved DLQ listing.
 *
 * Both are read-only. DLQ entries deliberately expose no notification body.
 */

import type { EventId, PersonaId } from '@soul-harness/contracts';
import { isPersonaId } from '@soul-harness/contracts';

import { allRows } from '../db/rows.js';
import { readDatabaseOf } from '../db/read.js';
import type { Store } from '../db/store.js';
import { PersistenceError } from '../errors.js';
import type {
  NotificationSubscriberRow,
  NotificationSubscriberStateValue,
} from './notifications.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface ListSubscribersInput {
  readonly state?: NotificationSubscriberStateValue;
  readonly personaId?: PersonaId;
  readonly limit?: number;
  readonly after?: string;
}

export interface ListSubscribersResult {
  readonly subscribers: readonly NotificationSubscriberRow[];
  readonly nextCursor: string | null;
}

export interface ListDlqInput {
  readonly subscriberId: string;
  readonly personaId?: PersonaId;
  readonly limit?: number;
}

export interface DeadLetterEntry {
  readonly notificationId: number;
  readonly personaId: PersonaId;
  readonly eventId: EventId;
  readonly sequence: number;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly updatedAt: number;
}

export interface ListDlqResult {
  readonly entries: readonly DeadLetterEntry[];
}

export interface NotificationReadRepository {
  listSubscribers(input?: ListSubscribersInput): ListSubscribersResult;
  listDlq(input: ListDlqInput): ListDlqResult;
}

function invalid(field: string, rule: string): never {
  throw new PersistenceError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertSubscriberId(value: unknown, field = 'subscriberId'): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    value.trim() !== value
  ) {
    invalid(field, 'must be a non-empty trimmed string of at most 128 characters');
  }
}

function resolveLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) {
    invalid('limit', `must be a safe integer between 1 and ${MAX_LIMIT}`);
  }
  return value;
}

function mapSubscriber(row: Record<string, unknown>): NotificationSubscriberRow {
  return {
    subscriberId: String(row['subscriber_id']),
    state: String(row['state']) as NotificationSubscriberStateValue,
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
    disabledAt: row['disabled_at'] === null ? null : Number(row['disabled_at']),
    disabledReason: row['disabled_reason'] === null ? null : String(row['disabled_reason']),
    disconnectedAt:
      row['disconnected_at'] === null || row['disconnected_at'] === undefined
        ? null
        : Number(row['disconnected_at']),
  };
}

export function createNotificationReadRepository(store: Store): NotificationReadRepository {
  return {
    listSubscribers(input: ListSubscribersInput = {}): ListSubscribersResult {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      const limit = resolveLimit(input.limit);
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (input.state !== undefined) {
        if (!['active', 'disabled', 'deleted'].includes(input.state)) {
          invalid('state', 'must be active, disabled or deleted');
        }
        clauses.push('s.state = ?');
        params.push(input.state);
      }
      if (input.personaId !== undefined) {
        if (!isPersonaId(input.personaId)) invalid('personaId', 'must be a PersonaId');
        clauses.push(
          'EXISTS (SELECT 1 FROM event_notification_cursors c WHERE c.subscriber_id = s.subscriber_id AND c.persona_id = ?)',
        );
        params.push(input.personaId);
      }
      if (input.after !== undefined) {
        assertSubscriberId(input.after, 'after');
        clauses.push('s.subscriber_id > ?');
        params.push(input.after);
      }
      const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`;
      const rows = allRows<Record<string, unknown>>(
        readDatabaseOf(store).prepare(
          `SELECT s.subscriber_id, s.state, s.created_at, s.updated_at,
                  s.disabled_at, s.disabled_reason, s.disconnected_at
             FROM event_notification_subscribers s
             ${where}
            ORDER BY s.subscriber_id ASC
            LIMIT ?`,
        ),
        ...params,
        limit + 1,
      );
      const hasMore = rows.length > limit;
      const subscribers = rows.slice(0, limit).map(mapSubscriber);
      return {
        subscribers,
        nextCursor: hasMore ? (subscribers.at(-1)?.subscriberId ?? null) : null,
      };
    },

    listDlq(input: ListDlqInput): ListDlqResult {
      if (input === null || typeof input !== 'object') invalid('input', 'is required');
      assertSubscriberId(input.subscriberId);
      const limit = resolveLimit(input.limit);
      const clauses = [
        'a.subscriber_id = ?',
        "a.state = 'dead_letter'",
        `NOT EXISTS (
           SELECT 1 FROM event_notification_dispositions d
            WHERE d.notification_id = a.notification_id AND d.subscriber_id = a.subscriber_id
         )`,
      ];
      const params: Array<string | number> = [input.subscriberId];
      if (input.personaId !== undefined) {
        if (!isPersonaId(input.personaId)) invalid('personaId', 'must be a PersonaId');
        clauses.push('n.persona_id = ?');
        params.push(input.personaId);
      }
      const rows = allRows<Record<string, unknown>>(
        readDatabaseOf(store).prepare(
          `SELECT n.id AS notification_id, n.persona_id, n.event_id, n.sequence,
                  a.attempts, a.last_error, a.updated_at
             FROM event_notification_attempts a
             JOIN event_status_notifications n ON n.id = a.notification_id
            WHERE ${clauses.join(' AND ')}
            ORDER BY n.persona_id ASC, n.sequence ASC
            LIMIT ?`,
        ),
        ...params,
        limit,
      );
      return {
        entries: rows.map((row) => ({
          notificationId: Number(row['notification_id']),
          personaId: String(row['persona_id']) as PersonaId,
          eventId: String(row['event_id']) as EventId,
          sequence: Number(row['sequence']),
          attempts: Number(row['attempts']),
          lastError: row['last_error'] === null ? null : String(row['last_error']),
          updatedAt: Number(row['updated_at']),
        })),
      };
    },
  };
}
