import { createPublicClient, defineChain, http, type Address } from "viem";
import { bscTestnet } from "viem/chains";
import dep from "./deployment.json";
export { veilAbi, marketAbi, testUsdAbi } from "./abi";

export const RPC = process.env.NEXT_PUBLIC_BSC_TESTNET_RPC || "https://bsc-testnet-rpc.publicnode.com";
export const chain = defineChain({ ...bscTestnet, rpcUrls: { default: { http: [RPC] } } });
export const EXPLORER = "https://testnet.bscscan.com";
export const publicClient = createPublicClient({ chain, transport: http(RPC) });

export const deployment = dep as {
  chainId: number; testUSD: Address | null; market: Address | null; memeToken: Address | null; veilBatch: Address | null;
  deployBlock: number; commitSeconds: number; revealSeconds: number; bond: string; deployedAt: string | null;
};
export const isDeployed = !!deployment.veilBatch;
export const STATUS = ["Sealed", "Revealed", "Executed", "Refunded", "Slashed"] as const;
