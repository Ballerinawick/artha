/**
 * Signal page (paper only, read only): one signal per point 3 on every monitored strike (NIFTY ATM±4 and each stock's
 * watched pair), whether or not a paper entry was made. DATA ONLY: nothing here trades, places orders or changes a rule.
 *
 *   point 3  = the confirmed first wide gap of a cycle (cycle_log.p23_ts). Timer starts at that confirmation.
 *   point 2  = the exit point of the signal: the next confirmed 2/3, on the same strike, of a cycle whose TOP leg is the
 *              signal's bottom leg (the leg bought at point 3). For a paper entry the trade's own point-2 exit is used.
 *   timer    stops at point 2, or at a stop / end-of-day square-off of the paper trade, or at the end of the day.
 *   hit      = point 2 exit price above the entry (average entry after 3.1/3.2 adds), before charges.
 *              No paper entry: bottom leg LTP at the point 2 confirmation vs its LTP at the point 3 confirmation.
 *              Stop, end-of-day square-off, or no point 2 by the end of the day = Miss.
 *   probability = chance that point 2 comes within W minutes of the point 3 confirmation (W = 5, 10 or 20).
 */

export type SignalGroup = "NIFTY" | "stock";
export const SIGNAL_WINDOWS = [5, 10, 20] as const;
export type SignalWindow = (typeof SIGNAL_WINDOWS)[number];
export const DEFAULT_WINDOW: SignalWindow = 10;
export const MIN_COMPARABLE = 10;
const IST_MS = 330 * 60_000;
/** Day end used for "no point 2 by day end" (session end 15:30 IST). */
export const DAY_END_MIN = 15 * 60 + 30;

export type SignalCycle = {
  id: string;
  day: string;
  symbol: string;
  strike: number;
  startTs: number;
  endTs: number | null;
  topKind: "CE" | "PE";
  p23Ts: number | null;
  p23PeakTs: number | null;
  peakTopPx: number | null;
  peakBotPx: number | null;
  skipped: string | null;
  exit2Ts: number | null;
  subPeaksJson: string | null;
};

export type SignalTrade = {
  id: string;
  day: string;
  symbol: string;
  strike: number;
  kind: "CE" | "PE";
  securityId: string;
  circleTs: number | null;
  entryTs: number;
  entry: number;
  exitTs: number | null;
  exit: number | null;
  status: string;
  exitPoint: string | null;
  lots: number;
  lot: number;
  pnlReal: number | null;
  adds: { label?: string; ts: number; ltp: number; peakTs?: number | null }[];
};

export type SignalSub = { index: number; label3: string; peakTs: number | null; confTs: number | null; botPx: number | null; added: boolean; addPx: number | null };

export type SignalEnd = "2" | "stop" | "flat" | "eod";

export type Signal = {
  id: string;
  day: string;
  symbol: string;
  group: SignalGroup;
  strike: number;
  /** Bottom leg at point 3: the leg bought (or that would be bought). */
  kind: "CE" | "PE";
  p3Ts: number;
  p3PeakTs: number | null;
  /** Bottom leg LTP at the point 3 confirmation (trade entry LTP when entered). */
  p3Px: number | null;
  /** Where p3Px / p2Px came from when there is no paper trade. */
  pxSource: "trade" | "tick" | "peak" | null;
  entered: boolean;
  tradeId: string | null;
  lots: number;
  lot: number;
  /** Average entry LTP after adds (entry LTP when no adds). */
  avgEntry: number | null;
  entryTs: number | null;
  adds: { label: string; ts: number; ltp: number }[];
  subs: SignalSub[];
  p2Ts: number | null;
  p2PeakTs: number | null;
  p2Px: number | null;
  /** When the timer stopped (point 2, stop, flat, day end); null while running. */
  endTs: number | null;
  endKind: SignalEnd | null;
  status: "active" | "finished";
  hit: boolean | null;
  pnlReal: number | null;
  skipped: string | null;
};

export const r2 = (x: number) => Math.round(x * 100) / 100;
export const groupOf = (symbol: string): SignalGroup => (symbol === "NIFTY" ? "NIFTY" : "stock");
export const dayEndTs = (day: string) => Date.parse(day + "T00:00:00Z") - IST_MS + DAY_END_MIN * 60_000;
export const istDayOf = (ts: number) => new Date(ts + IST_MS).toISOString().slice(0, 10);

/** Price lookup of one option leg at or before time ts (saved ticks). Null when unknown. */
export type PriceAt = (day: string, symbol: string, kind: "CE" | "PE", strike: number, ts: number) => number | null;

function parseSubs(json: string | null): SignalSub[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr)) return [];
    return arr.map((s: Record<string, unknown>, i: number) => ({
      index: Number(s.index ?? i + 1),
      label3: String(s.label3 ?? "3." + (i + 1)),
      peakTs: s.peakTs == null ? null : Number(s.peakTs),
      confTs: s.confTs == null ? null : Number(s.confTs),
      botPx: s.botPx == null ? null : r2(Number(s.botPx)),
      added: s.addDone === true,
      addPx: s.fillPx == null ? null : r2(Number(s.fillPx)),
    }));
  } catch {
    return [];
  }
}

/**
 * Build the signals known at time `now` (only point 3 confirmations at or before now; exits after now are not used).
 * `cycles` and `trades` may span several days (history for the probability).
 */
export function buildSignals(cycles: readonly SignalCycle[], trades: readonly SignalTrade[], priceAt: PriceAt, now: number): Signal[] {
  const today = istDayOf(now);
  const byCycle = new Map<string, SignalTrade>();
  for (const t of trades) {
    if (t.circleTs == null) continue;
    const k = t.symbol + "|" + t.strike + "|" + t.circleTs;
    const prev = byCycle.get(k);
    if (!prev || t.entryTs < prev.entryTs) byCycle.set(k, t);
  }
  // Confirmed 2/3 per day + symbol + strike, in time order.
  const peaks = new Map<string, SignalCycle[]>();
  for (const c of cycles) {
    if (c.p23Ts == null) continue;
    const k = c.day + "|" + c.symbol + "|" + c.strike;
    (peaks.get(k) ?? peaks.set(k, []).get(k)!).push(c);
  }
  for (const list of peaks.values()) list.sort((a, b) => a.p23Ts! - b.p23Ts!);
  const exitCycleOf = (ts: number, symbol: string) => cycles.find((c) => c.symbol === symbol && c.exit2Ts != null && Math.abs(c.exit2Ts - ts) < 1500) ?? null;

  const out: Signal[] = [];
  for (const c of cycles) {
    if (c.p23Ts == null || c.p23Ts > now) continue;
    const kind: "CE" | "PE" = c.topKind === "CE" ? "PE" : "CE";
    const tr = byCycle.get(c.symbol + "|" + c.strike + "|" + c.startTs) ?? null;
    const s: Signal = {
      id: c.id, day: c.day, symbol: c.symbol, group: groupOf(c.symbol), strike: c.strike, kind,
      p3Ts: c.p23Ts, p3PeakTs: c.p23PeakTs, p3Px: null, pxSource: null,
      entered: !!tr, tradeId: tr?.id ?? null, lots: tr?.lots ?? 1, lot: tr?.lot ?? 0,
      avgEntry: null, entryTs: tr?.entryTs ?? null, adds: [], subs: parseSubs(c.subPeaksJson),
      p2Ts: null, p2PeakTs: null, p2Px: null, endTs: null, endKind: null, status: "active", hit: null,
      pnlReal: tr?.pnlReal ?? null, skipped: c.skipped,
    };
    if (tr) {
      s.p3Px = r2(tr.entry);
      s.pxSource = "trade";
      s.adds = tr.adds.filter((a) => a.ts <= now).map((a, i) => ({ label: a.label ?? "3." + (i + 1), ts: a.ts, ltp: r2(a.ltp) }));
      const xs = [r2(tr.entry), ...s.adds.map((a) => a.ltp)];
      s.avgEntry = r2(xs.reduce((a, b) => a + b, 0) / xs.length);
      if (tr.status === "closed" && tr.exitTs != null && tr.exitTs <= now) {
        s.endTs = tr.exitTs;
        if (tr.exitPoint === "2") {
          s.endKind = "2";
          s.p2Ts = tr.exitTs;
          s.p2Px = tr.exit == null ? null : r2(tr.exit);
          s.p2PeakTs = exitCycleOf(tr.exitTs, tr.symbol)?.p23PeakTs ?? null;
        } else {
          s.endKind = tr.exitPoint === "stop" ? "stop" : "flat";
        }
      }
    } else {
      const p = priceAt(c.day, c.symbol, kind, c.strike, c.p23Ts);
      s.p3Px = p != null ? r2(p) : c.peakBotPx == null ? null : r2(c.peakBotPx);
      s.pxSource = p != null ? "tick" : c.peakBotPx == null ? null : "peak";
      s.avgEntry = s.p3Px;
      const next = (peaks.get(c.day + "|" + c.symbol + "|" + c.strike) ?? []).find((x) => x.p23Ts! > c.p23Ts! && x.p23Ts! <= now && x.topKind === kind);
      if (next) {
        s.p2Ts = next.p23Ts;
        s.p2PeakTs = next.p23PeakTs;
        s.endTs = next.p23Ts;
        s.endKind = "2";
        const q = priceAt(c.day, c.symbol, kind, c.strike, next.p23Ts!);
        s.p2Px = q != null ? r2(q) : next.peakTopPx == null ? null : r2(next.peakTopPx);
      }
    }
    if (s.endTs == null && (c.day < today || now >= dayEndTs(c.day))) {
      s.endTs = dayEndTs(c.day);
      s.endKind = "eod";
    }
    s.status = s.endTs == null ? "active" : "finished";
    if (s.status === "finished") s.hit = isHit(s);
    out.push(s);
  }
  return out.sort((a, b) => a.p3Ts - b.p3Ts);
}

/** Hit rule: ended at point 2 and the exit price is above the (average) entry, before charges. */
export function isHit(s: Pick<Signal, "endKind" | "p2Px" | "avgEntry">): boolean {
  return s.endKind === "2" && s.p2Px != null && s.avgEntry != null && s.p2Px > s.avgEntry + 1e-9;
}

/** When the "point 2 within W minutes" outcome of a past signal became known (null: not yet known). */
export function resolvedAt(s: Signal, windowMin: number): number | null {
  const deadline = s.p3Ts + windowMin * 60_000;
  if (s.p2Ts != null && s.p2Ts <= deadline) return s.p2Ts;
  if (s.endTs != null && s.endTs < deadline) return s.endTs; // stop / square-off / day end before the deadline: no point 2 in the window
  return deadline;
}

export function withinWindow(s: Signal, windowMin: number): boolean {
  return s.p2Ts != null && s.p2Ts <= s.p3Ts + windowMin * 60_000;
}

export type Probability = { pct: number | null; hits: number; n: number; windowMin: number; passed: boolean; enough: boolean };

/**
 * Live probability for one signal at time `at`: among past point 3 signals of the same group (NIFTY or stocks)
 * whose "within W" outcome was known before `at`, and that were still running without point 2 after the same
 * elapsed time, the share whose point 2 came within W minutes of their point 3.
 */
export function pointTwoProbability(sig: Signal, history: readonly Signal[], windowMin: number, at: number): Probability {
  const elapsed = at - sig.p3Ts;
  if (elapsed >= windowMin * 60_000) return { pct: 0, hits: 0, n: 0, windowMin, passed: true, enough: true };
  let n = 0, hits = 0;
  for (const s of history) {
    if (s.id === sig.id || s.group !== sig.group) continue;
    if (s.p3Ts >= at) continue;
    const r = resolvedAt(s, windowMin);
    if (r == null || r >= at) continue;
    const t2 = s.p2Ts != null ? s.p2Ts - s.p3Ts : Infinity;
    const tEnd = s.endTs != null ? s.endTs - s.p3Ts : Infinity;
    if (!(t2 > elapsed) || !(tEnd > elapsed)) continue;
    n++;
    if (withinWindow(s, windowMin)) hits++;
  }
  const enough = n >= MIN_COMPARABLE;
  return { pct: enough ? Math.round((100 * hits) / n) : null, hits, n, windowMin, passed: false, enough };
}

export type SignalSummary = { signals: number; finished: number; active: number; hits: number; hitPct: number | null; avgP2Sec: number | null; entered: number };

export function summarizeSignals(list: readonly Signal[]): SignalSummary {
  const fin = list.filter((s) => s.status === "finished");
  const hits = fin.filter((s) => s.hit).length;
  const d = fin.filter((s) => s.endKind === "2" && s.p2Ts != null).map((s) => Math.floor(s.p2Ts! / 1000) - Math.floor(s.p3Ts / 1000));
  return {
    signals: list.length, finished: fin.length, active: list.length - fin.length, hits,
    hitPct: fin.length ? Math.round((100 * hits) / fin.length) : null,
    avgP2Sec: d.length ? Math.round(d.reduce((a, b) => a + b, 0) / d.length) : null,
    entered: list.filter((s) => s.entered).length,
  };
}
