/**
 * `soul.ws.v2` connection.
 *
 * One connection owns one subscriber, one E5 projection, one E3 membership
 * coordinator and one bounded outbound queue. The connection closes on its own
 * failure; there is no SQL here and no cross-connection state.
 */

import type { WebSocket as WsSocket } from '@fastify/websocket';
import type { EventStatus, PersonaId, StatusReason } from '@soul-harness/contracts';
import { isPersonaId } from '@soul-harness/contracts';
import {
  isPersistenceError,
  type EventSnapshotLimits,
  type NotificationClaim,
} from '@soul-harness/persistence';
import {
  createProjectionConsumer,
  createProjectionMembershipCoordinator,
  type ProjectionConsumer,
  type ProjectionConsumerConfig,
  type ProjectionMembershipChange,
  type ProjectionNotification,
  type ProjectionRecoverySignal,
  type C6ProjectionBoundary,
  type RuntimeMembershipMessage,
  type RuntimeSnapshot,
  type RuntimeSnapshotPersona,
  type RuntimeSnapshotService,
  type RuntimeSnapshotSubscription,
} from '@soul-harness/runtime';
import type { NotificationSubscriberLifecycle } from '@soul-harness/runtime';
import type { NotificationConsumerRouter } from '@soul-harness/runtime';
import type { RuntimeLogger } from '@soul-harness/runtime';

import type { DaemonApi } from './daemon-api.js';
import type { ApiTokenVerifier } from './token.js';
import type { SocketSlot } from './ws.js';

const AUTH_TIMEOUT_MS = 5_000;
const MAX_QUEUE_MESSAGES = 64;
const MAX_QUEUE_BYTES = 1024 * 1024;

const CLOSE = {
  authTimeout: 1008,
  unauthorized: 1008,
  invalidAuth: 1008,
  frameTooLarge: 1009,
  invalidJson: 1003,
  unknownMessage: 1003,
  serverBusy: 1013,
  slowClient: 1013,
  preLiveOverflow: 1013,
  snapshotFailed: 1011,
  daemonStop: 1001,
} as const;

export interface WsV2Config {
  readonly snapshotLimits: EventSnapshotLimits;
  readonly disconnectGraceMs: number;
  readonly membershipSweepMs: number;
  readonly projection: ProjectionConsumerConfig;
  readonly maxPendingPushMessages: number;
  readonly maxPendingPushBytes: number;
}

export interface WsV2Services {
  readonly api: DaemonApi;
  readonly now: () => number;
  readonly lifecycle: NotificationSubscriberLifecycle;
  readonly router: NotificationConsumerRouter;
  readonly snapshotService: RuntimeSnapshotService;
  readonly config: WsV2Config;
  readonly logger: RuntimeLogger;
}

export interface WsV2Hub {
  readonly token: ApiTokenVerifier;
  authenticate(slot: SocketSlot): boolean;
  release(slot: SocketSlot): void;
  remove(connection: WsV2Connection): void;
}

interface QueueItem {
  readonly payload: string;
  readonly bytes: number;
}

interface PendingLive {
  readonly notification: ProjectionNotification;
  readonly reason: StatusReason | null;
  readonly bytes: number;
}

interface ParsedAuth {
  readonly token: string;
  readonly personaIds?: readonly PersonaId[];
}

interface ParsedPull {
  readonly snapshotId?: string;
  readonly cursor?: string;
  readonly personaIds?: readonly PersonaId[];
}

interface SnapshotStaging {
  readonly snapshotId: string;
  readonly snapshot: RuntimeSnapshot;
  readonly personaIds: readonly PersonaId[];
  readonly boundaries: ReadonlyMap<PersonaId, C6ProjectionBoundary>;
  readonly cursors: Map<string, PersonaId>;
}

function bytesOf(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data) && data.every((part) => Buffer.isBuffer(part))) {
    return Buffer.concat(data as Buffer[]);
  }
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.alloc(0);
}

function textOf(data: unknown): string {
  const bytes = bytesOf(data);
  if (bytes.length > 4096) throw new WsV2ProtocolError(CLOSE.frameTooLarge, 'frame_too_large');
  return bytes.toString('utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class WsV2ProtocolError extends Error {
  readonly code: number;
  readonly reason: string;
  constructor(code: number, reason: string) {
    super(reason);
    this.name = 'WsV2ProtocolError';
    this.code = code;
    this.reason = reason;
  }
}

function parseAuth(data: unknown): ParsedAuth {
  let value: unknown;
  try {
    value = JSON.parse(textOf(data)) as unknown;
  } catch (error) {
    if (error instanceof WsV2ProtocolError) throw error;
    throw new WsV2ProtocolError(CLOSE.invalidJson, 'invalid_json');
  }
  if (!isRecord(value)) throw new WsV2ProtocolError(CLOSE.invalidAuth, 'invalid_auth');
  const keys = Object.keys(value);
  if (!keys.includes('type') || value['type'] !== 'auth') {
    throw new WsV2ProtocolError(CLOSE.invalidAuth, 'invalid_auth');
  }
  if (keys.some((key) => key !== 'type' && key !== 'token' && key !== 'subscription')) {
    throw new WsV2ProtocolError(CLOSE.invalidAuth, 'invalid_auth');
  }
  if (
    typeof value['token'] !== 'string' ||
    value['token'].length === 0 ||
    value['token'].length > 4096
  ) {
    throw new WsV2ProtocolError(CLOSE.unauthorized, 'unauthorized');
  }
  const subscription = value['subscription'];
  if (subscription === undefined) return { token: value['token'] };
  if (!isRecord(subscription) || Object.keys(subscription).length !== 1) {
    throw new WsV2ProtocolError(CLOSE.invalidAuth, 'invalid_auth');
  }
  const personaIds = subscription['personaIds'];
  if (!Array.isArray(personaIds) || personaIds.length === 0) {
    throw new WsV2ProtocolError(CLOSE.invalidAuth, 'invalid_auth');
  }
  const seen = new Set<string>();
  const parsed: PersonaId[] = [];
  for (const personaId of personaIds) {
    if (!isPersonaId(personaId) || seen.has(personaId)) {
      throw new WsV2ProtocolError(CLOSE.invalidAuth, 'invalid_auth');
    }
    seen.add(personaId);
    parsed.push(personaId);
  }
  return { token: value['token'], personaIds: parsed };
}

function parsePull(data: unknown): ParsedPull {
  let value: unknown;
  try {
    value = JSON.parse(textOf(data)) as unknown;
  } catch (error) {
    if (error instanceof WsV2ProtocolError) throw error;
    throw new WsV2ProtocolError(CLOSE.invalidJson, 'invalid_json');
  }
  if (!isRecord(value) || value['type'] !== 'pull') {
    throw new WsV2ProtocolError(CLOSE.unknownMessage, 'unknown_message');
  }
  const keys = Object.keys(value);
  if (
    keys.some(
      (key) => key !== 'type' && key !== 'snapshotId' && key !== 'cursor' && key !== 'personaIds',
    )
  ) {
    throw new WsV2ProtocolError(CLOSE.unknownMessage, 'unknown_message');
  }
  const snapshotId = value['snapshotId'];
  const cursor = value['cursor'];
  if (snapshotId !== undefined) {
    if (typeof snapshotId !== 'string' || snapshotId.length === 0 || snapshotId.length > 128) {
      throw new WsV2ProtocolError(CLOSE.unknownMessage, 'unknown_message');
    }
  }
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 512) {
      throw new WsV2ProtocolError(CLOSE.unknownMessage, 'unknown_message');
    }
  }
  if ((snapshotId === undefined) !== (cursor === undefined)) {
    throw new WsV2ProtocolError(CLOSE.unknownMessage, 'unknown_message');
  }
  let personaIds: PersonaId[] | undefined;
  if (value['personaIds'] !== undefined) {
    const raw = value['personaIds'];
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new WsV2ProtocolError(CLOSE.unknownMessage, 'unknown_message');
    }
    const seen = new Set<string>();
    personaIds = [];
    for (const personaId of raw) {
      if (!isPersonaId(personaId) || seen.has(personaId)) {
        throw new WsV2ProtocolError(CLOSE.unknownMessage, 'unknown_message');
      }
      seen.add(personaId);
      personaIds.push(personaId);
    }
  }
  return {
    ...(snapshotId === undefined ? {} : { snapshotId }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(personaIds === undefined ? {} : { personaIds }),
  };
}

function exceedsQueue(messageCount: number, queuedBytes: number, nextBytes: number): boolean {
  return messageCount >= MAX_QUEUE_MESSAGES || queuedBytes + nextBytes > MAX_QUEUE_BYTES;
}

export class WsV2Connection {
  readonly #socket: WsSocket;
  readonly #hub: WsV2Hub;
  readonly #slot: SocketSlot;
  readonly #services: WsV2Services;

  #closed = false;
  #registered = false;
  #starting = false;
  #live = false;
  #subscriberId: string | null = null;
  #personaIds: readonly PersonaId[] = [];
  #epoch = 1;
  #staging: SnapshotStaging | null = null;
  #pulling = false;
  #authTimer: ReturnType<typeof setTimeout> | null = null;
  #disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #coordinator: ReturnType<typeof createProjectionMembershipCoordinator> | null = null;
  #projection: ProjectionConsumer | null = null;
  #queue: QueueItem[] = [];
  #queueBytes = 0;
  #sending = false;
  #preLive: PendingLive[] = [];
  #preLiveBytes = 0;
  #reasonBySequence = new Map<string, StatusReason | null>();
  #sweeping = false;

  constructor(socket: WsSocket, hub: WsV2Hub, slot: SocketSlot, services: WsV2Services) {
    this.#socket = socket;
    this.#hub = hub;
    this.#slot = slot;
    this.#services = services;

    socket.on('message', (data: unknown) => this.#onMessage(data));
    socket.on('close', (code?: number, reason?: string) =>
      this.#onClose(code ?? 1006, reason ?? ''),
    );
    socket.on('error', () => this.#onClose(1006, 'transport_error'));

    this.#authTimer = setTimeout(() => {
      this.#close(CLOSE.authTimeout, 'auth_timeout', false);
    }, AUTH_TIMEOUT_MS);
    this.#authTimer.unref?.();
  }

  #onMessage(data: unknown): void {
    if (this.#closed || this.#starting) return;
    if (!this.#registered) {
      try {
        const auth = parseAuth(data);
        if (!this.#hub.token.verify(auth.token)) {
          this.#close(CLOSE.unauthorized, 'unauthorized', false);
          return;
        }
        if (!this.#hub.authenticate(this.#slot)) {
          this.#close(CLOSE.serverBusy, 'server_busy', false);
          return;
        }
        this.#clearAuthTimer();
        this.#start(auth);
      } catch (error) {
        if (error instanceof WsV2ProtocolError) this.#close(error.code, error.reason, false);
        else this.#close(CLOSE.invalidAuth, 'invalid_auth', false);
      }
      return;
    }
    try {
      this.#handlePull(parsePull(data));
    } catch (error) {
      if (error instanceof WsV2ProtocolError) this.#close(error.code, error.reason, true);
      else this.#close(CLOSE.snapshotFailed, 'pull_failed', true);
    }
  }

  #start(auth: ParsedAuth): void {
    this.#starting = true;
    try {
      const personaIds = auth.personaIds ?? this.#allPersonas();
      if (personaIds.length === 0) {
        this.#close(CLOSE.snapshotFailed, 'no_personas', false);
        return;
      }
      for (const personaId of personaIds) {
        if (this.#services.api.getPersona(personaId) === null) {
          this.#close(CLOSE.snapshotFailed, 'unknown_persona', false);
          return;
        }
      }

      const subscriberId = `ws_${this.#services.now().toString(36)}_${Math.random()
        .toString(36)
        .slice(2, 12)}`;
      const state = this.#services.lifecycle.register({
        subscriberId,
        personaIds,
      });
      this.#registered = true;
      this.#subscriberId = subscriberId;
      this.#personaIds = personaIds;
      const subscriptions: RuntimeSnapshotSubscription[] = state.cursors.map((cursor) => ({
        personaId: cursor.personaId,
        s: cursor.cursorSequence,
      }));
      if (subscriptions.length !== personaIds.length) {
        this.#close(CLOSE.snapshotFailed, 'subscription_incomplete', false);
        return;
      }

      const snapshotId = `snp_${Math.random().toString(36).slice(2, 12)}${Math.random()
        .toString(36)
        .slice(2, 12)}`;
      const projection = createProjectionConsumer({
        config: this.#services.config.projection,
        onDelivery: (notification) => this.#onDelivery(notification),
        onRecoveryRequired: (signal) => this.#onRecoveryRequired(signal),
      });
      this.#projection = projection;
      for (const subscription of subscriptions) projection.subscribe(subscription);
      this.#services.router.register(subscriberId, (claim) => this.#onClaim(projection, claim));

      let snapshot: RuntimeSnapshot;
      try {
        snapshot = this.#services.snapshotService.read({
          snapshotId,
          personaIds,
          subscriptions,
          snapshotLimits: this.#services.config.snapshotLimits,
          now: this.#services.now(),
        });
      } catch {
        this.#close(CLOSE.snapshotFailed, 'snapshot_failed', true);
        return;
      }
      const coordinator = createProjectionMembershipCoordinator({
        epoch: 1,
        snapshotId,
        membershipSweepMs: this.#services.config.membershipSweepMs,
      });
      this.#coordinator = coordinator;
      const boundaries = coordinator.initialize(snapshot);
      for (const persona of snapshot.personas) {
        const boundary = boundaries.get(persona.personaId);
        if (boundary === undefined) {
          this.#close(CLOSE.snapshotFailed, 'snapshot_failed', true);
          return;
        }
        const result = projection.calibrate({
          personaId: persona.personaId,
          h: persona.h,
          c6: boundary,
          members: persona.members,
        });
        if (result.status === 'rejected') {
          this.#close(CLOSE.snapshotFailed, 'snapshot_failed', true);
          return;
        }
      }

      this.#send({
        type: 'hello',
        protocol: 'soul.ws.v2',
        serverTime: this.#services.now(),
        subscriberId,
      });
      this.#send({ type: 'snapshot', status: this.#services.api.getStatus() });
      const staging = this.#makeStaging(snapshot, personaIds, boundaries);
      this.#sendSnapshotPages(staging);
      this.#live = true;
      this.#flushPreLive();
      coordinator.start(() => {
        void this.#sweep();
      });
    } catch (error) {
      if (!this.#closed) {
        this.#services.logger.debug('ws_v2_start_failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
        this.#close(CLOSE.snapshotFailed, 'snapshot_failed', true);
      }
    } finally {
      this.#starting = false;
    }
  }

  #allPersonas(): PersonaId[] {
    return this.#services.api
      .listPersonas({ limit: 1_000_000 })
      .map((persona) => persona.id as PersonaId);
  }

  #nextSnapshotId(): string {
    return `snp_${Math.random().toString(36).slice(2, 12)}${Math.random()
      .toString(36)
      .slice(2, 12)}`;
  }

  #currentSubscriptions(personaIds: readonly PersonaId[]): RuntimeSnapshotSubscription[] {
    const subscriberId = this.#subscriberId;
    if (subscriberId === null) throw new Error('not_registered');
    const state = this.#services.lifecycle.get(subscriberId);
    if (state === null) throw new Error('not_registered');
    const byPersona = new Map(
      state.cursors.map((cursor) => [cursor.personaId, cursor.cursorSequence]),
    );
    return personaIds.map((personaId) => {
      const s = byPersona.get(personaId);
      if (s === undefined) throw new Error('subscription_incomplete');
      return { personaId, s };
    });
  }

  #makeStaging(
    snapshot: RuntimeSnapshot,
    personaIds: readonly PersonaId[],
    boundaries: ReadonlyMap<PersonaId, C6ProjectionBoundary>,
  ): SnapshotStaging {
    const staging: SnapshotStaging = {
      snapshotId: snapshot.snapshotId,
      snapshot,
      personaIds,
      boundaries,
      cursors: new Map(),
    };
    this.#staging = staging;
    return staging;
  }

  #pageMessage(
    staging: SnapshotStaging,
    persona: RuntimeSnapshotPersona,
    cursor?: string,
  ): Record<string, unknown> {
    const boundary = staging.boundaries.get(persona.personaId);
    if (boundary === undefined) throw new Error('missing_c6');
    const page = this.#services.snapshotService.page(staging.snapshot, {
      personaId: persona.personaId,
      ...(cursor === undefined ? {} : { cursor }),
      pageSize: this.#services.config.snapshotLimits.pageSize,
    });
    if (page.nextCursor !== null) staging.cursors.set(page.nextCursor, persona.personaId);
    return {
      type: 'event_snapshot',
      snapshotId: staging.snapshotId,
      personaId: persona.personaId,
      personaIndex: staging.personaIds.indexOf(persona.personaId),
      personaCount: staging.personaIds.length,
      watermark: persona.h,
      c6: boundary,
      scope: persona.scope,
      events: page.rows,
      page: { cursor: page.nextCursor, hasMore: page.hasMore },
    };
  }

  #sendSnapshotPages(staging: SnapshotStaging): void {
    for (const persona of staging.snapshot.personas) {
      let cursor: string | undefined;
      for (;;) {
        const message = this.#pageMessage(staging, persona, cursor);
        this.#send(message);
        const page = message['page'] as {
          readonly hasMore: boolean;
          readonly cursor: string | null;
        };
        if (!page.hasMore) break;
        cursor = page.cursor ?? undefined;
        if (cursor === undefined) throw new Error('missing_page_cursor');
      }
    }
    this.#send({
      type: 'snapshot_complete',
      snapshotId: staging.snapshotId,
      personas: staging.personaIds.map((personaId) => ({
        personaId,
        watermark:
          staging.snapshot.personas.find((persona) => persona.personaId === personaId)?.h ?? 0,
      })),
    });
  }

  #pullReadErrorCode(error: unknown): 'snapshot_too_large' | 'notification_unavailable' {
    return isPersistenceError(error) && error.code === 'snapshot_too_large'
      ? 'snapshot_too_large'
      : 'notification_unavailable';
  }

  #sendError(
    code: 'stale_snapshot' | 'snapshot_too_large' | 'notification_unavailable',
    snapshotId?: string,
  ): void {
    if (this.#closed) return;
    this.#send({
      type: 'error',
      code,
      ...(snapshotId === undefined ? {} : { snapshotId }),
    });
  }

  #handlePull(pull: ParsedPull): void {
    if (this.#pulling) return;
    this.#pulling = true;
    try {
      if (pull.snapshotId !== undefined && pull.cursor !== undefined) {
        this.#continuePull(pull.snapshotId, pull.cursor);
        return;
      }
      if (pull.personaIds !== undefined) {
        this.#localPull(pull.personaIds);
        return;
      }
      this.#fullPull();
    } catch (error) {
      this.#services.logger.warn('ws_v2_pull_failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      this.#sendError('notification_unavailable');
    } finally {
      this.#pulling = false;
    }
  }

  #continuePull(snapshotId: string, cursor: string): void {
    const staging = this.#staging;
    if (staging === null || staging.snapshotId !== snapshotId) {
      this.#sendError('stale_snapshot', snapshotId);
      return;
    }
    const personaId = staging.cursors.get(cursor);
    if (personaId === undefined) {
      this.#sendError('stale_snapshot', snapshotId);
      return;
    }
    const persona = staging.snapshot.personas.find((item) => item.personaId === personaId);
    if (persona === undefined) {
      this.#sendError('stale_snapshot', snapshotId);
      return;
    }
    this.#send(this.#pageMessage(staging, persona, cursor));
  }

  #fullPull(): void {
    const projection = this.#projection;
    const coordinator = this.#coordinator;
    if (projection === null || coordinator === null || this.#subscriberId === null) {
      this.#sendError('notification_unavailable');
      return;
    }
    const personaIds = this.#personaIds;
    for (const personaId of personaIds) {
      projection.invalidate({ personaId, c6: coordinator.boundary(personaId) });
    }
    const subscriptions = this.#currentSubscriptions(personaIds);
    const snapshotId = this.#nextSnapshotId();
    let snapshot: RuntimeSnapshot;
    try {
      snapshot = this.#services.snapshotService.read({
        snapshotId,
        personaIds,
        subscriptions,
        snapshotLimits: this.#services.config.snapshotLimits,
        now: this.#services.now(),
      });
    } catch (error) {
      this.#sendError(this.#pullReadErrorCode(error), snapshotId);
      return;
    }
    coordinator.stop();
    const next = createProjectionMembershipCoordinator({
      epoch: this.#epoch + 1,
      snapshotId,
      membershipSweepMs: this.#services.config.membershipSweepMs,
    });
    const boundaries = next.initialize(snapshot);
    for (const persona of snapshot.personas) {
      const boundary = boundaries.get(persona.personaId);
      if (boundary === undefined) throw new Error('missing_c6');
      const result = projection.calibrate({
        personaId: persona.personaId,
        h: persona.h,
        c6: boundary,
        members: persona.members,
      });
      if (result.status === 'rejected') throw new Error('calibration_rejected');
    }
    this.#epoch += 1;
    this.#coordinator = next;
    const staging = this.#makeStaging(snapshot, personaIds, boundaries);
    this.#send({ type: 'snapshot', status: this.#services.api.getStatus() });
    this.#sendSnapshotPages(staging);
    next.start(() => {
      void this.#sweep();
    });
  }

  #localPull(personaIds: readonly PersonaId[]): void {
    const projection = this.#projection;
    const coordinator = this.#coordinator;
    if (projection === null || coordinator === null || this.#subscriberId === null) {
      this.#sendError('notification_unavailable');
      return;
    }
    if (personaIds.some((personaId) => !this.#personaIds.includes(personaId))) {
      this.#sendError('stale_snapshot');
      return;
    }
    for (const personaId of personaIds) {
      projection.invalidate({ personaId, c6: coordinator.boundary(personaId) });
    }
    const subscriptions = this.#currentSubscriptions(personaIds);
    const snapshotId = this.#nextSnapshotId();
    let snapshot: RuntimeSnapshot;
    try {
      snapshot = this.#services.snapshotService.read({
        snapshotId,
        personaIds,
        subscriptions,
        snapshotLimits: this.#services.config.snapshotLimits,
        now: this.#services.now(),
      });
    } catch (error) {
      this.#sendError(this.#pullReadErrorCode(error), snapshotId);
      return;
    }
    const boundaries = new Map<PersonaId, C6ProjectionBoundary>();
    for (const persona of snapshot.personas) {
      const boundary = coordinator.recalibratePersona({
        personaId: persona.personaId,
        snapshotId,
        h: persona.h,
        members: persona.members,
      });
      boundaries.set(persona.personaId, boundary);
      const result = projection.calibrate({
        personaId: persona.personaId,
        h: persona.h,
        c6: boundary,
        members: persona.members,
      });
      if (result.status === 'rejected') throw new Error('calibration_rejected');
    }
    const staging = this.#makeStaging(snapshot, personaIds, boundaries);
    this.#send({ type: 'snapshot', status: this.#services.api.getStatus() });
    this.#sendSnapshotPages(staging);
  }

  #onClaim(projection: ProjectionConsumer, claim: NotificationClaim): void {
    const key = `${claim.personaId}:${claim.sequence}`;
    this.#reasonBySequence.set(key, claim.statusReason);
    try {
      projection.consumer(claim);
    } catch (error) {
      this.#reasonBySequence.delete(key);
      throw error;
    }
  }

  #onDelivery(notification: ProjectionNotification): void {
    if (this.#closed) throw new Error('connection_closed');
    const key = `${notification.personaId}:${notification.sequence}`;
    const reason = this.#reasonBySequence.get(key) ?? null;
    this.#reasonBySequence.delete(key);
    if (!this.#live) {
      const bytes = Buffer.byteLength(JSON.stringify(this.#eventStatus(notification, reason)));
      if (
        this.#preLive.length >= this.#services.config.maxPendingPushMessages ||
        this.#preLiveBytes + bytes > this.#services.config.maxPendingPushBytes
      ) {
        this.#close(CLOSE.preLiveOverflow, 'pre_live_overflow', true);
        throw new Error('pre_live_overflow');
      }
      this.#preLive.push({ notification, reason, bytes });
      this.#preLiveBytes += bytes;
      return;
    }
    this.#deliver(notification, reason);
  }

  #eventStatus(
    notification: ProjectionNotification,
    reason: StatusReason | null,
  ): Record<string, unknown> {
    return {
      type: 'event_status',
      personaId: notification.personaId,
      eventId: notification.eventId,
      status: notification.status,
      statusReason: reason,
      sequence: notification.sequence,
    };
  }

  #deliver(notification: ProjectionNotification, reason: StatusReason | null): void {
    this.#send(this.#eventStatus(notification, reason));
    const message = this.#coordinator?.onEvent({
      personaId: notification.personaId,
      eventId: notification.eventId,
      status: notification.status as EventStatus,
      sequence: notification.sequence,
    });
    if (message !== null && message !== undefined) this.#applyMembership(message);
  }

  #flushPreLive(): void {
    const pending = this.#preLive;
    this.#preLive = [];
    this.#preLiveBytes = 0;
    for (const item of pending) this.#deliver(item.notification, item.reason);
  }

  #applyMembership(message: RuntimeMembershipMessage): void {
    if (this.#closed) return;
    const projection = this.#projection;
    if (projection === null) return;
    const change: ProjectionMembershipChange = {
      personaId: message.personaId,
      c6: message.c6,
      kind: message.kind,
      memberId: message.memberId,
    };
    const result = projection.applyMembership(change);
    if (result.status === 'applied') {
      this.#send({
        type: 'projection_membership',
        personaId: message.personaId,
        c6: message.c6,
        kind: message.kind,
        memberId: message.memberId,
        tombstone: message.tombstone,
      });
      return;
    }
    if (result.status === 'recalibrate_required') {
      this.#pauseForLocalPull(message.personaId, 'membership_inconsistent');
    }
  }

  /**
   * E5 replaces the former close-connection interim. A single Persona pauses,
   * receives an invalidation, and is recovered by a local Pull; other Personas
   * and the connection continue.
   */
  #onRecoveryRequired(signal: ProjectionRecoverySignal): void {
    if (this.#closed) return;
    this.#pauseForLocalPull(signal.personaId, signal.reason === 'gap' ? 'gap' : 'overflow');
  }

  #pauseForLocalPull(
    personaId: PersonaId,
    reason: 'gap' | 'overflow' | 'membership_inconsistent',
  ): void {
    const coordinator = this.#coordinator;
    if (coordinator === null) return;
    const c6 = coordinator.boundary(personaId);
    this.#projection?.invalidate({ personaId, c6 });
    this.#invalidate(personaId, reason, c6);
  }

  #invalidate(
    personaId: PersonaId,
    reason: 'membership_inconsistent' | 'gap' | 'overflow' | 'stale_boundary',
    c6: { readonly version: number; readonly epoch: number; readonly invalidationToken?: string },
  ): void {
    if (this.#closed) return;
    try {
      this.#send({ type: 'projection_invalidation', personaId, c6, reason });
    } catch {
      // The socket is already closing.
    }
  }

  async #sweep(): Promise<void> {
    if (this.#closed || this.#sweeping || !this.#live || this.#coordinator === null) return;
    this.#sweeping = true;
    try {
      let membership;
      try {
        membership = this.#services.snapshotService.readAuthoritativeMembership({
          personaIds: this.#personaIds,
          snapshotLimits: this.#services.config.snapshotLimits,
          now: this.#services.now(),
        });
      } catch (error) {
        // snapshot_too_large is surfaced; this sweep cannot compute exits.
        this.#services.logger.debug('ws_v2_membership_sweep_skipped', {
          error: error instanceof Error ? error.name : 'unknown',
        });
        return;
      }
      for (const persona of membership.personas) {
        const messages = this.#coordinator.sweep({
          personaId: persona.personaId,
          members: persona.members,
        });
        for (const message of messages) {
          if (this.#closed) return;
          this.#applyMembership(message);
        }
      }
    } finally {
      this.#sweeping = false;
    }
  }

  #send(message: unknown): void {
    if (this.#closed) throw new Error('connection_closed');
    const payload = JSON.stringify(message);
    const bytes = Buffer.byteLength(payload);
    if (exceedsQueue(this.#queue.length, this.#queueBytes, bytes)) {
      this.#close(CLOSE.slowClient, 'slow_client', true);
      throw new Error('slow_client');
    }
    this.#queue.push({ payload, bytes });
    this.#queueBytes += bytes;
    this.#drain();
  }

  #drain(): void {
    if (this.#sending) return;
    const item = this.#queue.shift();
    if (item === undefined) return;
    this.#queueBytes -= item.bytes;
    this.#sending = true;
    try {
      this.#socket.send(item.payload, (error?: Error) => {
        this.#sending = false;
        if (this.#closed) return;
        if (error != null) {
          this.#onClose(1006, 'transport_error');
          try {
            this.#socket.terminate();
          } catch {
            // Already gone.
          }
          return;
        }
        this.#drain();
      });
    } catch {
      this.#sending = false;
      this.#onClose(1006, 'transport_error');
    }
  }

  shutdown(): void {
    if (this.#closed) return;
    try {
      this.#send({ type: 'shutting_down', reason: 'daemon_stop' });
    } catch {
      // Best effort.
    }
    this.#close(CLOSE.daemonStop, 'daemon_stop', false);
  }

  terminate(): void {
    this.#clearDisconnectTimer();
    this.#close(CLOSE.daemonStop, 'daemon_stop', false);
    try {
      this.#socket.terminate();
    } catch {
      // Already gone.
    }
  }

  #onClose(code: number, reason: string): void {
    this.#close(code, reason, true);
  }

  #close(code: number, reason: string, scheduleDisconnect: boolean): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearAuthTimer();
    this.#coordinator?.stop();
    if (this.#subscriberId !== null) {
      this.#services.router.unregister(this.#subscriberId);
    }
    this.#queue = [];
    this.#queueBytes = 0;
    this.#preLive = [];
    this.#preLiveBytes = 0;
    this.#reasonBySequence.clear();
    if (this.#registered && this.#subscriberId !== null) {
      try {
        this.#services.lifecycle.recordDisconnect({ subscriberId: this.#subscriberId });
      } catch (error) {
        this.#services.logger.warn('ws_v2_record_disconnect_failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
      if (scheduleDisconnect) this.#scheduleDisconnect(String(code), reason);
    }
    this.#hub.release(this.#slot);
    this.#hub.remove(this);
    try {
      this.#socket.close(code, reason);
    } catch {
      try {
        this.#socket.terminate();
      } catch {
        // Already gone.
      }
    }
  }

  #scheduleDisconnect(code: string, reason: string): void {
    if (this.#disconnectTimer !== null || this.#subscriberId === null) return;
    const subscriberId = this.#subscriberId;
    const graceMs = this.#services.config.disconnectGraceMs;
    this.#disconnectTimer = setTimeout(() => {
      this.#disconnectTimer = null;
      try {
        this.#services.lifecycle.disable({
          subscriberId,
          actor: 'system',
          reason: 'connection_closed',
          graceMs,
          closeCode: `${code}:${reason}`.slice(0, 128),
        });
      } catch (error) {
        this.#services.logger.warn('ws_v2_disconnect_disable_failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }, graceMs);
    this.#disconnectTimer.unref?.();
  }

  #clearAuthTimer(): void {
    if (this.#authTimer === null) return;
    clearTimeout(this.#authTimer);
    this.#authTimer = null;
  }

  #clearDisconnectTimer(): void {
    if (this.#disconnectTimer === null) return;
    clearTimeout(this.#disconnectTimer);
    this.#disconnectTimer = null;
  }
}
