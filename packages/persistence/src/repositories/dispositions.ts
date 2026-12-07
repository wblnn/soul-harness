/**
 * Explicit subscriber operations (E4): resync, DLQ skip/disposition and delete.
 *
 * Every operation requires an actor and a reason. Skip is recorded twice:
 * a disposition row releases the E3 DLQ pin, and an audit row preserves the
 * fact after retention later removes the notification and disposition rows.
 */

import type { PersonaId } from '@soul-harness/contracts';
import { isPersonaId } from '@soul-harness/contracts';

import { allRows, oneRow } from '../db/rows.js';
import type { Store } from '../db/store.js';
import { PersistenceError } from '../errors.js';
import { withWrite } from '../tx/coordinator.js';
import type { Tx } from '../tx/coordinator.js';
import type { NotificationCursorRow, NotificationSubscriberState } from './notifications.js';

export interface OperationAuthorization {
  readonly actor: string;
  readonly reason: string;
  readonly operationId?: string;
}

export interface ResyncSubscriberInput {
  readonly subscriberId: string;
  readonly personaId: PersonaId;
  readonly expectedGapThrough: number;
  readonly authorization: OperationAuthorization;
  readonly now: number;
}

export interface ResyncSubscriberResult {
  readonly state: NotificationSubscriberState;
  readonly cursorBefore: number;
  readonly cursorAfter: number;
  readonly gapFrom: number;
  readonly gapThrough: number;
}

export interface SkipDlqInput {
  readonly subscriberId: string;
  readonly personaId: PersonaId;
  readonly sequence: number;
  readonly authorization: OperationAuthorization;
  readonly now: number;
}

export interface SkipDlqResult {
  readonly state: NotificationSubscriberState;
  readonly cursorSequence: number;
  readonly disposition: 'skipped';
  readonly originalState: 'dead_letter';
}

export interface DeleteSubscriberInput {
  readonly subscriberId: string;
  readonly authorization: OperationAuthorization;
  readonly now: number;
}

export interface DeleteSubscriberResult {
  readonly state: NotificationSubscriberState;
}

const ID_MAX = 128;
const REASON_MAX = 500;

function invalid(field: string, rule: string): never {
  throw new PersistenceError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertId(value: unknown, field: string): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > ID_MAX ||
    value.trim() !== value
  ) {
    invalid(field, `must be a non-empty trimmed string of at most ${ID_MAX} characters`);
  }
}

function assertPersona(value: unknown): asserts value is PersonaId {
  if (!isPersonaId(value)) {
    invalid('personaId', 'must be a PersonaId');
  }
}

function assertSafeInt(value: unknown, field: string, min: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    invalid(field, `must be a safe integer >= ${min}`);
  }
}

function assertAuthorization(value: unknown): asserts value is OperationAuthorization {
  if (value === null || typeof value !== 'object') {
    invalid('authorization', 'is required');
  }
  const auth = value as OperationAuthorization;
  assertId(auth.actor, 'authorization.actor');
  if (
    typeof auth.reason !== 'string' ||
    auth.reason.length < 1 ||
    auth.reason.length > REASON_MAX
  ) {
    invalid(
      'authorization.reason',
      `must be a non-empty string of at most ${REASON_MAX} characters`,
    );
  }
  if (auth.operationId !== undefined) {
    assertId(auth.operationId, 'authorization.operationId');
  }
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

function selectState(tx: Tx, subscriberId: string): NotificationSubscriberState | null {
  const subscriber = oneRow<Record<string, unknown>>(
    tx.prepare(
      `SELECT subscriber_id, state, created_at, updated_at, disabled_at, disabled_reason, disconnected_at
         FROM event_notification_subscribers WHERE subscriber_id = ?`,
    ),
    subscriberId,
  );
  if (subscriber === undefined) {
    return null;
  }
  const cursors = allRows<Record<string, unknown>>(
    tx.prepare(
      `SELECT subscriber_id, persona_id, cursor_sequence, needs_resync, gap_from, gap_through, updated_at
         FROM event_notification_cursors WHERE subscriber_id = ? ORDER BY persona_id`,
    ),
    subscriberId,
  ).map(mapCursor);
  return {
    subscriber: {
      subscriberId: String(subscriber['subscriber_id']),
      state: subscriber['state'] as NotificationSubscriberState['subscriber']['state'],
      createdAt: Number(subscriber['created_at']),
      updatedAt: Number(subscriber['updated_at']),
      disabledAt: subscriber['disabled_at'] === null ? null : Number(subscriber['disabled_at']),
      disabledReason:
        subscriber['disabled_reason'] === null ? null : String(subscriber['disabled_reason']),
      disconnectedAt:
        subscriber['disconnected_at'] === null || subscriber['disconnected_at'] === undefined
          ? null
          : Number(subscriber['disconnected_at']),
    },
    cursors,
  };
}

function selectCursor(
  tx: Tx,
  subscriberId: string,
  personaId: PersonaId,
): NotificationCursorRow | null {
  const row = oneRow<Record<string, unknown>>(
    tx.prepare(
      `SELECT subscriber_id, persona_id, cursor_sequence, needs_resync, gap_from, gap_through, updated_at
         FROM event_notification_cursors WHERE subscriber_id = ? AND persona_id = ?`,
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
): { id: number; sequence: number } | null {
  const row = oneRow<{ id: number; sequence: number }>(
    tx.prepare(
      'SELECT id, sequence FROM event_status_notifications WHERE persona_id = ? AND sequence = ?',
    ),
    personaId,
    sequence,
  );
  return row === undefined ? null : { id: Number(row.id), sequence: Number(row.sequence) };
}

function audit(
  tx: Tx,
  input: {
    subscriberId: string;
    personaId: PersonaId | null;
    action: 'resync' | 'skip' | 'delete';
    authorization: OperationAuthorization;
    now: number;
    sequence?: number | null;
    originalState?: string | null;
    cursorBefore?: number | null;
    cursorAfter?: number | null;
    gapFrom?: number | null;
    gapThrough?: number | null;
  },
): void {
  tx.prepare(
    `INSERT INTO event_notification_subscriber_audits
       (subscriber_id, persona_id, action, actor, reason, happened_at, operation_id,
        sequence, original_state, cursor_before, cursor_after, gap_from, gap_through)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.subscriberId,
    input.personaId,
    input.action,
    input.authorization.actor,
    input.authorization.reason,
    input.now,
    input.authorization.operationId ?? null,
    input.sequence ?? null,
    input.originalState ?? null,
    input.cursorBefore ?? null,
    input.cursorAfter ?? null,
    input.gapFrom ?? null,
    input.gapThrough ?? null,
  );
}

function selectRetention(tx: Tx, personaId: PersonaId): number {
  const row = oneRow<{ pruned_through: number }>(
    tx.prepare('SELECT pruned_through FROM event_notification_retention WHERE persona_id = ?'),
    personaId,
  );
  return row === undefined ? 0 : Number(row.pruned_through);
}

function selectHighWater(tx: Tx, personaId: PersonaId): number {
  const row = oneRow<{ last_sequence: number }>(
    tx.prepare('SELECT last_sequence FROM event_notification_sequences WHERE persona_id = ?'),
    personaId,
  );
  if (row === undefined) {
    throw new PersistenceError('no_high_water', 'event status sequence high-water is missing');
  }
  return Number(row.last_sequence);
}

function hasUnresolvedDlq(tx: Tx, subscriberId: string): boolean {
  const row = oneRow<{ present: number }>(
    tx.prepare(
      `SELECT 1 AS present
         FROM event_notification_attempts a
        WHERE a.subscriber_id = ? AND a.state = 'dead_letter'
          AND NOT EXISTS (
            SELECT 1 FROM event_notification_dispositions d
             WHERE d.notification_id = a.notification_id
               AND d.subscriber_id = a.subscriber_id
          )
        LIMIT 1`,
    ),
    subscriberId,
  );
  return row !== undefined;
}

export function createDispositionRepository(store: Store) {
  return {
    /**
     * Resync a subscriber × Persona to the authoritative notification
     * high-water. The caller must name the gap it is resolving. The cursor
     * never moves below pruned_through and history is not replayed.
     */
    resyncSubscriber(input: ResyncSubscriberInput): ResyncSubscriberResult {
      assertId(input?.subscriberId, 'subscriberId');
      assertPersona(input?.personaId);
      assertSafeInt(input?.expectedGapThrough, 'expectedGapThrough', 1);
      assertSafeInt(input?.now, 'now', 0);
      assertAuthorization(input.authorization);

      return withWrite(store, (tx) => {
        const state = selectState(tx, input.subscriberId);
        if (state === null) {
          throw new PersistenceError('subscriber_not_found', 'subscriber does not exist');
        }
        if (state.subscriber.state === 'deleted') {
          throw new PersistenceError('invalid_argument', 'deleted subscriber cannot be resynced');
        }
        const cursor = selectCursor(tx, input.subscriberId, input.personaId);
        if (cursor === null) {
          throw new PersistenceError(
            'subscriber_not_found',
            'subscriber Persona cursor is missing',
          );
        }
        const pruned = selectRetention(tx, input.personaId);
        if (cursor.cursorSequence >= pruned) {
          throw new PersistenceError('no_gap', 'subscriber has no retention gap');
        }
        if (input.expectedGapThrough !== pruned) {
          throw new PersistenceError(
            'gap_mismatch',
            'expectedGapThrough does not match the live gap',
          );
        }
        const highWater = selectHighWater(tx, input.personaId);
        if (highWater < pruned) {
          throw new PersistenceError('no_high_water', 'high-water is below pruned_through');
        }

        const gapFrom = cursor.cursorSequence + 1;
        tx.prepare(
          `UPDATE event_notification_cursors
              SET cursor_sequence = ?, needs_resync = 0, gap_from = NULL, gap_through = NULL, updated_at = ?
            WHERE subscriber_id = ? AND persona_id = ?`,
        ).run(highWater, input.now, input.subscriberId, input.personaId);
        tx.prepare(
          `UPDATE event_notification_gaps
              SET resolved_at = ?
            WHERE subscriber_id = ? AND persona_id = ? AND resolved_at IS NULL`,
        ).run(input.now, input.subscriberId, input.personaId);
        tx.prepare(
          `UPDATE event_notification_subscribers
              SET state = 'active', disabled_at = NULL, disabled_reason = NULL, updated_at = ?
            WHERE subscriber_id = ?`,
        ).run(input.now, input.subscriberId);
        audit(tx, {
          subscriberId: input.subscriberId,
          personaId: input.personaId,
          action: 'resync',
          authorization: input.authorization,
          now: input.now,
          cursorBefore: cursor.cursorSequence,
          cursorAfter: highWater,
          gapFrom,
          gapThrough: pruned,
        });

        const after = selectState(tx, input.subscriberId);
        if (after === null) {
          throw new PersistenceError('db_error', 'resync did not produce a subscriber');
        }
        return {
          state: after,
          cursorBefore: cursor.cursorSequence,
          cursorAfter: highWater,
          gapFrom,
          gapThrough: pruned,
        };
      });
    },

    /**
     * Explicit human disposition of a dead-lettered sequence. The attempt stays
     * dead_letter; the disposition row releases the E3 pin, and the cursor moves
     * exactly one sequence. No automatic caller exists.
     */
    skipDlq(input: SkipDlqInput): SkipDlqResult {
      assertId(input?.subscriberId, 'subscriberId');
      assertPersona(input?.personaId);
      assertSafeInt(input?.sequence, 'sequence', 1);
      assertSafeInt(input?.now, 'now', 0);
      assertAuthorization(input.authorization);

      return withWrite(store, (tx) => {
        const state = selectState(tx, input.subscriberId);
        if (state === null) {
          throw new PersistenceError('subscriber_not_found', 'subscriber does not exist');
        }
        if (state.subscriber.state === 'deleted') {
          throw new PersistenceError('invalid_argument', 'deleted subscriber cannot skip');
        }
        const cursor = selectCursor(tx, input.subscriberId, input.personaId);
        if (cursor === null) {
          throw new PersistenceError(
            'subscriber_not_found',
            'subscriber Persona cursor is missing',
          );
        }
        if (cursor.cursorSequence + 1 !== input.sequence) {
          throw new PersistenceError('out_of_order', 'skip must address cursor + 1');
        }
        const notification = selectNotification(tx, input.personaId, input.sequence);
        if (notification === null) {
          throw new PersistenceError('not_found', 'notification does not exist');
        }
        const attempt = oneRow<{ state: string }>(
          tx.prepare(
            'SELECT state FROM event_notification_attempts WHERE notification_id = ? AND subscriber_id = ?',
          ),
          notification.id,
          input.subscriberId,
        );
        if (attempt === undefined || attempt.state !== 'dead_letter') {
          throw new PersistenceError(
            'not_dead_letter',
            'only a dead_letter sequence can be skipped',
          );
        }
        const disposed = oneRow<{ present: number }>(
          tx.prepare(
            `SELECT 1 AS present FROM event_notification_dispositions
              WHERE notification_id = ? AND subscriber_id = ?`,
          ),
          notification.id,
          input.subscriberId,
        );
        if (disposed !== undefined) {
          throw new PersistenceError('already_disposed', 'sequence already has a disposition');
        }

        tx.prepare(
          `INSERT INTO event_notification_dispositions
             (notification_id, subscriber_id, persona_id, sequence, disposition, actor, reason,
              disposed_at, original_state, operation_id)
           VALUES (?, ?, ?, ?, 'skipped', ?, ?, ?, 'dead_letter', ?)`,
        ).run(
          notification.id,
          input.subscriberId,
          input.personaId,
          input.sequence,
          input.authorization.actor,
          input.authorization.reason,
          input.now,
          input.authorization.operationId ?? null,
        );
        tx.prepare(
          `UPDATE event_notification_cursors
              SET cursor_sequence = ?, updated_at = ?
            WHERE subscriber_id = ? AND persona_id = ?`,
        ).run(input.sequence, input.now, input.subscriberId, input.personaId);
        audit(tx, {
          subscriberId: input.subscriberId,
          personaId: input.personaId,
          action: 'skip',
          authorization: input.authorization,
          now: input.now,
          sequence: input.sequence,
          originalState: 'dead_letter',
          cursorBefore: cursor.cursorSequence,
          cursorAfter: input.sequence,
        });

        const after = selectState(tx, input.subscriberId);
        if (after === null) {
          throw new PersistenceError('db_error', 'skip did not produce a subscriber');
        }
        return {
          state: after,
          cursorSequence: input.sequence,
          disposition: 'skipped' as const,
          originalState: 'dead_letter' as const,
        };
      });
    },

    /**
     * Delete is soft: rows and audit stay. Any unresolved DLQ blocks it; the
     * caller must dispose first. No automatic delete exists.
     */
    deleteSubscriber(input: DeleteSubscriberInput): DeleteSubscriberResult {
      assertId(input?.subscriberId, 'subscriberId');
      assertSafeInt(input?.now, 'now', 0);
      assertAuthorization(input.authorization);

      return withWrite(store, (tx) => {
        const state = selectState(tx, input.subscriberId);
        if (state === null) {
          throw new PersistenceError('subscriber_not_found', 'subscriber does not exist');
        }
        if (state.subscriber.state === 'deleted') {
          return { state };
        }
        if (hasUnresolvedDlq(tx, input.subscriberId)) {
          throw new PersistenceError(
            'unresolved_dlq',
            'subscriber has an unresolved DLQ; dispose it before delete',
          );
        }

        tx.prepare(
          `UPDATE event_notification_subscribers
              SET state = 'deleted', disabled_at = ?, disabled_reason = ?, updated_at = ?
            WHERE subscriber_id = ?`,
        ).run(input.now, input.authorization.reason, input.now, input.subscriberId);
        audit(tx, {
          subscriberId: input.subscriberId,
          personaId: null,
          action: 'delete',
          authorization: input.authorization,
          now: input.now,
        });
        const after = selectState(tx, input.subscriberId);
        if (after === null) {
          throw new PersistenceError('db_error', 'delete did not produce a subscriber');
        }
        return { state: after };
      });
    },
  };
}

export type DispositionRepository = ReturnType<typeof createDispositionRepository>;
