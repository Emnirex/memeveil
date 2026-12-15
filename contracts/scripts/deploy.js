// Deploys the TEST assets and VeilBatch, then writes the addresses for the web app.
const { ethers, network } = require("hardhat");
const fs = require("fs");
const path = require("path");

const COMMIT = Number(process.env.COMMIT_SECONDS || 90);
const REVEAL = Number(process.env.REVEAL_SECONDS || 60);
const WEB = path.join(__dirname, "../../lib/deployment.json");

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("network", network.name, "deployer", deployer.address);
  if (network.name === "bscTestnet") {
    // The web app ships with addresses predicted from the deployer's nonces 0, 1, 2. Refuse to deploy if they would differ.
    const nonce = await ethers.provider.getTransactionCount(deployer.address);
    const web = JSON.parse(fs.readFileSync(WEB, "utf8"));
    const predicted = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 2 });
    if (predicted.toLowerCase() !== String(web.veilBatch).toLowerCase()) {
      throw new Error("Deployer nonce is " + nonce + "; VeilBatch would land at " + predicted + " but the web app expects " + web.veilBatch + ". Update lib/deployment.json after deploying.");
    }
    const bal = await ethers.provider.getBalance(deployer.address);
    console.log("balance", ethers.formatEther(bal), "tBNB");
    if (bal < ethers.parseEther("0.003")) throw new Error("Deployer needs about 0.003+ testnet tBNB for gas. Fund " + deployer.address + " from a BSC testnet faucet.");
  }
  const usd = await (await ethers.getContractFactory("TestUSD")).deploy();
  await usd.waitForDeployment();
  const market = await (await ethers.getContractFactory("TestBondingMarket")).deploy(
    await usd.getAddress(), "Test Pepe (TEST ONLY)", "tPEPE", ethers.parseEther("1000000000"), ethers.parseEther("30000"));
  await market.waitForDeployment();
  const veil = await (await ethers.getContractFactory("VeilBatch")).deploy(
    await market.getAddress(), COMMIT, REVEAL, ethers.parseEther("5"), 48);
  await veil.waitForDeployment();
  const rc = await veil.deploymentTransaction().wait();
  const out = {
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    network: network.name,
    testUSD: await usd.getAddress(),
    market: await market.getAddress(),
    memeToken: await market.memeToken(),
    veilBatch: await veil.getAddress(),
    deployBlock: rc.blockNumber,
    commitSeconds: COMMIT,
    revealSeconds: REVEAL,
    bond: "5",
    deployedAt: new Date().toISOString(),
  };
  console.log(out);
  fs.mkdirSync(path.join(__dirname, "../deployments"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "../deployments", network.name + ".json"), JSON.stringify(out, null, 2));
  if (network.name === "bscTestnet") fs.writeFileSync(WEB, JSON.stringify({ ...out, deployer: deployer.address }, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
