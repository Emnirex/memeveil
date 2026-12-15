import { encodeAbiParameters, keccak256, toHex, type Address, type Hex } from "viem";

export const BUY = 0;
export const SELL = 1;

export type SealedOrder = {
  version: 1;
  chainId: number;
  contract: Address;
  batchId: string; // bigint as string
  index: string | null;
  trader: Address;
  side: 0 | 1;
  amount: string; // wei
  limitPrice: string; // wei per 1e18 tokens
  salt: Hex;
  commitment: Hex;
  txHash?: Hex;
  createdAt: number;
};

/** Mirrors VeilBatch.computeCommitment exactly. */
export function computeCommitment(p: {
  chainId: number | bigint; contract: Address; batchId: bigint; trader: Address;
  side: number; amount: bigint; limitPrice: bigint; salt: Hex;
}): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "address" }, { type: "uint8" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" }],
      [BigInt(p.chainId), p.contract, p.batchId, p.trader, p.side, p.amount, p.limitPrice, p.salt],
    ),
  );
}

export function randomSalt(): Hex {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return toHex(b);
}

/** seed = keccak256(abi.encode(batchId, xor of revealed salts)) */
export function batchSeed(batchId: bigint, revealedSalts: Hex[]): Hex {
  let x = 0n;
  for (const s of revealedSalts) x ^= BigInt(s);
  return keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }], [batchId, toHex(x, { size: 32 })]));
}

/** Execution order: revealed orders sorted by keccak256(abi.encode(seed, commitment)). Returns order indices. */
export function executionOrder(seed: Hex, revealed: { index: number; commitment: Hex }[]): number[] {
  return revealed
    .map((o) => ({ i: o.index, k: BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [seed, o.commitment]))) }))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))
    .map((o) => o.i);
}

export function verifyReceipt(r: SealedOrder): { ok: boolean; computed: Hex } {
  const computed = computeCommitment({
    chainId: r.chainId, contract: r.contract, batchId: BigInt(r.batchId), trader: r.trader,
    side: r.side, amount: BigInt(r.amount), limitPrice: BigInt(r.limitPrice), salt: r.salt,
  });
  return { ok: computed.toLowerCase() === r.commitment.toLowerCase(), computed };
}
