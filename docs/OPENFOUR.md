# Path to OpenFour and Four.meme

OpenFour (Four.meme's modular launch engine) splits a launch into Token, Vault, Curve, Trade, Migrate and optional CustomData modules, orchestrated by \`OpenFourCore\`. MemeVeil fits as a **sealed opening phase** for any Preset.

## Integration plan

1. **Market adapter.** Implement \`IMemeMarket\` as \`OpenFourMarketAdapter\`: \`quoteBuy/quoteSell\` call the Curve module's forward/reverse quote, \`buy/sell\` route through \`OpenFourCore\` buy/sell for the token. VeilBatch doesn't change.
2. **Sealed-launch Trade module.** A Trade module whose \`evaluate(TradeContext)\` allows trades only from the VeilBatch contract for the first N batches after \`TokenCreated\`, and from anyone afterwards. OpenFour Trade modules already support allow/deny decisions, and the check is view-only, which fits the current interface.
3. **Optional CustomData module.** Store the VeilBatch address and the sealed-phase length per token, and expose them to the Trade module. Its \`afterHook\` can emit batch stats for indexers.
4. **Preset schema.** Add \`sealedBatches\`, \`commitSeconds\`, \`revealSeconds\` and \`bond\` to the module schema so OpenFour Hub frontends render the option automatically.

## Why it matters for Four.meme

- First minutes of a launch are where sniping and copy-bots hurt communities most. A sealed opening makes the first fills a fair, auditable batch instead of a gas war.
- It's opt-in per Preset, so creators choose it, and everything stays verifiable on BNB Chain.

## Status

The hackathon build uses \`TestBondingMarket\` (simulated) behind the same \`IMemeMarket\` interface. The adapter and Trade module are the next milestone.
