require("@nomicfoundation/hardhat-toolbox");
// Testnet-only deployer key. Put DEPLOYER_PRIVATE_KEY=... in contracts/.env (gitignored) or point DEPLOYER_ENV at another file.
require("dotenv").config({ path: process.env.DEPLOYER_ENV || ".env", quiet: true });

const accounts = process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [];

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true } },
  networks: {
    // chainId 97 locally so the web app (built for BSC testnet) can run against a local node in e2e tests
    localhost: { url: "http://127.0.0.1:8545", chainId: 97 },
    hardhat: { chainId: Number(process.env.LOCAL_CHAIN_ID || 31337) },
    bscTestnet: { url: process.env.BSC_TESTNET_RPC || "https://bsc-testnet-rpc.publicnode.com", chainId: 97, accounts },
  },
  gasReporter: { enabled: false },
};
