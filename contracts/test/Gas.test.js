const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const E = (n) => ethers.parseEther(String(n));

describe("Gas bound", () => {
  it("settles a full batch of 48 revealed orders under 15M gas", async () => {
    const signers = (await ethers.getSigners()).slice(1, 17);
    const usd = await (await ethers.getContractFactory("TestUSD")).deploy();
    const market = await (await ethers.getContractFactory("TestBondingMarket")).deploy(await usd.getAddress(), "Test Pepe (TEST ONLY)", "tPEPE", E(1e9), E(30000));
    const veil = await (await ethers.getContractFactory("VeilBatch")).deploy(await market.getAddress(), 600, 600, E(5), 48);
    const orders = [];
    for (const s of signers) {
      await usd.connect(s).faucet();
      await usd.connect(s).approve(await veil.getAddress(), ethers.MaxUint256);
      await veil.connect(s).depositQuote(E(900));
    }
    const b = await veil.currentBatch();
    for (let i = 0; i < 48; i++) {
      const s = signers[i % signers.length];
      const salt = ethers.hexlify(ethers.randomBytes(32));
      const amt = E(5 + (i % 7));
      const h = await veil.computeCommitment(b, s.address, 0, amt, E(1), salt);
      await veil.connect(s).commit(h);
      orders.push([s, i, amt, salt]);
    }
    const [, r, e] = await veil.batchTimes(b);
    await time.increaseTo(r);
    for (const [s, i, amt, salt] of orders) await veil.connect(s).reveal(b, i, 0, amt, E(1), salt);
    await time.increaseTo(e);
    const rc = await (await veil.settle(b)).wait();
    console.log("      settle gas for 48 orders:", rc.gasUsed.toString());
    expect(rc.gasUsed).to.be.lt(15_000_000n);
  });
});
