/**
 * Schema registry.
 *
 * One key per wire message, keyed by `$id`. Consumers (Ingress, Archive Writer,
 * adapter SDK, tests) should pull schemas from here rather than importing
 * individual modules, so that "which messages exist" has exactly one answer.
 *
 * `soul.stimulus.input.v1` is the only stimulus schema an external caller may
 * validate against; `soul.stimulus.v1` is the internal normalized form.
 */

import { ackResponseSchema } from './ack.js';
import { archiveAppendRequestSchema, archiveAppendResponseSchema } from './archive-append.js';
import { archiveCompareRequestSchema, archiveCompareResponseSchema } from './archive-compare.js';
import { archiveStatusRequestSchema, archiveStatusResponseSchema } from './archive-status.js';
import { errorResponseSchema } from './error.js';
import { stimulusInputV1Schema, stimulusV1Schema } from './stimulus.js';
import {
  wsV2AuthSchema,
  wsV2ErrorSchema,
  wsV2EventSnapshotSchema,
  wsV2EventStatusSchema,
  wsV2HelloSchema,
  wsV2ProjectionInvalidationSchema,
  wsV2ProjectionMembershipSchema,
  wsV2PullSchema,
  wsV2ShuttingDownSchema,
  wsV2SnapshotCompleteSchema,
  wsV2SnapshotSchema,
} from './ws-v2.js';
import type { JsonSchema } from './types.js';

export const SCHEMA_IDS = [
  'soul.stimulus.input.v1',
  'soul.stimulus.v1',
  'soul.ack.v1',
  'soul.error.v1',
  'soul.archive.append.request.v1',
  'soul.archive.append.response.v1',
  'soul.archive.status.request.v1',
  'soul.archive.status.response.v1',
  'soul.archive.compare.request.v1',
  'soul.archive.compare.response.v1',
  'soul.ws.v2.auth',
  'soul.ws.v2.pull',
  'soul.ws.v2.hello',
  'soul.ws.v2.snapshot',
  'soul.ws.v2.event_snapshot',
  'soul.ws.v2.snapshot_complete',
  'soul.ws.v2.event_status',
  'soul.ws.v2.projection_membership',
  'soul.ws.v2.projection_invalidation',
  'soul.ws.v2.error',
  'soul.ws.v2.shutting_down',
] as const;

export type SchemaId = (typeof SCHEMA_IDS)[number];

export const SCHEMAS: Readonly<Record<SchemaId, JsonSchema>> = {
  'soul.stimulus.input.v1': stimulusInputV1Schema,
  'soul.stimulus.v1': stimulusV1Schema,
  'soul.ack.v1': ackResponseSchema,
  'soul.error.v1': errorResponseSchema,
  'soul.archive.append.request.v1': archiveAppendRequestSchema,
  'soul.archive.append.response.v1': archiveAppendResponseSchema,
  'soul.archive.status.request.v1': archiveStatusRequestSchema,
  'soul.archive.status.response.v1': archiveStatusResponseSchema,
  'soul.archive.compare.request.v1': archiveCompareRequestSchema,
  'soul.archive.compare.response.v1': archiveCompareResponseSchema,
  'soul.ws.v2.auth': wsV2AuthSchema,
  'soul.ws.v2.pull': wsV2PullSchema,
  'soul.ws.v2.hello': wsV2HelloSchema,
  'soul.ws.v2.snapshot': wsV2SnapshotSchema,
  'soul.ws.v2.event_snapshot': wsV2EventSnapshotSchema,
  'soul.ws.v2.snapshot_complete': wsV2SnapshotCompleteSchema,
  'soul.ws.v2.event_status': wsV2EventStatusSchema,
  'soul.ws.v2.projection_membership': wsV2ProjectionMembershipSchema,
  'soul.ws.v2.projection_invalidation': wsV2ProjectionInvalidationSchema,
  'soul.ws.v2.error': wsV2ErrorSchema,
  'soul.ws.v2.shutting_down': wsV2ShuttingDownSchema,
};

export type { JsonSchema } from './types.js';
export { stimulusInputV1Schema, stimulusV1Schema } from './stimulus.js';
export { ackResponseSchema } from './ack.js';
export { errorResponseSchema, ERROR_MESSAGE_MAX_LENGTH } from './error.js';
export { archiveAppendRequestSchema, archiveAppendResponseSchema } from './archive-append.js';
export { archiveStatusRequestSchema, archiveStatusResponseSchema } from './archive-status.js';
export {
  wsV2AuthSchema,
  wsV2ErrorSchema,
  wsV2EventSnapshotSchema,
  wsV2EventStatusSchema,
  wsV2HelloSchema,
  wsV2ProjectionInvalidationSchema,
  wsV2ProjectionMembershipSchema,
  wsV2PullSchema,
  wsV2ShuttingDownSchema,
  wsV2SnapshotCompleteSchema,
  wsV2SnapshotSchema,
} from './ws-v2.js';
export { archiveCompareRequestSchema, archiveCompareResponseSchema } from './archive-compare.js';
