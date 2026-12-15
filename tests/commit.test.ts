import { describe, it, expect } from "vitest";
import { computeCommitment, batchSeed, executionOrder, verifyReceipt, randomSalt, type SealedOrder } from "@/lib/commit";

const base = { chainId: 97, contract: "0x1111111111111111111111111111111111111111" as const, batchId: 7n, trader: "0x2222222222222222222222222222222222222222" as const, side: 0, amount: 10n ** 20n, limitPrice: 10n ** 13n };

describe("commitment helpers (mirror of VeilBatch)", () => {
  it("is deterministic and changes with every field", () => {
    const salt = randomSalt();
    const h = computeCommitment({ ...base, salt });
    expect(computeCommitment({ ...base, salt })).toBe(h);
    expect(computeCommitment({ ...base, salt, side: 1 })).not.toBe(h);
    expect(computeCommitment({ ...base, salt, amount: base.amount + 1n })).not.toBe(h);
    expect(computeCommitment({ ...base, salt, trader: "0x3333333333333333333333333333333333333333" })).not.toBe(h);
    expect(computeCommitment({ ...base, salt, batchId: 8n })).not.toBe(h);
    expect(computeCommitment({ ...base, salt: randomSalt() })).not.toBe(h);
  });
  it("verifies a receipt and rejects a tampered one", () => {
    const salt = randomSalt();
    const r: SealedOrder = { version: 1, chainId: 97, contract: base.contract, batchId: "7", index: "0", trader: base.trader, side: 0, amount: base.amount.toString(), limitPrice: base.limitPrice.toString(), salt, commitment: computeCommitment({ ...base, salt }), createdAt: 0 };
    expect(verifyReceipt(r).ok).toBe(true);
    expect(verifyReceipt({ ...r, amount: "1" }).ok).toBe(false);
  });
  it("seed and order are reproducible", () => {
    const salts = [randomSalt(), randomSalt(), randomSalt()];
    const seed = batchSeed(3n, salts);
    expect(batchSeed(3n, [...salts].reverse())).toBe(seed); // xor is order-independent
    const rev = salts.map((s, i) => ({ index: i, commitment: computeCommitment({ ...base, salt: s }) }));
    const o = executionOrder(seed, rev);
    expect(o.sort()).toEqual([0, 1, 2]);
    expect(executionOrder(seed, rev)).toEqual(executionOrder(seed, [...rev].reverse()));
  });
});
