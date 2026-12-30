import { createServerFn } from "@tanstack/react-start";
import type { TradeAdd } from "./cycle-speed";
import type { LiveGapSnap } from "./cycle-v5";
import { istDateKey } from "../market/hours";

export type NiftyPaperTrade = {
  id: string;
  day: string;
  strike: number;
  kind: "CE" | "PE";
  lots: number;
  lot: number;
  entryTs: number;
  entryLtp: number;
  entryFill: number;
  exitTs: number | null;
  exitLtp: number | null;
  exitFill: number | null;
  exitWhy: string | null;
  exitPoint: string | null;
  status: "open" | "closed";
  pnlReal: number | null;
  adds: TradeAdd[];
};

export type NiftyOpenPos = {
  id: string;
  strike: number;
  kind: "CE" | "PE";
  lots: number;
  lot: number;
  entryTs: number;
  avgEntryLtp: number;
  avgEntryFill: number;
  liveLtp: number | null;
  livePnl: number | null;
  adds: TradeAdd[];
};

export type NiftySummary = {
  trades: number;
  wins: number;
  losses: number;
  realisedPnl: number;
  unrealisedPnl: number;
  totalPnl: number;
};

export type NiftyPageData = {
  day: string;
  days: string[];
  config: { maxLotsPerPos: number; maxLossInr: number | null };
  open: NiftyOpenPos | null;
  strikes: LiveGapSnap[];
  trades: NiftyPaperTrade[];
  daySummary: NiftySummary;
  totalSummary: NiftySummary & { daysCount: number };
  serverNow: number;
};

function cleanDay(input?: { day?: string }): { day: string } {
  const raw = String(input?.day ?? "").trim();
  return { day: /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : istDateKey() };
}

export function summarizeNiftyTrades(trades: readonly NiftyPaperTrade[], unrealisedPnl = 0): NiftySummary {
  const closed = trades.filter((t) => t.status === "closed" && t.pnlReal != null);
  const wins = closed.filter((t) => (t.pnlReal ?? 0) > 0).length;
  const losses = closed.filter((t) => (t.pnlReal ?? 0) <= 0).length;
  const realisedPnl = closed.reduce((acc, t) => acc + (t.pnlReal ?? 0), 0);
  return {
    trades: closed.length,
    wins,
    losses,
    realisedPnl,
    unrealisedPnl,
    totalPnl: realisedPnl + unrealisedPnl,
  };
}

function parseAdds(raw: string | null | undefined): TradeAdd[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Read-only NIFTY-only paper trading summary (SELECT only; never writes or places orders). */
export const loadNiftyPage = createServerFn({ method: "POST" })
  .validator((input?: { day?: string }) => cleanDay(input))
  .handler(async ({ data }): Promise<NiftyPageData> => {
    const store = await import("./tick-history.server");
    const { expiryWeekDays } = await import("./week");
    const { liveNiftyOpenSnapshot } = await import("./cycle-speed.server");
    const { liveGapsOf, liveSnapshot } = await import("./live-bus");
    const { positionCostReal } = await import("./cycle-v5");

    const today = istDateKey();
    const snap = liveNiftyOpenSnapshot();
    const config = { maxLotsPerPos: snap.maxLotsPerPos, maxLossInr: snap.maxLossInr };
    const strikes = data.day === today ? liveGapsOf("NIFTY") : [];

    type TradeRow = {
      id: string; day: string; strike: number; kind: string; lots: number | null; lot: number | null;
      entry_ts: number; entry: number; entry_fill: number | null;
      exit_ts: number | null; exit: number | null; exit_fill: number | null;
      exit_why: string | null; exit_point: string | null; status: string;
      pnl_real: number | null; adds_json: string | null;
    };

    let allRows: NiftyPaperTrade[] = [];
    let dbDays: string[] = [];
    try {
      const since = new Date(Date.now() + 5.5 * 3600_000 - 60 * 86_400_000).toISOString().slice(0, 10);
      const rows = await store.historyQuery<TradeRow>(
        `select id, day, strike, kind, lots, lot, entry_ts::float8 as entry_ts, entry, entry_fill,
                exit_ts::float8 as exit_ts, exit, exit_fill, exit_why, exit_point, status, pnl_real, adds_json
           from nifty_trade
          where symbol = 'NIFTY' and strategy = 'cycle-speed' and rule_ver = 'v5' and day >= $1
          order by entry_ts desc`,
        [since],
      );
      allRows = rows.map((r) => ({
        id: String(r.id),
        day: String(r.day),
        strike: Number(r.strike),
        kind: r.kind === "PE" ? "PE" : "CE",
        lots: Math.max(1, Number(r.lots ?? 1)),
        lot: Number(r.lot ?? 65) || 65,
        entryTs: Number(r.entry_ts),
        entryLtp: Number(r.entry),
        entryFill: Number(r.entry_fill ?? r.entry),
        exitTs: r.exit_ts == null ? null : Number(r.exit_ts),
        exitLtp: r.exit == null ? null : Number(r.exit),
        exitFill: r.exit_fill == null ? null : Number(r.exit_fill),
        exitWhy: r.exit_why,
        exitPoint: r.exit_point,
        status: r.status === "open" ? "open" : "closed",
        pnlReal: r.pnl_real == null ? null : Number(r.pnl_real),
        adds: parseAdds(r.adds_json),
      }));
      const tickDays = await store.historyQuery<{ day: string }>(
        "select distinct day from tick_minute where symbol = 'NIFTY' order by day desc limit 30",
      );
      dbDays = [...new Set([...tickDays.map((r) => r.day), ...allRows.map((r) => r.day)])];
    } catch {
      /* DB may not have rows yet */
    }

    const days = [...new Set([...expiryWeekDays(today), ...dbDays, data.day])].sort((a, b) => b.localeCompare(a));
    const dayTrades = allRows.filter((t) => t.day === data.day);

    // Build live open position if viewing today
    let open: NiftyOpenPos | null = null;
    if (data.day === today) {
      const liveTr = snap.open;
      const dbOpen = dayTrades.find((t) => t.status === "open");
      const src = liveTr
        ? {
            id: liveTr.id, strike: liveTr.strike, kind: liveTr.kind, lots: Math.max(1, liveTr.lots ?? 1),
            lot: liveTr.lot || 65, entryTs: liveTr.entryTs, avgEntryLtp: liveTr.entryLtp,
            avgEntryFill: liveTr.entryFill, adds: liveTr.adds ?? [], orderCount: liveTr.orderCount ?? Math.max(1, liveTr.lots ?? 1),
          }
        : dbOpen
          ? {
              id: dbOpen.id, strike: dbOpen.strike, kind: dbOpen.kind, lots: dbOpen.lots,
              lot: dbOpen.lot, entryTs: dbOpen.entryTs, avgEntryLtp: dbOpen.entryLtp,
              avgEntryFill: dbOpen.entryFill, adds: dbOpen.adds, orderCount: Math.max(dbOpen.lots, 1 + dbOpen.adds.length),
            }
          : null;
      if (src) {
        const pxSnap = liveSnapshot("NIFTY", Date.now(), src.strike);
        const legPx = src.kind === "CE" ? pxSnap?.ce : pxSnap?.pe;
        const liveLtp = legPx && legPx.ltp > 0 ? legPx.ltp : null;
        const sellEst = legPx?.bid && legPx.bid > 0 ? legPx.bid : liveLtp;
        const livePnl = sellEst != null ? positionCostReal(src.avgEntryFill, sellEst, src.lots, src.lot, src.orderCount).pnlReal : null;
        open = {
          id: src.id, strike: src.strike, kind: src.kind, lots: src.lots, lot: src.lot,
          entryTs: src.entryTs, avgEntryLtp: src.avgEntryLtp, avgEntryFill: src.avgEntryFill,
          liveLtp, livePnl, adds: src.adds,
        };
      }
    }

    const daySummary = summarizeNiftyTrades(dayTrades, open?.livePnl ?? 0);
    const totalBase = summarizeNiftyTrades(allRows, data.day === today ? (open?.livePnl ?? 0) : 0);
    const daysCount = new Set(allRows.filter((t) => t.status === "closed").map((t) => t.day)).size;

    return {
      day: data.day,
      days,
      config,
      open,
      strikes,
      trades: dayTrades,
      daySummary,
      totalSummary: { ...totalBase, daysCount },
      serverNow: Date.now(),
    };
  });
