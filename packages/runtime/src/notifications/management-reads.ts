/** E6 read-only Runtime facade for management subscriber/DLQ listing. */

import {
  createRepositories,
  type DeadLetterEntry,
  type ListDlqInput,
  type ListDlqResult,
  type ListSubscribersInput,
  type ListSubscribersResult,
  type Store,
} from '@soul-harness/persistence';

import { RuntimeError } from '../errors.js';

export interface NotificationManagementReads {
  listSubscribers(input?: ListSubscribersInput): ListSubscribersResult;
  listDlq(input: ListDlqInput): ListDlqResult;
}

export interface NotificationManagementReadsOptions {
  readonly store: Store;
}

export function createNotificationManagementReads(
  options: NotificationManagementReadsOptions,
): NotificationManagementReads {
  if (options === null || typeof options !== 'object' || options.store === undefined) {
    throw new RuntimeError('invalid_argument', 'options.store is required', {
      details: { field: 'options.store' },
    });
  }
  const reads = createRepositories(options.store).notificationReads;
  return {
    listSubscribers: (input) => reads.listSubscribers(input),
    listDlq: (input) => reads.listDlq(input),
  };
}

export type {
  DeadLetterEntry,
  ListDlqInput,
  ListDlqResult,
  ListSubscribersInput,
  ListSubscribersResult,
};
