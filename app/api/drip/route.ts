import { NextResponse } from "next/server";
import { createWalletClient, http, isAddress, parseEther, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chain, publicClient, RPC } from "@/lib/chain";

// Sends a tiny amount of TESTNET tBNB so a demo burner wallet can pay gas.
// Only active when the deployer adds DRIP_PRIVATE_KEY (a throwaway testnet key) in Vercel.
const DRIP = parseEther("0.003");
const recent = new Map<string, number>();

export async function GET() {
  return NextResponse.json({ enabled: !!process.env.DRIP_PRIVATE_KEY });
}

export async function POST(req: Request) {
  const pk = process.env.DRIP_PRIVATE_KEY;
  if (!pk) return NextResponse.json({ error: "Gas drip is not configured. Use the BNB testnet faucet instead." }, { status: 501 });
  let body: { address?: string } = {};
  try { body = await req.json(); } catch {}
  const to = body.address;
  if (!to || !isAddress(to)) return NextResponse.json({ error: "Bad address" }, { status: 400 });
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const now = Date.now();
  for (const key of [to.toLowerCase(), ip]) {
    const t = recent.get(key);
    if (t && now - t < 10 * 60_000) return NextResponse.json({ error: "Already dripped recently. Try again in a few minutes." }, { status: 429 });
  }
  const bal = await publicClient.getBalance({ address: to });
  if (bal >= parseEther("0.002")) return NextResponse.json({ ok: true, skipped: true, balance: formatEther(bal) });
  const account = privateKeyToAccount((pk.startsWith("0x") ? pk : "0x" + pk) as `0x${string}`);
  const wallet = createWalletClient({ account, chain, transport: http(RPC) });
  try {
    const hash = await wallet.sendTransaction({ to, value: DRIP });
    recent.set(to.toLowerCase(), now);
    recent.set(ip, now);
    return NextResponse.json({ ok: true, hash });
  } catch (e) {
    return NextResponse.json({ error: "Drip wallet could not send (it may be empty)." }, { status: 503 });
  }
}
