/**
 * `soul.ws.v2` wire schemas.
 *
 * The schemas own message shape only. They deliberately contain no
 * subscription state, projection state, DB reads, socket or HTTP behavior.
 * v1 schemas are not touched.
 */

import {
  EXPIRED_REASONS,
  NON_TERMINAL_EVENT_STATUSES,
  REJECTED_REASONS,
} from '../events/status-reason.js';
import { EVENT_ID_PATTERN, PERSONA_ID_PATTERN } from '../ids/patterns.js';
import { WS_V2_ERROR_CODES, WS_V2_INVALIDATION_REASONS } from '../ws/v2.js';
import type { JsonSchema } from './types.js';

const c6Schema = {
  type: 'object',
  additionalProperties: false,
  required: ['version', 'epoch'],
  properties: {
    version: { type: 'integer', minimum: 0 },
    epoch: { type: 'integer', minimum: 0 },
    invalidationToken: { type: 'string', minLength: 1, maxLength: 128 },
  },
} as const;

const scopeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['complete', 'olderTerminalOmitted', 'terminalCutoffAt', 'terminalMaxItems'],
  properties: {
    complete: { type: 'boolean' },
    olderTerminalOmitted: { type: 'boolean' },
    terminalCutoffAt: {
      anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }],
    },
    terminalMaxItems: { type: 'integer', minimum: 0 },
  },
} as const;

const pageSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['cursor', 'hasMore'],
  properties: {
    cursor: {
      anyOf: [{ type: 'string', minLength: 1, maxLength: 512 }, { type: 'null' }],
    },
    hasMore: { type: 'boolean' },
  },
} as const;

const personaId = { type: 'string', pattern: PERSONA_ID_PATTERN } as const;
const eventId = { type: 'string', pattern: EVENT_ID_PATTERN } as const;
const sequence = { type: 'integer', minimum: 1 } as const;

const nonTerminalEventRow = {
  type: 'object',
  additionalProperties: false,
  required: ['eventId', 'status', 'statusReason', 'sequence'],
  properties: {
    eventId,
    status: { enum: [...NON_TERMINAL_EVENT_STATUSES] },
    statusReason: { type: 'null' },
    sequence,
  },
} as const;

const expiredEventRow = {
  type: 'object',
  additionalProperties: false,
  required: ['eventId', 'status', 'statusReason', 'sequence'],
  properties: {
    eventId,
    status: { const: 'expired' },
    statusReason: { enum: [...EXPIRED_REASONS] },
    sequence,
  },
} as const;

const rejectedEventRow = {
  type: 'object',
  additionalProperties: false,
  required: ['eventId', 'status', 'statusReason', 'sequence'],
  properties: {
    eventId,
    status: { const: 'rejected' },
    statusReason: { enum: [...REJECTED_REASONS] },
    sequence,
  },
} as const;

const eventRowBranches = [nonTerminalEventRow, expiredEventRow, rejectedEventRow] as const;

const eventStatusBranches = [
  {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'personaId', 'eventId', 'status', 'statusReason', 'sequence'],
    properties: {
      type: { const: 'event_status' },
      personaId,
      eventId,
      status: { enum: [...NON_TERMINAL_EVENT_STATUSES] },
      statusReason: { type: 'null' },
      sequence,
    },
  },
  {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'personaId', 'eventId', 'status', 'statusReason', 'sequence'],
    properties: {
      type: { const: 'event_status' },
      personaId,
      eventId,
      status: { const: 'expired' },
      statusReason: { enum: [...EXPIRED_REASONS] },
      sequence,
    },
  },
  {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'personaId', 'eventId', 'status', 'statusReason', 'sequence'],
    properties: {
      type: { const: 'event_status' },
      personaId,
      eventId,
      status: { const: 'rejected' },
      statusReason: { enum: [...REJECTED_REASONS] },
      sequence,
    },
  },
] as const;

export const wsV2AuthSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.auth',
  title: 'WS v2 auth',
  type: 'object',
  additionalProperties: false,
  required: ['type', 'token'],
  properties: {
    type: { const: 'auth' },
    token: { type: 'string', minLength: 1, maxLength: 4096 },
    subscription: {
      type: 'object',
      additionalProperties: false,
      required: ['personaIds'],
      properties: {
        personaIds: {
          type: 'array',
          minItems: 1,
          uniqueItems: true,
          items: personaId,
        },
      },
    },
  },
} as const satisfies JsonSchema;

export const wsV2PullSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.pull',
  title: 'WS v2 pull',
  type: 'object',
  additionalProperties: false,
  required: ['type'],
  properties: {
    type: { const: 'pull' },
    snapshotId: { type: 'string', minLength: 1, maxLength: 128 },
    cursor: { type: 'string', minLength: 1, maxLength: 512 },
    personaIds: {
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: personaId,
    },
  },
} as const satisfies JsonSchema;

export const wsV2HelloSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.hello',
  title: 'WS v2 hello',
  type: 'object',
  additionalProperties: false,
  required: ['type', 'protocol', 'serverTime', 'subscriberId'],
  properties: {
    type: { const: 'hello' },
    protocol: { const: 'soul.ws.v2' },
    serverTime: { type: 'integer', minimum: 0 },
    subscriberId: { type: 'string', minLength: 1, maxLength: 128 },
  },
} as const satisfies JsonSchema;

export const wsV2SnapshotSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.snapshot',
  title: 'WS v2 status snapshot',
  type: 'object',
  additionalProperties: false,
  required: ['type', 'status'],
  properties: {
    type: { const: 'snapshot' },
    // StatusView is owned by the Daemon. This message owns only the envelope.
    status: { type: 'object' },
  },
} as const satisfies JsonSchema;

export const wsV2EventSnapshotSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.event_snapshot',
  title: 'WS v2 event snapshot page',
  type: 'object',
  additionalProperties: false,
  required: [
    'type',
    'snapshotId',
    'personaId',
    'personaIndex',
    'personaCount',
    'watermark',
    'c6',
    'scope',
    'events',
    'page',
  ],
  properties: {
    type: { const: 'event_snapshot' },
    snapshotId: { type: 'string', minLength: 1, maxLength: 128 },
    personaId,
    personaIndex: { type: 'integer', minimum: 0 },
    personaCount: { type: 'integer', minimum: 1 },
    watermark: { type: 'integer', minimum: 0 },
    c6: c6Schema,
    scope: scopeSchema,
    events: {
      type: 'array',
      items: { oneOf: eventRowBranches },
    },
    page: pageSchema,
  },
} as const satisfies JsonSchema;

export const wsV2SnapshotCompleteSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.snapshot_complete',
  title: 'WS v2 snapshot complete',
  type: 'object',
  additionalProperties: false,
  required: ['type', 'snapshotId', 'personas'],
  properties: {
    type: { const: 'snapshot_complete' },
    snapshotId: { type: 'string', minLength: 1, maxLength: 128 },
    personas: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['personaId', 'watermark'],
        properties: {
          personaId,
          watermark: { type: 'integer', minimum: 0 },
        },
      },
    },
  },
} as const satisfies JsonSchema;

export const wsV2EventStatusSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.event_status',
  title: 'WS v2 event status push',
  oneOf: eventStatusBranches,
} as const satisfies JsonSchema;

export const wsV2ProjectionMembershipSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.projection_membership',
  title: 'WS v2 projection membership',
  type: 'object',
  additionalProperties: false,
  required: ['type', 'personaId', 'c6', 'kind', 'memberId'],
  properties: {
    type: { const: 'projection_membership' },
    personaId,
    c6: c6Schema,
    kind: { enum: ['enter', 'exit'] },
    memberId: eventId,
    tombstone: { type: 'boolean' },
  },
} as const satisfies JsonSchema;

export const wsV2ProjectionInvalidationSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.projection_invalidation',
  title: 'WS v2 projection invalidation',
  type: 'object',
  additionalProperties: false,
  required: ['type', 'personaId', 'c6', 'reason'],
  properties: {
    type: { const: 'projection_invalidation' },
    personaId,
    c6: c6Schema,
    reason: { enum: [...WS_V2_INVALIDATION_REASONS] },
  },
} as const satisfies JsonSchema;

export const wsV2ErrorSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.error',
  title: 'WS v2 application error',
  type: 'object',
  additionalProperties: false,
  required: ['type', 'code'],
  properties: {
    type: { const: 'error' },
    code: { enum: [...WS_V2_ERROR_CODES] },
    snapshotId: { type: 'string', minLength: 1, maxLength: 128 },
  },
} as const satisfies JsonSchema;

export const wsV2ShuttingDownSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'soul.ws.v2.shutting_down',
  title: 'WS v2 shutting down',
  type: 'object',
  additionalProperties: false,
  required: ['type', 'reason'],
  properties: {
    type: { const: 'shutting_down' },
    reason: { const: 'daemon_stop' },
  },
} as const satisfies JsonSchema;
