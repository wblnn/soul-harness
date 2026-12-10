/**
 * `@soul-harness/adapter-sdk` — SH-010 E1.
 *
 * Workspace dependency: only `@soul-harness/contracts`.
 * It does not depend on runtime, daemon, or persistence. It does not issue or
 * verify capabilities, does not implement the Daemon transport, and does not
 * persist a Registry. The in-memory Registry is a test double for the E0
 * contract shape, not the E2 production Registry.
 */

export { AdapterSdkError, type AdapterSdkErrorCode } from './errors.js';
export { generateRequestNonce, requireRequestNonce, type NonceOptions } from './nonce.js';
export {
  buildStimulusInput,
  createDelivery,
  validateStimulusInput,
  type AdapterDelivery,
  type StimulusBuildOptions,
  type StimulusDraft,
} from './stimulus.js';
export {
  createAdapterClient,
  type AdapterClientOptions,
  type AdapterFetch,
  type AdapterFetchResponse,
  type AdapterSendResult,
} from './client.js';
export {
  AdapterRegistryError,
  createInMemoryAdapterRegistry,
  type AdapterRegistry,
  type AdapterRegistryEntry,
  type AdapterRegistryErrorCode,
  type AdapterRegistryStatus,
  type RegisterAdapterInput,
  type RevokeAdapterInput,
  type RotateAdapterInput,
} from './registry.js';
