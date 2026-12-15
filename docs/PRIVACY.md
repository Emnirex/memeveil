# MemeVeil privacy design

## Goal

Hide a memecoin trader's **intent** (side, size, price limit) until it can no longer be traded against, while keeping every rule and outcome **publicly verifiable**. MemeVeil does not try to hide **who** trades (see limits).

## Lifecycle of a batch

Batch \`k\` covers \`[genesis + k·L, genesis + (k+1)·L)\`, where \`L = commit + reveal\` (90 s + 60 s on testnet).

| Step | Who | On-chain data | Checks |
| --- | --- | --- | --- |
| Deposit (any time) | trader | token, amount | — |
| Commit (commit window) | trader | \`commitment\`, trader, bond moved from free tUSD | window, batch not full (48), hash unused, free tUSD ≥ bond |
| Reveal (reveal window) | trader | side, amount, limit, salt | window, caller is trader, hash matches, vault can fund; locks funds; bond returned; \`saltXor ^= salt\` |
| Settle (after window) | anyone | seed, fill positions, outputs | once per batch |

\`\`\`
commitment = keccak256(abi.encode(chainId, address(this), batchId, trader, side, amount, limitPrice, salt))
seed       = keccak256(abi.encode(batchId, saltXor))
fillKey_i  = keccak256(abi.encode(seed, commitment_i))     // ascending = fill order
\`\`\`

\`limitPrice\` is tUSD per 1e18 tPEPE (18 decimals). Buys need \`tokensOut ≥ amount·1e18/limit\`; sells need \`quoteOut ≥ amount·limit/1e18\`. Orders whose limit isn't met at their turn are **refunded** (funds unlocked), not reverted, so one order can't block a batch.

## Information flow

| Observer | During commit | During reveal | After settle |
| --- | --- | --- | --- |
| Public / bots | hash, address, bond, vault balance | revealed orders | everything |
| Other traders in batch | same as public | same as public | everything |
| Trader | own secret | own secret | everything |
| Keeper | same as public | same as public | earns slashed bonds |

Nobody, including the deployer, has any extra view. There's no admin role.

## Properties

1. **Hiding.** With a uniformly random 256-bit salt, the commitment reveals nothing practical about the order.
2. **Binding.** keccak256 collision resistance means one commitment opens to exactly one order.
3. **Non-transferable.** The trader is inside the hash and \`reveal\` requires \`msg.sender == trader\`. Reused hashes are rejected at commit.
4. **Unpredictable fill order at commit time.** The seed depends on salts that are secret until the reveal window.
5. **Auditability.** \`Committed\`, \`Revealed\` (with salt), \`Executed\`, \`Refunded\`, \`Slashed\` and \`BatchSettled\` (with seed) events let anyone replay the batch. The app's **Audit batch** does this in the browser.
6. **Liveness.** Anyone can settle. A failing market call refunds that order instead of reverting the batch. Gas for a full batch of 48 orders is about 3.5M.

## Attacks considered

- **Free option / walk-away:** after seeing reveals, a trader can skip revealing. Cost: the bond (5 tUSD here). Mitigations on the roadmap: bigger, size-scaled bonds, or threshold-encrypted reveals so nobody sees others' orders before deciding.
- **Last-revealer seed bias:** the last revealer picks between two seeds (reveal or not), paying the bond to skip. Bias is 1 bit per withheld order. Mitigation: mix in a future block hash or a VRF.
- **Sybil flooding:** filling all 48 slots costs 48 bonds, and slashed bonds go to keepers.
- **Deposit leakage:** deposits are public and bound size. Mitigation: deposit early or in round amounts, and later shielded deposits.
- **Settle-transaction sandwich:** on a real AMM a searcher could trade around \`settle\`. The simulated curve has no other traders through VeilBatch, but in production the settle call should use per-order limits (already enforced) and private submission.
- **Receipt theft:** a stolen receipt lets someone *verify* the order but not reveal it (only the trader can).

## Labelled simulations

- \`TestUSD\` and \`TestMemeToken\` are synthetic tokens named "(TEST ONLY)".
- \`TestBondingMarket\` is a simulated Four.meme-style curve (virtual quote reserve 30,000 tUSD, 1B tPEPE, no fees, no migration).
- Everything else (commit, reveal, settle, vault, audit) is the real mechanism running on BSC testnet.
