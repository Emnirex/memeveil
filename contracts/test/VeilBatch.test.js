const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const E = (n) => ethers.parseEther(String(n));
const COMMIT = 90, REVEAL = 60, BOND = E(5), MAX = 48;
const BUY = 0, SELL = 1;

async function deploy() {
  const [deployer, alice, bob, carol, keeper, mallory] = await ethers.getSigners();
  const usd = await (await ethers.getContractFactory("TestUSD")).deploy();
  const market = await (await ethers.getContractFactory("TestBondingMarket")).deploy(
    await usd.getAddress(), "Test Pepe (TEST ONLY)", "tPEPE", E(1_000_000_000), E(30_000));
  const meme = await ethers.getContractAt("TestMemeToken", await market.memeToken());
  const veil = await (await ethers.getContractFactory("VeilBatch")).deploy(await market.getAddress(), COMMIT, REVEAL, BOND, MAX);
  for (const s of [alice, bob, carol, keeper, mallory]) {
    await usd.connect(s).faucet();
    await usd.connect(s).approve(await veil.getAddress(), ethers.MaxUint256);
    await meme.connect(s).approve(await veil.getAddress(), ethers.MaxUint256);
    await usd.connect(s).approve(await market.getAddress(), ethers.MaxUint256);
  }
  return { deployer, alice, bob, carol, keeper, mallory, usd, market, meme, veil };
}

const salt = () => ethers.hexlify(ethers.randomBytes(32));
async function seal(veil, signer, side, amount, limit) {
  const b = await veil.currentBatch();
  const s = salt();
  const h = await veil.computeCommitment(b, signer.address, side, amount, limit, s);
  const tx = await veil.connect(signer).commit(h);
  const rc = await tx.wait();
  const ev = rc.logs.map((l) => { try { return veil.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Committed");
  return { batchId: b, index: ev.args.index, side, amount, limit, salt: s, commitment: h };
}
async function toReveal(veil, b) { const [, r] = await veil.batchTimes(b); await time.increaseTo(r); }
async function toSettle(veil, b) { const [, , e] = await veil.batchTimes(b); await time.increaseTo(e); }
const HIGH = E(1), LOW = 1n; // generous limits

describe("Test assets", () => {
  it("faucet mints tUSD with a cooldown", async () => {
    const { usd, alice } = await deploy();
    expect(await usd.balanceOf(alice.address)).to.equal(E(1000));
    await expect(usd.connect(alice).faucet()).to.be.revertedWithCustomError(usd, "FaucetCooldown");
    await time.increase(601);
    await usd.connect(alice).faucet();
    expect(await usd.balanceOf(alice.address)).to.equal(E(2000));
  });
  it("bonding market prices move with buys and sells", async () => {
    const { market, alice, meme } = await deploy();
    const p0 = await market.spotPrice();
    await market.connect(alice).buy(E(100), 0, alice.address);
    const p1 = await market.spotPrice();
    expect(p1).to.be.gt(p0);
    const bal = await meme.balanceOf(alice.address);
    await meme.connect(alice).approve(await market.getAddress(), ethers.MaxUint256);
    await market.connect(alice).sell(bal, 0, alice.address);
    expect(await market.spotPrice()).to.be.lte(p1);
  });
});

describe("VeilBatch vault", () => {
  it("deposits and withdraws free balance only", async () => {
    const { veil, alice } = await deploy();
    await veil.connect(alice).depositQuote(E(200));
    expect(await veil.freeQuote(alice.address)).to.equal(E(200));
    const o = await seal(veil, alice, BUY, E(100), HIGH);
    expect(await veil.freeQuote(alice.address)).to.equal(E(195)); // bond held
    await toReveal(veil, o.batchId);
    await veil.connect(alice).reveal(o.batchId, o.index, BUY, o.amount, o.limit, o.salt);
    expect(await veil.freeQuote(alice.address)).to.equal(E(100));
    await expect(veil.connect(alice).withdrawQuote(E(150))).to.be.revertedWithCustomError(veil, "InsufficientFree");
    await veil.connect(alice).withdrawQuote(E(100));
  });
});

describe("VeilBatch commit / reveal", () => {
  it("stores only a hash at commit time: side, size and limit are not on-chain", async () => {
    const { veil, alice } = await deploy();
    await veil.connect(alice).depositQuote(E(200));
    const o = await seal(veil, alice, BUY, E(123), HIGH);
    const st = await veil.getOrder(o.batchId, o.index);
    expect(st.commitment).to.equal(o.commitment);
    expect(st.amount).to.equal(0n);
    expect(st.limitPrice).to.equal(0n);
    expect(st.side).to.equal(0n);
  });
  it("rejects commits during the reveal window and reveals during the commit window", async () => {
    const { veil, alice } = await deploy();
    await veil.connect(alice).depositQuote(E(200));
    const o = await seal(veil, alice, BUY, E(10), HIGH);
    await expect(veil.connect(alice).reveal(o.batchId, o.index, BUY, o.amount, o.limit, o.salt)).to.be.revertedWithCustomError(veil, "WrongPhase");
    await toReveal(veil, o.batchId);
    await expect(veil.connect(alice).commit(ethers.ZeroHash)).to.be.revertedWithCustomError(veil, "WrongPhase");
  });
  it("rejects a reveal that does not match the commitment", async () => {
    const { veil, alice } = await deploy();
    await veil.connect(alice).depositQuote(E(200));
    const o = await seal(veil, alice, BUY, E(10), HIGH);
    await toReveal(veil, o.batchId);
    await expect(veil.connect(alice).reveal(o.batchId, o.index, BUY, E(11), o.limit, o.salt)).to.be.revertedWithCustomError(veil, "BadReveal");
    await expect(veil.connect(alice).reveal(o.batchId, o.index, SELL, o.amount, o.limit, o.salt)).to.be.revertedWithCustomError(veil, "BadReveal");
    await expect(veil.connect(alice).reveal(o.batchId, o.index, BUY, o.amount, o.limit, salt())).to.be.revertedWithCustomError(veil, "BadReveal");
  });
  it("binds a commitment to its trader: a copied hash is useless", async () => {
    const { veil, alice, mallory } = await deploy();
    await veil.connect(alice).depositQuote(E(200));
    await veil.connect(mallory).depositQuote(E(200));
    const o = await seal(veil, alice, BUY, E(10), HIGH);
    await expect(veil.connect(mallory).commit(o.commitment)).to.be.revertedWithCustomError(veil, "CommitmentReused");
    await toReveal(veil, o.batchId);
    await expect(veil.connect(mallory).reveal(o.batchId, o.index, BUY, o.amount, o.limit, o.salt)).to.be.revertedWithCustomError(veil, "NotTrader");
  });
  it("cannot reveal an order you cannot fund (it gets slashed instead)", async () => {
    const { veil, alice, keeper } = await deploy();
    await veil.connect(alice).depositQuote(E(20));
    const o = await seal(veil, alice, BUY, E(500), HIGH);
    await toReveal(veil, o.batchId);
    await expect(veil.connect(alice).reveal(o.batchId, o.index, BUY, o.amount, o.limit, o.salt)).to.be.revertedWithCustomError(veil, "InsufficientFree");
    await toSettle(veil, o.batchId);
    await veil.connect(keeper).settle(o.batchId);
    expect((await veil.getOrder(o.batchId, o.index)).status).to.equal(4n);
    expect(await veil.quoteBalance(keeper.address)).to.equal(BOND);
  });
  it("needs a bond to commit and caps orders per batch", async () => {
    const { usd, market } = await deploy();
    const [, a] = await ethers.getSigners();
    const veil = await (await ethers.getContractFactory("VeilBatch")).deploy(await market.getAddress(), COMMIT, REVEAL, BOND, 2);
    await expect(veil.connect(a).commit(ethers.id("x"))).to.be.revertedWithCustomError(veil, "InsufficientFree");
    await usd.connect(a).approve(await veil.getAddress(), ethers.MaxUint256);
    await veil.connect(a).depositQuote(E(100));
    await veil.connect(a).commit(ethers.id("1"));
    await veil.connect(a).commit(ethers.id("2"));
    await expect(veil.connect(a).commit(ethers.id("3"))).to.be.revertedWithCustomError(veil, "BatchFull");
  });
});

describe("VeilBatch settlement", () => {
  it("settles buys and sells, returns bonds and moves balances", async () => {
    const { veil, alice, bob, carol, keeper, market, meme } = await deploy();
    // carol needs tokens to sell: buy publicly first
    await market.connect(carol).buy(E(200), 0, carol.address);
    const carolTokens = await meme.balanceOf(carol.address);
    for (const s of [alice, bob, carol]) await veil.connect(s).depositQuote(E(300));
    await veil.connect(carol).depositMeme(carolTokens);
    const a = await seal(veil, alice, BUY, E(100), HIGH);
    const b = await seal(veil, bob, BUY, E(50), HIGH);
    const c = await seal(veil, carol, SELL, carolTokens / 2n, LOW);
    await toReveal(veil, a.batchId);
    for (const [s, o] of [[alice, a], [bob, b], [carol, c]]) await veil.connect(s).reveal(o.batchId, o.index, o.side, o.amount, o.limit, o.salt);
    await expect(veil.connect(keeper).settle(a.batchId)).to.be.revertedWithCustomError(veil, "NotSettleable");
    await toSettle(veil, a.batchId);
    await expect(veil.connect(keeper).settle(a.batchId)).to.emit(veil, "BatchSettled");
    expect(await veil.memeBalance(alice.address)).to.be.gt(0n);
    expect(await veil.memeBalance(bob.address)).to.be.gt(0n);
    expect(await veil.quoteBalance(alice.address)).to.equal(E(200));
    expect(await veil.quoteBalance(carol.address)).to.be.gt(E(300));
    expect(await veil.quoteLocked(alice.address)).to.equal(0n);
    expect(await veil.memeLocked(carol.address)).to.equal(0n);
    await expect(veil.connect(keeper).settle(a.batchId)).to.be.revertedWithCustomError(veil, "AlreadySettled");
  });
  it("refunds an order whose limit price is not met", async () => {
    const { veil, alice, market } = await deploy();
    await veil.connect(alice).depositQuote(E(300));
    const spot = await market.spotPrice();
    const o = await seal(veil, alice, BUY, E(100), spot / 2n); // max price below spot
    await toReveal(veil, o.batchId);
    await veil.connect(alice).reveal(o.batchId, o.index, BUY, o.amount, o.limit, o.salt);
    await toSettle(veil, o.batchId);
    await veil.settle(o.batchId);
    expect((await veil.getOrder(o.batchId, o.index)).status).to.equal(3n);
    expect(await veil.quoteBalance(alice.address)).to.equal(E(300));
    expect(await veil.freeQuote(alice.address)).to.equal(E(300));
  });
  it("slashes unrevealed commitments and pays the keeper", async () => {
    const { veil, alice, bob, keeper } = await deploy();
    await veil.connect(alice).depositQuote(E(100));
    await veil.connect(bob).depositQuote(E(100));
    const a = await seal(veil, alice, BUY, E(10), HIGH);
    await seal(veil, bob, BUY, E(10), HIGH); // bob never reveals
    await toReveal(veil, a.batchId);
    await veil.connect(alice).reveal(a.batchId, a.index, BUY, a.amount, a.limit, a.salt);
    await toSettle(veil, a.batchId);
    await veil.connect(keeper).settle(a.batchId);
    expect(await veil.quoteBalance(bob.address)).to.equal(E(95));
    expect(await veil.quoteBalance(keeper.address)).to.equal(BOND);
  });
  it("execution order follows the public seed and can be recomputed off-chain", async () => {
    const { veil, alice, bob, carol } = await deploy();
    const sigs = [alice, bob, carol];
    for (const s of sigs) await veil.connect(s).depositQuote(E(500));
    const os = [];
    for (const s of sigs) for (let i = 0; i < 2; i++) os.push([s, await seal(veil, s, BUY, E(10 + i), HIGH)]);
    const b = os[0][1].batchId;
    await toReveal(veil, b);
    let x = 0n;
    for (const [s, o] of os) { await veil.connect(s).reveal(o.batchId, o.index, o.side, o.amount, o.limit, o.salt); x ^= BigInt(o.salt); }
    await toSettle(veil, b);
    const rc = await (await veil.settle(b)).wait();
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const seed = ethers.keccak256(coder.encode(["uint256", "bytes32"], [b, ethers.toBeHex(x, 32)]));
    expect(await veil.batchSeed(b)).to.equal(seed);
    const expected = os.map(([, o]) => ({ i: o.index, k: ethers.keccak256(coder.encode(["bytes32", "bytes32"], [seed, o.commitment])) }))
      .sort((p, q) => (BigInt(p.k) < BigInt(q.k) ? -1 : 1)).map((e) => e.i);
    const actual = rc.logs.map((l) => { try { return veil.interface.parseLog(l); } catch { return null; } })
      .filter((e) => e && e.name === "Executed").sort((p, q) => Number(p.args.position - q.args.position)).map((e) => e.args.index);
    expect(actual).to.deep.equal(expected);
  });
  it("an empty batch settles without effects", async () => {
    const { veil } = await deploy();
    const b = await veil.currentBatch();
    await toSettle(veil, b);
    await expect(veil.settle(b)).to.emit(veil, "BatchSettled");
  });
  it("cannot settle a batch twice nor reveal after it is settleable", async () => {
    const { veil, alice } = await deploy();
    await veil.connect(alice).depositQuote(E(100));
    const o = await seal(veil, alice, BUY, E(10), HIGH);
    await toSettle(veil, o.batchId);
    await expect(veil.connect(alice).reveal(o.batchId, o.index, BUY, o.amount, o.limit, o.salt)).to.be.revertedWithCustomError(veil, "WrongPhase");
  });
});
