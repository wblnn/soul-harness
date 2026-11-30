/**
 * Internal Event status notification append.
 *
 * This module is called only from a Persistence event write transaction. It
 * never opens a transaction and never exposes the transaction handle outside
 * Persistence.
 */

import { oneRow } from '../db/rows.js';
import { PersistenceError } from '../errors.js';
import type { Tx } from '../tx/coordinator.js';
import type { EventRow } from '../types/rows.js';

export const DEFAULT_MAX_EVENT_NOTIFICATION_ROWS = 1_000_000;

export interface EventNotificationOptions {
  /** Hard cap for event_status_notifications rows. Default is 1,000,000. */
  readonly maxNotificationRows?: number;
}

/** Reads the singleton O(1) row counter. */
function readTotalRows(tx: Tx): number {
  const row = oneRow<{ total_rows: number }>(
    tx.prepare('SELECT total_rows FROM event_notification_totals WHERE id = 1'),
  );
  if (row === undefined) {
    throw new PersistenceError('db_error', 'event notification totals row is missing');
  }
  return Number(row.total_rows);
}

/**
 * Appends exactly one notification for an already-final Event state.
 *
 * The caller must have completed the Event final-state UPDATE in the same
 * transaction. The sequence, notification row and total counter advance in the
 * same transaction; any throw rolls all of them back with the Event change.
 */
export function appendEventStatusNotification(
  tx: Tx,
  row: EventRow,
  maxNotificationRows: number,
): void {
  if (!Number.isSafeInteger(maxNotificationRows) || maxNotificationRows < 0) {
    throw new PersistenceError(
      'invalid_argument',
      'maxNotificationRows must be a non-negative safe integer',
    );
  }

  const totalRows = readTotalRows(tx);
  if (totalRows >= maxNotificationRows) {
    throw new PersistenceError(
      'notification_capacity_exceeded',
      'event notification capacity is exhausted',
      { details: { maxRows: maxNotificationRows } },
    );
  }

  const current = oneRow<{ last_sequence: number }>(
    tx.prepare('SELECT last_sequence FROM event_notification_sequences WHERE persona_id = ?'),
    row.personaId,
  );
  const sequence = current === undefined ? 1 : Number(current.last_sequence) + 1;

  if (current === undefined) {
    tx.prepare(
      'INSERT INTO event_notification_sequences (persona_id, last_sequence, updated_at) VALUES (?, ?, ?)',
    ).run(row.personaId, sequence, row.updatedAt);
  } else {
    tx.prepare(
      'UPDATE event_notification_sequences SET last_sequence = ?, updated_at = ? WHERE persona_id = ?',
    ).run(sequence, row.updatedAt, row.personaId);
  }

  tx.prepare(
    `INSERT INTO event_status_notifications
       (persona_id, event_id, sequence, status, status_reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(row.personaId, row.id, sequence, row.status, row.statusReason, row.updatedAt);

  tx.prepare('UPDATE event_notification_totals SET total_rows = total_rows + 1 WHERE id = 1').run();
}
