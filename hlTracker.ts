// hlTracker.ts
import type { Env, McpTool } from "./index";

export interface WatchedWallet {
  label: string;
  address: string;
  cohort: string;
  source?: string;
  notes?: string;
}

export interface PositionSlim {
  coin: string;
  side: "LONG" | "SHORT";
  szi: number;
  signedNotionalUsd: number;
  absNotionalUsd: number;
  entryPx: number | null;
  liqPx: number | null;
  unrealizedPnlUsd: number | null;
  roePct: number | null;
  leverage: number | null;
  marginMode: string | null;
  cumFundingSinceOpen: number | null;
}

interface SnapshotRecord {
  ts: number;
  accountValueUsd: number;
  positions: Record<string, { side: "LONG" | "SHORT"; szi: number; absNotionalUsd: number; entryPx: number | null }>;
}

const HL_INFO_URL = "https://api.hyperliquid.xyz/info";
const WATCHLIST_KEY = "hl:watchlist";
const SNAP_PREFIX = "hl:snap:";

const isEvmAddr = (addr: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(addr.trim());
const normAddr = (addr: string): string => addr.trim().toLowerCase();

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const round = (v: number | null, dec = 2): number | null =>
  v === null ? null : Number(v.toFixed(dec));

function equityTier(eqUsd: number): string {
  if (eqUsd >= 1_000_000) return "WHALE_1M+";
  if (eqUsd >= 250_000) return "SHARK_250K+";
  if (eqUsd >= 50_000) return "DOLPHIN_50K+";
  if (eqUsd > 0) return "RETAIL_SUB50K";
  return "EMPTY";
}

async function hlPost<T>(env: Env, cacheKey: string | null, body: Record<string, unknown>, ttlSec = 0): Promise<T> {
  if (env.ONCHAIN_CACHE && cacheKey && ttlSec >= 60) {
    try {
      const hit = await env.ONCHAIN_CACHE.get<T>(cacheKey, "json");
      if (hit !== null) return hit;
    } catch {
      // Lanjut fetch live
    }
  }

  const res = await fetch(HL_INFO_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "hl-tracker-worker/0.1" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HL HTTP ${res.status} (${String(body.type)})`);

  const data = (await res.json()) as T;
  if (env.ONCHAIN_CACHE && cacheKey && ttlSec >= 60) {
    try {
      await env.ONCHAIN_CACHE.put(cacheKey, JSON.stringify(data), { expirationTtl: ttlSec });
    } catch {
      // Abaikan error write KV opsional
    }
  }
  return data;
}

function parseClearinghouse(raw: any) {
  const margin = raw?.marginSummary ?? {};
  const accountValueUsd = num(margin.accountValue) ?? 0;
  const totalMarginUsedUsd = num(margin.totalMarginUsed) ?? 0;
  const totalNtlPosUsd = num(margin.totalNtlPos) ?? 0;
  const withdrawableUsd = num(raw?.withdrawable) ?? 0;

  const positions: PositionSlim[] = (Array.isArray(raw?.assetPositions) ? raw.assetPositions : [])
    .map((item: any) => item?.position ?? item)
    .map((p: any): PositionSlim | null => {
      const szi = num(p?.szi);
      const coin = typeof p?.coin === "string" ? p.coin : null;
      if (!coin || szi === null || szi === 0) return null;

      const absNotional = Math.abs(num(p?.positionValue) ?? 0);
      const side: "LONG" | "SHORT" = szi > 0 ? "LONG" : "SHORT";
      const roeRaw = num(p?.returnOnEquity);

      return {
        coin,
        side,
        szi,
        signedNotionalUsd: round(side === "LONG" ? absNotional : -absNotional) ?? 0,
        absNotionalUsd: round(absNotional) ?? 0,
        entryPx: num(p?.entryPx),
        liqPx: num(p?.liquidationPx),
        unrealizedPnlUsd: round(num(p?.unrealizedPnl)),
        roePct: roeRaw !== null ? round(roeRaw * 100) : null,
        leverage: num(p?.leverage?.value),
        marginMode: typeof p?.leverage?.type === "string" ? p.leverage.type : null,
        cumFundingSinceOpen: round(num(p?.cumFunding?.sinceOpen)),
      };
    })
    .filter((x: PositionSlim | null): x is PositionSlim => x !== null)
    .sort((a: PositionSlim, b: PositionSlim) => b.absNotionalUsd - a.absNotionalUsd);

  const marginUsagePct = accountValueUsd > 0 ? round((totalMarginUsedUsd / accountValueUsd) * 100) : null;

  return {
    accountValueUsd: round(accountValueUsd) ?? 0,
    totalNtlPosUsd: round(totalNtlPosUsd) ?? 0,
    totalMarginUsedUsd: round(totalMarginUsedUsd) ?? 0,
    marginUsagePct,
    withdrawableUsd: round(withdrawableUsd) ?? 0,
    equityTier: equityTier(accountValueUsd),
    positions,
  };
}

function parsePortfolioPnl(raw: any): Record<string, { eqNowUsd: number | null; pnlDeltaUsd: number | null }> {
  const out: Record<string, { eqNowUsd: number | null; pnlDeltaUsd: number | null }> = {};
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [period, data] = entry;
    if (!["day", "week", "month", "allTime"].includes(String(period))) continue;
    const eqHist = Array.isArray(data?.accountValueHistory) ? data.accountValueHistory : [];
    const pnlHist = Array.isArray(data?.pnlHistory) ? data.pnlHistory : [];
    const eqNow = eqHist.length ? num(eqHist[eqHist.length - 1]?.[1]) : null;
    const pnlFirst = pnlHist.length ? num(pnlHist[0]?.[1]) : null;
    const pnlLast = pnlHist.length ? num(pnlHist[pnlHist.length - 1]?.[1]) : null;
    out[String(period)] = {
      eqNowUsd: round(eqNow),
      pnlDeltaUsd: pnlFirst !== null && pnlLast !== null ? round(pnlLast - pnlFirst) : null,
    };
  }
  return out;
}

function diffSnapshots(
  prev: SnapshotRecord | null,
  curr: SnapshotRecord,
  minUsdMove = 10_000,
  minPctMove = 10
): string[] {
  if (!prev) return ["FIRST_SNAPSHOT_SAVED"];
  const events: string[] = [];

  const eqDelta = curr.accountValueUsd - prev.accountValueUsd;
  const eqPct = prev.accountValueUsd > 0 ? (eqDelta / prev.accountValueUsd) * 100 : 0;
  if (Math.abs(eqDelta) >= minUsdMove && Math.abs(eqPct) >= 5) {
    events.push(`EQUITY_${eqDelta > 0 ? "UP" : "DOWN"} ${eqDelta > 0 ? "+" : ""}$${Math.round(eqDelta)} (${eqPct.toFixed(1)}%)`);
  }

  const coins = new Set([...Object.keys(prev.positions), ...Object.keys(curr.positions)]);
  for (const coin of Array.from(coins)) {
    const p = prev.positions[coin];
    const c = curr.positions[coin];
    if (!p && c) {
      events.push(`NEW_${c.side} ${coin} $${Math.round(c.absNotionalUsd)} @ ${c.entryPx ?? "?"}`);
    } else if (p && !c) {
      events.push(`CLOSED_${p.side} ${coin} (was $${Math.round(p.absNotionalUsd)})`);
    } else if (p && c) {
      if (p.side !== c.side) {
        events.push(`FLIP_${p.side}_TO_${c.side} ${coin} $${Math.round(c.absNotionalUsd)}`);
      } else {
        const diffUsd = c.absNotionalUsd - p.absNotionalUsd;
        const diffPct = p.absNotionalUsd > 0 ? (diffUsd / p.absNotionalUsd) * 100 : 0;
        if (Math.abs(diffUsd) >= minUsdMove && Math.abs(diffPct) >= minPctMove) {
          events.push(`${diffUsd > 0 ? "SIZE_UP" : "SIZE_DOWN"} ${coin} ${c.side} ${diffPct > 0 ? "+" : ""}${diffPct.toFixed(0)}% ($${Math.round(c.absNotionalUsd)})`);
        }
      }
    }
  }
  return events;
}

function toSnap(accountValueUsd: number, positions: PositionSlim[]): SnapshotRecord {
  const posMap: SnapshotRecord["positions"] = {};
  for (const p of positions) {
    posMap[p.coin] = { side: p.side, szi: p.szi, absNotionalUsd: p.absNotionalUsd, entryPx: p.entryPx };
  }
  return { ts: Math.floor(Date.now() / 1000), accountValueUsd, positions: posMap };
}

export async function listWatchlist(env: Env): Promise<WatchedWallet[]> {
  if (!env.ONCHAIN_CACHE) return [];
  return (await env.ONCHAIN_CACHE.get<WatchedWallet[]>(WATCHLIST_KEY, "json")) ?? [];
}

export async function upsertWatchlistWallet(env: Env, item: WatchedWallet) {
  if (!env.ONCHAIN_CACHE) return { error: "Binding KV ONCHAIN_CACHE belum dipasang (diperlukan agar watchlist tersimpan permanen)." };
  if (!isEvmAddr(item.address)) return { error: `Format alamat EVM tidak valid: ${item.address}` };

  const clean: WatchedWallet = {
    label: item.label.trim().slice(0, 60),
    address: normAddr(item.address),
    cohort: item.cohort.trim().toUpperCase().slice(0, 30) || "WATCH",
    source: item.source?.trim().slice(0, 30),
    notes: item.notes?.trim().slice(0, 140),
  };

  const list = await listWatchlist(env);
  const idx = list.findIndex((w) => normAddr(w.address) === clean.address);
  if (idx >= 0) list[idx] = clean;
  else list.push(clean);

  await env.ONCHAIN_CACHE.put(WATCHLIST_KEY, JSON.stringify(list));
  return { ok: true, action: idx >= 0 ? "updated" : "added", totalWallets: list.length, wallet: clean };
}

export async function trackHyperliquidWallet(
  env: Env,
  address: string,
  opts?: { maxFills?: number; includePnlCurve?: boolean }
) {
  if (!isEvmAddr(address)) return { error: `Format alamat EVM tidak valid: ${address}` };
  const user = normAddr(address);
  const maxFills = Math.min(Math.max(opts?.maxFills ?? 15, 1), 50);

  const reqs: Promise<any>[] = [
    hlPost(env, null, { type: "clearinghouseState", user }),
    hlPost(env, null, { type: "spotClearinghouseState", user }),
    hlPost(env, null, { type: "openOrders", user }),
    hlPost(env, null, { type: "userFills", user }),
  ];
  if (opts?.includePnlCurve) {
    reqs.push(hlPost(env, `hl:pf:${user}`, { type: "portfolio", user }, 300));
  }

  const results = await Promise.allSettled(reqs);
  const errs: string[] = [];
  const take = (i: number, label: string) => {
    const r = results[i];
    if (r?.status === "fulfilled") return r.value;
    errs.push(`${label}:${r && "reason" in r ? String(r.reason).slice(0, 80) : "missing"}`);
    return null;
  };

  const chRaw = take(0, "clearinghouse");
  const spotRaw = take(1, "spot");
  const ordersRaw = take(2, "openOrders");
  const fillsRaw = take(3, "userFills");
  const pfRaw = opts?.includePnlCurve ? take(4, "portfolio") : null;

  const perp = chRaw ? parseClearinghouse(chRaw) : null;
  const spotBalances = (Array.isArray(spotRaw?.balances) ? spotRaw.balances : [])
    .map((b: any) => ({ coin: b?.coin, total: num(b?.total) ?? 0, hold: num(b?.hold) ?? 0 }))
    .filter((b: any) => b.total > 0)
    .slice(0, 20);

  const openOrders = (Array.isArray(ordersRaw) ? ordersRaw : []).slice(0, 20).map((o: any) => ({
    coin: o?.coin,
    side: o?.side === "B" ? "BUY" : o?.side === "A" ? "SELL" : o?.side,
    limitPx: num(o?.limitPx),
    sz: num(o?.sz),
    ts: num(o?.timestamp),
  }));

  const recentFills = (Array.isArray(fillsRaw) ? fillsRaw : [])
    .slice()
    .sort((a: any, b: any) => (num(b?.time) ?? 0) - (num(a?.time) ?? 0))
    .slice(0, maxFills)
    .map((f: any) => ({
      time: num(f?.time),
      coin: f?.coin,
      dir: f?.dir ?? (f?.side === "B" ? "BUY" : "SELL"),
      px: num(f?.px),
      sz: num(f?.sz),
      closedPnl: round(num(f?.closedPnl)),
      fee: round(num(f?.fee), 4),
    }));

  const flags: string[] = [];
  if (perp && perp.accountValueUsd === 0 && perp.positions.length === 0 && spotBalances.length === 0) {
    flags.push("EMPTY_OR_AGENT_WALLET_CHECK_MASTER_ADDR");
  }

  return {
    asOfUtc: Math.floor(Date.now() / 1000),
    address: user,
    perp,
    spotBalances,
    openOrdersCount: Array.isArray(ordersRaw) ? ordersRaw.length : 0,
    openOrders,
    recentFills,
    pnlCurve: pfRaw ? parsePortfolioPnl(pfRaw) : null,
    flags,
    errs,
    note: "Read-only Hyperliquid Info API.",
  };
}

export async function scanCohortPositions(
  env: Env,
  opts?: { cohort?: string; maxWallets?: number; saveSnapshot?: boolean; minUsdMove?: number }
) {
  const all = await listWatchlist(env);
  if (!all.length) {
    return {
      error: env.ONCHAIN_CACHE
        ? "Watchlist KV kosong. Tambah alamat dulu pakai hl_upsert_wallet."
        : "Binding KV ONCHAIN_CACHE belum dipasang.",
    };
  }

  const filter = (opts?.cohort ?? "ALL").trim().toUpperCase();
  const maxWallets = Math.min(Math.max(opts?.maxWallets ?? 10, 1), 20);
  const targets = all.filter((w) => filter === "ALL" || w.cohort === filter).slice(0, maxWallets);
  if (!targets.length) {
    return {
      error: `Tidak ada wallet di cohort '${filter}'.`,
      availableCohorts: Array.from(new Set(all.map((w) => w.cohort))),
    };
  }

  const saveSnap = opts?.saveSnapshot ?? true;
  const minUsdMove = opts?.minUsdMove ?? 10_000;

  const coinAgg: Record<string, { longUsd: number; shortUsd: number; longs: number; shorts: number; upnlUsd: number }> = {};
  let totalEquityUsd = 0;
  const walletsOut: any[] = [];
  const alerts: any[] = [];

  for (let i = 0; i < targets.length; i += 3) {
    const chunk = targets.slice(i, i + 3);
    const resList = await Promise.allSettled(
      chunk.map(async (w) => {
        const ch = await hlPost<any>(env, null, { type: "clearinghouseState", user: w.address });
        const perp = parseClearinghouse(ch);
        const snapKey = `${SNAP_PREFIX}${w.address}`;
        const prev = env.ONCHAIN_CACHE ? await env.ONCHAIN_CACHE.get<SnapshotRecord>(snapKey, "json") : null;
        const curr = toSnap(perp.accountValueUsd, perp.positions);
        const events = diffSnapshots(prev, curr, minUsdMove);

        if (saveSnap && env.ONCHAIN_CACHE) {
          await env.ONCHAIN_CACHE.put(snapKey, JSON.stringify(curr));
        }
        return { w, perp, events, prevTs: prev?.ts ?? null };
      })
    );

    for (const r of resList) {
      if (r.status === "rejected") {
        walletsOut.push({ error: String(r.reason).slice(0, 100) });
        continue;
      }
      const { w, perp, events, prevTs } = r.value;
      totalEquityUsd += perp.accountValueUsd;

      for (const p of perp.positions) {
        if (!coinAgg[p.coin]) coinAgg[p.coin] = { longUsd: 0, shortUsd: 0, longs: 0, shorts: 0, upnlUsd: 0 };
        if (p.side === "LONG") {
          coinAgg[p.coin].longUsd += p.absNotionalUsd;
          coinAgg[p.coin].longs += 1;
        } else {
          coinAgg[p.coin].shortUsd += p.absNotionalUsd;
          coinAgg[p.coin].shorts += 1;
        }
        coinAgg[p.coin].upnlUsd += p.unrealizedPnlUsd ?? 0;
      }

      if (events.length && events[0] !== "FIRST_SNAPSHOT_SAVED") {
        alerts.push({ label: w.label, cohort: w.cohort, events });
      }

      walletsOut.push({
        label: w.label,
        cohort: w.cohort,
        tier: perp.equityTier,
        address: w.address,
        eqUsd: perp.accountValueUsd,
        marginPct: perp.marginUsagePct,
        topPositions: perp.positions.slice(0, 4).map((p) => `${p.coin} ${p.side} $${Math.round(p.absNotionalUsd)} (${p.roePct ?? 0}%)`),
        prevSnapAgeSec: prevTs ? Math.floor(Date.now() / 1000) - prevTs : null,
        events,
      });
    }
  }

  const cohortBias = Object.entries(coinAgg)
    .map(([coin, a]) => {
      const gross = a.longUsd + a.shortUsd;
      const net = a.longUsd - a.shortUsd;
      return {
        coin,
        netUsd: Math.round(net),
        longUsd: Math.round(a.longUsd),
        shortUsd: Math.round(a.shortUsd),
        netSkewPct: gross > 0 ? round((net / gross) * 100) : 0,
        tradersLong: a.longs,
        tradersShort: a.shorts,
        upnlUsd: Math.round(a.upnlUsd),
      };
    })
    .sort((a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd));

  return {
    asOfUtc: Math.floor(Date.now() / 1000),
    cohortFilter: filter,
    walletsScanned: targets.length,
    totalMatchingWallets: all.filter((w) => filter === "ALL" || w.cohort === filter).length,
    totalEquityUsd: Math.round(totalEquityUsd),
    alerts,
    cohortBias: cohortBias.slice(0, 12),
    wallets: walletsOut,
    note: "Bias cohort cuma mewakili wallet di watchlist KV kamu; bukan aliran pasar total.",
  };
}

export async function fetchOptionalEnrichment(
  env: Env,
  provider: "hypertracker" | "hypurrscan",
  address: string
) {
  if (!isEvmAddr(address)) return { error: `Format alamat EVM tidak valid: ${address}` };
  const addr = normAddr(address);
  const tpl = provider === "hypertracker" ? env.HYPERTRACKER_URL_TEMPLATE : env.HYPURRSCAN_URL_TEMPLATE;
  if (!tpl) {
    return {
      error: `Env ${provider === "hypertracker" ? "HYPERTRACKER_URL_TEMPLATE" : "HYPURRSCAN_URL_TEMPLATE"} belum diisi.`,
      hint: "Isi URL lengkap dari dokumentasi resmi provider dengan placeholder {address}.",
    };
  }
  if (!tpl.startsWith("https://")) return { error: "URL template wajib memakai https://" };

  const url = tpl.replace(/\{address\}/g, encodeURIComponent(addr));
  const headers: Record<string, string> = { "user-agent": "hl-tracker-worker/0.1" };
  if (provider === "hypertracker" && env.HYPERTRACKER_API_KEY) {
    headers["authorization"] = `Bearer ${env.HYPERTRACKER_API_KEY}`;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) return { error: `${provider} HTTP ${res.status}`, urlChecked: url };
  return { provider, address: addr, raw: await res.json() };
}

export const hlTrackerTools: McpTool[] = [
  {
    name: "hl_list_watchlist",
    description: "Lihat semua alamat wallet Hyperliquid yang tersimpan di KV watchlist.",
    inputSchema: { type: "object", properties: {} },
    async handler(_args, env) {
      const wallets = await listWatchlist(env);
      return { kvBound: Boolean(env.ONCHAIN_CACHE), totalWallets: wallets.length, wallets };
    },
  },
  {
    name: "hl_upsert_wallet",
    description: "Tambah atau update alamat wallet Hyperliquid ke KV watchlist & cohort.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Nama singkat wallet" },
        address: { type: "string", description: "Master address EVM 0x..." },
        cohort: { type: "string", description: "Misal SMART_MONEY, WHALE_PERP, FUND_MM, WATCH" },
        source: { type: "string", description: "Opsional: arkham_web, hyperdash, hypurrscan" },
        notes: { type: "string", description: "Catatan opsional" },
      },
      required: ["label", "address"],
    },
    async handler(args, env) {
      return upsertWatchlistWallet(env, {
        label: String(args.label ?? ""),
        address: String(args.address ?? ""),
        cohort: typeof args.cohort === "string" ? args.cohort : "WATCH",
        source: typeof args.source === "string" ? args.source : undefined,
        notes: typeof args.notes === "string" ? args.notes : undefined,
      });
    },
  },
  {
    name: "hl_track_wallet",
    description: "Bedah 1 wallet Hyperliquid: perp equity, posisi aktif + liq price, spot balance, open orders, fills terbaru, opsional PnL curve.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Master address EVM 0x..." },
        max_fills: { type: "number", description: "Jumlah fill terakhir (1-50, default 15)" },
        include_pnl_curve: { type: "boolean", description: "Default false (hemat 1 subrequest)" },
      },
      required: ["address"],
    },
    async handler(args, env) {
      return trackHyperliquidWallet(env, String(args.address ?? ""), {
        maxFills: num(args.max_fills) ?? 15,
        includePnlCurve: Boolean(args.include_pnl_curve),
      });
    },
  },
  {
    name: "hl_scan_cohort",
    description: "Scan posisi 1 cohort di watchlist KV, hitung net Long/Short skew & diff perubahan sejak snapshot terakhir.",
    inputSchema: {
      type: "object",
      properties: {
        cohort: { type: "string", description: "Nama cohort atau ALL (default ALL)" },
        max_wallets: { type: "number", description: "Maks wallet (1-20, default 10)" },
        save_snapshot: { type: "boolean", description: "Simpan snapshot terbaru ke KV (default true)" },
        min_usd_move: { type: "number", description: "Minimal perubahan USD buat alert diff (default 10000)" },
      },
    },
    async handler(args, env) {
      return scanCohortPositions(env, {
        cohort: typeof args.cohort === "string" ? args.cohort : "ALL",
        maxWallets: num(args.max_wallets) ?? 10,
        saveSnapshot: typeof args.save_snapshot === "boolean" ? args.save_snapshot : true,
        minUsdMove: num(args.min_usd_move) ?? 10_000,
      });
    },
  },
  {
    name: "hl_enrich_external",
    description: "Hook opsional read-only ke HyperTracker atau HypurrScan (aktif setelah env URL template diisi).",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string", enum: ["hypertracker", "hypurrscan"] },
        address: { type: "string", description: "Master address EVM 0x..." },
      },
      required: ["provider", "address"],
    },
    async handler(args, env) {
      const prov = args.provider === "hypurrscan" ? "hypurrscan" : "hypertracker";
      return fetchOptionalEnrichment(env, prov, String(args.address ?? ""));
    },
  },
];
