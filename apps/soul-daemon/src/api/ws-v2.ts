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
import type { EventSnapshotLimits, NotificationClaim } from '@soul-harness/persistence';
import {
  createProjectionConsumer,
  createProjectionMembershipCoordinator,
  type ProjectionConsumer,
  type ProjectionConsumerConfig,
  type ProjectionMembershipChange,
  type ProjectionNotification,
  type ProjectionRecoverySignal,
  type RuntimeMembershipMessage,
  type RuntimeSnapshot,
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
  projectionReconnect: 1013,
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
    this.#close(CLOSE.unknownMessage, 'unknown_message', true);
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
      const personaCount = snapshot.personas.length;
      for (const [personaIndex, persona] of snapshot.personas.entries()) {
        const boundary = boundaries.get(persona.personaId);
        if (boundary === undefined) throw new Error('missing c6 boundary');
        let cursor: string | undefined;
        for (;;) {
          const page = this.#services.snapshotService.page(snapshot, {
            personaId: persona.personaId,
            ...(cursor === undefined ? {} : { cursor }),
            pageSize: this.#services.config.snapshotLimits.pageSize,
          });
          this.#send({
            type: 'event_snapshot',
            snapshotId,
            personaId: persona.personaId,
            personaIndex,
            personaCount,
            watermark: persona.h,
            c6: boundary,
            scope: persona.scope,
            events: page.rows,
            page: { cursor: page.nextCursor, hasMore: page.hasMore },
          });
          if (!page.hasMore) break;
          cursor = page.nextCursor ?? undefined;
          if (cursor === undefined) throw new Error('missing page cursor');
        }
      }
      this.#send({
        type: 'snapshot_complete',
        snapshotId,
        personas: snapshot.personas.map((persona) => ({
          personaId: persona.personaId,
          watermark: persona.h,
        })),
      });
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
      this.#invalidate(message.personaId, 'membership_inconsistent', message.c6);
      this.#close(CLOSE.projectionReconnect, 'projection_recalibrate_reconnect', true);
    }
  }

  // Interim: a single-Persona gap/overflow closes the whole connection so the
  // client can reconnect and re-snapshot. 1013 is deliberate here (reconnect
  // recovery), not the slow-client queue overflow reason. E4c replaces this
  // with pause-Persona plus local Pull.
  #onRecoveryRequired(signal: ProjectionRecoverySignal): void {
    if (this.#closed) return;
    const coordinator = this.#coordinator;
    if (coordinator === null) return;
    this.#invalidate(
      signal.personaId,
      signal.reason === 'gap' ? 'gap' : 'overflow',
      coordinator.boundary(signal.personaId),
    );
    this.#close(
      CLOSE.projectionReconnect,
      signal.reason === 'gap' ? 'projection_gap_reconnect' : 'projection_overflow_reconnect',
      true,
    );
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
