# How private wallets do it (December 2026)

Research for the Cloak Wallet item in [ROADMAP.md](ROADMAP.md). Sources are at the end; where a claim comes only from
a project's own marketing or from news coverage, it says so.

## The four approaches

| Approach | Who | What the dApp sees | Works with any dApp? |
|---|---|---|---|
| **Shielded balance + adapter contract** | RAILGUN (Railway wallet, Anon Wallet extension) | RAILGUN's shared adapter contract | Only dApps someone wrote a "recipe" for |
| **Shielded pool + withdraw to a fresh address** | Privacy Pools by 0xbow, now inside Ambire's extension | A fresh normal address | Yes, once withdrawn |
| **Per-dApp addresses** | Kohaku (Ethereum Foundation's wallet SDK and reference wallet, a fork of Ambire) | A different address per site | Yes |
| **Stealth addresses** | Fluidkey, Umbra | A fresh smart account per incoming payment | Receiving yes; using dApps is not the focus |

### 1. RAILGUN: the money never leaves the shielded pool
- Railway shows two addresses: a normal public one and a private `0zk…` one whose balance only the owner can see.
- To use a dApp, one transaction **unshields into RAILGUN's Relay Adapt contract, runs the dApp calls from it, and
  reshields the result**. If any call fails, the whole thing reverts. A "broadcaster" network submits the transaction
  so the user's own address never pays gas.
- Each dApp needs a **recipe** (a list of calls written for it). Verified recipes exist for swaps through 0x, and are
  planned for vaults, LP, staking and more. "RAILGUN Connect" injects a RAILGUN wallet into a dApp; it was tested on
  CowSwap (news coverage only, no technical docs found).
- Fees: 0.25% to shield or unshield, plus a broadcaster fee.
- **Lesson for Cloak:** the strongest privacy (nothing ever sits at a public address), but the weakest compatibility:
  it only works where an adapter recipe exists, and it fails anything that needs the same account over time (an open
  perps position, a game round, a token launch). That's why Cloak's seats hold the position at an address.

### 2. Privacy Pools and Ambire: a shielded pool built into a normal wallet
- Deposits are vetted by an Association Set Provider. Approved funds can be withdrawn privately to an address of the
  user's choosing, usually a fresh one. A deposit later found to be illicit can be dropped from the set without
  touching anyone else's.
- Ambire launched private transfers in its browser extension on 1 December 2026, using Privacy Pools and the Kohaku
  SDK. RAILGUN and Tornado Cash integrations are planned; Ambire won't commit to a timeline.
- L2BEAT's warnings: signing in with a wallet on the default RPC lets the RPC link the wallet to the withdrawal by
  timing; derive the account from a recovery phrase rather than a wallet signature; withdraw through a relayer.
- **Lesson for Cloak:** this is the closest model to Gloam's compliance story (screened deposits, removable bad
  actors), and proof that a mainstream extension will carry a shielded pool. The RPC and sign-in warnings apply to us
  too: Cloak accounts are derived from a wallet signature today.

### 3. Kohaku: one address per dApp, by default
- The Ethereum Foundation's privacy wallet SDK, with a reference wallet built as an extension fork of Ambire, aimed
  at power users and still not production-ready.
- **Each dApp the user connects to gets a fresh address**, breaking the link between their activity on different
  apps. Vitalik endorsed it in May 2026 as "a really important starting point".
- Plans also cover hiding the IP, peer-to-peer broadcasting, and private recovery, plus RAILGUN and Privacy Pools
  plugins. The RAILGUN package is marked as under maintenance, and parts of the code are unaudited.
- Coverage doesn't say how the per-dApp addresses are derived or funded.
- **Lesson for Cloak:** this is exactly the Cloak Wallet's identity model, and it validates it. Kohaku's gap is
  funding: a fresh address with no private way to fund it is easy to link. Cloak's answer, funding each identity
  from Gloam's vault in standard amounts, is the part they haven't shown. And Kohaku isn't on Elysium.

### 4. Fluidkey: stealth addresses for receiving
- Each incoming payment goes to a fresh 1/1 Safe smart account. It is deployed only when the user spends from it, and
  gas can be sponsored. Addresses are derived so the user can recover everything without Fluidkey, using an
  open-source kit.
- Limits (L2BEAT): sender, asset, amount and destination stay public; spending from several of the user's Safes at
  once shows they belong together. A 2024 audit noted the server held the viewing key to generate addresses.
- **Lesson for Cloak:** smart-account identities enable gas sponsorship, but cost compatibility (signatures, EOA-only
  checks). Spending from several identities at once links them, which is a rule the Cloak Wallet should enforce: never
  combine identities in one transaction; always go back through the vault.

## Packaging: extension or MetaMask Snap?
MetaMask's custom-account Snaps (the Keyring API) can show custom EVM accounts inside MetaMask and sign for any chain
id. But **MetaMask is not accepting allowlisting requests for custom-account Snaps right now**, so a Cloak Snap
couldn't ship to normal users. **Own extension first**, as Ambire and Anon Wallet did; revisit the Snap if MetaMask
reopens allowlisting.

## What this means for the Cloak Wallet
1. **Per-site identities are the right model**, and the Ethereum Foundation is betting on the same one.
2. **Our edge is funding.** Kohaku gives fresh addresses; Gloam gives them private money. Standard amounts, delays and
   pre-funding are the feature.
3. **Plain addresses over adapters.** RAILGUN's adapter model breaks anything that holds a position; seats already
   taught us that.
4. **Never merge identities.** Spending from two identities together links them (Fluidkey's lesson); route through
   the vault.
5. **Mind the sign-in and the RPC.** Offer recovery-phrase accounts as well as wallet-signature ones, and an RPC choice
   (Privacy Pools' lesson).
6. **Compliance as a feature.** Ambire shipping Privacy Pools shows a screened pool is acceptable in a mainstream
   wallet; Gloam's screening plays the same role.

## Sources
- RAILGUN: [Railway wallet on ethereum.org](https://ethereum.org/wallets/find-wallet/railway-wallet/),
  [cross-contract calls](https://docs.railgun.org/developer-guide/wallet/transactions/cross-contract-calls),
  [Cookbook recipes](https://docs.railgun.org/developer-guide/cookbook/write/recipe),
  [integrations / RAILGUN Connect](https://railgun.org/integrations),
  [Anon Wallet extension](https://chromewebstore.google.com/detail/anon-wallet-private-evm-w/gnkbgepgknkbhnnbaihklcfkjhbclajk),
  [L2BEAT](https://l2beat.com/privacy/projects/railgun)
- Privacy Pools / Ambire: [L2BEAT](https://l2beat.com/privacy/projects/privacy-pools),
  [Bankless guide](https://www.bankless.com/read/0xbows-privacy-pools),
  [Ambire private transfers launch](https://www.ad-hoc-news.de/boerse/news/marktberichte/ethereum-price-ambire-launches-private-transfers-on-ethereum-mainnet/70649779),
  [crypto.news on Kohaku and Ambire](https://crypto.news/ethereum-foundation-default-wallet-privacy-kohaku/)
- Kohaku: [QuickNode deep-dive](https://blog.quicknode.com/ethereum-kohaku-wallet-privacy-roadmap/),
  [Vitalik on per-dApp addresses](https://news.bitcoin.com/vitalik-kohaku-per-dapp-address-ethereum-privacy/),
  [Wonderland handbook](https://ef.handbook.wonderland.xyz/docs/kohaku/overview/)
- Fluidkey: [technical walkthrough](https://docs.fluidkey.com/technical-walkthrough),
  [L2BEAT](https://l2beat.com/privacy/projects/fluidkey),
  [Dedaub audit](https://dedaub.com/audits/fluidkey/fluidkey-stealth-account-kit-may-24-2024/)
- MetaMask Snaps: [custom EVM accounts](https://docs.metamask.io/snaps/features/custom-evm-accounts.md)
