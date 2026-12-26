// onchain.ts
import type { Env, McpTool } from "./index";

export interface ChainMeta {
  llamaName: string;
  tier: "L1_CORE" | "L1_PERP_HUB" | "L1_HIGH_BETA" | "L2_TIER1" | "L2_EMERGING";
  proxy: string;
  valueAccrual: string;
}

export const CURATED_CHAINS: Record<string, ChainMeta> = {
  ethereum: { llamaName: "Ethereum", tier: "L1_CORE", proxy: "ETH", valueAccrual: "STRONG_FEE_BURN" },
  solana: { llamaName: "Solana", tier: "L1_CORE", proxy: "SOL", valueAccrual: "MEDIUM_FEE_BURN_REV" },
  hyperliquid: { llamaName: "Hyperliquid L1", tier: "L1_PERP_HUB", proxy: "HYPE", valueAccrual: "STRONG_BUYBACK_REV" },
  sui: { llamaName: "Sui", tier: "L1_HIGH_BETA", proxy: "SUI", valueAccrual: "WEAK_FDV_OVERHANG" },
  near: { llamaName: "Near", tier: "L1_HIGH_BETA", proxy: "NEAR", valueAccrual: "SINGLE_APP_RISK" },
  base: { llamaName: "Base", tier: "L2_TIER1", proxy: "ETH_OR_ECO", valueAccrual: "NO_NATIVE_TOKEN" },
  arbitrum: { llamaName: "Arbitrum", tier: "L2_TIER1", proxy: "ARB", valueAccrual: "WEAK_GOV_ONLY" },
  polygon: { llamaName: "Polygon", tier: "L2_TIER1", proxy: "POL", valueAccrual: "MODERATE_STAKING_GAS" },
  optimism: { llamaName: "OP Mainnet", tier: "L2_TIER1", proxy: "OP", valueAccrual: "WEAK_SUPERCHAIN_GOV" },
  mantle: { llamaName: "Mantle", tier: "L2_TIER1", proxy: "MNT", valueAccrual: "TREASURY_BACKED" },
  unichain: { llamaName: "Unichain", tier: "L2_EMERGING", proxy: "UNI", valueAccrual: "VERIFY_FEE_SWITCH" },
  ink: { llamaName: "Ink", tier: "L2_EMERGING", proxy: "ECO_PROXY", valueAccrual: "NO_CONFIRMED_TOKEN" },
};

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const pct = (now: number | null, prev: number | null): number | null =>
  now !== null && prev !== null && prev > 0 ? Number((((now - prev) / prev) * 100).toFixed(2)) : null;

async function fetchJsonCached<T>(
  env: Env,
  cacheKey: string,
  url: string,
  ttlSec = 600,
  init?: RequestInit
): Promise<T> {
  if (env.ONCHAIN_CACHE && ttlSec >= 60) {
    try {
      const hit = await env.ONCHAIN_CACHE.get<T>(cacheKey, "json");
      if (hit !== null) return hit;
    } catch {
      // Lanjut fetch live kalau KV gagal dibaca
    }
  }
  const headers = new Headers(init?.headers);
  if (!headers.has("user-agent")) {
    headers.set("user-agent", "onchain-depth-worker/0.1");
  }
  const res = await fetch(url, { ...init, headers });
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`);
  const data = (await res.json()) as T;
  if (env.ONCHAIN_CACHE && ttlSec >= 60) {
    try {
      await env.ONCHAIN_CACHE.put(cacheKey, JSON.stringify(data), { expirationTtl: Math.max(60, ttlSec) });
    } catch {
      // Abaikan error write KV opsional
    }
  }
  return data;
}

function seriesDelta(pts: [number, number][], daysAgo: number) {
  if (!pts.length) return { now: null as number | null, delta: null as number | null, lastTs: null as number | null };
  pts.sort((a, b) => a[0] - b[0]);
  const [lastTs, now] = pts[pts.length - 1];
  const target = lastTs - daysAgo * 86400;
  let prev: number | null = null;
  for (let i = pts.length - 2; i >= 0; i--) {
    if (pts[i][0] <= target) {
      prev = pts[i][1];
      break;
    }
  }
  return { now, delta: pct(now, prev), lastTs };
}

function rollingZ(values: number[], lookback = 30): number | null {
  if (values.length < 8) return null;
  const win = values.length > lookback ? values.slice(-(lookback + 1), -1) : values.slice(0, -1);
  if (win.length < 7) return null;
  const mean = win.reduce((a, b) => a + b, 0) / win.length;
  const variance = win.reduce((a, b) => a + (b - mean) ** 2, 0) / win.length;
  const std = Math.sqrt(variance);
  return std > 0 ? Number(((values[values.length - 1] - mean) / std).toFixed(2)) : null;
}

function hhiTop(protocols: unknown, field = "total30d") {
  const list = Array.isArray(protocols) ? protocols : [];
  const rows = list
    .map((p: any) => ({ name: String(p?.name || p?.slug || "unknown"), val: num(p?.[field]) ?? 0 }))
    .filter((r) => r.val > 0)
    .sort((a, b) => b.val - a.val);
  const total = rows.reduce((a, b) => a + b.val, 0);
  if (total <= 0) return { hhi: null, top1: null, top1Pct: null, top3Pct: null, flag: "NO_DATA", top5: [] };

  const hhi = Number(rows.reduce((a, r) => a + (r.val / total) ** 2, 0).toFixed(3));
  const top1Pct = Number(((rows[0].val / total) * 100).toFixed(1));
  const top3Pct = Number(((rows.slice(0, 3).reduce((a, r) => a + r.val, 0) / total) * 100).toFixed(1));
  const flag =
    top1Pct >= 40 || hhi >= 0.3
      ? "CONCENTRATED_SINGLE_APP"
      : top3Pct >= 75 || hhi >= 0.2
      ? "MODERATELY_CONCENTRATED"
      : "DIVERSIFIED";

  return {
    hhi,
    top1: rows[0].name,
    top1Pct,
    top3Pct,
    flag,
    top5: rows.slice(0, 5).map((r) => ({
      name: r.name,
      val: Math.round(r.val),
      sharePct: Number(((r.val / total) * 100).toFixed(1)),
    })),
  };
}

export async function auditChainDepth(env: Env, chainKey: string) {
  const key = chainKey.toLowerCase().trim();
  const meta = CURATED_CHAINS[key];
  if (!meta) return { error: `Chain '${chainKey}' belum terdaftar`, available: Object.keys(CURATED_CHAINS) };

  const name = encodeURIComponent(meta.llamaName);
  const [tvlRes, stRes, dexRes, feesRes, revRes] = await Promise.allSettled([
    fetchJsonCached<any[]>(env, `tvl:${key}`, `https://api.llama.fi/v2/historicalChainTvl/${name}`, 600),
    fetchJsonCached<any[]>(env, `st:${key}`, `https://stablecoins.llama.fi/stablecoincharts/${name}`, 600),
    fetchJsonCached<any>(
      env,
      `dex:${key}`,
      `https://api.llama.fi/overview/dexs/${name}?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true`,
      600
    ),
    fetchJsonCached<any>(
      env,
      `fees:${key}`,
      `https://api.llama.fi/overview/fees/${name}?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true&dataType=dailyFees`,
      600
    ),
    fetchJsonCached<any>(
      env,
      `rev:${key}`,
      `https://api.llama.fi/overview/fees/${name}?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true&dataType=dailyRevenue`,
      600
    ),
  ]);

  const errs: string[] = [];
  const take = <T>(r: PromiseSettledResult<T>, label: string): T | null => {
    if (r.status === "fulfilled") return r.value;
    errs.push(`${label}:${String(r.reason).slice(0, 60)}`);
    return null;
  };

  const tvlRaw = take(tvlRes, "tvl");
  const stRaw = take(stRes, "stable");
  const tvlPts = (Array.isArray(tvlRaw) ? tvlRaw : [])
    .map((r) => [num(r?.date) ?? 0, num(r?.tvl)] as [number, number | null])
    .filter((p): p is [number, number] => p[0] > 0 && p[1] !== null);
  const stPts = (Array.isArray(stRaw) ? stRaw : [])
    .map((r) => {
      const c = r?.totalCirculatingUSD ?? r?.totalCirculating ?? {};
      return [num(r?.date) ?? 0, num(c?.peggedUSD)] as [number, number | null];
    })
    .filter((p): p is [number, number] => p[0] > 0 && p[1] !== null);

  const dex = take(dexRes, "dex") ?? {};
  const fees = take(feesRes, "fees") ?? {};
  const rev = take(revRes, "rev") ?? {};

  const tvl7 = seriesDelta(tvlPts, 7);
  const tvl30 = seriesDelta(tvlPts, 30);
  const st7 = seriesDelta(stPts, 7);
  const st30 = seriesDelta(stPts, 30);
  const revConc = hhiTop(rev?.protocols, "total30d");

  const dexVol30 = num(dex?.total30d);
  const fees24 = num(fees?.total24h);
  const rev24 = num(rev?.total24h);
  const flags: string[] = [];
  if (fees24 !== null && rev24 !== null && rev24 > 100 && rev24 > fees24 * 1.05) {
    flags.push("ANOMALY_REV24_GT_FEES24");
  }
  if (revConc.flag === "CONCENTRATED_SINGLE_APP") flags.push("CONCENTRATED_REV_SINGLE_APP");

  return {
    chain: key,
    tier: meta.tier,
    proxy: meta.proxy,
    valueAccrual: meta.valueAccrual,
    tvlUsd: tvl7.now !== null ? Math.round(tvl7.now) : null,
    tvl7dPct: tvl7.delta,
    tvl30dPct: tvl30.delta,
    tvlZ30: rollingZ(tvlPts.map((p) => p[1])),
    stableUsd: st7.now !== null ? Math.round(st7.now) : null,
    stable7dPct: st7.delta,
    stable30dPct: st30.delta,
    dexVol30d: dexVol30 !== null ? Math.round(dexVol30) : null,
    dex7dPct: num(dex?.change_7d),
    fees24h: fees24 !== null ? Math.round(fees24) : null,
    fees7dPct: num(fees?.change_7d),
    rev24h: rev24 !== null ? Math.round(rev24) : null,
    revConc,
    flags,
    errs,
  };
}

export async function scanTierRotation(env: Env, tier = "L2_TIER1", minStableUsd = 100_000_000) {
  const wanted = tier.trim().toUpperCase();
  const keys = Object.entries(CURATED_CHAINS)
    .filter(([, meta]) => meta.tier === wanted)
    .map(([k]) => k);

  if (!keys.length) {
    return {
      error: `Tier '${tier}' tidak ditemukan. Pilih satu tier biar aman batas subrequest Worker.`,
      availableTiers: ["L1_CORE", "L1_PERP_HUB", "L1_HIGH_BETA", "L2_TIER1", "L2_EMERGING"],
    };
  }

  const rows = await Promise.all(keys.map((k) => auditChainDepth(env, k)));
  const slim = rows
    .filter((r: any) => (r.stableUsd ?? 0) >= minStableUsd || (r.errs && r.errs.length > 0))
    .map((r: any) => ({
      chain: r.chain,
      proxy: r.proxy,
      valueAccrual: r.valueAccrual,
      stableM: r.stableUsd ? Number((r.stableUsd / 1e6).toFixed(1)) : null,
      st7d: r.stable7dPct,
      st30d: r.stable30dPct,
      tvlM: r.tvlUsd ? Number((r.tvlUsd / 1e6).toFixed(1)) : null,
      tvl7d: r.tvl7dPct,
      tvlZ30: r.tvlZ30,
      dex7d: r.dex7dPct,
      fees7d: r.fees7dPct,
      revTop1: r.revConc?.top1 ?? null,
      revTop1Pct: r.revConc?.top1Pct ?? null,
      flags: r.flags,
      errs: r.errs,
    }))
    .sort((a, b) => (b.st7d ?? -999) - (a.st7d ?? -999));

  return {
    asOfUtc: Math.floor(Date.now() / 1000),
    tier: wanted,
    chains: slim,
    note: "Diurutkan berdasarkan delta stablecoin 7d; cocokkan ke LogReg Z-score & harga sebelum eksekusi.",
  };
}

export async function scanIntradayPerps(
  env: Env,
  symbols = ["BTC", "ETH", "SOL", "SUI", "NEAR", "HYPE", "ARB", "OP", "POL", "MNT"],
  minOiUsd = 2_000_000
) {
  const raw = await fetchJsonCached<any[]>(env, "hl:metaAndAssetCtxs", "https://api.hyperliquid.xyz/info", 60, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs" }),
  });
  if (!Array.isArray(raw) || raw.length < 2) {
    return { error: "Format response Hyperliquid tidak sesuai." };
  }

  const metas = Array.isArray(raw[0]?.universe) ? raw[0].universe : [];
  const ctxs = Array.isArray(raw[1]) ? raw[1] : [];
  const map = new Map<string, any>();
  metas.forEach((m: any, i: number) => map.set(String(m?.name ?? "").toUpperCase(), ctxs[i]));

  const rows = symbols
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .map((sym) => {
      const c = map.get(sym);
      const mark = num(c?.markPx);
      const oracle = num(c?.oraclePx);
      const oiBase = num(c?.openInterest);
      const vol24 = num(c?.dayNtlVlm);
      const fundingHr = num(c?.funding);
      if (!mark || !oracle || oracle <= 0) return null;
      const oiUsd = oiBase !== null ? oiBase * mark : null;
      if (oiUsd !== null && oiUsd < minOiUsd) return null;

      const basisBps = Number((((mark - oracle) / oracle) * 10000).toFixed(2));
      const fundingAprPct = fundingHr !== null ? Number((fundingHr * 24 * 365 * 100).toFixed(2)) : null;
      const oiToVol = oiUsd && vol24 && vol24 > 0 ? Number((oiUsd / vol24).toFixed(2)) : null;
      let signal = "NORMAL";
      if (fundingAprPct !== null && fundingAprPct <= -25 && basisBps <= -5) signal = "CROWDED_SHORT_SQUEEZE_WATCH";
      else if (fundingAprPct !== null && fundingAprPct >= 50 && basisBps >= 8) signal = "CROWDED_LONG_FLUSH_WATCH";
      else if (Math.abs(basisBps) >= 15) signal = "BASIS_DISLOCATION";

      return {
        sym,
        mark,
        oracle,
        basisBps,
        fundingAprPct,
        oiM: oiUsd ? Number((oiUsd / 1e6).toFixed(2)) : null,
        oiToVol,
        signal,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => Math.abs(b.basisBps) - Math.abs(a.basisBps));

  return {
    asOfUtc: Math.floor(Date.now() / 1000),
    venue: "Hyperliquid L1 (public info API)",
    rows,
  };
}

export const onchainTools: McpTool[] = [
  {
    name: "audit_chain_depth",
    description: "Bedah mendalam 1 chain L1/L2: TVL & stablecoin delta/Z-score, DEX vol, fee/rev, konsentrasi top-5 HHI, dan flag anomali.",
    inputSchema: {
      type: "object",
      properties: {
        chain_key: { type: "string", description: `Salah satu: ${Object.keys(CURATED_CHAINS).join(", ")}` },
      },
      required: ["chain_key"],
    },
    async handler(args, env) {
      return auditChainDepth(env, String(args.chain_key ?? ""));
    },
  },
  {
    name: "scan_tier_rotation",
    description: "Scan rotasi modal stablecoin & TVL per tier L1/L2 (dibatch per tier agar aman batas subrequest Worker).",
    inputSchema: {
      type: "object",
      properties: {
        tier: {
          type: "string",
          enum: ["L1_CORE", "L1_PERP_HUB", "L1_HIGH_BETA", "L2_TIER1", "L2_EMERGING"],
          description: "Default L2_TIER1",
        },
        min_stable_usd: { type: "number", description: "Filter minimal stablecoin USD (default 100000000)" },
      },
    },
    async handler(args, env) {
      const tier = typeof args.tier === "string" ? args.tier : "L2_TIER1";
      const minSt = num(args.min_stable_usd) ?? 100_000_000;
      return scanTierRotation(env, tier, minSt);
    },
  },
  {
    name: "scan_intraday_perps",
    description: "Scan dislokasi intraday Hyperliquid perp: basis mark vs oracle (bps), funding APR, dan OI/Vol.",
    inputSchema: {
      type: "object",
      properties: {
        symbols: {
          type: "array",
          items: { type: "string" },
          description: "Daftar ticker, misal [\"BTC\",\"ETH\",\"SOL\",\"ARB\"]. Juga terima string dipisah koma.",
        },
        min_oi_usd: { type: "number", description: "Minimal open interest USD (default 2000000)" },
      },
    },
    async handler(args, env) {
      let syms = ["BTC", "ETH", "SOL", "SUI", "NEAR", "HYPE", "ARB", "OP", "POL", "MNT"];
      if (Array.isArray(args.symbols)) {
        syms = args.symbols.map((s) => String(s));
      } else if (typeof args.symbols === "string" && args.symbols.trim()) {
        syms = args.symbols.split(",");
      }
      const minOi = num(args.min_oi_usd) ?? 2_000_000;
      return scanIntradayPerps(env, syms, minOi);
    },
  },
];
