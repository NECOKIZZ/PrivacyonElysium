# Cloak's relay code, unmodified

`gloam.mjs`, `sendQueue.mjs` and `sales.mjs` are byte copies of Cloak's public keeper (cloakonelysium-beep/cloak,
`services/keeper/`, commit cee031e, MIT, see LICENSE), the same files as `test/cloak-relay/`. Our keeper runs
`gloam.mjs` as is for the vault, memo and receive-address calls; seat calls go to our own rules (`../src/seats.ts`).

    sha256 gloam.mjs      75d4455743616426e72a3c3fb00936a2cf0f8f246ca51202e7b7b987d8726fc7
    sha256 sendQueue.mjs  6976a959af270b5a7f6a0b60a981cf7d6f606e537749a0bf2e328f77b94c46ad
    sha256 sales.mjs      cfbd07850a9cffba61f378ca74368d26fe495c80878fd2d9abea265dfa2602b4
