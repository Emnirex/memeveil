# MemeVeil

**Live demo (BSC testnet):** https://memeveil.vercel.app · **Repo:** https://github.com/Emnirex/memeveil

**Private moves. Public proof.** Sealed, verifiable memecoin trade intents on BNB Smart Chain.

Built for the **BNB Privacy Hackathon** (HackQuest), track **Four.meme: Private Moves, Public Memes**.

> ⚠️ **Testnet prototype. Test assets only.** Everything runs on BNB Smart Chain **testnet** (chain 97) with synthetic tokens (**tUSD** and **tPEPE**, both labelled "TEST ONLY"). The market is a **simulated** Four.meme-style bonding curve. Nothing here is a mainnet launch, a token sale or financial advice.

- **Live app:** _add your Vercel URL here_
- **Contracts (BSC testnet):**
  - VeilBatch: [\`0xcA8860CEc189099ee895E0a0bFd6D198a5b7b034\`](https://testnet.bscscan.com/address/0xcA8860CEc189099ee895E0a0bFd6D198a5b7b034)
  - TestBondingMarket (simulated curve): [\`0xf0130fA5CF25edE07B69a14938D1d1Fe8258c1f0\`](https://testnet.bscscan.com/address/0xf0130fA5CF25edE07B69a14938D1d1Fe8258c1f0)
  - tPEPE (TEST): [\`0x58477C28B88aebDFD9d2E8cC061066D2aE3412d0\`](https://testnet.bscscan.com/address/0x58477C28B88aebDFD9d2E8cC061066D2aE3412d0)
  - tUSD (TEST): [\`0x756E4c3DD143d162Ab3A296C4feCE0D901C0dF89\`](https://testnet.bscscan.com/address/0x756E4c3DD143d162Ab3A296C4feCE0D901C0dF89)

## The problem

On memecoin launchpads every buy is public the moment it hits the mempool. That leaks three things a trader would rather keep:

1. **Intent before execution.** Snipers and MEV bots see a pending buy and jump in front of it (front-running, sandwiching).
2. **Strategy after execution.** Copy-trading bots mirror wallets known to buy early, so a good trader's edge disappears and their entries get crowded.
3. **Who gets in first.** Launch ordering rewards whoever pays the most gas or runs the fastest bot, not the community.

## The idea

MemeVeil turns a trade into a **sealed intent**:

1. **Seal.** During a batch's commit window you post only \`keccak256(chainId, contract, batchId, you, side, amount, limitPrice, salt)\`. The chain sees a hash and your address. Your side (buy or sell), size and price stay with you.
2. **Reveal.** In the reveal window you open the order. The contract checks it against your hash and locks the funds it needs from your vault balance.
3. **Settle.** After the window anyone can settle. Revealed orders fill against the market in an order derived from a seed that mixes **every revealed salt**, so nobody knew it while commits were open and no single trader picks it.
4. **Verify.** Every step is on-chain. Anyone can recompute each commitment, the seed and the fill order (the app has a one-click **Audit batch**), and a trader can later prove an order with a receipt (selective disclosure) without ever having shown it in advance.

Unrevealed orders lose a small bond to whoever settles, which pays keepers and makes "commit many, reveal the good ones" expensive.

## Who it is for

| User | Why |
| --- | --- |
| Memecoin traders | Enter a launch without broadcasting the buy to snipers and copy bots |
| Launchpads (Four.meme / OpenFour) | Offer a "sealed buy" mode for the first minutes of a launch so bots can't front-run the community |
| Communities, KOLs, contests | Prove entries and calls after the fact with receipts, without leaking them early |

## Privacy design (summary)

Full detail: [docs/PRIVACY.md](docs/PRIVACY.md).

| | Public | Private |
| --- | --- | --- |
| Commit window | commitment hash, trader address, bond | side, size, limit price, salt |
| Reveal window | each order once its owner reveals it | orders not yet revealed |
| After settlement | everything, plus seed and fill order | nothing (by design: auditable) |

- **Hiding:** a fresh 32-byte random salt makes the hash infeasible to brute-force even though side and size come from small ranges.
- **Binding:** the hash covers chain id, contract, batch id and trader, so a reveal can't be changed, replayed in another batch or claimed by someone who copied the hash.
- **Size hiding:** orders are funded from a pre-deposited vault balance, not from the commit transaction, so the commit carries no value that would leak size or side.
- **Fair ordering:** fill order = sort by \`keccak256(seed, commitment)\` with \`seed = keccak256(batchId, XOR of revealed salts)\`.
- **No admin:** no owner, no pause, no upgrade. Parameters are immutable.

## Threat model

| Threat | Mitigation | Residual risk |
| --- | --- | --- |
| Front-running / sandwich of a pending buy | Nothing to read while commits are open; fills happen at settlement in seed order | A sandwich around the \`settle\` transaction against the public curve is possible on a real AMM; see limits |
| Copy-trading a known wallet | Followers see a hash, not a buy, until the batch closes | Address is public; the deposit shows the wallet has funds |
| Brute-forcing a commitment | 256-bit random salt | Salt quality depends on the browser's CSPRNG |
| Changing an order after seeing others | Commitment is binding; reveal must match | A trader can **walk away** (not reveal) after seeing others' reveals. Costs the bond |
| Copying someone's hash | Hash includes trader; contract rejects reused commitments | — |
| Grinding the seed | Seed mixes all revealed salts | The **last revealer** can choose to reveal or not to pick between two seeds. Costs the bond |
| Griefing with unfunded or fake commits | Bond per commit, max 48 orders per batch, reveal fails if the vault can't fund it, so it's slashed | A whale can still fill a batch by paying bonds |
| Keeper censorship | Anyone can settle; reward is the slashed bonds | — |
| Lost receipt | Secret saved locally before the commit is sent; downloadable receipt | Clearing browser data before revealing loses the bond |

## Known limitations

- **Address privacy is out of scope.** Trader addresses and vault deposits are public. A deposit reveals an upper bound on order size. Next milestone: relayer-submitted commits and shielded deposits (for example via Privacy Pools v2 on BNB Chain).
- **Reveals are public within the reveal window.** This opens the "walk away" free option above, priced at the bond.
- **Sequential fills, not one clearing price.** Orders fill one by one against the curve in shuffled order. Later fills get worse prices on the same side. A uniform-price batch auction is on the roadmap.
- **Simulated market.** \`TestBondingMarket\` is a simplified virtual-reserve curve with no fees or migration. It's labelled as simulated everywhere. A production version routes through OpenFour Core (see [docs/OPENFOUR.md](docs/OPENFOUR.md)).
- **Not audited.** Hackathon code. Do not use with real funds.

## Misuse risks

- Hiding intent also hides it from regulators of market abuse. Settled batches are fully public, so wash trading and manipulation are still visible after the fact.
- Sealed-buy modes could be marketed as "guaranteed fair launches". They reduce, not remove, bot advantage (bots can still seal orders).
- Slashed bonds create a keeper incentive. That's intended, but keepers could collude with a trader who withholds a reveal.

## Tests

Contracts: 16 Hardhat tests (\`contracts/test\`). Frontend: 3 Vitest tests for the commitment, seed and ordering helpers, which must match Solidity byte for byte.

\`\`\`
cd contracts && npm install && npx hardhat test

  Test assets
    ✔ faucet mints tUSD with a cooldown
    ✔ bonding market prices move with buys and sells
  VeilBatch vault
    ✔ deposits and withdraws free balance only
  VeilBatch commit / reveal
    ✔ stores only a hash at commit time: side, size and limit are not on-chain
    ✔ rejects commits during the reveal window and reveals during the commit window
    ✔ rejects a reveal that does not match the commitment
    ✔ binds a commitment to its trader: a copied hash is useless
    ✔ cannot reveal an order you cannot fund (it gets slashed instead)
    ✔ needs a bond to commit and caps orders per batch
  VeilBatch settlement
    ✔ settles buys and sells, returns bonds and moves balances
    ✔ refunds an order whose limit price is not met
    ✔ slashes unrevealed commitments and pays the keeper
    ✔ execution order follows the public seed and can be recomputed off-chain
    ✔ an empty batch settles without effects
    ✔ cannot settle a batch twice nor reveal after it is settleable
  Gas bound
    ✔ settles a full batch of 48 revealed orders under 15M gas (≈3.48M used)

  16 passing
\`\`\`

\`\`\`
npm install && npm test     # Vitest: commitment / seed / order helpers
\`\`\`

An end-to-end browser run (local node with chain id 97, headless Chrome) sealed, revealed, settled and audited a 4-order batch, including one slashed order, and verified a receipt against the on-chain hash.

## Demo guide

1. Open the live app. Click **Connect Rabby / wallet** (it switches you to BNB testnet) or **⚡ Demo burner**.
2. You need a little testnet **tBNB** for gas. Get it free from the [BNB Chain testnet faucet](https://www.bnbchain.org/en/testnet-faucet).
3. Click **Get 1,000 tUSD** (test token), then **Deposit tUSD** into the MemeVeil vault.
   To try a sell, click **Public buy** to get some tPEPE (that's a normal, fully public trade, useful for comparison), then deposit tPEPE.
4. While the clock says **🔒 Commit window**, choose Buy or Sell, an amount and a limit price, and click **Seal order**. On the batch board your order appears as a hash: █████ sealed.
5. When the clock turns to **🔓 Reveal window**, the app reveals for you (auto-reveal), or click **Reveal**.
6. When the batch ends, click **Settle** (anyone can, and earns any slashed bonds). Then click **Audit batch** to recompute every hash, the seed and the fill order in your browser.
7. **Verify** tab: paste a downloaded receipt to prove an order matches its on-chain commitment.

### On-chain demo (BSC testnet)

A full sealed cycle was run on testnet with the deployer wallet:

| Step | Transaction |
| --- | --- |
| Deploy tUSD | [0x9758…2d34](https://testnet.bscscan.com/tx/0x97585f3a4f5e0d3d1cb4f233cf30a420bfd6ed0cd3d073c9c78149ec19792d34) |
| Deploy TestBondingMarket | [0xed3b…d931](https://testnet.bscscan.com/tx/0xed3ba07031669b53e75329ee41e15e1627474949b349cc77a2bd58b4bb88d931) |
| Deploy VeilBatch | [0xf553…91c9](https://testnet.bscscan.com/tx/0xf553a1902fd891984ec64554ada2d73a4805775515ef457dc3cde46f631c91c9) |
| Commit sealed BUY 20 tUSD (batch #2) | [0xb7a9…d511](https://testnet.bscscan.com/tx/0xb7a9b8f24bf1467799d9f0f50eef7529d9c654c41537ce3324096c430063d511) |
| Reveal | [0xd02d…6629](https://testnet.bscscan.com/tx/0xd02d292d7f9b7b4078eb3a814721a8ff5562908e190d2c8eb356c6a723e26629) |
| Settle batch #2 (executed, 666,222 tPEPE) | [0x0ea1…c46f](https://testnet.bscscan.com/tx/0x0ea15c470b5e2b84d9914453979c26d2ec52822f991a1b2153272a1a7538c46f) |

Batches run every 150 seconds (90 s commit + 60 s reveal).

## Architecture

\`\`\`
Next.js 16 app (viem, Rabby / any EIP-1193 wallet, optional in-browser burner)
   │  computeCommitment / batchSeed / executionOrder  (lib/commit.ts, mirrors Solidity)
   ▼
VeilBatch.sol ── vault (tUSD / tPEPE balances, locks)
   │             commit → reveal → settle (seeded shuffle, bonds, keeper reward)
   ▼ IMemeMarket
TestBondingMarket.sol (SIMULATED Four.meme-style curve)  →  production: OpenFour Core adapter
\`\`\`

| Path | What |
| --- | --- |
| \`contracts/contracts/VeilBatch.sol\` | Commit-reveal batch engine and vault |
| \`contracts/contracts/interfaces/IMemeMarket.sol\` | Market adapter interface |
| \`contracts/contracts/test-assets/\` | TestUSD, TestMemeToken, TestBondingMarket (all TEST / simulated) |
| \`contracts/test/\` | Hardhat tests |
| \`lib/commit.ts\` | Off-chain mirror of the hashing, seed and ordering |
| \`components/MemeVeil.tsx\` | The app |
| \`app/api/drip/route.ts\` | Optional gas drip for burner wallets (off unless \`DRIP_PRIVATE_KEY\` is set) |

## Run locally

\`\`\`
npm install
npm run dev            # http://localhost:3000, reads lib/deployment.json
\`\`\`

Deploy your own contracts: put a **testnet-only** key in \`contracts/.env\` as \`DEPLOYER_PRIVATE_KEY=...\` (never commit it), fund it with tBNB, then

\`\`\`
cd contracts && npm install
DEPLOYER_ENV=.env npx hardhat run scripts/deploy.js --network bscTestnet
\`\`\`

This writes the addresses to \`lib/deployment.json\`.

## Prior work and what's new

Commit-reveal schemes and batch auctions are well known (ENS auctions, Gnosis/CoW batch auctions, Shutter-style encrypted mempools). What MemeVeil adds for memecoins:

- a **sealed-intent mode for bonding-curve launches**, with a vault so the commit carries no value that leaks size or side;
- **fill order from the XOR of all revealed salts**, recomputable by anyone, plus a one-click in-app audit;
- **receipts for selective disclosure**: prove a past trade to a group or contest without having broadcast it;
- **keeper-paid, admin-free** settlement through slashed bonds;
- a **market adapter** so the same engine can sit in front of an OpenFour launch.

Libraries: OpenZeppelin Contracts 5, Hardhat, viem, Next.js, Tailwind CSS. No code was copied from Four.meme or OpenFour; the market is an original simplified curve.

## Roadmap (next milestone)

1. OpenFour integration: a \`SealedLaunch\` trade/custom-data module so a Preset can open with N sealed batches before public trading.
2. Uniform clearing price per batch (net buys against sells first, then hit the curve once).
3. Relayer-submitted commits and shielded deposits to unlink addresses.
4. Threshold-encrypted reveals (no walk-away option) using a timelock or committee.

## Team

Emnirex ([@emnirex](https://x.com/emnirex)): crypto trader and onchain analyst, Lagos.

## License

MIT
