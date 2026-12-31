import { createServerFn } from "@tanstack/react-start";
import { istDateKey } from "../market/hours";
import {
  DEFAULT_WINDOW, SIGNAL_WINDOWS, buildSignals, pointTwoProbability, summarizeSignals,
  type PriceAt, type Signal, type SignalCycle, type SignalTrade, type SignalWindow, type Probability,
} from "./signal";

export type SignalRow = Signal & {
  /** Latest known LTP of the bottom leg (live bus for today, saved ticks otherwise) and its time. */
  ltp: number | null;
  ltpTs: number | null;
  ltpLive: boolean;
  /** Live P&L vs the average entry, before charges (active signals only). */
  livePnl: number | null;
  prob: Probability | null;
};

export type SignalPageData = {
  day: string;
  days: string[];
  today: string;
  windowMin: SignalWindow;
  rows: SignalRow[];
  summary: Record<"all" | "NIFTY" | "stock", ReturnType<typeof summarizeSignals>>;
  serverNow: number;
  ready: boolean;
};

function clean(input?: { day?: string; window?: number }): { day: string; window: SignalWindow } {
  const raw = String(input?.day ?? "").trim();
  const w = Number(input?.window);
  return {
    day: /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : istDateKey(),
    window: (SIGNAL_WINDOWS as readonly number[]).includes(w) ? (w as SignalWindow) : DEFAULT_WINDOW,
  };
}

type CycleRow = {
  id: string; day: string; symbol: string; strike: number; start_ts: number; end_ts: number | null; top_kind: string;
  p23_ts: number | null; p23_peak_ts: number | null; peak_top_px: number | null; peak_bot_px: number | null; skipped: string | null;
  exit2_ts: number | null; sub_peaks_json: string | null;
};
type TradeRow = {
  id: string; day: string; symbol: string; strike: number; kind: string; security_id: string; circle_ts: number | null;
  entry_ts: number; entry: number; exit_ts: number | null; exit: number | null; status: string; exit_point: string | null;
  lots: number | null; lot: number | null; pnl_real: number | null; adds_json: string | null;
};
type MinuteRow = { day: string; symbol: string; kind: string; strike: number; t: number; px: (number | null)[] | null; close: number | null };

const num = (v: unknown) => (v == null ? null : Number(v));

/** Saved per-second prices, indexed by day|symbol|kind|strike. */
function priceIndex(rows: MinuteRow[]) {
  const m = new Map<string, MinuteRow[]>();
  for (const r of rows) {
    const k = r.day + "|" + r.symbol + "|" + r.kind + "|" + Number(r.strike);
    (m.get(k) ?? m.set(k, []).get(k)!).push(r);
  }
  for (const list of m.values()) list.sort((a, b) => a.t - b.t);
  return m;
}

function lastAt(m: Map<string, MinuteRow[]>, day: string, symbol: string, kind: string, strike: number, ts: number): { px: number; t: number } | null {
  const list = m.get(day + "|" + symbol + "|" + kind + "|" + strike);
  if (!list) return null;
  let best: { px: number; t: number } | null = null;
  for (const r of list) {
    if (r.t > ts) break;
    if (r.px && r.px.length) {
      for (let s = 0; s < r.px.length; s++) {
        const t = r.t + s * 1000;
        if (t > ts) break;
        const v = r.px[s];
        if (v != null && v > 0) best = { px: Number(v), t };
      }
    } else if (r.close != null && r.close > 0 && r.t + 59_000 <= ts) best = { px: Number(r.close), t: r.t + 59_000 };
  }
  return best;
}

/** Read-only Signal page data. SELECT only; never writes, never places orders. */
export const loadSignalPage = createServerFn({ method: "POST" })
  .validator((input?: { day?: string; window?: number }) => clean(input))
  .handler(async ({ data }): Promise<SignalPageData> => {
    const store = await import("./tick-history.server");
    const now = Date.now();
    const today = istDateKey();
    const day = data.day;
    let ready = true;
    let cycles: SignalCycle[] = [];
    let trades: SignalTrade[] = [];
    let days: string[] = [];
    try {
      const since = new Date(now + 330 * 60_000 - 60 * 86_400_000).toISOString().slice(0, 10);
      const cr = await store.historyQuery<CycleRow>(
        `select id, day, symbol, strike, start_ts::float8 as start_ts, end_ts::float8 as end_ts, top_kind,
                p23_ts::float8 as p23_ts, p23_peak_ts::float8 as p23_peak_ts, peak_top_px, peak_bot_px, skipped,
                exit2_ts::float8 as exit2_ts, sub_peaks_json
           from cycle_log
          where rule_ver = 'v5' and (day = $1 or day >= $2)
          order by day, symbol, strike, start_ts`,
        [day, since],
      );
      cycles = cr.map((r) => ({
        id: r.id, day: r.day, symbol: r.symbol, strike: Number(r.strike), startTs: Number(r.start_ts), endTs: num(r.end_ts),
        topKind: r.top_kind === "PE" ? "PE" : "CE", p23Ts: num(r.p23_ts), p23PeakTs: num(r.p23_peak_ts),
        peakTopPx: num(r.peak_top_px), peakBotPx: num(r.peak_bot_px), skipped: r.skipped, exit2Ts: num(r.exit2_ts), subPeaksJson: r.sub_peaks_json,
      }));
      const tr = await store.historyQuery<TradeRow>(
        `select id, day, symbol, strike, kind, security_id, circle_ts::float8 as circle_ts, entry_ts::float8 as entry_ts, entry,
                exit_ts::float8 as exit_ts, exit, status, exit_point, lots, lot, pnl_real, adds_json
           from nifty_trade
          where strategy = 'cycle-speed' and rule_ver = 'v5' and (day = $1 or day >= $2)
          order by entry_ts`,
        [day, since],
      );
      trades = tr.map((r) => {
        let adds: SignalTrade["adds"] = [];
        if (r.adds_json) { try { const p = JSON.parse(r.adds_json); if (Array.isArray(p)) adds = p; } catch { adds = []; } }
        return {
          id: r.id, day: r.day, symbol: r.symbol, strike: Number(r.strike), kind: r.kind === "PE" ? "PE" : "CE", securityId: String(r.security_id),
          circleTs: num(r.circle_ts), entryTs: Number(r.entry_ts), entry: Number(r.entry), exitTs: num(r.exit_ts), exit: num(r.exit),
          status: r.status, exitPoint: r.exit_point, lots: Math.max(1, Number(r.lots ?? 1)), lot: Number(r.lot ?? 0), pnlReal: num(r.pnl_real), adds,
        };
      });
      days = (await store.historyQuery<{ day: string }>("select distinct day from cycle_log where rule_ver = 'v5' order by day desc limit 60")).map((r) => r.day);
    } catch {
      ready = false;
    }
    if (!days.includes(day)) days = [day, ...days];
    if (!days.includes(today)) days = [today, ...days];

    // Saved prices: the selected day (point prices of no-entry signals, last price) and recent days are not needed for history.
    let idx = new Map<string, MinuteRow[]>();
    try {
      const mr = await store.historyQuery<MinuteRow>(
        "select day, symbol, kind, strike, t::float8 as t, px, close from tick_minute where day = $1 and kind in ('CE', 'PE') order by t",
        [day],
      );
      idx = priceIndex(mr);
    } catch { /* tick history not available */ }
    const priceAt: PriceAt = (d, sym, kind, strike, ts) => lastAt(idx, d, sym, kind, strike, ts)?.px ?? null;

    const all = buildSignals(cycles, trades, priceAt, now);
    const rowsOfDay = all.filter((s) => s.day === day);
    const at = day === today ? now : dayEndTsOf(day);

    let live: Map<string, Map<string, { kind: string; strike: number; ltp: number; t: number }>> | null = null;
    if (day === today) {
      try {
        const bus = await import("./live-bus");
        live = new Map();
        for (const sym of new Set(rowsOfDay.map((s) => s.symbol))) live.set(sym, bus.livePricesOf(sym));
      } catch { live = null; }
    }

    const rows: SignalRow[] = rowsOfDay.map((s) => {
      let ltp: number | null = null, ltpTs: number | null = null, ltpLive = false;
      if (s.status === "active") {
        const m = live?.get(s.symbol);
        if (m) {
          for (const p of m.values()) {
            if (p.kind === s.kind && Number(p.strike) === s.strike && p.ltp > 0) { ltp = p.ltp; ltpTs = p.t; ltpLive = true; break; }
          }
        }
        if (ltp == null) {
          const q = lastAt(idx, s.day, s.symbol, s.kind, s.strike, at);
          if (q) { ltp = q.px; ltpTs = q.t; }
        }
      }
      const livePnl = s.status === "active" && ltp != null && s.avgEntry != null && s.lot > 0 ? Math.round((ltp - s.avgEntry) * s.lot * s.lots * 100) / 100 : null;
      const prob = s.status === "active" ? pointTwoProbability(s, all, data.window, at) : null;
      return { ...s, ltp, ltpTs, ltpLive, livePnl, prob };
    }).sort((a, b) => b.p3Ts - a.p3Ts);

    return {
      day, days, today, windowMin: data.window, rows,
      summary: {
        all: summarizeSignals(rowsOfDay),
        NIFTY: summarizeSignals(rowsOfDay.filter((s) => s.group === "NIFTY")),
        stock: summarizeSignals(rowsOfDay.filter((s) => s.group === "stock")),
      },
      serverNow: now, ready,
    };
  });

function dayEndTsOf(day: string): number {
  return Date.parse(day + "T15:30:00+05:30");
}
