# Cloak's relay, unmodified, for tests

`gloam.mjs`, `sendQueue.mjs` and `sales.mjs` are copied byte for byte from Cloak's public repo (cloakonelysium-beep/cloak,
`services/keeper/`, commit cee031e, MIT, see LICENSE). The fork tests run them with Cloak's mainnet settings (from
Cloak's `render.yaml`) as the relay, so a test passes only if every relayed call is one Cloak's relay already serves.
Privacy on Elysium asks Cloak for nothing: if a test needs a call this relay refuses, the design is wrong, not the relay.

    sha256 gloam.mjs      75d4455743616426e72a3c3fb00936a2cf0f8f246ca51202e7b7b987d8726fc7
    sha256 sendQueue.mjs  6976a959af270b5a7f6a0b60a981cf7d6f606e537749a0bf2e328f77b94c46ad
    sha256 sales.mjs      cfbd07850a9cffba61f378ca74368d26fe495c80878fd2d9abea265dfa2602b4

The relay checks bids as Cloak's keeper does (`cloakSaleCheck`): a bid account's calls are relayed only on sales
Cloak's own factories made. Seats used for anything else (Eloscape, Pantheon, HyperFlow, Montra) are refused.

`relay.ts` wraps it as an SDK submitter.
