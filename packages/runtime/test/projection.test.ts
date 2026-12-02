import type { EventId, PersonaId } from '@soul-harness/contracts';
import { describe, expect, it } from 'vitest';

import {
  createProjectionConsumer,
  type C6ProjectionBoundary,
  type ProjectionConsumer,
  type ProjectionNotification,
  type ProjectionRecoverySignal,
} from '../src/index.js';

const BODY = '000000000000000000000000';
const PERSONA = `psn_${BODY}01` as PersonaId;
const OTHER = `psn_${BODY}02` as PersonaId;
const EVENT = `evt_${BODY}01` as EventId;

function n(sequence: number, personaId: PersonaId = PERSONA): ProjectionNotification {
  return { personaId, sequence, eventId: EVENT, status: 'accepted' };
}

function boundary(version = 1, epoch = 1): C6ProjectionBoundary {
  return { version, epoch };
}

function makeConsumer(overrides: { maxPending?: number; maxReorder?: number } = {}) {
  const delivered: number[] = [];
  const recovered: ProjectionRecoverySignal[] = [];
  const consumer = createProjectionConsumer({
    config: {
      maxPendingPerPersona: overrides.maxPending ?? 8,
      maxReorderPerPersona: overrides.maxReorder ?? 2,
    },
    onDelivery: (notification) => {
      delivered.push(notification.sequence);
    },
    onRecoveryRequired: (signal) => {
      recovered.push(signal);
    },
  });
  return { consumer, delivered, recovered };
}

function calibrate(
  consumer: ProjectionConsumer,
  h: number,
  c6: C6ProjectionBoundary = boundary(),
  members: string[] = ['evt-a'],
) {
  return consumer.calibrate({ personaId: PERSONA, h, c6, members });
}

describe('C3 subscription and snapshot boundary', () => {
  it('requires subscription before calibration and enforces S <= H', () => {
    const { consumer } = makeConsumer();
    expect(calibrate(consumer, 5)).toMatchObject({ status: 'rejected', reason: 'not_subscribed' });

    consumer.subscribe({ personaId: PERSONA, s: 6 });
    expect(calibrate(consumer, 5)).toMatchObject({ status: 'rejected', reason: 's_ahead_of_h' });
    expect(consumer.getState(PERSONA)?.calibrated).toBe(false);
  });

  it('covers (S,H] from the snapshot and ignores before-S notifications', () => {
    const { consumer, delivered } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 3 });
    expect(consumer.accept(n(3))).toMatchObject({ status: 'ignored', reason: 'before_s' });
    expect(consumer.accept(n(4))).toMatchObject({ status: 'buffered' });
    expect(consumer.accept(n(5))).toMatchObject({ status: 'buffered' });

    expect(calibrate(consumer, 5)).toMatchObject({ status: 'applied', dropped: 2, delivered: 0 });
    expect(delivered).toStrictEqual([]);
    expect(consumer.accept(n(4))).toMatchObject({ status: 'ignored', reason: 'covered' });
    expect(consumer.accept(n(6))).toMatchObject({ status: 'delivered' });
    expect(delivered).toStrictEqual([6]);
  });
});

describe('C4.9 reorder, duplicates and gap', () => {
  it('reorders strict distinct sequences and ignores duplicates', () => {
    const { consumer, delivered } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    calibrate(consumer, 0);

    expect(consumer.accept(n(2))).toMatchObject({ status: 'buffered' });
    expect(consumer.accept(n(1))).toMatchObject({ status: 'delivered' });
    expect(delivered).toStrictEqual([1, 2]);
    expect(consumer.accept(n(1))).toMatchObject({ status: 'ignored', reason: 'duplicate' });
    expect(delivered).toStrictEqual([1, 2]);
  });

  it('pauses a Persona on a gap, signals recovery and never sends the larger sequence', () => {
    const { consumer, delivered, recovered } = makeConsumer({ maxReorder: 1 });
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    calibrate(consumer, 0);

    expect(consumer.accept(n(3))).toMatchObject({ status: 'paused', reason: 'gap' });
    expect(delivered).toStrictEqual([]);
    expect(recovered).toMatchObject([
      { personaId: PERSONA, expectedSequence: 1, receivedSequence: 3, reason: 'gap' },
    ]);
    expect(consumer.accept(n(1))).toMatchObject({ status: 'paused' });
    expect(delivered).toStrictEqual([]);
  });

  it('pauses on pending overflow without dropping the queued notification', () => {
    const { consumer, delivered, recovered } = makeConsumer({ maxPending: 1, maxReorder: 3 });
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    calibrate(consumer, 0);

    expect(consumer.accept(n(2))).toMatchObject({ status: 'buffered' });
    expect(consumer.accept(n(3))).toMatchObject({ status: 'paused', reason: 'overflow' });
    expect(delivered).toStrictEqual([]);
    expect(recovered).toHaveLength(1);
    expect(consumer.getState(PERSONA)?.pending).toBe(1);
  });

  it('keeps Personas independent', () => {
    const { consumer, delivered } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    consumer.subscribe({ personaId: OTHER, s: 0 });
    calibrate(consumer, 0);
    consumer.calibrate({ personaId: OTHER, h: 0, c6: boundary(), members: [] });

    expect(consumer.accept(n(2, PERSONA))).toMatchObject({ status: 'buffered' });
    expect(consumer.accept(n(1, OTHER))).toMatchObject({ status: 'delivered' });
    expect(consumer.accept(n(1, PERSONA))).toMatchObject({ status: 'delivered' });
    expect(delivered).toStrictEqual([1, 1, 2]);
  });
});

describe('C4.4 pending watermark and atomic calibration', () => {
  it('drops <=H, retains >H, delivers H+1 first and waits for a hole', () => {
    const { consumer, delivered } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    consumer.accept(n(4));
    consumer.accept(n(6));

    expect(calibrate(consumer, 3)).toMatchObject({
      status: 'applied',
      dropped: 0,
      retained: 1,
      delivered: 1,
    });
    expect(delivered).toStrictEqual([4]);
    expect(consumer.accept(n(6))).toMatchObject({ status: 'ignored', reason: 'duplicate' });
    expect(consumer.accept(n(5))).toMatchObject({ status: 'delivered' });
    expect(delivered).toStrictEqual([4, 5, 6]);
  });

  it('does not partially change state when calibration is rejected', () => {
    const { consumer, delivered } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    consumer.accept(n(2));
    expect(consumer.getState(PERSONA)).toMatchObject({ calibrated: false, pending: 1 });

    const missing = consumer.calibrate({
      personaId: PERSONA,
      h: 1,
      members: [],
    } as unknown as Parameters<ProjectionConsumer['calibrate']>[0]);
    expect(missing).toMatchObject({ status: 'rejected', reason: 'missing_c6' });
    expect(consumer.getState(PERSONA)).toMatchObject({ calibrated: false, pending: 1, h: null });
    expect(delivered).toStrictEqual([]);

    expect(calibrate(consumer, 1)).toMatchObject({ status: 'applied', retained: 0, delivered: 1 });
    expect(delivered).toStrictEqual([2]);
  });

  it('replaces H on a newer calibration and does not filter >H by projection membership', () => {
    const { consumer, delivered } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    calibrate(consumer, 3, boundary(), []);
    expect(consumer.accept(n(4))).toMatchObject({ status: 'delivered' });

    const next = calibrate(consumer, 5, boundary(2), []);
    expect(next).toMatchObject({ status: 'applied', retained: 0 });
    expect(consumer.getState(PERSONA)).toMatchObject({ h: 5, deliveredThrough: 5 });
    expect(delivered).toStrictEqual([4]);
  });
});

describe('C6 projection boundary', () => {
  it('requires C6 with H and models enter/exit observably', () => {
    const { consumer } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    const applied = calibrate(consumer, 0, boundary(1), ['evt-a', 'evt-b']);
    expect(applied.status).toBe('applied');
    expect(consumer.getState(PERSONA)?.members).toStrictEqual({
      'evt-a': 'present',
      'evt-b': 'present',
    });

    expect(
      consumer.applyMembership({
        personaId: PERSONA,
        c6: boundary(2),
        kind: 'exit',
        memberId: 'evt-a',
      }),
    ).toMatchObject({ status: 'applied', kind: 'exit' });
    expect(consumer.getState(PERSONA)?.members['evt-a']).toBe('tombstone');

    expect(
      consumer.applyMembership({
        personaId: PERSONA,
        c6: boundary(3),
        kind: 'enter',
        memberId: 'evt-c',
      }),
    ).toMatchObject({ status: 'applied', kind: 'enter' });
    expect(consumer.getState(PERSONA)?.members['evt-c']).toBe('present');
  });

  it('rejects missing C6 and marks inconsistent membership for recalibration', () => {
    const { consumer } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    expect(
      consumer.calibrate({
        personaId: PERSONA,
        h: 0,
        members: [],
      } as unknown as Parameters<ProjectionConsumer['calibrate']>[0]),
    ).toMatchObject({ status: 'rejected', reason: 'missing_c6' });

    calibrate(consumer, 0, boundary(1), ['evt-a']);
    expect(
      consumer.applyMembership({
        personaId: PERSONA,
        c6: boundary(2),
        kind: 'exit',
        memberId: 'evt-missing',
      }),
    ).toMatchObject({ status: 'recalibrate_required', reason: 'missing_member' });
    expect(consumer.getState(PERSONA)?.calibrated).toBe(false);
  });

  it('marks version jumps and epoch changes for recalibration without applying them', () => {
    const { consumer } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    calibrate(consumer, 0, boundary(1), ['evt-a']);

    expect(
      consumer.applyMembership({
        personaId: PERSONA,
        c6: boundary(3),
        kind: 'enter',
        memberId: 'evt-b',
      }),
    ).toMatchObject({ status: 'recalibrate_required', reason: 'version_jump' });
    expect(consumer.getState(PERSONA)?.members['evt-b']).toBeUndefined();

    calibrate(consumer, 0, boundary(5), ['evt-a']);
    expect(
      consumer.applyMembership({
        personaId: PERSONA,
        c6: boundary(6, 2),
        kind: 'enter',
        memberId: 'evt-b',
      }),
    ).toMatchObject({ status: 'recalibrate_required', reason: 'epoch_changed' });
    expect(consumer.getState(PERSONA)?.members['evt-b']).toBeUndefined();
  });

  it('does not use H as the membership freshness boundary', () => {
    const { consumer } = makeConsumer();
    consumer.subscribe({ personaId: PERSONA, s: 0 });
    calibrate(consumer, 100, boundary(7), ['evt-a']);
    expect(
      consumer.applyMembership({
        personaId: PERSONA,
        c6: boundary(8),
        kind: 'exit',
        memberId: 'evt-a',
      }),
    ).toMatchObject({ status: 'applied' });
    expect(consumer.getState(PERSONA)?.members['evt-a']).toBe('tombstone');
  });
});
