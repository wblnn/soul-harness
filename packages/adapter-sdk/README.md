# `@soul-harness/adapter-sdk` — SH-010 E1

Adapter-side protocol helpers and an **in-memory Registry test double**.

> **Status:** SH-010 E1 only. This package does not mean SH-010 is implemented or accepted. It does not include Daemon transport, `POST /v1/stimuli`, capability issuance/verification, persistence, a CLI, or an E2E Mock Adapter.

## Responsibility

- validate a closed `soul.stimulus.input.v1` document (reject `receivedAt`)
- build one logical delivery with a cryptographically random `requestNonce`
- provide a client-side capability HTTP client
- provide the E0 §6.1 Registry port shape and an in-memory test implementation
- provide SDK-local errors that do not carry response bodies or payloads

## Hard boundaries

- **Workspace dependency:** `@soul-harness/contracts` only.
- **No dependency:** runtime, daemon, persistence.
- **No production Registry:** `createInMemoryAdapterRegistry` is a test double. It does not persist, issue tokens, verify capability hashes, or authorize HTTP.
- **No transport:** the client sends one request; Daemon routing is E3.
- **No platform adapters:** no DSH / Minecraft / QQ code.
- **No `receivedAt`:** only Ingress may generate it.
- **No content-derived nonce:** `generateRequestNonce` accepts no payload and uses 16 random bytes (128 bits).

## Registry placement (E1 decision)

E0 §8.5 says Registry wire types stay Daemon-local, and §8.6 keeps Daemon independent of adapter-sdk. Therefore:

- the E1 `AdapterRegistry` port + memory implementation live here as a **reference/test contract**;
- E2's production Registry is **Daemon-owned** and must not be created by importing this package;
- no `daemon → adapter-sdk` dependency is introduced by E1;
- if E2 needs a shared production Registry contract, that is a separate boundary decision and must stop/report, not be smuggled into this package.

## Usage

```ts
import {
  buildStimulusInput,
  createAdapterClient,
  createDelivery,
} from '@soul-harness/adapter-sdk';

const delivery = createDelivery({
  personaId,
  adapterId,
  source,
  adapterEventRef,
  payload: { kind: 'text', version: 1, text: '...' },
});

const client = createAdapterClient({
  endpoint: 'http://127.0.0.1:18700/v1/stimuli',
  capability: process.env.SOUL_ADAPTER_CAPABILITY!,
});

await client.send(delivery.stimulus);
// Retry the same `delivery.stimulus` to reuse requestNonce + adapterEventRef.
```

## Tests

```bash
pnpm --filter @soul-harness/adapter-sdk test
pnpm --filter @soul-harness/adapter-sdk typecheck
```
