/**
 * Adapter Registry audit repository (SH-010 E2b).
 *
 * Metadata only: adapter/action/actor/reason/operationId/time. No capability,
 * digest, request body or payload is accepted by this repository. Inserts prune
 * rows older than the 30-day default in the same transaction.
 */

import { isAdapterId, type AdapterId } from '@soul-harness/contracts';

import { allRows, oneRow } from '../db/rows.js';
import { readDatabaseOf } from '../db/read.js';
import type { Store } from '../db/store.js';
import { PersistenceError } from '../errors.js';
import { withWrite } from '../tx/coordinator.js';

export const ADAPTER_AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const ADAPTER_AUDIT_ACTIONS = ['issued', 'rotated', 'revoked'] as const;
export type AdapterAuditAction = (typeof ADAPTER_AUDIT_ACTIONS)[number];

export interface AdapterAuditRecord {
  readonly id: number;
  readonly adapterId: AdapterId;
  readonly action: AdapterAuditAction;
  readonly actor: string;
  readonly reason: string;
  readonly operationId: string | null;
  readonly happenedAt: number;
}

export interface InsertAdapterAuditInput {
  readonly adapterId: AdapterId;
  readonly action: AdapterAuditAction;
  readonly actor: string;
  readonly reason: string;
  readonly operationId?: string;
  readonly happenedAt: number;
}

export interface AdapterAuditRepository {
  insert(input: InsertAdapterAuditInput): AdapterAuditRecord;
  list(): readonly AdapterAuditRecord[];
}

function invalid(field: string, rule: string): never {
  throw new PersistenceError('invalid_argument', `${field} ${rule}`, { details: { field } });
}

function assertActor(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    value.trim() !== value
  ) {
    invalid('actor', 'must be a trimmed string of 1 to 128 characters');
  }
}

function assertReason(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 200 ||
    value.trim() !== value
  ) {
    invalid('reason', 'must be a trimmed string of 1 to 200 characters');
  }
}

function assertOperationId(value: unknown): asserts value is string | undefined {
  if (
    value !== undefined &&
    (typeof value !== 'string' || value.length < 1 || value.length > 128 || value.trim() !== value)
  ) {
    invalid('operationId', 'must be a trimmed string of 1 to 128 characters');
  }
}

function assertAction(value: unknown): asserts value is AdapterAuditAction {
  if (value !== 'issued' && value !== 'rotated' && value !== 'revoked') {
    invalid('action', 'must be issued, rotated or revoked');
  }
}

function mapRow(row: Record<string, unknown>): AdapterAuditRecord {
  return {
    id: Number(row['id']),
    adapterId: String(row['adapter_id']) as AdapterId,
    action: String(row['action']) as AdapterAuditAction,
    actor: String(row['actor']),
    reason: String(row['reason']),
    operationId: row['operation_id'] === null ? null : String(row['operation_id']),
    happenedAt: Number(row['happened_at']),
  };
}

export function createAdapterAuditRepository(store: Store): AdapterAuditRepository {
  return {
    insert(input) {
      if (!isAdapterId(input.adapterId)) invalid('adapterId', 'must be a valid AdapterId');
      assertAction(input.action);
      assertActor(input.actor);
      assertReason(input.reason);
      assertOperationId(input.operationId);
      if (!Number.isSafeInteger(input.happenedAt) || input.happenedAt < 0) {
        invalid('happenedAt', 'must be a non-negative safe integer');
      }
      withWrite(store, (tx) => {
        tx.prepare('DELETE FROM adapter_registry_audits WHERE happened_at < ?').run(
          input.happenedAt - ADAPTER_AUDIT_RETENTION_MS,
        );
        tx.prepare(
          `INSERT INTO adapter_registry_audits
             (adapter_id, action, actor, reason, operation_id, happened_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          input.adapterId,
          input.action,
          input.actor,
          input.reason,
          input.operationId ?? null,
          input.happenedAt,
        );
      });
      const row = oneRow<Record<string, unknown>>(
        readDatabaseOf(store).prepare(
          `SELECT id, adapter_id, action, actor, reason, operation_id, happened_at
             FROM adapter_registry_audits
            WHERE id = last_insert_rowid()`,
        ),
      );
      if (row === undefined) throw new PersistenceError('not_found', 'adapter audit row missing');
      return mapRow(row);
    },

    list() {
      return allRows<Record<string, unknown>>(
        readDatabaseOf(store).prepare(
          `SELECT id, adapter_id, action, actor, reason, operation_id, happened_at
             FROM adapter_registry_audits ORDER BY id`,
        ),
      ).map(mapRow);
    },
  };
}
