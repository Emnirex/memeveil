# AGENTS.md

- App: `npm install && npm run dev` (reads `lib/deployment.json`, no env needed). Build: `npm run build`. Helper tests: `npm test`.
- Contracts: `cd contracts && npm install && npx hardhat test`.
- Deploy: `cd contracts && DEPLOYER_ENV=.env npx hardhat run scripts/deploy.js --network bscTestnet` (testnet key only).
- Never commit `.env*` or private keys. The only optional secret is `DRIP_PRIVATE_KEY` (server-side, testnet-only).
- After changing contracts run `npm run abi` from the root to refresh `lib/abi.ts`.
