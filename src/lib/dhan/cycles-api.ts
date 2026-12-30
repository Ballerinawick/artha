import { createServerFn } from "@tanstack/react-start";
import { V5_COLS, summarizeDays, type CycleEvent, type CycleRec, type CycleV5, type DaySummary } from "./cycle-log";

export type CyclesDay = {
  day: string;
  days: string[];
  cycles: CycleRec[];
  summary: DaySummary[];
  /** False until the first cycle is written (the table exists from the first deploy of this feature). */
  ready: boolean;
  /** One row per day (last 30 days with cycles, all instruments): cycles, average rise angle and gap, v5 actions and P&L. */
  perDay: PerDay[];
  serverNow: number;
};

/** What the chart draws for one instrument and day: circle points and the cycle-speed trades. Read only. */
export type CycleMarks = {
  cycles: {
    id: string; startTs: number; endTs: number | null; no: number | null; small: boolean; skipped: string | null; maxGap: number; maxGapPct: number;
    /** v2 points: the strike the cycle runs on, its 2/3 peak and confirmation, and point 4 (null on v1 rows). */
    strike: number; topKind: "CE" | "PE"; p23PeakTs: number | null; p23Ts: number | null; p23Gap: number | null; p4Ts: number | null; endReason: string | null;
    /** v5: cross price, peak prices, angle of expansion and the point 3 / point 2 actions (null on older rows). */
    v5?: CycleV5 | null; tMaxSec?: number; durationSec?: number;
  }[];
  trades: { id: string; leg: "A" | "B"; kind: "CE" | "PE"; strike: number; entryTs: number; entryFill: number | null; exitTs: number | null; exitFill: number | null; status: string; exitWhy: string | null; circleTs: number | null; entryPoint: string | null; exitPoint: string | null;
    /** LTP at the entry / exit tick (the marker sits on the line there); rule version; real and app P&L. */
    entryLtp: number; exitLtp: number | null; ruleVer: string | null; pnlReal: number | null; pnlApp: number | null; lots?: number; adds?: { index: number; label: string; ts: number; ltp: number; fill: number; peakTs?: number | null; peakPx?: number | null; gap?: number | null }[] }[];
};

export type PerDay = { day: string; cycles: number; peaks: number; avgAngle: number | null; avgGap: number | null; avgGapPct: number | null; entries3: number; exits2: number; pnl2Real: number };

type Row = {
  id: string; day: string; symbol: string; expiry: string; cycle_no: number | null; start_ts: number; end_ts: number | null; status: string; end_reason: string | null;
  duration_sec: number; strike: number | null; top_kind: string | null; gap0: number | null; max_gap: number | null; max_gap_pct: number | null; t_max_sec: number | null;
  gap_speed: number | null; max_gap_cost: number | null; small: boolean; skipped: string | null; skipped_small: boolean; decided: boolean; dte: number | null;
  day_type: string | null; events: CycleEvent[] | string | null; n_entries: number; n_exits: number; hold_sec: number;
  p23_ts?: number | null; p23_peak_ts?: number | null; p23_gap?: number | null; p4_ts?: number | null; prev_gap_pct?: number | null; prev_dur_sec?: number | null;
  gap_pctile?: number | null; rule_ver?: string | null;
} & Partial<Record<string, unknown>>;

const COLS = `id, day, symbol, expiry, cycle_no, start_ts::float8 as start_ts, end_ts::float8 as end_ts, status, end_reason, duration_sec, strike, top_kind, gap0,
  max_gap, max_gap_pct, t_max_sec, gap_speed, max_gap_cost, small, skipped, skipped_small, decided, dte, day_type, events, n_entries, n_exits, hold_sec,
  p23_ts::float8 as p23_ts, p23_peak_ts::float8 as p23_peak_ts, p23_gap, p4_ts::float8 as p4_ts, prev_gap_pct, prev_dur_sec, gap_pctile, rule_ver,
  ${V5_COLS.map(([c]) => (c.endsWith("_ts") ? `${c}::float8 as ${c}` : c)).join(", ")}`;

export function recOf(r: Row): CycleRec & { no: number | null } {
  const events = typeof r.events === "string" ? (JSON.parse(r.events) as CycleEvent[]) : (r.events ?? []);
  const n = (v: number | null) => (v == null ? 0 : Number(v));
  const o = (v: number | null | undefined) => (v == null ? null : Number(v));
  return {
    id: r.id, day: r.day, symbol: r.symbol, expiry: r.expiry, no: r.cycle_no == null ? null : Number(r.cycle_no),
    startTs: Number(r.start_ts), endTs: r.end_ts == null ? null : Number(r.end_ts), status: r.status === "closed" ? "closed" : "open", endReason: r.end_reason,
    durationSec: n(r.duration_sec), strike: n(r.strike), topKind: r.top_kind === "PE" ? "PE" : "CE", gap0: n(r.gap0), maxGap: n(r.max_gap), maxGapPct: n(r.max_gap_pct),
    tMaxSec: n(r.t_max_sec), gapSpeed: n(r.gap_speed), maxGapCost: n(r.max_gap_cost), small: !!r.small, skipped: r.skipped, skippedSmall: !!r.skipped_small, decided: !!r.decided,
    dte: r.dte == null ? null : Number(r.dte), dayType: r.day_type, events, nEntries: Number(r.n_entries) || 0, nExits: Number(r.n_exits) || 0, holdSec: n(r.hold_sec),
    p23Ts: o(r.p23_ts), p23PeakTs: o(r.p23_peak_ts), p23Gap: o(r.p23_gap), p4Ts: o(r.p4_ts), prevGapPct: o(r.prev_gap_pct), prevDurSec: o(r.prev_dur_sec),
    gapPctile: o(r.gap_pctile), ruleVer: r.rule_ver ?? null,
    v5: v5FromRow(r),
  };
}

/** The v5 columns of a row (null when the row has none: an older rule). */
export function v5FromRow(r: Record<string, unknown>): CycleV5 | null {
  if (r.cross_px == null && r.rise_angle_deg == null && r.entry3_ts == null && r.exit2_ts == null) return null;
  const out: Record<string, number | string | null> = {};
  for (const [c, k] of V5_COLS) {
    const v = r[c];
    out[k] = v == null ? null : c.endsWith("_kind") || c.endsWith("_label") ? String(v) : Number(v);
  }
  return out as unknown as CycleV5;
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
    let perDay: PerDay[] = [];
    try {
      cycles = (await store.historyQuery<Row>(`select ${COLS} from cycle_log where day = $1 order by symbol, start_ts`, [day])).map(recOf);
      days = (await store.historyQuery<{ day: string }>("select distinct day from cycle_log order by day desc limit 90")).map((r) => r.day);
      try {
        perDay = (await store.historyQuery<{ day: string; cycles: number; peaks: number; avg_angle: number | null; avg_gap: number | null; avg_gap_pct: number | null; entries3: number; exits2: number; pnl2: number | null }>(
          `select day, count(*)::int as cycles, count(p23_ts)::int as peaks, avg(rise_angle_deg)::float8 as avg_angle, avg(max_gap)::float8 as avg_gap,
                  avg(max_gap_pct)::float8 as avg_gap_pct, count(entry3_ts)::int as entries3, count(exit2_ts)::int as exits2, coalesce(sum(exit2_pnl_real), 0)::float8 as pnl2
             from cycle_log where day >= to_char((now() at time zone 'Asia/Kolkata') - interval '45 days', 'YYYY-MM-DD')
            group by day order by day desc limit 30`,
        )).map((r) => ({ day: r.day, cycles: Number(r.cycles), peaks: Number(r.peaks), avgAngle: r.avg_angle == null ? null : Number(r.avg_angle), avgGap: r.avg_gap == null ? null : Number(r.avg_gap),
          avgGapPct: r.avg_gap_pct == null ? null : Number(r.avg_gap_pct), entries3: Number(r.entries3), exits2: Number(r.exits2), pnl2Real: Number(r.pnl2 ?? 0) }));
      } catch { /* v5 columns appear with this deploy */ }
    } catch {
      ready = false; // table not created yet (the desk creates it on start)
    }
    if (!days.includes(day)) days = [day, ...days];
    days.sort().reverse();
    return { day, days, cycles, summary: summarizeDays(cycles), ready, perDay, serverNow: Date.now() };
  });

/** Circle points and cycle-speed trades for the chart (one instrument, one day). SELECT only; empty when nothing is stored. */
export async function readCycleMarks(store: typeof import("./tick-history.server"), day: string, symbol: string): Promise<CycleMarks> {
  const out: CycleMarks = { cycles: [], trades: [] };
  try {
    out.cycles = (await store.historyQuery<Row>(`select ${COLS} from cycle_log where day = $1 and symbol = $2 order by start_ts`, [day, symbol])).map((r) => {
      const c = recOf(r);
      return {
        id: c.id, startTs: c.startTs, endTs: c.endTs, no: c.no, small: c.small, skipped: c.skipped, maxGap: c.maxGap, maxGapPct: c.maxGapPct,
        strike: c.strike, topKind: c.topKind, p23PeakTs: c.p23PeakTs ?? null, p23Ts: c.p23Ts ?? null, p23Gap: c.p23Gap ?? null, p4Ts: c.p4Ts ?? null, endReason: c.endReason,
        v5: c.v5 ?? null, tMaxSec: c.tMaxSec, durationSec: c.durationSec,
      };
    });
  } catch { /* cycle_log appears with the first cycle */ }
  try {
    const rows = await store.historyQuery<{
      id: string; leg: string | null; kind: string; strike: number; entry_ts: number; entry: number; entry_fill: number | null; exit_ts: number | null; exit: number | null;
      exit_fill: number | null; status: string; exit_why: string | null; circle_ts: number | null; entry_point?: string | null; exit_point?: string | null;
      rule_ver?: string | null; pnl_real?: number | null; pnl?: number | null; lots?: number | null; adds_json?: string | null;
    }>(
      `select id, leg, kind, strike, entry_ts::float8 as entry_ts, entry, entry_fill, exit_ts::float8 as exit_ts, exit, exit_fill, status, exit_why, circle_ts::float8 as circle_ts, entry_point, exit_point, rule_ver, pnl_real, pnl, lots, adds_json
         from nifty_trade where day = $1 and symbol = $2 and strategy = 'cycle-speed' and kind in ('CE', 'PE') order by entry_ts`,
      [day, symbol],
    );
    out.trades = rows.map((r) => ({
      id: String(r.id), leg: r.leg === "B" ? "B" : "A", kind: r.kind === "PE" ? "PE" : "CE", strike: Number(r.strike), entryTs: Number(r.entry_ts),
      entryFill: r.entry_fill ?? r.entry, exitTs: r.exit_ts == null ? null : Number(r.exit_ts), exitFill: r.exit_fill ?? r.exit,
      status: r.status, exitWhy: r.exit_why, circleTs: r.circle_ts == null ? null : Number(r.circle_ts),
      entryPoint: r.entry_point ?? null, exitPoint: r.exit_point ?? null,
      entryLtp: Number(r.entry), exitLtp: r.exit == null ? null : Number(r.exit), ruleVer: r.rule_ver ?? null,
      pnlReal: r.pnl_real == null ? null : Number(r.pnl_real), pnlApp: r.pnl == null ? null : Number(r.pnl),
      lots: r.lots == null ? 1 : Math.max(1, Number(r.lots)),
      adds: r.adds_json ? (() => { try { return JSON.parse(r.adds_json); } catch { return []; } })() : [],
    }));
  } catch { /* strategy column appears with the cycle-speed deploy */ }
  return out;
}
