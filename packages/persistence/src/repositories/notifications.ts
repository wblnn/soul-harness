/**
 * Notification subscriber/cursor/attempt repository.
 *
 * E2 owns delivery state only. Notification rows are immutable here and are
 * never deleted; `event_notification_totals` is untouched (P-02).
 *
 * Claim ordering is exact: for a subscriber × Persona, only
 * cursor_sequence + 1 may be claimed. A claim writes a lease generation; ACK
 * and failure are accepted only for that generation.
 */

import type { EventId, EventStatus, PersonaId, StatusReason } from '@soul-harness/contracts';
import { isPersonaId } from '@soul-harness/contracts';

import { allRows, oneRow } from '../db/rows.js';
import { readDatabaseOf } from '../db/read.js';
import type { Store } from '../db/store.js';
import { PersistenceError } from '../errors.js';
import { withWrite } from '../tx/coordinator.js';
import type { Tx } from '../tx/coordinator.js';

export type NotificationSubscriberStateValue = 'active' | 'disabled' | 'deleted';
export type NotificationAttemptState = 'pending' | 'claimed' | 'delivered' | 'dead_letter';

export interface NotificationSubscriberRow {
  readonly subscriberId: string;
  readonly state: NotificationSubscriberStateValue;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly disabledAt: number | null;
  readonly disabledReason: string | null;
  readonly disconnectedAt: number | null;
}

export interface NotificationCursorRow {
  readonly subscriberId: string;
  readonly personaId: PersonaId;
  readonly cursorSequence: number;
  readonly needsResync: boolean;
  readonly gapFrom: number | null;
  readonly gapThrough: number | null;
  readonly updatedAt: number;
}

export interface NotificationSubscriberState {
  readonly subscriber: NotificationSubscriberRow;
  readonly cursors: readonly NotificationCursorRow[];
}

export interface NotificationSubscriptionRef {
  readonly subscriberId: string;
  readonly personaId: PersonaId;
  readonly cursorSequence: number;
}

export interface NotificationRow {
  readonly id: number;
  readonly personaId: PersonaId;
  readonly eventId: EventId;
  readonly sequence: number;
  readonly status: EventStatus;
  readonly statusReason: StatusReason | null;
  readonly createdAt: number;
}

export interface NotificationClaim {
  readonly notificationId: number;
  readonly subscriberId: string;
  readonly personaId: PersonaId;
  readonly eventId: EventId;
  readonly sequence: number;
  readonly status: EventStatus;
  readonly statusReason: StatusReason | null;
  readonly createdAt: number;
  readonly attempt: number;
  readonly generation: number;
  readonly leaseExpiresAt: number;
}

export type ClaimNotificationResult =
  | { readonly status: 'claimed'; readonly claim: NotificationClaim }
  | {
      readonly status: 'idle';
      readonly reason:
        | 'not_registered'
        | 'not_active'
        | 'disconnected'
        | 'needs_resync'
        | 'lease_active'
        | 'backoff'
        | 'no_notification'
        | 'dead_letter';
    };

export type AcknowledgeNotificationResult =
  | { readonly status: 'acked'; readonly cursorSequence: number }
  | { readonly status: 'already_acked'; readonly cursorSequence: number }
  | {
      readonly status: 'rejected';
      readonly reason:
        'not_found' | 'not_claimed' | 'stale_generation' | 'stale_owner' | 'out_of_order';
    };

export type FailNotificationAttemptResult =
  | {
      readonly status: 'retry_scheduled';
      readonly attempts: number;
      readonly nextAttemptAt: number;
      readonly generation: number;
    }
  | {
      readonly status: 'dead_letter';
      readonly attempts: number;
      readonly generation: number;
    }
  | {
      readonly status: 'rejected';
      readonly reason: 'not_found' | 'not_claimed' | 'stale_generation' | 'stale_owner';
    };

export interface RegisterNotificationSubscriberInput {
  readonly subscriberId: string;
  readonly personaIds: readonly PersonaId[];
  readonly registeredAt: number;
}

export interface ClaimNextNotificationInput {
  readonly subscriberId: string;
  readonly personaId: PersonaId;
  readonly owner: string;
  readonly now: number;
  readonly leaseMs: number;
  readonly maxAttempts: number;
}

export interface AcknowledgeNotificationInput {
  readonly subscriberId: string;
  readonly personaId: PersonaId;
  readonly sequence: number;
  readonly generation: number;
  readonly owner?: string;
  readonly now: number;
}

export interface FailNotificationAttemptInput {
  readonly subscriberId: string;
  readonly personaId: PersonaId;
  readonly sequence: number;
  readonly generation: number;
  readonly owner?: string;
  readonly now: number;
  readonly maxAttempts: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
  readonly errorCode?: string;
}

const SUBSCRIBER_ID_MAX = 128;
const OWNER_ID_MAX = 128;

function invalid(field: string, rule: string): never {
  throw new PersistenceError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertSubscriberId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > SUBSCRIBER_ID_MAX ||
    value.trim() !== value
  ) {
    invalid(
      'subscriberId',
      `must be a non-empty trimmed string of at most ${SUBSCRIBER_ID_MAX} characters`,
    );
  }
}

function assertOwner(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > OWNER_ID_MAX ||
    value.trim() !== value
  ) {
    invalid('owner', `must be a non-empty trimmed string of at most ${OWNER_ID_MAX} characters`);
  }
}

function assertSafeInt(value: unknown, field: string, min: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    invalid(field, `must be a safe integer >= ${min}`);
  }
}

function assertPositiveInt(value: unknown, field: string): asserts value is number {
  assertSafeInt(value, field, 1);
}

function assertPersona(value: unknown): asserts value is PersonaId {
  if (!isPersonaId(value)) {
    invalid('personaId', 'must be a PersonaId');
  }
}

function mapSubscriber(row: Record<string, unknown>): NotificationSubscriberRow {
  return {
    subscriberId: String(row['subscriber_id']),
    state: row['state'] as NotificationSubscriberStateValue,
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

function mapCursor(row: Record<string, unknown>): NotificationCursorRow {
  return {
    subscriberId: String(row['subscriber_id']),
    personaId: String(row['persona_id']) as PersonaId,
    cursorSequence: Number(row['cursor_sequence']),
    needsResync: Number(row['needs_resync']) !== 0,
    gapFrom: row['gap_from'] === null ? null : Number(row['gap_from']),
    gapThrough: row['gap_through'] === null ? null : Number(row['gap_through']),
    updatedAt: Number(row['updated_at']),
  };
}

function selectSubscriber(tx: Tx, subscriberId: string): NotificationSubscriberRow | null {
  const row = oneRow<Record<string, unknown>>(
    tx.prepare(
      'SELECT subscriber_id, state, created_at, updated_at, disabled_at, disabled_reason, disconnected_at ' +
        'FROM event_notification_subscribers WHERE subscriber_id = ?',
    ),
    subscriberId,
  );
  return row === undefined ? null : mapSubscriber(row);
}

function selectCursors(tx: Tx, subscriberId: string): NotificationCursorRow[] {
  return allRows<Record<string, unknown>>(
    tx.prepare(
      `SELECT subscriber_id, persona_id, cursor_sequence, needs_resync, gap_from, gap_through, updated_at
         FROM event_notification_cursors
        WHERE subscriber_id = ?
        ORDER BY persona_id`,
    ),
    subscriberId,
  ).map((row) => mapCursor(row));
}

function selectCursor(
  tx: Tx,
  subscriberId: string,
  personaId: PersonaId,
): NotificationCursorRow | null {
  const row = oneRow<Record<string, unknown>>(
    tx.prepare(
      `SELECT subscriber_id, persona_id, cursor_sequence, needs_resync, gap_from, gap_through, updated_at
         FROM event_notification_cursors
        WHERE subscriber_id = ? AND persona_id = ?`,
    ),
    subscriberId,
    personaId,
  );
  return row === undefined ? null : mapCursor(row);
}

function selectNotification(
  tx: Tx,
  personaId: PersonaId,
  sequence: number,
): NotificationRow | null {
  const row = oneRow<Record<string, unknown>>(
    tx.prepare(
      `SELECT id, persona_id, event_id, sequence, status, status_reason, created_at
         FROM event_status_notifications
        WHERE persona_id = ? AND sequence = ?`,
    ),
    personaId,
    sequence,
  );
  if (row === undefined) {
    return null;
  }
  return {
    id: Number(row['id']),
    personaId: String(row['persona_id']) as PersonaId,
    eventId: String(row['event_id']) as EventId,
    sequence: Number(row['sequence']),
    status: row['status'] as EventStatus,
    statusReason: row['status_reason'] === null ? null : (row['status_reason'] as StatusReason),
    createdAt: Number(row['created_at']),
  };
}

function selectAttempt(
  tx: Tx,
  notificationId: number,
  subscriberId: string,
): Record<string, unknown> | null {
  const row = oneRow<Record<string, unknown>>(
    tx.prepare(
      `SELECT notification_id, subscriber_id, state, attempts, lease_owner,
              lease_generation, lease_expires_at, next_attempt_at, last_error, updated_at
         FROM event_notification_attempts
        WHERE notification_id = ? AND subscriber_id = ?`,
    ),
    notificationId,
    subscriberId,
  );
  return row ?? null;
}

function backoffAt(baseMs: number, maxMs: number, attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 30);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

export function createNotificationRepository(store: Store) {
  return {
    /**
     * A.1: register a new subscriber and initialize one cursor per explicitly
     * named Persona from that Persona's current sequence high-water. Existing
     * subscribers are never reset here; E4 owns enable/resync.
     */
    registerSubscriber(input: RegisterNotificationSubscriberInput): NotificationSubscriberState {
      assertSubscriberId(input?.subscriberId);
      assertSafeInt(input?.registeredAt, 'registeredAt', 0);
      if (!Array.isArray(input.personaIds) || input.personaIds.length === 0) {
        invalid('personaIds', 'must contain at least one PersonaId');
      }
      const personaIds = input.personaIds.slice();
      for (const personaId of personaIds) {
        assertPersona(personaId);
      }
      if (new Set(personaIds).size !== personaIds.length) {
        invalid('personaIds', 'must not contain duplicates');
      }

      return withWrite(store, (tx) => {
        if (selectSubscriber(tx, input.subscriberId) !== null) {
          throw new PersistenceError('subscriber_exists', 'subscriber is already registered', {
            details: { subscriberId: input.subscriberId },
          });
        }

        tx.prepare(
          `INSERT INTO event_notification_subscribers
             (subscriber_id, state, created_at, updated_at, disabled_at, disabled_reason)
           VALUES (?, 'active', ?, ?, NULL, NULL)`,
        ).run(input.subscriberId, input.registeredAt, input.registeredAt);

        for (const personaId of personaIds) {
          const high = oneRow<{ last_sequence: number }>(
            tx.prepare(
              'SELECT last_sequence FROM event_notification_sequences WHERE persona_id = ?',
            ),
            personaId,
          );
          const cursor = high === undefined ? 0 : Number(high.last_sequence);
          tx.prepare(
            `INSERT INTO event_notification_cursors
               (subscriber_id, persona_id, cursor_sequence, needs_resync, gap_from, gap_through, updated_at)
             VALUES (?, ?, ?, 0, NULL, NULL, ?)`,
          ).run(input.subscriberId, personaId, cursor, input.registeredAt);
        }

        const subscriber = selectSubscriber(tx, input.subscriberId);
        if (subscriber === null) {
          throw new PersistenceError('db_error', 'subscriber registration did not produce a row');
        }
        return { subscriber, cursors: selectCursors(tx, input.subscriberId) };
      });
    },

    getSubscriberState(subscriberId: string): NotificationSubscriberState | null {
      assertSubscriberId(subscriberId);
      const db = readDatabaseOf(store);
      const row = oneRow<Record<string, unknown>>(
        db.prepare(
          'SELECT subscriber_id, state, created_at, updated_at, disabled_at, disabled_reason, disconnected_at ' +
            'FROM event_notification_subscribers WHERE subscriber_id = ?',
        ),
        subscriberId,
      );
      if (row === undefined) {
        return null;
      }
      const cursors = allRows<Record<string, unknown>>(
        db.prepare(
          `SELECT subscriber_id, persona_id, cursor_sequence, needs_resync, gap_from, gap_through, updated_at
             FROM event_notification_cursors
            WHERE subscriber_id = ?
            ORDER BY persona_id`,
        ),
        subscriberId,
      ).map((cursor) => mapCursor(cursor));
      return { subscriber: mapSubscriber(row), cursors };
    },

    /** Active subscriber × Persona pairs; used by the Runtime dispatcher. */
    listActiveSubscriptions(): NotificationSubscriptionRef[] {
      const rows = allRows<Record<string, unknown>>(
        readDatabaseOf(store).prepare(
          `SELECT s.subscriber_id, c.persona_id, c.cursor_sequence
             FROM event_notification_subscribers s
             JOIN event_notification_cursors c ON c.subscriber_id = s.subscriber_id
            WHERE s.state = 'active'
            ORDER BY s.subscriber_id, c.persona_id`,
        ),
      );
      return rows.map((value) => ({
        subscriberId: String(value['subscriber_id']),
        personaId: String(value['persona_id']) as PersonaId,
        cursorSequence: Number(value['cursor_sequence']),
      }));
    },

    /**
     * Claim only cursor+1. A live lease blocks a second claim for the pair; an
     * expired claim is re-issued with a new generation. Dead-letter blocks the
     * pair and never advances the cursor.
     */
    claimNext(input: ClaimNextNotificationInput): ClaimNotificationResult {
      assertSubscriberId(input?.subscriberId);
      assertPersona(input?.personaId);
      assertOwner(input?.owner);
      assertSafeInt(input?.now, 'now', 0);
      assertPositiveInt(input?.leaseMs, 'leaseMs');
      assertPositiveInt(input?.maxAttempts, 'maxAttempts');

      return withWrite(store, (tx) => {
        const subscriber = selectSubscriber(tx, input.subscriberId);
        if (subscriber === null) {
          return { status: 'idle', reason: 'not_registered' } as const;
        }
        if (subscriber.state !== 'active') {
          return { status: 'idle', reason: 'not_active' } as const;
        }
        if (subscriber.disconnectedAt !== null) {
          return { status: 'idle', reason: 'disconnected' } as const;
        }

        const cursor = selectCursor(tx, input.subscriberId, input.personaId);
        if (cursor === null) {
          return { status: 'idle', reason: 'not_registered' } as const;
        }
        if (cursor.needsResync) {
          return { status: 'idle', reason: 'needs_resync' } as const;
        }

        const live = oneRow<{ present: number }>(
          tx.prepare(
            `SELECT 1 AS present
               FROM event_notification_attempts a
               JOIN event_status_notifications n ON n.id = a.notification_id
              WHERE a.subscriber_id = ?
                AND n.persona_id = ?
                AND a.state = 'claimed'
                AND (a.lease_expires_at IS NULL OR a.lease_expires_at > ?)
              LIMIT 1`,
          ),
          input.subscriberId,
          input.personaId,
          input.now,
        );
        if (live !== undefined) {
          return { status: 'idle', reason: 'lease_active' } as const;
        }

        const sequence = cursor.cursorSequence + 1;
        const notification = selectNotification(tx, input.personaId, sequence);
        if (notification === null) {
          return { status: 'idle', reason: 'no_notification' } as const;
        }

        const attempt = selectAttempt(tx, notification.id, input.subscriberId);
        if (attempt !== null) {
          const state = String(attempt['state']) as NotificationAttemptState;
          if (state === 'dead_letter') {
            return { status: 'idle', reason: 'dead_letter' } as const;
          }
          if (state === 'delivered') {
            return { status: 'idle', reason: 'no_notification' } as const;
          }
          const nextAttemptAt =
            attempt['next_attempt_at'] === null ? null : Number(attempt['next_attempt_at']);
          if (state === 'pending' && nextAttemptAt !== null && nextAttemptAt > input.now) {
            return { status: 'idle', reason: 'backoff' } as const;
          }
        }

        const previousAttempts = attempt === null ? 0 : Number(attempt['attempts']);
        if (previousAttempts >= input.maxAttempts) {
          if (attempt !== null) {
            tx.prepare(
              `UPDATE event_notification_attempts
                  SET state = 'dead_letter', lease_owner = NULL, lease_expires_at = NULL,
                      next_attempt_at = NULL, updated_at = ?
                WHERE notification_id = ? AND subscriber_id = ?`,
            ).run(input.now, notification.id, input.subscriberId);
          }
          return { status: 'idle', reason: 'dead_letter' } as const;
        }

        const attempts = previousAttempts + 1;
        const generation = (attempt === null ? 0 : Number(attempt['lease_generation'])) + 1;
        const leaseExpiresAt = input.now + input.leaseMs;
        if (!Number.isSafeInteger(leaseExpiresAt)) {
          invalid('leaseMs', 'produces an unsafe lease expiry');
        }

        if (attempt === null) {
          tx.prepare(
            `INSERT INTO event_notification_attempts
               (notification_id, subscriber_id, state, attempts, lease_owner,
                lease_generation, lease_expires_at, next_attempt_at, last_error, updated_at)
             VALUES (?, ?, 'claimed', ?, ?, ?, ?, NULL, NULL, ?)`,
          ).run(
            notification.id,
            input.subscriberId,
            attempts,
            input.owner,
            generation,
            leaseExpiresAt,
            input.now,
          );
        } else {
          const changed = tx
            .prepare(
              `UPDATE event_notification_attempts
                  SET state = 'claimed', attempts = ?, lease_owner = ?, lease_generation = ?,
                      lease_expires_at = ?, next_attempt_at = NULL, last_error = NULL, updated_at = ?
                WHERE notification_id = ? AND subscriber_id = ?
                  AND state IN ('pending','claimed')`,
            )
            .run(
              attempts,
              input.owner,
              generation,
              leaseExpiresAt,
              input.now,
              notification.id,
              input.subscriberId,
            ).changes;
          if (Number(changed) !== 1) {
            return { status: 'idle', reason: 'lease_active' } as const;
          }
        }

        return {
          status: 'claimed',
          claim: {
            notificationId: notification.id,
            subscriberId: input.subscriberId,
            personaId: notification.personaId,
            eventId: notification.eventId,
            sequence: notification.sequence,
            status: notification.status,
            statusReason: notification.statusReason,
            createdAt: notification.createdAt,
            attempt: attempts,
            generation,
            leaseExpiresAt,
          },
        } as const;
      });
    },

    /**
     * A.3: ACK, lease release and contiguous cursor advance share one
     * transaction. Only cursor+1 can advance; a repeated ACK is idempotent.
     */
    acknowledge(input: AcknowledgeNotificationInput): AcknowledgeNotificationResult {
      assertSubscriberId(input?.subscriberId);
      assertPersona(input?.personaId);
      assertSafeInt(input?.sequence, 'sequence', 1);
      assertSafeInt(input?.generation, 'generation', 1);
      assertSafeInt(input?.now, 'now', 0);
      if (input.owner !== undefined) {
        assertOwner(input.owner);
      }

      return withWrite(store, (tx) => {
        const cursor = selectCursor(tx, input.subscriberId, input.personaId);
        if (cursor === null) {
          return { status: 'rejected', reason: 'not_found' } as const;
        }
        const notification = selectNotification(tx, input.personaId, input.sequence);
        if (notification === null) {
          return { status: 'rejected', reason: 'not_found' } as const;
        }
        if (cursor.cursorSequence >= input.sequence) {
          return {
            status: 'already_acked',
            cursorSequence: cursor.cursorSequence,
          } as const;
        }

        const attempt = selectAttempt(tx, notification.id, input.subscriberId);
        if (attempt === null || String(attempt['state']) !== 'claimed') {
          return { status: 'rejected', reason: 'not_claimed' } as const;
        }
        if (Number(attempt['lease_generation']) !== input.generation) {
          return { status: 'rejected', reason: 'stale_generation' } as const;
        }
        if (input.owner !== undefined && String(attempt['lease_owner']) !== input.owner) {
          return { status: 'rejected', reason: 'stale_owner' } as const;
        }
        if (cursor.cursorSequence + 1 !== input.sequence) {
          return { status: 'rejected', reason: 'out_of_order' } as const;
        }

        const changed = tx
          .prepare(
            `UPDATE event_notification_attempts
                SET state = 'delivered', lease_owner = NULL, lease_expires_at = NULL,
                    next_attempt_at = NULL, updated_at = ?
              WHERE notification_id = ? AND subscriber_id = ?
                AND state = 'claimed' AND lease_generation = ?`,
          )
          .run(input.now, notification.id, input.subscriberId, input.generation).changes;
        if (Number(changed) !== 1) {
          return { status: 'rejected', reason: 'not_claimed' } as const;
        }

        tx.prepare(
          `UPDATE event_notification_cursors
              SET cursor_sequence = ?, updated_at = ?
            WHERE subscriber_id = ? AND persona_id = ?`,
        ).run(input.sequence, input.now, input.subscriberId, input.personaId);

        return { status: 'acked', cursorSequence: input.sequence } as const;
      });
    },

    /**
     * Failure releases the lease and schedules the same sequence again. At the
     * configured attempt ceiling the attempt becomes dead_letter; cursor stays
     * put and the pair is paused by claimNext.
     */
    failAttempt(input: FailNotificationAttemptInput): FailNotificationAttemptResult {
      assertSubscriberId(input?.subscriberId);
      assertPersona(input?.personaId);
      assertSafeInt(input?.sequence, 'sequence', 1);
      assertSafeInt(input?.generation, 'generation', 1);
      assertSafeInt(input?.now, 'now', 0);
      assertPositiveInt(input?.maxAttempts, 'maxAttempts');
      assertSafeInt(input?.retryBaseMs, 'retryBaseMs', 0);
      assertSafeInt(input?.retryMaxMs, 'retryMaxMs', input.retryBaseMs);
      if (input.owner !== undefined) {
        assertOwner(input.owner);
      }
      if (input.errorCode !== undefined && input.errorCode.length > 200) {
        invalid('errorCode', 'must be at most 200 characters');
      }

      return withWrite(store, (tx) => {
        const notification = selectNotification(tx, input.personaId, input.sequence);
        if (notification === null) {
          return { status: 'rejected', reason: 'not_found' } as const;
        }
        const attempt = selectAttempt(tx, notification.id, input.subscriberId);
        if (attempt === null || String(attempt['state']) !== 'claimed') {
          return { status: 'rejected', reason: 'not_claimed' } as const;
        }
        if (Number(attempt['lease_generation']) !== input.generation) {
          return { status: 'rejected', reason: 'stale_generation' } as const;
        }
        if (input.owner !== undefined && String(attempt['lease_owner']) !== input.owner) {
          return { status: 'rejected', reason: 'stale_owner' } as const;
        }

        const attempts = Number(attempt['attempts']);
        if (attempts >= input.maxAttempts) {
          tx.prepare(
            `UPDATE event_notification_attempts
                SET state = 'dead_letter', lease_owner = NULL, lease_expires_at = NULL,
                    next_attempt_at = NULL, last_error = ?, updated_at = ?
              WHERE notification_id = ? AND subscriber_id = ?
                AND state = 'claimed' AND lease_generation = ?`,
          ).run(
            input.errorCode ?? null,
            input.now,
            notification.id,
            input.subscriberId,
            input.generation,
          );
          return { status: 'dead_letter', attempts, generation: input.generation } as const;
        }

        const nextAttemptAt = input.now + backoffAt(input.retryBaseMs, input.retryMaxMs, attempts);
        const changed = tx
          .prepare(
            `UPDATE event_notification_attempts
                SET state = 'pending', lease_owner = NULL, lease_expires_at = NULL,
                    next_attempt_at = ?, last_error = ?, updated_at = ?
              WHERE notification_id = ? AND subscriber_id = ?
                AND state = 'claimed' AND lease_generation = ?`,
          )
          .run(
            nextAttemptAt,
            input.errorCode ?? null,
            input.now,
            notification.id,
            input.subscriberId,
            input.generation,
          ).changes;
        if (Number(changed) !== 1) {
          return { status: 'rejected', reason: 'not_claimed' } as const;
        }
        return {
          status: 'retry_scheduled',
          attempts,
          nextAttemptAt,
          generation: input.generation,
        } as const;
      });
    },
  };
}

export type NotificationRepository = ReturnType<typeof createNotificationRepository>;
