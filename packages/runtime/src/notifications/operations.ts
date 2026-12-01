/**
 * Explicit notification operations (E4).
 *
 * This is the Runtime-side operation surface for E6 HTTP wiring. It performs
 * no authorization decision of its own: every call must carry the actor,
 * reason and optional operation id that the Persistence audit row records.
 */

import {
  createRepositories,
  type DeleteSubscriberInput,
  type DeleteSubscriberResult,
  type ResyncSubscriberInput,
  type ResyncSubscriberResult,
  type SkipDlqInput,
  type SkipDlqResult,
  type Store,
} from '@soul-harness/persistence';

export interface NotificationOperations {
  resync(input: ResyncSubscriberInput): ResyncSubscriberResult;
  skipDlq(input: SkipDlqInput): SkipDlqResult;
  deleteSubscriber(input: DeleteSubscriberInput): DeleteSubscriberResult;
}

export function createNotificationOperations(store: Store): NotificationOperations {
  const dispositions = createRepositories(store).dispositions;
  return {
    resync: (input) => dispositions.resyncSubscriber(input),
    skipDlq: (input) => dispositions.skipDlq(input),
    deleteSubscriber: (input) => dispositions.deleteSubscriber(input),
  };
}
