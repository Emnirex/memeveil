// Resumable BSC testnet deploy for MemeVeil. Never prints the key.
// Each step is skipped if its contract already has code at the predicted address.
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: process.env.DEPLOYER_ENV || "/workspace/secrets/memeveil-deployer.env", quiet: true });

const RPCS = ["https://bsc-testnet-rpc.publicnode.com"];
const GAS_PRICE = ethers.parseUnits(process.env.GAS_PRICE_GWEI || "0.1", "gwei");
const FROM = "0xB702B0Ee8c80E43279eC930C64d3164b405031bD";
const art = (p) => JSON.parse(fs.readFileSync(path.join(__dirname, "../artifacts/contracts", p), "utf8"));
const COMMIT = 90, REVEAL = 60;
const WEB = path.join(__dirname, "../../lib/deployment.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let rpcIdx = 0;
const provider = () => { const r = new ethers.FetchRequest(RPCS[rpcIdx % RPCS.length]); r.timeout = 90000; return new ethers.JsonRpcProvider(r, 97, { staticNetwork: true, batchMaxCount: 1 }); };

async function retry(fn, label, n = 8) {
  let last;
  for (let i = 0; i < n; i++) {
    try { return await fn(provider()); } catch (e) { last = e; console.log("  retry", label, "(" + (e.shortMessage || e.code || e.message).slice(0, 80) + ")"); rpcIdx++; await sleep(3000); }
  }
  throw last;
}
const hasCode = (a) => retry((p) => p.getCode(a), "getCode").then((c) => c && c !== "0x");

async function waitReceipt(hash) {
  for (let i = 0; i < 120; i++) {
    const rc = await retry((p) => p.getTransactionReceipt(hash), "receipt", 4).catch(() => null);
    if (rc) return rc;
    await sleep(2500);
  }
  throw new Error("no receipt for " + hash);
}

async function deploy(name, artifact, args, nonce, broadcast) {
  const predicted = ethers.getCreateAddress({ from: FROM, nonce });
  if (await hasCode(predicted)) { console.log(name, "already deployed at", predicted); return predicted; }
  const wallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider());
  if (wallet.address.toLowerCase() !== FROM.toLowerCase()) throw new Error("unexpected deployer");
  const cur = await retry((p) => p.getTransactionCount(FROM, "latest"), "nonce");
  if (cur !== nonce) throw new Error("nonce is " + cur + " but " + name + " expected nonce " + nonce + "; inspect before continuing");
  const f = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);
  const txReq = await f.getDeployTransaction(...args);
  const est = await retry((p) => p.estimateGas({ ...txReq, from: FROM }), "estimate");
  const gasLimit = (est * 120n) / 100n;
  const bal = await retry((p) => p.getBalance(FROM), "balance");
  console.log(name, "estimate", est.toString(), "gasLimit", gasLimit.toString(), "max cost", ethers.formatEther(gasLimit * GAS_PRICE), "tBNB; balance", ethers.formatEther(bal));
  if (bal < gasLimit * GAS_PRICE) throw new Error("not enough tBNB for " + name);
  let hash;
  for (let i = 0; i < 5 && !hash; i++) {
    try { const tx = await wallet.connect(provider()).sendTransaction({ ...txReq, nonce, gasPrice: GAS_PRICE, gasLimit, type: 0 }); hash = tx.hash; }
    catch (e) {
      const m = (e.shortMessage || e.message || "");
      if (/already known|known transaction/i.test(m)) { hash = ethers.keccak256(await wallet.signTransaction({ ...txReq, nonce, gasPrice: GAS_PRICE, gasLimit, type: 0, chainId: 97 })); }
      else if (/insufficient funds|nonce too low|replacement/i.test(m)) throw e;
      else { console.log("  send retry:", m.slice(0, 100)); rpcIdx++; await sleep(3000); }
    }
  }
  if (!hash) throw new Error("could not broadcast " + name);
  console.log(name, "tx", hash);
  const rc = await waitReceipt(hash);
  if (rc.status !== 1) throw new Error(name + " deployment reverted: " + hash);
  console.log(name, "deployed at", rc.contractAddress, "block", rc.blockNumber, "gasUsed", rc.gasUsed.toString(), "cost", ethers.formatEther(rc.gasUsed * rc.gasPrice), "tBNB");
  return rc.contractAddress;
}

async function main() {
  const nonce0 = await retry((p) => p.getTransactionCount(FROM, "latest"), "nonce");
  console.log("start nonce", nonce0, "balance", ethers.formatEther(await retry((p) => p.getBalance(FROM), "bal")), "tBNB");
  const usd = await deploy("TestUSD", art("test-assets/TestUSD.sol/TestUSD.json"), [], 0);
  const market = await deploy("TestBondingMarket", art("test-assets/TestBondingMarket.sol/TestBondingMarket.json"),
    [usd, "Test Pepe (TEST ONLY)", "tPEPE", ethers.parseEther("1000000000"), ethers.parseEther("30000")], 1);
  const meme = await retry((p) => new ethers.Contract(market, art("test-assets/TestBondingMarket.sol/TestBondingMarket.json").abi, p).memeToken(), "memeToken");
  const veil = await deploy("VeilBatch", art("VeilBatch.sol/VeilBatch.json"), [market, COMMIT, REVEAL, ethers.parseEther("5"), 48], 2);
  const blk = await retry((p) => p.getBlockNumber(), "blk");
  const out = { chainId: 97, network: "bscTestnet", deployer: FROM, testUSD: usd, market, memeToken: meme, veilBatch: veil, deployBlock: blk, commitSeconds: COMMIT, revealSeconds: REVEAL, bond: "5", deployedAt: new Date().toISOString() };
  console.log(out);
  fs.mkdirSync(path.join(__dirname, "../deployments"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "../deployments/bscTestnet.json"), JSON.stringify(out, null, 2));
  fs.writeFileSync(WEB, JSON.stringify(out, null, 2));
  console.log("final nonce", await retry((p) => p.getTransactionCount(FROM, "latest"), "nonce"), "balance", ethers.formatEther(await retry((p) => p.getBalance(FROM), "bal")), "tBNB");
}
main().catch((e) => { console.error("FAILED:", e.shortMessage || e.message); process.exit(1); });
