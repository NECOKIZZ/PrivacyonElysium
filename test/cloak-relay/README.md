# Cloak's relay, unmodified, for tests

`gloam.mjs` and `sendQueue.mjs` are copied byte for byte from Cloak's public repo (cloakonelysium-beep/cloak,
`services/keeper/`, commit cee031e, MIT, see LICENSE). The fork tests run them with Cloak's mainnet settings (from
Cloak's `render.yaml`) as the relay, so a test passes only if every relayed call is one Cloak's relay already serves.
Privacy on Elysium asks Cloak for nothing: if a test needs a call this relay refuses, the design is wrong, not the relay.

    sha256 gloam.mjs      75d4455743616426e72a3c3fb00936a2cf0f8f246ca51202e7b7b987d8726fc7
    sha256 sendQueue.mjs  6976a959af270b5a7f6a0b60a981cf7d6f606e537749a0bf2e328f77b94c46ad

`relay.ts` wraps it as an SDK submitter.
