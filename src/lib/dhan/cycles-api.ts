import { createServerFn } from "@tanstack/react-start";
import { summarizeDays, type CycleEvent, type CycleRec, type DaySummary } from "./cycle-log";

export type CyclesDay = {
  day: string;
  days: string[];
  cycles: CycleRec[];
  summary: DaySummary[];
  /** False until the first cycle is written (the table exists from the first deploy of this feature). */
  ready: boolean;
  serverNow: number;
};

/** What the chart draws for one instrument and day: circle points and the cycle-speed trades. Read only. */
export type CycleMarks = {
  cycles: { id: string; startTs: number; endTs: number | null; no: number | null; small: boolean; skipped: string | null; maxGap: number; maxGapPct: number }[];
  trades: { id: string; leg: "A" | "B"; kind: "CE" | "PE"; strike: number; entryTs: number; entryFill: number | null; exitTs: number | null; exitFill: number | null; status: string; exitWhy: string | null; circleTs: number | null }[];
};

type Row = {
  id: string; day: string; symbol: string; expiry: string; cycle_no: number | null; start_ts: number; end_ts: number | null; status: string; end_reason: string | null;
  duration_sec: number; strike: number | null; top_kind: string | null; gap0: number | null; max_gap: number | null; max_gap_pct: number | null; t_max_sec: number | null;
  gap_speed: number | null; max_gap_cost: number | null; small: boolean; skipped: string | null; skipped_small: boolean; decided: boolean; dte: number | null;
  day_type: string | null; events: CycleEvent[] | string | null; n_entries: number; n_exits: number; hold_sec: number;
};

const COLS = `id, day, symbol, expiry, cycle_no, start_ts::float8 as start_ts, end_ts::float8 as end_ts, status, end_reason, duration_sec, strike, top_kind, gap0,
  max_gap, max_gap_pct, t_max_sec, gap_speed, max_gap_cost, small, skipped, skipped_small, decided, dte, day_type, events, n_entries, n_exits, hold_sec`;

export function recOf(r: Row): CycleRec & { no: number | null } {
  const events = typeof r.events === "string" ? (JSON.parse(r.events) as CycleEvent[]) : (r.events ?? []);
  const n = (v: number | null) => (v == null ? 0 : Number(v));
  return {
    id: r.id, day: r.day, symbol: r.symbol, expiry: r.expiry, no: r.cycle_no == null ? null : Number(r.cycle_no),
    startTs: Number(r.start_ts), endTs: r.end_ts == null ? null : Number(r.end_ts), status: r.status === "closed" ? "closed" : "open", endReason: r.end_reason,
    durationSec: n(r.duration_sec), strike: n(r.strike), topKind: r.top_kind === "PE" ? "PE" : "CE", gap0: n(r.gap0), maxGap: n(r.max_gap), maxGapPct: n(r.max_gap_pct),
    tMaxSec: n(r.t_max_sec), gapSpeed: n(r.gap_speed), maxGapCost: n(r.max_gap_cost), small: !!r.small, skipped: r.skipped, skippedSmall: !!r.skipped_small, decided: !!r.decided,
    dte: r.dte == null ? null : Number(r.dte), dayType: r.day_type, events, nEntries: Number(r.n_entries) || 0, nExits: Number(r.n_exits) || 0, holdSec: n(r.hold_sec),
  };
}

function clean(input: { day?: string } | undefined): { day: string } {
  const day = String(input?.day ?? "");
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Bad day.");
  return { day };
}

/** The cycle log of one day (all instruments) with the per instrument summary. SELECT only. */
export const loadCycles = createServerFn({ method: "POST" })
  .validator((input: { day?: string } | undefined) => clean(input))
  .handler(async ({ data }): Promise<CyclesDay> => {
    const store = await import("./tick-history.server");
    const { istDateKey } = await import("../market/hours");
    const day = data.day || istDateKey();
    let cycles: (CycleRec & { no: number | null })[] = [];
    let days: string[] = [];
    let ready = true;
    try {
      cycles = (await store.historyQuery<Row>(`select ${COLS} from cycle_log where day = $1 order by symbol, start_ts`, [day])).map(recOf);
      days = (await store.historyQuery<{ day: string }>("select distinct day from cycle_log order by day desc limit 90")).map((r) => r.day);
    } catch {
      ready = false; // table not created yet (the desk creates it on start)
    }
    if (!days.includes(day)) days = [day, ...days];
    days.sort().reverse();
    return { day, days, cycles, summary: summarizeDays(cycles), ready, serverNow: Date.now() };
  });

/** Circle points and cycle-speed trades for the chart (one instrument, one day). SELECT only; empty when nothing is stored. */
export async function readCycleMarks(store: typeof import("./tick-history.server"), day: string, symbol: string): Promise<CycleMarks> {
  const out: CycleMarks = { cycles: [], trades: [] };
  try {
    out.cycles = (await store.historyQuery<Row>(`select ${COLS} from cycle_log where day = $1 and symbol = $2 order by start_ts`, [day, symbol])).map((r) => {
      const c = recOf(r);
      return { id: c.id, startTs: c.startTs, endTs: c.endTs, no: c.no, small: c.small, skipped: c.skipped, maxGap: c.maxGap, maxGapPct: c.maxGapPct };
    });
  } catch { /* cycle_log appears with the first cycle */ }
  try {
    const rows = await store.historyQuery<{
      id: string; leg: string | null; kind: string; strike: number; entry_ts: number; entry: number; entry_fill: number | null; exit_ts: number | null; exit: number | null;
      exit_fill: number | null; status: string; exit_why: string | null; circle_ts: number | null;
    }>(
      `select id, leg, kind, strike, entry_ts::float8 as entry_ts, entry, entry_fill, exit_ts::float8 as exit_ts, exit, exit_fill, status, exit_why, circle_ts::float8 as circle_ts
         from nifty_trade where day = $1 and symbol = $2 and strategy = 'cycle-speed' and kind in ('CE', 'PE') order by entry_ts`,
      [day, symbol],
    );
    out.trades = rows.map((r) => ({
      id: String(r.id), leg: r.leg === "B" ? "B" : "A", kind: r.kind === "PE" ? "PE" : "CE", strike: Number(r.strike), entryTs: Number(r.entry_ts),
      entryFill: r.entry_fill ?? r.entry, exitTs: r.exit_ts == null ? null : Number(r.exit_ts), exitFill: r.exit_fill ?? r.exit,
      status: r.status, exitWhy: r.exit_why, circleTs: r.circle_ts == null ? null : Number(r.circle_ts),
    }));
  } catch { /* strategy column appears with the cycle-speed deploy */ }
  return out;
}
