/**
 * Writes the cycle log (cycle-log.ts) to the cycle_log table. DATA ONLY and PAPER ONLY: it reads what the
 * cycle-speed engine already did, never changes a trading rule, and imports nothing that can place an order.
 * Every call from cycle-speed.server.ts is wrapped in try/catch there; a failed save never stops trading logic.
 */
import { niftyQuery } from "@/lib/nifty-db.server";
import { CycleTracker, V5_COLS, cycleRowOf, type CycleRec, type EngineLike } from "./cycle-log.ts";
import type { LegQuote, Obs } from "./cycle-speed.ts";

const V5_NAMES = V5_COLS.map(([c]) => c);
const V5_LIST = V5_NAMES.join(", ");
const V5_PH = V5_NAMES.map((_, i) => `$${36 + i}`).join(",");
const V5_SET = V5_NAMES.map((c) => `${c} = excluded.${c}`).join(", ");

const trackers = new Map<string, CycleTracker>();
const dirty = new Map<string, CycleRec>();
let flushing = false;
let lastFlush = 0;
let warned = 0;

/** Call once per instrument step, right after engine.step(). */
export function cycleLogObserve(eng: EngineLike, o: Obs, priceOf: (id: string) => LegQuote | undefined, ctx: { day: string; expiry: string }): boolean {
  let tr = trackers.get(eng.symbol);
  if (!tr || tr.lot !== eng.lot) { tr = new CycleTracker(eng.symbol, eng.lot); trackers.set(eng.symbol, tr); }
  const recs = tr.observe(eng, o, priceOf, ctx);
  for (const rec of recs) dirty.set(rec.id, rec);
  if (dirty.size && !flushing && o.t - lastFlush >= 5000) {
    flushing = true;
    lastFlush = o.t;
    void flush().finally(() => { flushing = false; });
  }
  return recs.length > 0;
}

async function flush(): Promise<void> {
  const items = [...dirty.values()].sort((a, b) => a.startTs - b.startTs);
  dirty.clear();
  try {
    for (const r of items) {
      await niftyQuery(
        `insert into cycle_log (id, day, symbol, expiry, start_ts, end_ts, status, end_reason, duration_sec, strike, top_kind,
            gap0, max_gap, max_gap_pct, t_max_sec, gap_speed, max_gap_cost, small, skipped, skipped_small, decided,
            dte, day_type, events, n_entries, n_exits, hold_sec,
            p23_ts, p23_peak_ts, p23_gap, p4_ts, prev_gap_pct, prev_dur_sec, gap_pctile, rule_ver, ${V5_LIST}, cycle_no)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,${V5_PH},
            (select count(*) + 1 from cycle_log c where c.day = $2 and c.symbol = $3 and c.start_ts < $5))
         on conflict (id) do update set
            end_ts = excluded.end_ts, status = excluded.status, end_reason = excluded.end_reason, duration_sec = excluded.duration_sec,
            gap0 = excluded.gap0, max_gap = excluded.max_gap, max_gap_pct = excluded.max_gap_pct, t_max_sec = excluded.t_max_sec,
            gap_speed = excluded.gap_speed, max_gap_cost = excluded.max_gap_cost, small = excluded.small, skipped = excluded.skipped,
            skipped_small = excluded.skipped_small, decided = excluded.decided, dte = excluded.dte, day_type = excluded.day_type,
            events = excluded.events, n_entries = excluded.n_entries, n_exits = excluded.n_exits, hold_sec = excluded.hold_sec,
            p23_ts = excluded.p23_ts, p23_peak_ts = excluded.p23_peak_ts, p23_gap = excluded.p23_gap, p4_ts = excluded.p4_ts,
            prev_gap_pct = excluded.prev_gap_pct, prev_dur_sec = excluded.prev_dur_sec, gap_pctile = excluded.gap_pctile, rule_ver = excluded.rule_ver,
            ${V5_SET},
            updated_at = now()`,
        cycleRowOf(r),
      );
    }
  } catch (err) {
    // Keep the newest state for the next try (a newer record for the same id wins).
    for (const r of items) if (!dirty.has(r.id)) dirty.set(r.id, r);
    if (Date.now() - warned > 60_000) {
      warned = Date.now();
      console.warn(`[cycle-log] save failed (retrying): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
