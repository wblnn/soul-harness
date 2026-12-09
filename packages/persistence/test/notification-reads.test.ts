import type { AdapterId, EventId, PersonaId, SourceId } from '@soul-harness/contracts';
import { afterAll, describe, expect, it } from 'vitest';

import { createRepositories, type Store } from '../src/index.js';
import { closeAll, openMigratedStore } from './helpers/fixture.js';

const NOW = 1_731_700_000_000;
const PERSONA = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABC' as PersonaId;
const OTHER = 'psn_01JQ8Z3K5M7P9R2T4V6X8Z0ABD' as PersonaId;
const EVENT = 'evt_01JQ8Z3K5M7P9R2T4V6X8Z0ABE' as EventId;
const SOURCE = 'mc.chat' as SourceId;
const ADAPTER = 'mc' as AdapterId;

afterAll(() => closeAll());

function setup(): Store {
  const store = openMigratedStore();
  const repos = createRepositories(store);
  for (const [id, name] of [
    [PERSONA, 'A'],
    [OTHER, 'B'],
  ] as const) {
    repos.personas.insert({
      id,
      displayName: name,
      state: 'RUNNING',
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
  for (const subscriberId of ['sub-a', 'sub-b', 'sub-c']) {
    repos.notifications.registerSubscriber({
      subscriberId,
      personaIds: [subscriberId === 'sub-c' ? OTHER : PERSONA],
      registeredAt: NOW,
    });
  }
  return store;
}

describe('management subscriber reads', () => {
  it('lists bounded subscribers with state/persona filters and pagination', () => {
    const store = setup();
    const reads = createRepositories(store).notificationReads;
    const first = reads.listSubscribers({ limit: 2 });
    expect(first.subscribers.map((row) => row.subscriberId)).toEqual(['sub-a', 'sub-b']);
    expect(first.nextCursor).toBe('sub-b');

    const second = reads.listSubscribers({ limit: 2, after: first.nextCursor as string });
    expect(second.subscribers.map((row) => row.subscriberId)).toEqual(['sub-c']);
    expect(second.nextCursor).toBeNull();

    expect(
      reads.listSubscribers({ personaId: OTHER }).subscribers.map((row) => row.subscriberId),
    ).toEqual(['sub-c']);
    createRepositories(store).retention.disableSubscriber({
      subscriberId: 'sub-a',
      disabledAt: NOW,
      actor: 'operator',
      reason: 'maintenance',
    });
    expect(
      reads.listSubscribers({ state: 'disabled' }).subscribers.map((row) => row.subscriberId),
    ).toEqual(['sub-a']);
  });

  it('lists unresolved DLQ entries without a body and removes them after skip', () => {
    const store = setup();
    const repos = createRepositories(store);
    repos.events.commitP1Envelope({
      id: EVENT,
      personaId: PERSONA,
      source: SOURCE,
      adapterId: ADAPTER,
      adapterEventRef: 'ref-reads',
      receivedAt: NOW,
      updatedAt: NOW,
      outcome: { status: 'accepted' },
    });
    const claim = repos.notifications.claimNext({
      subscriberId: 'sub-a',
      personaId: PERSONA,
      owner: 'worker',
      now: NOW,
      leaseMs: 1_000,
      maxAttempts: 1,
    });
    expect(claim.status).toBe('claimed');
    if (claim.status !== 'claimed') throw new Error('claim failed');
    repos.notifications.failAttempt({
      subscriberId: 'sub-a',
      personaId: PERSONA,
      sequence: claim.claim.sequence,
      generation: claim.claim.generation,
      owner: 'worker',
      now: NOW + 1,
      maxAttempts: 1,
      retryBaseMs: 1,
      retryMaxMs: 2,
      errorCode: 'consumer_error',
    });

    const dlq = repos.notificationReads.listDlq({ subscriberId: 'sub-a' });
    expect(dlq.entries).toMatchObject([
      {
        personaId: PERSONA,
        eventId: EVENT,
        sequence: 1,
        attempts: 1,
        lastError: 'consumer_error',
      },
    ]);
    expect(Object.keys(dlq.entries[0] ?? {})).not.toContain('summary');
    expect(Object.keys(dlq.entries[0] ?? {})).not.toContain('payload');

    repos.dispositions.skipDlq({
      subscriberId: 'sub-a',
      personaId: PERSONA,
      sequence: 1,
      authorization: { actor: 'operator', reason: 'manual_skip' },
      now: NOW + 2,
    });
    expect(repos.notificationReads.listDlq({ subscriberId: 'sub-a' }).entries).toEqual([]);
  });
});
