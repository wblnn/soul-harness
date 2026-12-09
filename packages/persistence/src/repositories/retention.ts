/**
 * Notification retention and subscriber lifecycle (E3).
 *
 * Cleanup is an atomic, prefix-only operation. A notification row and its
 * attempt rows are deleted only when every active cursor and every unresolved
 * dead-letter sequence proves that the sequence is safe. `pruned_through` is
 * the authoritative gap fact; gap audit rows are evidence, never a second
 * authority.
 */

import type { PersonaId } from '@soul-harness/contracts';
import { isPersonaId } from '@soul-harness/contracts';

import { allRows, oneRow } from '../db/rows.js';
import { readDatabaseOf } from '../db/read.js';
import type { Store } from '../db/store.js';
import { PersistenceError } from '../errors.js';
import type { StatementSource } from '../db/rows.js';
import { withWrite } from '../tx/coordinator.js';
import type { Tx } from '../tx/coordinator.js';
import type { NotificationCursorRow, NotificationSubscriberState } from './notifications.js';

export type CleanupBlockReason =
  'no_notifications' | 'up_to_date' | 'active_pin' | 'dlq_pin' | 'ttl' | 'batch_cap';

export interface CleanupPlan {
  readonly personaId: PersonaId;
  readonly prunedThrough: number;
  readonly candidate: number;
  readonly highWater: number | null;
  readonly ttlCandidate: number;
  readonly activeCursor: number | null;
  readonly dlqSequence: number | null;
  readonly reasons: readonly CleanupBlockReason[];
}

export interface CleanupReport {
  readonly plan: CleanupPlan;
  readonly advanced: boolean;
  readonly deleted: number;
  readonly attemptsDeleted: number;
  readonly gapsMarked: number;
  readonly totalRows: number;
}

export interface CleanupInput {
  readonly personaId: PersonaId;
  readonly now: number;
  readonly ttlMs: number;
  readonly maxRows: number;
  /** Optional prior plan. Revalidated against the live transaction boundary. */
  readonly candidate?: number;
}

export interface DisableSubscriberInput {
  readonly subscriberId: string;
  readonly disabledAt: number;
  /** Defaults to `system` for legacy callers; E4 passes it explicitly. */
  readonly actor?: string;
  readonly reason: string;
  /** D-C grace period; only automatic disconnect disables carry it. */
  readonly graceMs?: number;
  /** Transport close code/reason summary; only automatic disconnect disables carry it. */
  readonly closeCode?: string;
  readonly operationId?: string;
}

export interface EnableSubscriberInput {
  readonly subscriberId: string;
  readonly enabledAt: number;
  readonly actor: string;
  readonly reason: string;
  readonly operationId?: string;
}

export interface RecordSubscriberDisconnectInput {
  readonly subscriberId: string;
  readonly disconnectedAt: number;
}

export interface DisconnectedActiveSubscriber {
  readonly subscriberId: string;
  readonly disconnectedAt: number;
}

export interface EnableSubscriberResult {
  readonly state: NotificationSubscriberState;
  readonly gaps: readonly NotificationCursorRow[];
}

const REASON_MAX = 200;

function invalid(field: string, rule: string): never {
  throw new PersistenceError('invalid_argument', `${field} ${rule}`, { details: { field } });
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

function assertSubscriberId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    value.trim() !== value
  ) {
    invalid('subscriberId', 'must be a non-empty trimmed string of at most 128 characters');
  }
}

function assertActor(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    value.trim() !== value
  ) {
    invalid('actor', 'must be a non-empty trimmed string of at most 128 characters');
  }
}

function assertReason(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > REASON_MAX) {
    invalid('reason', `must be a non-empty string of at most ${REASON_MAX} characters`);
  }
}

function assertOptionalOperationId(value: unknown): asserts value is string | undefined {
  if (
    value !== undefined &&
    (typeof value !== 'string' || value.length < 1 || value.length > 128 || value.trim() !== value)
  ) {
    invalid('operationId', 'must be a non-empty trimmed string of at most 128 characters');
  }
}

function assertOptionalGrace(value: unknown): asserts value is number | undefined {
  if (value !== undefined) assertSafeInt(value, 'graceMs', 0);
}

function assertOptionalCloseCode(value: unknown): asserts value is string | undefined {
  if (
    value !== undefined &&
    (typeof value !== 'string' || value.length < 1 || value.length > 128 || value.trim() !== value)
  ) {
    invalid('closeCode', 'must be a non-empty trimmed string of at most 128 characters');
  }
}

function insertSubscriberAudit(
  tx: Tx,
  input: {
    readonly subscriberId: string;
    readonly action: 'disable' | 'enable';
    readonly actor: string;
    readonly reason: string;
    readonly happenedAt: number;
    readonly graceMs?: number;
    readonly closeCode?: string;
    readonly operationId?: string;
  },
): void {
  tx.prepare(
    `INSERT INTO event_notification_subscriber_audits
       (subscriber_id, persona_id, action, actor, reason, happened_at, grace_ms, close_code, operation_id)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.subscriberId,
    input.action,
    input.actor,
    input.reason,
    input.happenedAt,
    input.graceMs ?? null,
    input.closeCode ?? null,
    input.operationId ?? null,
  );
}

function selectRetention(source: StatementSource, personaId: PersonaId): number {
  const row = oneRow<{ pruned_through: number }>(
    source.prepare('SELECT pruned_through FROM event_notification_retention WHERE persona_id = ?'),
    personaId,
  );
  return row === undefined ? 0 : Number(row.pruned_through);
}

function selectHighWater(source: StatementSource, personaId: PersonaId): number | null {
  const row = oneRow<{ high: number | null }>(
    source.prepare(
      'SELECT MAX(sequence) AS high FROM event_status_notifications WHERE persona_id = ?',
    ),
    personaId,
  );
  return row?.high === null || row?.high === undefined ? null : Number(row.high);
}

function selectActiveCursor(source: StatementSource, personaId: PersonaId): number | null {
  const row = oneRow<{ cursor: number | null }>(
    source.prepare(
      `SELECT MIN(c.cursor_sequence) AS cursor
         FROM event_notification_cursors c
         JOIN event_notification_subscribers s ON s.subscriber_id = c.subscriber_id
        WHERE c.persona_id = ? AND s.state = 'active'`,
    ),
    personaId,
  );
  return row?.cursor === null || row?.cursor === undefined ? null : Number(row.cursor);
}

function selectDlqSequence(source: StatementSource, personaId: PersonaId): number | null {
  const row = oneRow<{ sequence: number | null }>(
    source.prepare(
      `SELECT MIN(n.sequence) AS sequence
         FROM event_notification_attempts a
         JOIN event_status_notifications n ON n.id = a.notification_id
        WHERE n.persona_id = ? AND a.state = 'dead_letter'
           AND NOT EXISTS (
             SELECT 1 FROM event_notification_dispositions d
              WHERE d.notification_id = a.notification_id
                AND d.subscriber_id = a.subscriber_id
           )`,
    ),
    personaId,
  );
  return row?.sequence === null || row?.sequence === undefined ? null : Number(row.sequence);
}

function selectTtlCandidate(
  source: StatementSource,
  personaId: PersonaId,
  prunedThrough: number,
  highWater: number,
  cutoff: number,
): number {
  const row = oneRow<{ sequence: number | null }>(
    source.prepare(
      `SELECT MIN(sequence) AS sequence
         FROM event_status_notifications
        WHERE persona_id = ? AND sequence > ? AND created_at > ?`,
    ),
    personaId,
    prunedThrough,
    cutoff,
  );
  if (row?.sequence === null || row?.sequence === undefined) {
    return highWater;
  }
  return Number(row.sequence) - 1;
}

function computePlan(source: StatementSource, input: CleanupInput): CleanupPlan {
  const prunedThrough = selectRetention(source, input.personaId);
  const highWater = selectHighWater(source, input.personaId);
  if (highWater === null) {
    return {
      personaId: input.personaId,
      prunedThrough,
      candidate: prunedThrough,
      highWater: null,
      ttlCandidate: prunedThrough,
      activeCursor: null,
      dlqSequence: null,
      reasons: ['no_notifications'],
    };
  }

  const cutoff = input.now - input.ttlMs;
  const ttlCandidate = selectTtlCandidate(
    source,
    input.personaId,
    prunedThrough,
    highWater,
    cutoff,
  );
  const activeCursor = selectActiveCursor(source, input.personaId);
  const dlqSequence = selectDlqSequence(source, input.personaId);

  let boundary = Math.min(
    ttlCandidate,
    activeCursor === null ? Number.POSITIVE_INFINITY : activeCursor,
    dlqSequence === null ? Number.POSITIVE_INFINITY : dlqSequence - 1,
    highWater,
  );
  if (input.candidate !== undefined) {
    boundary = Math.min(boundary, input.candidate);
  }
  boundary = Math.max(prunedThrough, boundary);
  const candidate = Math.min(boundary, prunedThrough + input.maxRows);

  const reasons: CleanupBlockReason[] = [];
  if (ttlCandidate <= prunedThrough) reasons.push('ttl');
  if (activeCursor !== null && activeCursor <= prunedThrough) reasons.push('active_pin');
  if (dlqSequence !== null && dlqSequence - 1 <= prunedThrough) reasons.push('dlq_pin');
  if (candidate < boundary) reasons.push('batch_cap');
  if (candidate <= prunedThrough && reasons.length === 0) reasons.push('up_to_date');

  return {
    personaId: input.personaId,
    prunedThrough,
    candidate,
    highWater,
    ttlCandidate,
    activeCursor,
    dlqSequence,
    reasons,
  };
}

function assertInput(input: CleanupInput): void {
  assertPersona(input?.personaId);
  assertSafeInt(input?.now, 'now', 0);
  assertSafeInt(input?.ttlMs, 'ttlMs', 1);
  assertSafeInt(input?.maxRows, 'maxRows', 1);
  if (input.candidate !== undefined) {
    assertSafeInt(input.candidate, 'candidate', 0);
  }
}

function markDisabledGaps(tx: Tx, personaId: PersonaId, candidate: number, now: number): number {
  const rows = allRows<Record<string, unknown>>(
    tx.prepare(
      `SELECT c.subscriber_id, c.cursor_sequence, c.needs_resync,
              c.gap_from, c.gap_through
         FROM event_notification_cursors c
         JOIN event_notification_subscribers s ON s.subscriber_id = c.subscriber_id
        WHERE c.persona_id = ? AND s.state = 'disabled' AND c.cursor_sequence < ?`,
    ),
    personaId,
    candidate,
  );

  let marked = 0;
  for (const row of rows) {
    const subscriberId = String(row['subscriber_id']);
    const cursor = Number(row['cursor_sequence']);
    const gapFrom = row['gap_from'] === null ? cursor + 1 : Number(row['gap_from']);
    const gapThrough = Math.max(
      candidate,
      row['gap_through'] === null ? candidate : Number(row['gap_through']),
    );

    const open = oneRow<{ id: number }>(
      tx.prepare(
        `SELECT id FROM event_notification_gaps
          WHERE subscriber_id = ? AND persona_id = ? AND resolved_at IS NULL
          ORDER BY id DESC LIMIT 1`,
      ),
      subscriberId,
      personaId,
    );
    if (open === undefined) {
      tx.prepare(
        `INSERT INTO event_notification_gaps
           (subscriber_id, persona_id, gap_from, gap_through, detected_at, resolved_at, reason)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      ).run(subscriberId, personaId, gapFrom, gapThrough, now, 'retention_cleanup');
    } else {
      tx.prepare('UPDATE event_notification_gaps SET gap_through = ? WHERE id = ?').run(
        gapThrough,
        open.id,
      );
    }

    tx.prepare(
      `UPDATE event_notification_cursors
          SET needs_resync = 1, gap_from = ?, gap_through = ?, updated_at = ?
        WHERE subscriber_id = ? AND persona_id = ?`,
    ).run(gapFrom, gapThrough, now, subscriberId, personaId);
    marked += 1;
  }
  return marked;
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
  ).map((row) => ({
    subscriberId: String(row['subscriber_id']),
    personaId: String(row['persona_id']) as PersonaId,
    cursorSequence: Number(row['cursor_sequence']),
    needsResync: Number(row['needs_resync']) !== 0,
    gapFrom: row['gap_from'] === null ? null : Number(row['gap_from']),
    gapThrough: row['gap_through'] === null ? null : Number(row['gap_through']),
    updatedAt: Number(row['updated_at']),
  }));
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

function markEnableGap(
  tx: Tx,
  subscriberId: string,
  personaId: PersonaId,
  cursor: number,
  prunedThrough: number,
  now: number,
): boolean {
  if (cursor >= prunedThrough) {
    return false;
  }
  const gapFrom = cursor + 1;
  const open = oneRow<{ id: number }>(
    tx.prepare(
      `SELECT id FROM event_notification_gaps
        WHERE subscriber_id = ? AND persona_id = ? AND resolved_at IS NULL
        ORDER BY id DESC LIMIT 1`,
    ),
    subscriberId,
    personaId,
  );
  if (open === undefined) {
    tx.prepare(
      `INSERT INTO event_notification_gaps
         (subscriber_id, persona_id, gap_from, gap_through, detected_at, resolved_at, reason)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    ).run(subscriberId, personaId, gapFrom, prunedThrough, now, 'reenable_after_retention');
  } else {
    tx.prepare('UPDATE event_notification_gaps SET gap_through = ? WHERE id = ?').run(
      prunedThrough,
      open.id,
    );
  }
  tx.prepare(
    `UPDATE event_notification_cursors
        SET needs_resync = 1, gap_from = ?, gap_through = ?, updated_at = ?
      WHERE subscriber_id = ? AND persona_id = ?`,
  ).run(gapFrom, prunedThrough, now, subscriberId, personaId);
  return true;
}

export function createRetentionRepository(store: Store) {
  return {
    /** Personas with at least one live notification row. */
    listCleanupPersonas(): PersonaId[] {
      return allRows<{ persona_id: string }>(
        readDatabaseOf(store).prepare(
          'SELECT DISTINCT persona_id FROM event_status_notifications ORDER BY persona_id',
        ),
      ).map((row) => row.persona_id as PersonaId);
    },

    /** Read-only plan. The cleanup transaction revalidates it. */
    planCleanup(input: CleanupInput): CleanupPlan {
      assertInput(input);
      return computePlan(readDatabaseOf(store), input);
    },

    /**
     * Deletes up to maxRows notification rows in one transaction. Attempts are
     * deleted first because SQLite foreign keys are enabled. The transaction
     * recomputes the boundary; a stale candidate cannot cross a newly active
     * cursor or an unresolved DLQ.
     */
    cleanupNotifications(input: CleanupInput): CleanupReport {
      assertInput(input);
      return withWrite(store, (tx) => {
        const plan = computePlan(tx, input);
        if (plan.candidate <= plan.prunedThrough) {
          const total = oneRow<{ total_rows: number }>(
            tx.prepare('SELECT total_rows FROM event_notification_totals WHERE id = 1'),
          );
          return {
            plan,
            advanced: false,
            deleted: 0,
            attemptsDeleted: 0,
            gapsMarked: 0,
            totalRows: total === undefined ? 0 : Number(total.total_rows),
          };
        }

        const gapsMarked = markDisabledGaps(tx, input.personaId, plan.candidate, input.now);

        tx.prepare(
          `DELETE FROM event_notification_dispositions
            WHERE notification_id IN (
              SELECT id FROM event_status_notifications
               WHERE persona_id = ? AND sequence <= ?
            )`,
        ).run(input.personaId, plan.candidate);

        const attemptsDeleted = Number(
          tx
            .prepare(
              `DELETE FROM event_notification_attempts
              WHERE notification_id IN (
                SELECT id FROM event_status_notifications
                 WHERE persona_id = ? AND sequence <= ?
              )`,
            )
            .run(input.personaId, plan.candidate).changes,
        );

        const deleted = Number(
          tx
            .prepare(
              'DELETE FROM event_status_notifications WHERE persona_id = ? AND sequence <= ?',
            )
            .run(input.personaId, plan.candidate).changes,
        );

        const total = oneRow<{ total_rows: number }>(
          tx.prepare('SELECT total_rows FROM event_notification_totals WHERE id = 1'),
        );
        const totalRows = total === undefined ? 0 : Number(total.total_rows);
        if (totalRows < deleted) {
          throw new PersistenceError('db_error', 'notification total is smaller than deleted rows');
        }
        tx.prepare('UPDATE event_notification_totals SET total_rows = ? WHERE id = 1').run(
          totalRows - deleted,
        );

        tx.prepare(
          `INSERT INTO event_notification_retention (persona_id, pruned_through, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(persona_id) DO UPDATE
             SET pruned_through = excluded.pruned_through, updated_at = excluded.updated_at`,
        ).run(input.personaId, plan.candidate, input.now);

        return {
          plan,
          advanced: true,
          deleted,
          attemptsDeleted,
          gapsMarked,
          totalRows: totalRows - deleted,
        };
      });
    },

    /** Explicit disable; always writes a structured disable audit row. */
    disableSubscriber(input: DisableSubscriberInput): NotificationSubscriberState {
      assertSubscriberId(input?.subscriberId);
      assertSafeInt(input?.disabledAt, 'disabledAt', 0);
      const actor = input?.actor ?? 'system';
      assertActor(actor);
      assertReason(input?.reason);
      assertOptionalGrace(input?.graceMs);
      assertOptionalCloseCode(input?.closeCode);
      assertOptionalOperationId(input?.operationId);
      return withWrite(store, (tx) => {
        const subscriber = selectState(tx, input.subscriberId);
        if (subscriber === null) {
          throw new PersistenceError('subscriber_not_found', 'subscriber does not exist');
        }
        if (subscriber.subscriber.state === 'deleted') {
          throw new PersistenceError('invalid_argument', 'deleted subscriber cannot be disabled');
        }
        if (subscriber.subscriber.state === 'active') {
          tx.prepare(
            `UPDATE event_notification_subscribers
                SET state = 'disabled', disabled_at = ?, disabled_reason = ?, updated_at = ?
              WHERE subscriber_id = ? AND state = 'active'`,
          ).run(input.disabledAt, input.reason, input.disabledAt, input.subscriberId);
        }
        insertSubscriberAudit(tx, {
          subscriberId: input.subscriberId,
          action: 'disable',
          actor,
          reason: input.reason,
          happenedAt: input.disabledAt,
          ...(input.graceMs === undefined ? {} : { graceMs: input.graceMs }),
          ...(input.closeCode === undefined ? {} : { closeCode: input.closeCode }),
          ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
        });
        const state = selectState(tx, input.subscriberId);
        if (state === null) {
          throw new PersistenceError('db_error', 'subscriber disable did not produce a state');
        }
        return state;
      });
    },

    /** Record a disconnect while leaving the subscriber active for D-C grace. */
    recordSubscriberDisconnect(
      input: RecordSubscriberDisconnectInput,
    ): NotificationSubscriberState {
      assertSubscriberId(input?.subscriberId);
      assertSafeInt(input?.disconnectedAt, 'disconnectedAt', 0);
      return withWrite(store, (tx) => {
        const subscriber = selectState(tx, input.subscriberId);
        if (subscriber === null) {
          throw new PersistenceError('subscriber_not_found', 'subscriber does not exist');
        }
        if (subscriber.subscriber.state !== 'active') {
          throw new PersistenceError(
            'invalid_argument',
            'only an active subscriber can record a disconnect',
          );
        }
        tx.prepare(
          `UPDATE event_notification_subscribers
              SET disconnected_at = ?, updated_at = ?
            WHERE subscriber_id = ? AND state = 'active'`,
        ).run(input.disconnectedAt, input.disconnectedAt, input.subscriberId);
        const state = selectState(tx, input.subscriberId);
        if (state === null) {
          throw new PersistenceError('db_error', 'subscriber disconnect did not produce a state');
        }
        return state;
      });
    },

    /**
     * Explicit enable; writes a structured enable audit row. If cursor < the
     * live pruned_through, it records a gap and sets needs_resync.
     */
    enableSubscriber(input: EnableSubscriberInput): EnableSubscriberResult {
      assertSubscriberId(input?.subscriberId);
      assertSafeInt(input?.enabledAt, 'enabledAt', 0);
      assertActor(input?.actor);
      assertReason(input?.reason);
      assertOptionalOperationId(input?.operationId);
      return withWrite(store, (tx) => {
        const subscriber = selectState(tx, input.subscriberId);
        if (subscriber === null) {
          throw new PersistenceError('subscriber_not_found', 'subscriber does not exist');
        }
        if (subscriber.subscriber.state === 'deleted') {
          throw new PersistenceError('invalid_argument', 'deleted subscriber cannot be enabled');
        }
        tx.prepare(
          `UPDATE event_notification_subscribers
              SET state = 'active', disabled_at = NULL, disabled_reason = NULL,
                  disconnected_at = NULL, updated_at = ?
            WHERE subscriber_id = ? AND state IN ('active','disabled')`,
        ).run(input.enabledAt, input.subscriberId);
        insertSubscriberAudit(tx, {
          subscriberId: input.subscriberId,
          action: 'enable',
          actor: input.actor,
          reason: input.reason,
          happenedAt: input.enabledAt,
          ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
        });

        const gaps: NotificationCursorRow[] = [];
        for (const cursor of subscriber.cursors) {
          const pruned = selectRetention(tx, cursor.personaId);
          if (
            markEnableGap(
              tx,
              input.subscriberId,
              cursor.personaId,
              cursor.cursorSequence,
              pruned,
              input.enabledAt,
            )
          ) {
            gaps.push({
              ...cursor,
              needsResync: true,
              gapFrom: cursor.cursorSequence + 1,
              gapThrough: pruned,
              updatedAt: input.enabledAt,
            });
          }
        }
        const state = selectState(tx, input.subscriberId);
        if (state === null) {
          throw new PersistenceError('db_error', 'subscriber enable did not produce a state');
        }
        return { state, gaps };
      });
    },

    /** Restart-grace read: active subscribers with a persisted disconnect time. */
    listDisconnectedActiveSubscribers(): readonly DisconnectedActiveSubscriber[] {
      const rows = allRows<{ subscriber_id: string; disconnected_at: number }>(
        readDatabaseOf(store).prepare(
          `SELECT subscriber_id, disconnected_at
             FROM event_notification_subscribers
            WHERE state = 'active' AND disconnected_at IS NOT NULL
            ORDER BY disconnected_at ASC, subscriber_id ASC`,
        ),
      );
      return rows.map((row) => ({
        subscriberId: String(row.subscriber_id),
        disconnectedAt: Number(row.disconnected_at),
      }));
    },
  };
}

export type RetentionRepository = ReturnType<typeof createRetentionRepository>;
