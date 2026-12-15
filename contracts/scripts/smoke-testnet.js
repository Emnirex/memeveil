// On-chain smoke test on BSC testnet with the throwaway deployer. Never prints the key.
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: "/workspace/secrets/memeveil-deployer.env", quiet: true });
const dep = JSON.parse(fs.readFileSync(path.join(__dirname, "../deployments/bscTestnet.json")));
const art = (p) => JSON.parse(fs.readFileSync(path.join(__dirname, "../artifacts/contracts", p), "utf8")).abi;
const req = new ethers.FetchRequest("https://bsc-testnet-rpc.publicnode.com"); req.timeout = 90000;
const provider = new ethers.JsonRpcProvider(req, 97, { staticNetwork: true });
const GAS_PRICE = ethers.parseUnits("0.1", "gwei");
const w = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
const usd = new ethers.Contract(dep.testUSD, art("test-assets/TestUSD.sol/TestUSD.json"), w);
const market = new ethers.Contract(dep.market, art("test-assets/TestBondingMarket.sol/TestBondingMarket.json"), w);
const meme = new ethers.Contract(dep.memeToken, ["function symbol() view returns (string)", "function balanceOf(address) view returns (uint256)"], w);
const veil = new ethers.Contract(dep.veilBatch, art("VeilBatch.sol/VeilBatch.json"), w);
const E = ethers.parseEther;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = [];
async function send(label, c, fn, args) {
  const tx = await c[fn](...args, { gasPrice: GAS_PRICE, type: 0 });
  const rc = await tx.wait();
  const line = label + ": " + (rc.status === 1 ? "ok" : "FAILED") + " " + tx.hash + " gas " + rc.gasUsed;
  console.log(line); log.push({ label, hash: tx.hash, status: rc.status, block: rc.blockNumber });
  return rc;
}
async function retry(fn) { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i > 8) throw e; console.log("  retry:", (e.shortMessage || e.message).slice(0, 80)); await sleep(3000); } } }
const _getBlock = provider.getBlock.bind(provider);
provider.getBlock = (x) => retry(() => _getBlock(x));
async function main() {
  console.log("views:", { usd: await usd.symbol(), meme: await meme.symbol(), spot: ethers.formatEther((await market.spotPrice()) * 1000000n) + " tUSD/1M", batch: String(await veil.currentBatch()), phase: Number(await veil.currentPhase()), bond: ethers.formatEther(await veil.bond()) });
  if (!process.env.RESUME) {
    await send("faucet 1000 tUSD", usd, "faucet", []);
    await send("approve tUSD", usd, "approve", [dep.veilBatch, ethers.MaxUint256]);
    await send("deposit 100 tUSD", veil, "depositQuote", [E("100")]);
  }
  console.log("vault tUSD before", ethers.formatEther(await veil.quoteBalance(w.address)));
  // wait for the start of a commit window with enough time left
  for (;;) {
    const phase = Number(await veil.currentPhase());
    const b = await veil.currentBatch();
    const [cs, rs] = await veil.batchTimes(b);
    const blk = await provider.getBlock("latest");
    if (phase === 0 && Number(rs) - blk.timestamp > 40) break;
    await sleep(3000);
  }
  const b = await veil.currentBatch();
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const amount = E("20"), limit = (await market.spotPrice()) * 2n;
  const h = await veil.computeCommitment(b, w.address, 0, amount, limit, salt);
  const rc = await send("commit sealed BUY 20 tUSD in batch " + b, veil, "commit", [h]);
  const ev = rc.logs.map((l) => { try { return veil.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Committed");
  const idx = ev.args.index;
  const o = await veil.getOrder(b, idx);
  console.log("stored order: commitment", o.commitment, "amount", o.amount.toString(), "limit", o.limitPrice.toString(), "(0 = hidden)");
  const [, rs, end] = await veil.batchTimes(b);
  while ((await provider.getBlock("latest")).timestamp < rs) await sleep(3000);
  await sleep(2000);
  await send("reveal", veil, "reveal", [b, idx, 0, amount, limit, salt]);
  while ((await provider.getBlock("latest")).timestamp < end) await sleep(3000);
  await sleep(2000);
  await send("settle batch " + b, veil, "settle", [b]);
  const o2 = await veil.getOrder(b, idx);
  console.log("result: status", ["Committed", "Revealed", "Executed", "Refunded", "Slashed"][Number(o2.status)], "out", ethers.formatEther(o2.amountOut), "tPEPE; seed", await veil.batchSeed(b));
  console.log("vault tUSD", ethers.formatEther(await veil.quoteBalance(w.address)), "vault tPEPE", ethers.formatEther(await veil.memeBalance(w.address)));
  console.log("balance", ethers.formatEther(await provider.getBalance(w.address)), "tBNB; nonce", await provider.getTransactionCount(w.address));
  fs.writeFileSync(path.join(__dirname, "../deployments/bscTestnet-smoke.json"), JSON.stringify({ batch: String(b), index: String(idx), txs: log }, null, 2));
}
main().catch((e) => { console.error("SMOKE FAILED:", e.shortMessage || e.message); process.exit(1); });
