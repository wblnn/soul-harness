/**
 * Strict `soul.ws.v2` wire types.
 *
 * These types describe messages only. They do not own subscription state,
 * projection state, database reads, sockets or HTTP. JSON Schema in
 * `src/schemas/ws-v2.ts` is the authoritative wire shape.
 */

import type { EventId, PersonaId } from '../ids/types.js';
import type { EventStatusWithReason } from '../events/status-reason.js';

export const WS_V2_ERROR_CODES = [
  'stale_snapshot',
  'snapshot_too_large',
  'notification_unavailable',
] as const;

export type WsV2ErrorCode = (typeof WS_V2_ERROR_CODES)[number];

export const WS_V2_INVALIDATION_REASONS = [
  'membership_inconsistent',
  'gap',
  'overflow',
  'stale_boundary',
] as const;

export type WsV2InvalidationReason = (typeof WS_V2_INVALIDATION_REASONS)[number];

export interface WsV2C6Boundary {
  readonly version: number;
  readonly epoch: number;
  readonly invalidationToken?: string;
}

export interface WsV2Scope {
  readonly complete: boolean;
  readonly olderTerminalOmitted: boolean;
  readonly terminalCutoffAt: number | null;
  readonly terminalMaxItems: number;
}

export interface WsV2Page {
  readonly cursor: string | null;
  readonly hasMore: boolean;
}

export type WsV2EventRow = {
  readonly eventId: EventId;
  readonly sequence: number;
} & EventStatusWithReason;

export interface WsV2Auth {
  readonly type: 'auth';
  readonly token: string;
  readonly subscription?: {
    readonly personaIds: readonly PersonaId[];
  };
}

export interface WsV2Pull {
  readonly type: 'pull';
  readonly snapshotId?: string;
  readonly cursor?: string;
  readonly personaIds?: readonly PersonaId[];
}

export interface WsV2Hello {
  readonly type: 'hello';
  readonly protocol: 'soul.ws.v2';
  readonly serverTime: number;
  readonly subscriberId: string;
}

export interface WsV2Snapshot {
  readonly type: 'snapshot';
  readonly status: Readonly<Record<string, unknown>>;
}

export interface WsV2EventSnapshot {
  readonly type: 'event_snapshot';
  readonly snapshotId: string;
  readonly personaId: PersonaId;
  readonly personaIndex: number;
  readonly personaCount: number;
  readonly watermark: number;
  readonly c6: WsV2C6Boundary;
  readonly scope: WsV2Scope;
  readonly events: readonly WsV2EventRow[];
  readonly page: WsV2Page;
}

export interface WsV2SnapshotCompletePersona {
  readonly personaId: PersonaId;
  readonly watermark: number;
}

export interface WsV2SnapshotComplete {
  readonly type: 'snapshot_complete';
  readonly snapshotId: string;
  readonly personas: readonly WsV2SnapshotCompletePersona[];
}

export type WsV2EventStatus = {
  readonly type: 'event_status';
  readonly personaId: PersonaId;
  readonly eventId: EventId;
  readonly sequence: number;
} & EventStatusWithReason;

export interface WsV2ProjectionMembership {
  readonly type: 'projection_membership';
  readonly personaId: PersonaId;
  readonly c6: WsV2C6Boundary;
  readonly kind: 'enter' | 'exit';
  readonly memberId: EventId;
  readonly tombstone?: boolean;
}

export interface WsV2ProjectionInvalidation {
  readonly type: 'projection_invalidation';
  readonly personaId: PersonaId;
  readonly c6: WsV2C6Boundary;
  readonly reason: WsV2InvalidationReason;
}

export interface WsV2Error {
  readonly type: 'error';
  readonly code: WsV2ErrorCode;
  readonly snapshotId?: string;
}

export interface WsV2ShuttingDown {
  readonly type: 'shutting_down';
  readonly reason: 'daemon_stop';
}

export type WsV2ClientMessage = WsV2Auth | WsV2Pull;

export type WsV2ServerMessage =
  | WsV2Hello
  | WsV2Snapshot
  | WsV2EventSnapshot
  | WsV2SnapshotComplete
  | WsV2EventStatus
  | WsV2ProjectionMembership
  | WsV2ProjectionInvalidation
  | WsV2Error
  | WsV2ShuttingDown;
