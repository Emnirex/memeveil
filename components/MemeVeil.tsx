"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createWalletClient, custom, http, formatEther, parseEther, type Address, type Hex, type WalletClient, type Account, BaseError, parseEventLogs,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { chain, publicClient, deployment, isDeployed, veilAbi, marketAbi, testUsdAbi, EXPLORER, RPC, STATUS } from "@/lib/chain";
import { computeCommitment, randomSalt, batchSeed, executionOrder, verifyReceipt, BUY, SELL, type SealedOrder } from "@/lib/commit";

type Wallet = { kind: "injected" | "burner"; address: Address; client: WalletClient; account: Account | Address };
type OrderView = { commitment: Hex; trader: Address; status: number; side: number; amount: bigint; limitPrice: bigint; amountOut: bigint };
type BatchView = { id: bigint; orders: OrderView[]; settled: boolean; seed: Hex };
type Bal = { bnb: bigint; usd: bigint; meme: bigint; vQuote: bigint; vMeme: bigint; lQuote: bigint; lMeme: bigint };

const VEIL = deployment.veilBatch as Address;
const USD = deployment.testUSD as Address;
const MARKET = deployment.market as Address;
const MEME = deployment.memeToken as Address;
const MILLION = 1_000_000n;

const short = (a?: string, n = 4) => (a ? a.slice(0, 2 + n) + "…" + a.slice(-n) : "");
const fmt = (v: bigint, d = 2) => {
  const n = Number(formatEther(v));
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
  return n.toLocaleString(undefined, { maximumFractionDigits: d });
};
/** price per 1e18 tokens (wei) -> tUSD per 1M tPEPE */
const perMillion = (p: bigint) => Number(formatEther(p * MILLION));
const errMsg = (e: unknown) => {
  if (e instanceof BaseError) {
    const m = e.shortMessage || e.message;
    const custom = /reason:\s*([A-Za-z]+)\(/.exec(e.message)?.[1] || /error\s+"?([A-Z][A-Za-z]+)"?/.exec(m)?.[1];
    const map: Record<string, string> = {
      WrongPhase: "Not the right window for that. Commits only in the commit window, reveals only in the reveal window.",
      InsufficientFree: "Not enough free balance in your MemeVeil vault. Deposit first.",
      BadReveal: "Those details don't match your sealed commitment.",
      NotTrader: "Only the wallet that sealed this order can reveal it.",
      CommitmentReused: "That commitment was already used.",
      BatchFull: "This batch is full. Wait for the next one.",
      NotSettleable: "The reveal window hasn't ended yet.",
      AlreadySettled: "Already settled.",
      FaucetCooldown: "Faucet cooldown: try again in a few minutes.",
    };
    if (custom && map[custom]) return map[custom];
    return m.split("\n")[0];
  }
  return (e as Error)?.message?.split("\n")[0] || String(e);
};
const storeKey = (a: Address) => "memeveil.orders." + a.toLowerCase();
const loadOrders = (a: Address): SealedOrder[] => { try { return JSON.parse(localStorage.getItem(storeKey(a)) || "[]"); } catch { return []; } };
const saveOrders = (a: Address, o: SealedOrder[]) => localStorage.setItem(storeKey(a), JSON.stringify(o));

declare global { interface Window { ethereum?: { request: (a: { method: string; params?: unknown[] }) => Promise<unknown>; on?: (e: string, f: (...a: unknown[]) => void) => void; isRabby?: boolean } } }

export default function MemeVeil() {
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [cfg, setCfg] = useState<{ genesis: bigint; commit: bigint; reveal: bigint; bond: bigint } | null>(null);
  const [offset, setOffset] = useState(0);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [batches, setBatches] = useState<BatchView[]>([]);
  const [spot, setSpot] = useState<bigint>(0n);
  const [bal, setBal] = useState<Bal | null>(null);
  const [mine, setMine] = useState<SealedOrder[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: "ok" | "err" | "info"; text: string; hash?: Hex } | null>(null);
  const [side, setSide] = useState<0 | 1>(BUY);
  const [amount, setAmount] = useState("100");
  const [limit, setLimit] = useState("");
  const [depAmt, setDepAmt] = useState("500");
  const [autoReveal, setAutoReveal] = useState(true);
  const [tab, setTab] = useState<"trade" | "verify" | "how">("trade");
  const [drip, setDrip] = useState<boolean | null>(null);
  const [live, setLive] = useState<boolean | null>(null);
  const revealing = useRef<Set<string>>(new Set());

  // ------------------------------------------------------------ clock
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000) + offset), 1000); return () => clearInterval(t); }, [offset]);
  const clock = useMemo(() => {
    if (!cfg) return null;
    const epoch = Number(cfg.commit + cfg.reveal);
    const el = Math.max(0, now - Number(cfg.genesis));
    const id = BigInt(Math.floor(el / epoch));
    const into = el % epoch;
    const phase = into < Number(cfg.commit) ? "commit" : "reveal";
    const left = phase === "commit" ? Number(cfg.commit) - into : epoch - into;
    const total = phase === "commit" ? Number(cfg.commit) : Number(cfg.reveal);
    return { id, phase, left, total, epoch };
  }, [cfg, now]);
  const batchEnd = useCallback((id: bigint) => (cfg ? Number(cfg.genesis + (id + 1n) * (cfg.commit + cfg.reveal)) : 0), [cfg]);
  const revealStart = useCallback((id: bigint) => (cfg ? Number(cfg.genesis + id * (cfg.commit + cfg.reveal) + cfg.commit) : 0), [cfg]);

  // ------------------------------------------------------------ reads
  useEffect(() => {
    if (!isDeployed) return;
    publicClient.getCode({ address: VEIL }).then((c) => setLive(!!c && c !== "0x")).catch(() => setLive(null));
    (async () => {
      const [genesis, commit, reveal, bond, blk] = await Promise.all([
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "genesis" }),
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "commitDuration" }),
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "revealDuration" }),
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "bond" }),
        publicClient.getBlock(),
      ]);
      setCfg({ genesis: BigInt(genesis), commit: BigInt(commit), reveal: BigInt(reveal), bond });
      setOffset(Number(blk.timestamp) - Math.floor(Date.now() / 1000));
    })().catch(() => setToast({ kind: "err", text: "Could not reach BNB testnet RPC. Retrying…" }));
    fetch("/api/drip").then((r) => r.json()).then((j) => setDrip(!!j.enabled)).catch(() => setDrip(false));
  }, []);

  const refresh = useCallback(async () => {
    if (!isDeployed || !clock) return;
    const ids = [clock.id, clock.id - 1n, clock.id - 2n, clock.id - 3n].filter((x) => x >= 0n);
    const res = await Promise.all(ids.map(async (id) => {
      const [orders, settled, seed] = await Promise.all([
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "getOrders", args: [id] }),
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "settled", args: [id] }),
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "batchSeed", args: [id] }),
      ]);
      return { id, settled, seed, orders: (orders as readonly OrderView[]).map((o) => ({ ...o, status: Number(o.status), side: Number(o.side) })) } as BatchView;
    }));
    setBatches(res);
    const blk = await publicClient.getBlock();
    const drift = Number(blk.timestamp) - Math.floor(Date.now() / 1000);
    setOffset((o) => (Math.abs(o - drift) > 2 ? drift : o));
    setSpot(await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "spotPrice" }));
    if (wallet) {
      const a = wallet.address;
      const erc = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] }] as const;
      const [bnb, usd, meme, vQuote, vMeme, lQuote, lMeme] = await Promise.all([
        publicClient.getBalance({ address: a }),
        publicClient.readContract({ address: USD, abi: erc, functionName: "balanceOf", args: [a] }),
        publicClient.readContract({ address: MEME, abi: erc, functionName: "balanceOf", args: [a] }),
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "quoteBalance", args: [a] }),
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "memeBalance", args: [a] }),
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "quoteLocked", args: [a] }),
        publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "memeLocked", args: [a] }),
      ]);
      setBal({ bnb, usd, meme, vQuote, vMeme, lQuote, lMeme });
    }
  }, [clock?.id, wallet]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { refresh().catch(() => {}); const t = setInterval(() => refresh().catch(() => {}), 4000); return () => clearInterval(t); }, [refresh]);
  useEffect(() => { if (wallet) setMine(loadOrders(wallet.address)); }, [wallet]);
  useEffect(() => { if (!limit && spot > 0n) setLimit((perMillion(spot) * (side === BUY ? 1.15 : 0.85)).toFixed(4)); }, [spot]); // eslint-disable-line react-hooks/exhaustive-deps

  // ------------------------------------------------------------ wallets
  const connectInjected = async () => {
    const eth = window.ethereum;
    if (!eth) { setToast({ kind: "err", text: "No browser wallet found. Install Rabby (rabby.io) or use the demo burner." }); return; }
    try {
      const [addr] = (await eth.request({ method: "eth_requestAccounts" })) as Address[];
      try { await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] }); }
      catch {
        await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: "0x61", chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: [EXPLORER] }] });
      }
      const client = createWalletClient({ chain, transport: custom(eth) });
      setWallet({ kind: "injected", address: addr, client, account: addr });
      eth.on?.("accountsChanged", (accs) => { const a = (accs as Address[])[0]; if (a) setWallet({ kind: "injected", address: a, client, account: a }); else setWallet(null); });
    } catch (e) { setToast({ kind: "err", text: errMsg(e) }); }
  };
  const connectBurner = async () => {
    let pk = localStorage.getItem("memeveil.burner") as Hex | null;
    if (!pk) { pk = generatePrivateKey(); localStorage.setItem("memeveil.burner", pk); }
    const account = privateKeyToAccount(pk);
    const client = createWalletClient({ account, chain, transport: http(RPC) });
    setWallet({ kind: "burner", address: account.address, client, account });
    const b = await publicClient.getBalance({ address: account.address }).catch(() => 0n);
    if (b < parseEther("0.0015")) {
      try {
        const r = await fetch("/api/drip", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: account.address }) });
        const j = await r.json();
        if (r.ok) setToast({ kind: "ok", text: j.skipped ? "Burner already has gas." : "Sent a little testnet tBNB for gas to your burner.", hash: j.hash });
        else setToast({ kind: "info", text: "Burner created. It needs a little tBNB for gas: copy its address and use the BNB testnet faucet." });
      } catch { setToast({ kind: "info", text: "Burner created. Fund it with testnet tBNB from the faucet." }); }
    }
  };

  // ------------------------------------------------------------ writes
  const send = async (label: string, fn: () => Promise<Hex>): Promise<Hex | null> => {
    if (!wallet) { setToast({ kind: "err", text: "Connect a wallet first." }); return null; }
    setBusy(label);
    try {
      const hash = await fn();
      setToast({ kind: "info", text: label + ": waiting for BNB testnet…", hash });
      const rc = await publicClient.waitForTransactionReceipt({ hash });
      if (rc.status !== "success") throw new Error("Transaction reverted");
      setToast({ kind: "ok", text: label + " confirmed.", hash });
      refresh().catch(() => {});
      return hash;
    } catch (e) { setToast({ kind: "err", text: errMsg(e) }); return null; }
    finally { setBusy(null); }
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const write = (args: any) => (wallet!.client as any).writeContract({ ...args, account: wallet!.account, chain }) as Promise<Hex>;
  const ensureAllowance = async (token: Address, spender: Address, amt: bigint) => {
    const erc = [{ type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
      { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "a", type: "uint256" }], outputs: [{ type: "bool" }] }] as const;
    const cur = await publicClient.readContract({ address: token, abi: erc, functionName: "allowance", args: [wallet!.address, spender] });
    if (cur >= amt) return true;
    return !!(await send("Approve", () => write({ address: token, abi: erc, functionName: "approve", args: [spender, 2n ** 256n - 1n] })));
  };

  const faucet = () => send("Faucet: 1,000 tUSD", () => write({ address: USD, abi: testUsdAbi, functionName: "faucet" }));
  const deposit = async (isQuote: boolean) => {
    const amt = parseEther(depAmt || "0");
    if (amt <= 0n) return;
    if (!(await ensureAllowance(isQuote ? USD : MEME, VEIL, amt))) return;
    await send(isQuote ? "Deposit tUSD" : "Deposit tPEPE", () => write({ address: VEIL, abi: veilAbi, functionName: isQuote ? "depositQuote" : "depositMeme", args: [amt] }));
  };
  const withdraw = async (isQuote: boolean) => {
    if (!bal) return;
    const amt = isQuote ? bal.vQuote - bal.lQuote : bal.vMeme - bal.lMeme;
    if (amt <= 0n) return;
    await send(isQuote ? "Withdraw tUSD" : "Withdraw tPEPE", () => write({ address: VEIL, abi: veilAbi, functionName: isQuote ? "withdrawQuote" : "withdrawMeme", args: [amt] }));
  };
  const publicBuy = async () => {
    const amt = parseEther("50");
    if (!(await ensureAllowance(USD, MARKET, amt))) return;
    await send("Public buy 50 tUSD of tPEPE", () => write({ address: MARKET, abi: marketAbi, functionName: "buy", args: [amt, 0n, wallet!.address] }));
  };

  const seal = async () => {
    if (!wallet || !cfg || !clock) return;
    if (clock.phase !== "commit") { setToast({ kind: "err", text: "Sealing opens in the next commit window." }); return; }
    if (clock.left < 6) { setToast({ kind: "err", text: "Too close to the end of the commit window. Wait for the next batch." }); return; }
    let amt: bigint, lim: bigint;
    try { amt = parseEther(amount); lim = parseEther(limit) / MILLION; } catch { setToast({ kind: "err", text: "Check the amount and limit price." }); return; }
    if (amt <= 0n || lim <= 0n) { setToast({ kind: "err", text: "Amount and limit price must be above zero." }); return; }
    const batchId = await publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "currentBatch" });
    const salt = randomSalt();
    const commitment = computeCommitment({ chainId: chain.id, contract: VEIL, batchId, trader: wallet.address, side, amount: amt, limitPrice: lim, salt });
    const rec: SealedOrder = { version: 1, chainId: chain.id, contract: VEIL, batchId: batchId.toString(), index: null, trader: wallet.address, side, amount: amt.toString(), limitPrice: lim.toString(), salt, commitment, createdAt: Date.now() };
    const list = [rec, ...loadOrders(wallet.address)];
    saveOrders(wallet.address, list); setMine(list); // save the secret BEFORE sending
    const hash = await send("Seal order", () => write({ address: VEIL, abi: veilAbi, functionName: "commit", args: [commitment] }));
    if (!hash) { const l = loadOrders(wallet.address).filter((o) => o.commitment !== commitment); saveOrders(wallet.address, l); setMine(l); return; }
    const rc = await publicClient.getTransactionReceipt({ hash });
    const ev = parseEventLogs({ abi: veilAbi, logs: rc.logs, eventName: "Committed" })[0];
    const l = loadOrders(wallet.address).map((o) => (o.commitment === commitment ? { ...o, index: ev ? ev.args.index.toString() : null, txHash: hash } : o));
    saveOrders(wallet.address, l); setMine(l);
  };

  const reveal = useCallback(async (o: SealedOrder) => {
    if (o.index === null) return;
    revealing.current.add(o.commitment);
    await send("Reveal order", () => write({ address: VEIL, abi: veilAbi, functionName: "reveal", args: [BigInt(o.batchId), BigInt(o.index!), o.side, BigInt(o.amount), BigInt(o.limitPrice), o.salt] }));
  }, [wallet, refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  const settle = (id: bigint) => send("Settle batch #" + id, () => write({ address: VEIL, abi: veilAbi, functionName: "settle", args: [id] }));

  // auto-reveal when the reveal window opens
  const statusOf = useCallback((o: SealedOrder) => {
    const b = batches.find((x) => x.id.toString() === o.batchId);
    if (!b || o.index === null) return null;
    return b.orders[Number(o.index)] ?? null;
  }, [batches]);
  useEffect(() => {
    if (!autoReveal || !clock || clock.phase !== "reveal" || busy || !wallet) return;
    const due = mine.find((o) => o.batchId === clock.id.toString() && o.index !== null && statusOf(o)?.status === 0 && !revealing.current.has(o.commitment));
    if (due) reveal(due);
  }, [autoReveal, clock?.phase, clock?.id, mine, batches, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  const downloadReceipt = (o: SealedOrder) => {
    const blob = new Blob([JSON.stringify(o, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "memeveil-receipt-b" + o.batchId + "-" + o.commitment.slice(2, 10) + ".json"; a.click();
  };

  // ------------------------------------------------------------ render
  if (!isDeployed || live === false) return <NotDeployed />;
  const pct = clock ? 100 - (clock.left / clock.total) * 100 : 0;
  const cur = batches.find((b) => clock && b.id === clock.id);
  const freeQ = bal ? bal.vQuote - bal.lQuote : 0n;
  const freeM = bal ? bal.vMeme - bal.lMeme : 0n;

  return (
    <div className="mx-auto max-w-7xl px-4 pb-24 pt-6 sm:px-6">
      {/* header */}
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Logo />
          <div>
            <div className="text-xl font-bold tracking-tight">MemeVeil</div>
            <div className="text-xs text-muted">Private moves. Public proof.</div>
          </div>
          <span className="chip ml-2 border border-bnb/40 bg-bnb/10 text-bnb">BSC TESTNET · TEST ASSETS ONLY</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {wallet ? (
            <div className="flex items-center gap-2 rounded-xl border border-line bg-panel2 px-3 py-2 text-sm">
              <span className={"h-2 w-2 rounded-full " + (wallet.kind === "burner" ? "bg-veil" : "bg-ok")} />
              <span className="mono">{short(wallet.address)}</span>
              <span className="text-dim">{wallet.kind === "burner" ? "demo burner" : "wallet"}</span>
              <button className="ml-1 text-xs text-dim hover:text-ink" onClick={() => navigator.clipboard.writeText(wallet.address)}>copy</button>
              <button className="text-xs text-dim hover:text-bad" onClick={() => setWallet(null)}>×</button>
            </div>
          ) : (
            <>
              <button className="btn btn-primary" onClick={connectInjected}>Connect Rabby / wallet</button>
              <button className="btn btn-ghost" onClick={connectBurner} title="A throwaway key kept in this browser. Testnet only.">⚡ Demo burner</button>
            </>
          )}
        </div>
      </header>

      {/* hero */}
      <section className="mt-8 grid gap-4 lg:grid-cols-3">
        <div className="card p-5 lg:col-span-2">
          <h1 className="text-2xl font-bold leading-tight sm:text-3xl">Trade memecoins without showing your hand.</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted">
            Seal a buy or sell as a hash. Nobody sees your side, size or price until the batch closes, so snipers can’t front-run you and
            copy-traders can’t mirror you. Then everything is revealed and settled in a shuffled order that anyone can recompute.
          </p>
          <div className="mt-4 flex flex-wrap gap-2 text-xs">
            {["1 · Seal (hash only)", "2 · Reveal (prove it)", "3 · Settle (fair shuffle)", "4 · Verify (anyone)"].map((s) => (
              <span key={s} className="chip border border-line bg-panel2 text-muted">{s}</span>
            ))}
          </div>
        </div>
        <div className="card p-5">
          <div className="flex items-center justify-between text-xs text-dim">
            <span>Batch #{clock?.id.toString() ?? "…"}</span>
            <span>{clock ? clock.epoch + "s cycle" : ""}</span>
          </div>
          <div className="mt-1 flex items-baseline justify-between">
            <span className={"text-2xl font-bold " + (clock?.phase === "commit" ? "text-veil" : "text-bnb")}>{clock?.phase === "commit" ? "🔒 Commit window" : clock ? "🔓 Reveal window" : "Loading…"}</span>
            <span className="mono text-2xl">{clock ? clock.left + "s" : ""}</span>
          </div>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-panel2">
            <div className={"h-full transition-all " + (clock?.phase === "commit" ? "bg-veil" : "bg-bnb")} style={{ width: pct + "%" }} />
          </div>
          <div className="mt-4 grid grid-cols-2 gap-3 text-sm">
            <Stat label="tPEPE price" value={spot ? perMillion(spot).toFixed(4) : "…"} sub="tUSD per 1M" />
            <Stat label="Orders this batch" value={cur ? String(cur.orders.length) : "0"} sub={cur ? cur.orders.filter((o) => o.status === 0).length + " still sealed" : ""} />
          </div>
        </div>
      </section>

      {/* tabs */}
      <nav className="mt-6 flex gap-2">
        {([["trade", "Trade"], ["verify", "Verify"], ["how", "How it works"]] as const).map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={"btn " + (tab === k ? "btn-veil" : "btn-ghost")}>{l}</button>
        ))}
      </nav>

      {tab === "trade" && (
        <section className="mt-4 grid gap-4 lg:grid-cols-5">
          <div className="space-y-4 lg:col-span-2">
            {/* funds */}
            <div className="card p-5">
              <div className="flex items-center justify-between">
                <h2 className="font-semibold">1. Test funds</h2>
                <span className="text-xs text-dim">all assets are testnet-only</span>
              </div>
              {!wallet ? <p className="mt-3 text-sm text-muted">Connect Rabby (switches to BNB testnet) or use the demo burner.</p> : (
                <>
                  <div className="mt-3 grid grid-cols-3 gap-2 text-sm">
                    <Stat label="tBNB (gas)" value={bal ? Number(formatEther(bal.bnb)).toFixed(4) : "…"} />
                    <Stat label="Wallet tUSD" value={bal ? fmt(bal.usd) : "…"} />
                    <Stat label="Wallet tPEPE" value={bal ? fmt(bal.meme) : "…"} />
                    <Stat label="Vault tUSD" value={bal ? fmt(freeQ) : "…"} sub={bal && bal.lQuote > 0n ? fmt(bal.lQuote) + " locked" : "free"} />
                    <Stat label="Vault tPEPE" value={bal ? fmt(freeM) : "…"} sub={bal && bal.lMeme > 0n ? fmt(bal.lMeme) + " locked" : "free"} />
                    <Stat label="Bond / order" value={cfg ? fmt(cfg.bond) : "…"} sub="tUSD, back on reveal" />
                  </div>
                  {bal && bal.bnb < parseEther("0.0005") && (
                    <div className="mt-3 rounded-xl border border-warn/40 bg-warn/10 p-3 text-xs text-warn">
                      This wallet needs a little testnet tBNB for gas. Get it free at the{" "}
                      <a className="underline" href="https://www.bnbchain.org/en/testnet-faucet" target="_blank" rel="noreferrer">BNB Chain testnet faucet</a>
                      {drip ? " or reconnect the demo burner to get a drip." : "."}
                    </div>
                  )}
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button className="btn btn-ghost" disabled={!!busy} onClick={faucet}>Get 1,000 tUSD</button>
                    <button className="btn btn-ghost" disabled={!!busy} onClick={publicBuy} title="A normal, fully public trade. Compare it with a sealed one.">Public buy (for tPEPE)</button>
                  </div>
                  <div className="mt-3 flex gap-2">
                    <input className="input" value={depAmt} onChange={(e) => setDepAmt(e.target.value)} placeholder="amount" />
                    <button className="btn btn-primary whitespace-nowrap" disabled={!!busy} onClick={() => deposit(true)}>Deposit tUSD</button>
                    <button className="btn btn-ghost whitespace-nowrap" disabled={!!busy} onClick={() => deposit(false)}>tPEPE</button>
                  </div>
                  <div className="mt-2 flex gap-3 text-xs text-dim">
                    <button className="hover:text-ink" onClick={() => withdraw(true)}>Withdraw free tUSD</button>
                    <button className="hover:text-ink" onClick={() => withdraw(false)}>Withdraw free tPEPE</button>
                  </div>
                  <p className="mt-2 text-xs text-dim">Deposits are public, but they don’t say if, when, which way or how much you will trade.</p>
                </>
              )}
            </div>

            {/* seal */}
            <div className="card p-5">
              <h2 className="font-semibold">2. Seal an order</h2>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <button className={"btn " + (side === BUY ? "bg-ok text-black" : "btn-ghost")} onClick={() => { setSide(BUY); if (spot) setLimit((perMillion(spot) * 1.15).toFixed(4)); }}>Buy tPEPE</button>
                <button className={"btn " + (side === SELL ? "bg-bad text-black" : "btn-ghost")} onClick={() => { setSide(SELL); if (spot) setLimit((perMillion(spot) * 0.85).toFixed(4)); }}>Sell tPEPE</button>
              </div>
              <label className="mt-3 block text-xs text-dim">{side === BUY ? "Spend (tUSD)" : "Sell (tPEPE)"}</label>
              <input className="input mt-1" value={amount} onChange={(e) => setAmount(e.target.value)} />
              {side === SELL && bal && <button className="mt-1 text-xs text-veil" onClick={() => setAmount(formatEther(freeM))}>use all free vault tPEPE</button>}
              <label className="mt-3 block text-xs text-dim">{side === BUY ? "Max price" : "Min price"} (tUSD per 1M tPEPE) · spot {spot ? perMillion(spot).toFixed(4) : "…"}</label>
              <input className="input mt-1" value={limit} onChange={(e) => setLimit(e.target.value)} />
              <button className="btn btn-veil mt-4 w-full" disabled={!wallet || !!busy || clock?.phase !== "commit"} onClick={seal}>
                {clock?.phase === "commit" ? "🔒 Seal order into batch #" + clock.id : "Sealing reopens in " + (clock?.left ?? "…") + "s"}
              </button>
              <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-xl border border-line bg-panel2 p-3"><div className="text-dim">The chain sees now</div><div className="mt-1">a 32-byte hash + your address</div></div>
                <div className="rounded-xl border border-veil/40 bg-veil/10 p-3"><div className="text-veil">Only you know</div><div className="mt-1">side, size, price and the secret salt</div></div>
              </div>
            </div>

            {/* my orders */}
            <div className="card p-5">
              <div className="flex items-center justify-between">
                <h2 className="font-semibold">3. Your sealed orders</h2>
                <label className="flex items-center gap-2 text-xs text-muted"><input type="checkbox" checked={autoReveal} onChange={(e) => setAutoReveal(e.target.checked)} /> auto-reveal</label>
              </div>
              <p className="mt-1 text-xs text-dim">Secrets stay in this browser. Download a receipt as backup. If you don’t reveal in time, your bond is slashed.</p>
              <div className="mt-3 space-y-2">
                {mine.length === 0 && <p className="text-sm text-muted">No orders yet.</p>}
                {mine.slice(0, 8).map((o) => {
                  const st = statusOf(o);
                  const s = st ? STATUS[st.status] : o.index === null ? "Pending" : "Older batch";
                  const canReveal = !!st && st.status === 0 && clock?.phase === "reveal" && clock.id.toString() === o.batchId;
                  return (
                    <div key={o.commitment} className="rounded-xl border border-line bg-panel2 p-3 text-sm">
                      <div className="flex items-center justify-between">
                        <span><b className={o.side === BUY ? "text-ok" : "text-bad"}>{o.side === BUY ? "BUY" : "SELL"}</b> {fmt(BigInt(o.amount))} {o.side === BUY ? "tUSD" : "tPEPE"} @ {perMillion(BigInt(o.limitPrice)).toFixed(4)}</span>
                        <StatusChip s={s} />
                      </div>
                      <div className="mt-1 flex items-center justify-between text-xs text-dim">
                        <span className="mono">batch #{o.batchId} · {short(o.commitment, 6)}</span>
                        <span className="flex gap-2">
                          {canReveal && <button className="text-bnb" disabled={!!busy} onClick={() => reveal(o)}>Reveal</button>}
                          <button className="hover:text-ink" onClick={() => downloadReceipt(o)}>receipt</button>
                        </span>
                      </div>
                      {st && st.status === 2 && <div className="mt-1 text-xs text-ok">Filled: got {fmt(st.amountOut)} {o.side === BUY ? "tPEPE" : "tUSD"}</div>}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* batch board */}
          <div className="space-y-4 lg:col-span-3">
            {batches.filter((b) => (clock && b.id === clock.id) || b.orders.length > 0).map((b) => {
              const end = batchEnd(b.id);
              const open = clock && b.id === clock.id;
              const canSettle = !b.settled && now >= end && b.orders.length > 0;
              return (
                <div key={b.id.toString()} className="card p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h3 className="font-semibold">Batch #{b.id.toString()}</h3>
                      {open ? <span className="chip bg-veil/20 text-veil">{clock!.phase === "commit" ? "collecting sealed orders" : "revealing"}</span>
                        : b.settled ? <span className="chip bg-ok/15 text-ok">settled</span> : <span className="chip bg-bnb/15 text-bnb">ready to settle</span>}
                    </div>
                    <div className="flex gap-2">
                      {canSettle && <button className="btn btn-primary" disabled={!wallet || !!busy} onClick={() => settle(b.id)}>Settle (earn slashed bonds)</button>}
                      {b.settled && <AuditButton batch={b} />}
                    </div>
                  </div>
                  {b.orders.length === 0 ? <p className="mt-3 text-sm text-dim">No orders.</p> : (
                    <div className="mt-3 overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="text-dim"><tr><th className="py-1 pr-2">#</th><th className="pr-2">Trader</th><th className="pr-2">Commitment</th><th className="pr-2">Order</th><th className="pr-2">Result</th><th>Status</th></tr></thead>
                        <tbody>
                          {b.orders.map((o, i) => (
                            <tr key={i} className="border-t border-line">
                              <td className="py-2 pr-2 text-dim">{i}</td>
                              <td className="mono pr-2">{short(o.trader)}{wallet && o.trader.toLowerCase() === wallet.address.toLowerCase() ? <span className="text-veil"> (you)</span> : null}</td>
                              <td className="mono pr-2">{short(o.commitment, 6)}</td>
                              <td className="pr-2">{o.status === 0 || o.status === 4 ? <span className="sealed rounded px-2 py-0.5 text-veil">█████ sealed</span>
                                : <span><b className={o.side === BUY ? "text-ok" : "text-bad"}>{o.side === BUY ? "BUY" : "SELL"}</b> {fmt(o.amount)} {o.side === BUY ? "tUSD" : "tPEPE"} · {o.side === BUY ? "≤" : "≥"}{perMillion(o.limitPrice).toFixed(4)}</span>}</td>
                              <td className="pr-2">{o.status === 2 ? <span>{fmt(o.amountOut)} {o.side === BUY ? "tPEPE" : "tUSD"} · avg {(o.side === BUY ? perMillion((o.amount * 10n ** 18n) / (o.amountOut || 1n)) : perMillion((o.amountOut * 10n ** 18n) / (o.amount || 1n))).toFixed(4)}</span> : "—"}</td>
                              <td><StatusChip s={STATUS[o.status]} /></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {b.settled && b.seed !== "0x0000000000000000000000000000000000000000000000000000000000000000" && <div className="mono mt-2 truncate text-[11px] text-dim">seed {b.seed}</div>}
                  {open && clock!.phase === "reveal" && <div className="mt-2 text-xs text-dim">Settleable in {Math.max(0, end - now)}s · reveal window opened at {new Date(revealStart(b.id) * 1000).toLocaleTimeString()}</div>}
                </div>
              );
            })}
            <p className="text-xs text-dim">Contract <a className="mono underline" href={EXPLORER + "/address/" + VEIL} target="_blank" rel="noreferrer">{short(VEIL, 6)}</a> · market <a className="mono underline" href={EXPLORER + "/address/" + MARKET} target="_blank" rel="noreferrer">{short(MARKET, 6)}</a> (simulated Four.meme-style curve) · no admin keys.</p>
          </div>
        </section>
      )}

      {tab === "verify" && <VerifyPanel />}
      {tab === "how" && <HowItWorks />}

      {toast && (
        <div className={"fixed bottom-4 left-1/2 z-50 w-[min(92vw,560px)] -translate-x-1/2 rounded-2xl border p-4 text-sm shadow-2xl backdrop-blur " +
          (toast.kind === "err" ? "border-bad/50 bg-bad/15" : toast.kind === "ok" ? "border-ok/50 bg-ok/15" : "border-veil/50 bg-veil/15")}>
          <div className="flex items-start justify-between gap-3">
            <div>{busy && toast.kind === "info" ? "⏳ " : ""}{toast.text} {toast.hash && <a className="underline" href={EXPLORER + "/tx/" + toast.hash} target="_blank" rel="noreferrer">view tx</a>}</div>
            <button className="text-dim hover:text-ink" onClick={() => setToast(null)}>×</button>
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-line bg-panel2 p-2.5">
      <div className="text-[11px] text-dim">{label}</div>
      <div className="mono text-base font-semibold">{value}</div>
      {sub && <div className="text-[10px] text-dim">{sub}</div>}
    </div>
  );
}

function StatusChip({ s }: { s: string }) {
  const c: Record<string, string> = { Sealed: "bg-veil/20 text-veil", Revealed: "bg-bnb/15 text-bnb", Executed: "bg-ok/15 text-ok", Refunded: "bg-panel text-muted border border-line", Slashed: "bg-bad/15 text-bad", Pending: "bg-panel text-muted" };
  return <span className={"chip " + (c[s] || "bg-panel text-muted")}>{s}</span>;
}

function Logo() {
  return (
    <svg width="38" height="38" viewBox="0 0 64 64" aria-hidden>
      <rect width="64" height="64" rx="16" fill="#14141d" stroke="#262636" />
      <path d="M14 40c6-14 30-14 36 0" stroke="#F0B90B" strokeWidth="5" fill="none" strokeLinecap="round" />
      <circle cx="24" cy="30" r="4" fill="#a78bfa" /><circle cx="40" cy="30" r="4" fill="#a78bfa" />
      <path d="M10 22h44" stroke="#a78bfa" strokeWidth="4" strokeLinecap="round" opacity=".7" />
    </svg>
  );
}

function AuditButton({ batch }: { batch: BatchView }) {
  const [res, setRes] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true); setRes(null);
    try {
      const latest = await publicClient.getBlockNumber();
      const from = BigInt(Math.max(deployment.deployBlock, Number(latest) - 45000));
      const logs = [];
      for (let s = from; s <= latest; s += 5000n) {
        const e = s + 4999n > latest ? latest : s + 4999n;
        logs.push(...(await publicClient.getContractEvents({ address: VEIL, abi: veilAbi, eventName: "Revealed", args: { batchId: batch.id }, fromBlock: s, toBlock: e })));
        if (logs.length && logs.length >= batch.orders.filter((o) => o.status >= 1 && o.status <= 3).length) break;
      }
      let okHashes = 0;
      const revealed: { index: number; commitment: Hex }[] = [];
      const salts: Hex[] = [];
      for (const l of logs) {
        const a = l.args as { index: bigint; trader: Address; side: number; amount: bigint; limitPrice: bigint; salt: Hex };
        const h = computeCommitment({ chainId: chain.id, contract: VEIL, batchId: batch.id, trader: a.trader, side: a.side, amount: a.amount, limitPrice: a.limitPrice, salt: a.salt });
        const onchain = batch.orders[Number(a.index)];
        if (onchain && onchain.commitment === h) okHashes++;
        revealed.push({ index: Number(a.index), commitment: h }); salts.push(a.salt);
      }
      const seed = batchSeed(batch.id, salts);
      const order = executionOrder(seed, revealed);
      setRes((okHashes === logs.length ? "✓" : "✗") + " " + okHashes + "/" + logs.length + " reveals match their sealed hashes · " + (seed === batch.seed ? "✓ seed matches" : "✗ seed mismatch") + " · execution order: " + (order.length ? order.join(" → ") : "none"));
    } catch (e) { setRes("Audit failed: " + ((e as Error).message || "RPC error").slice(0, 120)); }
    finally { setBusy(false); }
  };
  return (
    <div className="text-right">
      <button className="btn btn-ghost" disabled={busy} onClick={run}>{busy ? "Auditing…" : "Audit batch"}</button>
      {res && <div className="mt-1 max-w-md text-[11px] text-muted">{res}</div>}
    </div>
  );
}

function VerifyPanel() {
  const [txt, setTxt] = useState("");
  const [out, setOut] = useState<{ ok: boolean; lines: string[] } | null>(null);
  const run = async () => {
    try {
      const r = JSON.parse(txt) as SealedOrder;
      const v = verifyReceipt(r);
      const lines = ["Recomputed commitment: " + v.computed, v.ok ? "✓ Matches the commitment in the receipt" : "✗ Does NOT match the receipt"];
      let ok = v.ok;
      if (r.index !== null && r.contract.toLowerCase() === (VEIL as string).toLowerCase()) {
        const o = (await publicClient.readContract({ address: VEIL, abi: veilAbi, functionName: "getOrder", args: [BigInt(r.batchId), BigInt(r.index)] })) as OrderView;
        const m = o.commitment.toLowerCase() === v.computed.toLowerCase();
        ok = ok && m;
        lines.push(m ? "✓ Matches the hash stored on BNB testnet (batch #" + r.batchId + ", order " + r.index + ")" : "✗ On-chain hash differs");
        lines.push("On-chain status: " + STATUS[Number(o.status)] + (o.trader.toLowerCase() === r.trader.toLowerCase() ? " · sealed by " + r.trader : " · trader mismatch"));
      }
      lines.push("Order: " + (r.side === 0 ? "BUY " : "SELL ") + formatEther(BigInt(r.amount)) + (r.side === 0 ? " tUSD" : " tPEPE") + " · limit " + perMillion(BigInt(r.limitPrice)).toFixed(4) + " tUSD per 1M");
      setOut({ ok, lines });
    } catch (e) { setOut({ ok: false, lines: ["Could not read that receipt: " + (e as Error).message] }); }
  };
  return (
    <section className="mt-4 grid gap-4 lg:grid-cols-2">
      <div className="card p-5">
        <h2 className="font-semibold">Verify a sealed order</h2>
        <p className="mt-1 text-sm text-muted">Paste a MemeVeil receipt. Anyone can check that the order matches the hash the trader sealed on-chain before the batch closed. This is selective disclosure: a trader can prove a past order to a group, a contest or a follower without having shown it beforehand.</p>
        <textarea className="input mt-3 h-56" value={txt} onChange={(e) => setTxt(e.target.value)} placeholder='{"version":1,"chainId":97,...}' />
        <button className="btn btn-veil mt-3" onClick={run}>Verify</button>
      </div>
      <div className="card p-5">
        <h2 className="font-semibold">Result</h2>
        {!out ? <p className="mt-2 text-sm text-dim">Nothing checked yet.</p> : (
          <div className={"mt-3 rounded-xl border p-4 text-sm " + (out.ok ? "border-ok/40 bg-ok/10" : "border-bad/40 bg-bad/10")}>
            {out.lines.map((l, i) => <div key={i} className="mono break-all py-0.5 text-xs">{l}</div>)}
          </div>
        )}
        <p className="mt-4 text-xs text-dim">Formula: keccak256(abi.encode(chainId, contract, batchId, trader, side, amount, limitPrice, salt)). Settled batches can also be audited end to end from the Trade tab (“Audit batch”).</p>
      </div>
    </section>
  );
}

function HowItWorks() {
  const rows: [string, string, string][] = [
    ["Commit window", "Hash + trader address + bond", "Side, size, limit price, salt"],
    ["Reveal window", "Order details as each trader reveals", "Orders not yet revealed"],
    ["After settle", "Everything, plus seed and fill order", "Nothing about the order (by design)"],
  ];
  return (
    <section className="mt-4 grid gap-4 lg:grid-cols-2">
      <div className="card p-5">
        <h2 className="font-semibold">What stays private, and when</h2>
        <table className="mt-3 w-full text-left text-sm">
          <thead className="text-xs text-dim"><tr><th className="py-1">Stage</th><th>Public</th><th>Private</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r[0]} className="border-t border-line align-top"><td className="py-2 pr-2 font-medium">{r[0]}</td><td className="pr-2 text-muted">{r[1]}</td><td className="text-veil">{r[2]}</td></tr>)}</tbody>
        </table>
        <ul className="mt-4 list-disc space-y-1 pl-5 text-sm text-muted">
          <li>Front-running and sandwiching: nothing to see while commits are open, and fill order comes from a seed nobody knows until all reveals are in.</li>
          <li>Copy-trading of launches: followers see a hash, not a buy.</li>
          <li>Griefing and free options: a bond is held per sealed order and slashed to the keeper if it isn’t revealed.</li>
          <li>Replay or copying a hash: commitments bind chain, contract, batch and trader.</li>
        </ul>
      </div>
      <div className="card p-5">
        <h2 className="font-semibold">Honest limits (testnet prototype)</h2>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-muted">
          <li>Your address and your vault deposits are public. The deposit sets an upper bound on what you could trade.</li>
          <li>Reveals are public in the reveal window. A late revealer can see earlier reveals and choose to walk away (paying the bond).</li>
          <li>The seed is the XOR of revealed salts: the last revealer can influence it by withholding, at the cost of the bond.</li>
          <li>Orders fill one by one against the curve in shuffled order, not at one uniform clearing price.</li>
          <li>The market is a simulated Four.meme-style curve with TEST tokens. A production version would route through OpenFour Core.</li>
          <li>The receipt secret lives in your browser. Lose it before revealing and the bond is slashed.</li>
        </ul>
        <p className="mt-3 text-xs text-dim">Full threat model, tests and roadmap are in the GitHub README.</p>
      </div>
    </section>
  );
}

function NotDeployed() {
  return (
    <div className="mx-auto max-w-2xl px-6 py-24 text-center">
      <div className="flex justify-center"><Logo /></div>
      <h1 className="mt-4 text-3xl font-bold">MemeVeil</h1>
      <p className="mt-2 text-muted">Private moves. Public proof.</p>
      <p className="mt-6 text-sm text-dim">The MemeVeil contracts are not live on BNB Smart Chain testnet yet. This page switches on by itself once they are deployed to <span className="mono">{deployment.veilBatch}</span>.</p>
    </div>
  );
}
