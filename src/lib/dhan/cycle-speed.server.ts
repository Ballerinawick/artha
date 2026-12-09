/**
 * cycle-speed v2 "diamond" (PAPER ONLY, rules in cycle-speed.ts) beside the circle desk. Reads the desk's live LTP/quote stream, keeps its own
 * engines and writes its own rows to nifty_trade (id "cycle-speed|…", strategy = 'cycle-speed').
 *
 * HARD PAPER: this file imports nothing that can place, modify or cancel an order (no dhan order client,
 * no order-gate, no live_order). ARTHA_LIVE and the /settings switches are never read. It cannot touch
 * the desk's books: it only reads leg prices. Every call into it from the watcher is wrapped in try/catch.
 */
import { niftyQuery } from "@/lib/nifty-db.server";
import { istDateKey } from "@/lib/market/hours";
import { cycleLogObserve } from "./cycle-log.server";
import { readScripWhere } from "./nifty";
import { CycleEngine, CYCLE_TUNE, median, RULE_VER, dayProfile, holidaysFrom, niftyChainFromRows, parityStrike, tradingDaysLeft, STRATEGY_ID, type ChainRow, type CycleTrade, type LegQuote, type Quote } from "./cycle-speed";

export type CycleLeg = { kind: string; strike: number; ltp: number };
export type CycleRun = {
  kind: "index" | "stock";
  symbol: string;
  lot: number;
  expiry: string;
  futureId: string;
  legs: Map<string, CycleLeg>;
  follow: { strike: number | null };
};

const quotes = new Map<string, Quote>();
const engines = new Map<string, CycleEngine>();
const parity = new Map<string, number | null>();
const stepAt = new Map<string, number>();
const profileDay = new Map<string, string>();
const dirty = new Map<string, { trade: CycleTrade; expiry: string; day: string }>();
let announced = false;
let flushing = false;
let lastFlush = 0;
let cleaned = false;
let warned = 0;

export function cycleSpeedEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.ARTHA_CYCLE_SPEED ?? "on").trim().toLowerCase() !== "off";
}

/** Called for every feed tick (cheap: one map write). The quote is stamped with the time it ARRIVED: a full
 *  packet's own time is the last TRADE time, which on a thin stock option is often minutes old, so the 30 s
 *  freshness check failed and stock fills fell back to LTP ± 0.5 %. */
export function cycleSpeedQuote(securityId: string, bid: number, ask: number, _tradeTs: number, now = Date.now()): void {
  if (bid > 0 && ask > 0 && ask >= bid) quotes.set(securityId, { bid, ask, t: now });
}

/** Recent finished cycles' max gap % per instrument from cycle_log (the engine's history, "extra sense"). SELECT only. */
const seeded = new Set<string>();
function seedHistory(eng: CycleEngine): void {
  if (seeded.has(eng.symbol)) return;
  seeded.add(eng.symbol);
  void niftyQuery<{ p: number }>(
    "select max_gap_pct::float8 as p from cycle_log where symbol = $1 and status = 'closed' and max_gap_pct > 0 order by start_ts desc limit $2",
    [eng.symbol, CYCLE_TUNE.histMax],
  )
    .then((rows) => {
      const old = rows.map((r) => Number(r.p)).reverse();
      eng.seedHistory([...old, ...eng.hist]);
      console.log(`[cycle-speed] ${eng.symbol} gap history: ${eng.hist.length} cycles (cycle_log + today), median ${median(eng.hist).toFixed(2)}%`);
    })
    .catch(() => { seeded.delete(eng.symbol); });
}

function istMinute(now: number): number {
  return Math.floor(now / 60_000 + 330) % 1440;
}

/** The pair the strategy watches: parity ATM for the index (its weekly options do not follow the monthly
 *  future), the desk's own ATM (pickAtm on the future) for stocks, parity when the desk has none yet. */
function pairOf(run: CycleRun): { strike: number; ce: string; pe: string } | null {
  const byStrike = new Map<number, { ce?: string; pe?: string; cl?: number; pl?: number }>();
  for (const [id, leg] of run.legs) {
    if (leg.kind !== "CE" && leg.kind !== "PE") continue;
    const row = byStrike.get(leg.strike) ?? {};
    if (leg.kind === "CE") { row.ce = id; row.cl = leg.ltp; } else { row.pe = id; row.pl = leg.ltp; }
    byStrike.set(leg.strike, row);
  }
  let strike: number | null = run.kind === "stock" ? run.follow.strike : null;
  if (strike == null || !byStrike.get(strike)?.ce || !byStrike.get(strike)?.pe) {
    const pairs = [...byStrike].filter(([, r]) => r.ce && r.pe).map(([s, r]) => ({ strike: s, ce: r.cl ?? 0, pe: r.pl ?? 0 }));
    strike = parityStrike(pairs, parity.get(run.symbol) ?? null);
    parity.set(run.symbol, strike);
  }
  const row = strike == null ? undefined : byStrike.get(strike);
  return strike != null && row?.ce && row.pe ? { strike, ce: row.ce, pe: row.pe } : null;
}

/** One step per symbol per second. Never throws. */
export function cycleSpeedStep(runs: readonly CycleRun[], now = Date.now()): void {
  if (!cycleSpeedEnabled()) return;
  try {
    if (!announced) {
      announced = true;
      console.log(`[cycle-speed] paper strategy on (${runs.map((r) => r.symbol).join(", ")}); it never places real orders`);
    }
    const day = istDateKey();
    for (const run of runs) {
      if (now - (stepAt.get(run.symbol) ?? 0) < 1000) continue;
      stepAt.set(run.symbol, now);
      let eng = engines.get(run.symbol);
      if (!eng || eng.lot !== run.lot) { eng = new CycleEngine(run.symbol, run.lot); engines.set(run.symbol, eng); }
      seedHistory(eng);
      // The day's rules by trading days left to this instrument's option expiry (cycle-speed only). Set at the first
      // step of a session and again at each day roll; one log line per instrument per day.
      if (profileDay.get(run.symbol) !== day || eng.profile.dte === 99) {
        if (profileDay.has(run.symbol) && profileDay.get(run.symbol) !== day) eng.newDay(); // day roll: no cycle carries over
        const dte = tradingDaysLeft(day, run.expiry, holidaysFrom());
        const profile = dayProfile(dte);
        eng.setProfile(profile);
        profileDay.set(run.symbol, day);
        const { dte: _d, dayType: _t, ...rules } = profile;
        console.log(`[cycle-speed] ${run.symbol} expiry ${run.expiry}, ${dte} trading days left (${profile.dayType}) -> profile ${JSON.stringify(rules)}`);
      }
      const pair = pairOf(run);
      const priceOf = (id: string): LegQuote | undefined => {
        const leg = run.legs.get(id);
        return leg ? { id, ltp: leg.ltp, quote: quotes.get(id) } : undefined;
      };
      const future = run.legs.get(run.futureId)?.ltp ?? 0;
      const ce = pair ? priceOf(pair.ce) : undefined, pe = pair ? priceOf(pair.pe) : undefined;
      const changed = ce && pe && pair
        ? eng.step({ t: now, minute: istMinute(now), ce, pe, strike: pair.strike, future }, priceOf)
        : eng.step({ t: now, minute: istMinute(now), ce: { id: "", ltp: 0 }, pe: { id: "", ltp: 0 }, strike: 0, future }, priceOf);
      // Cycle log (data only, never changes a rule): its own failure must not touch the strategy.
      try { cycleLogObserve(eng, { t: now, minute: istMinute(now), ce: ce ?? { id: "", ltp: 0 }, pe: pe ?? { id: "", ltp: 0 }, strike: pair?.strike ?? 0, future }, priceOf, { day, expiry: run.expiry }); } catch { /* logging only */ }
      for (const tr of changed) {
        dirty.set(tr.id, { trade: { ...tr }, expiry: run.expiry, day });
        const money = tr.status === "closed" ? ` app ₹${tr.pnlApp?.toFixed(0)} real ₹${tr.pnlReal?.toFixed(0)} (${tr.exitWhy})` : "";
        console.log(`[cycle-speed] PAPER ${tr.status === "open" ? `entry P${tr.entryPoint}` : `exit P${tr.exitPoint}`} ${tr.symbol} ${tr.leg} ${tr.kind} ${tr.strike} @ ${(tr.status === "open" ? tr.entryLtp : tr.exitLtp)?.toFixed(2)}${money}; no order sent`);
      }
    }
    if (dirty.size && !flushing && now - lastFlush >= 2000) {
      flushing = true;
      lastFlush = now;
      void flush().finally(() => { flushing = false; });
    }
  } catch (err) {
    if (Date.now() - warned > 60_000) {
      warned = Date.now();
      console.warn(`[cycle-speed] step skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Rows for nifty_trade, exported for tests. pnl = app style (LTP − ₹60) like the desk's rows. */
export function rowsOf(items: { trade: CycleTrade; expiry: string; day: string }[]) {
  return items.map(({ trade: t, expiry, day }) => ({
    id: t.id, day, expiry, security_id: t.securityId, kind: t.kind, strike: t.strike,
    entry_ts: t.entryTs, exit_ts: t.exitTs ?? null, entry: t.entryLtp, exit: t.exitLtp ?? null,
    status: t.status, reason: t.reason, exit_why: t.exitWhy ?? null, lots: 1, lot: t.lot,
    pnl: t.pnlApp ?? null, symbol: t.symbol, circle_ts: t.circleTs,
    strategy: STRATEGY_ID, leg: t.leg, entry_fill: t.entryFill, exit_fill: t.exitFill ?? null,
    pnl_real: t.pnlReal ?? null, cost_real: t.costReal ?? null,
    dte: t.dte ?? null, day_type: t.dayType ?? null,
    rule_ver: t.ruleVer ?? RULE_VER, entry_point: t.entryPoint ?? null, exit_point: t.exitPoint ?? null,
  }));
}

async function flush(): Promise<void> {
  const items = [...dirty.values()];
  dirty.clear();
  try {
    if (!cleaned) {
      // Open cycle-speed rows left by an earlier process: their state is gone, so close them without P&L.
      await niftyQuery(
        `update nifty_trade set status = 'closed', exit_why = 'restart (paper state lost)', updated_at = now()
          where strategy = $1 and status = 'open' and id <> all($2::text[])`,
        [STRATEGY_ID, items.map((i) => i.trade.id)],
      );
      cleaned = true;
    }
    const r = rowsOf(items);
    const col = <K extends keyof (typeof r)[number]>(k: K) => r.map((x) => x[k]);
    await niftyQuery(
      `insert into nifty_trade
         (id, day, expiry, security_id, kind, strike, entry_ts, exit_ts, entry, exit, status, reason, exit_why, lots, lot, pnl,
          symbol, circle_ts, strategy, leg, entry_fill, exit_fill, pnl_real, cost_real, dte, day_type, rule_ver, entry_point, exit_point)
       select * from unnest(
         $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::float8[], $7::bigint[], $8::bigint[],
         $9::float8[], $10::float8[], $11::text[], $12::text[], $13::text[], $14::int[], $15::int[], $16::float8[],
         $17::text[], $18::bigint[], $19::text[], $20::text[], $21::float8[], $22::float8[], $23::float8[], $24::float8[], $25::int[], $26::text[], $27::text[], $28::text[], $29::text[]
       )
       on conflict (id) do update set
         exit_ts = excluded.exit_ts, exit = excluded.exit, status = excluded.status, exit_why = excluded.exit_why,
         pnl = excluded.pnl, exit_fill = excluded.exit_fill, pnl_real = excluded.pnl_real, cost_real = excluded.cost_real, exit_point = excluded.exit_point,
         updated_at = now()
       where nifty_trade.strategy = 'cycle-speed'`,
      [col("id"), col("day"), col("expiry"), col("security_id"), col("kind"), col("strike"), col("entry_ts"), col("exit_ts"),
       col("entry"), col("exit"), col("status"), col("reason"), col("exit_why"), col("lots"), col("lot"), col("pnl"),
       col("symbol"), col("circle_ts"), col("strategy"), col("leg"), col("entry_fill"), col("exit_fill"), col("pnl_real"), col("cost_real"), col("dte"), col("day_type"), col("rule_ver"), col("entry_point"), col("exit_point")],
    );
  } catch (err) {
    // Keep the newest state for the next try (a newer change for the same id wins).
    for (const i of items) if (!dirty.has(i.trade.id)) dirty.set(i.trade.id, i);
    if (Date.now() - warned > 60_000) {
      warned = Date.now();
      console.warn(`[cycle-speed] save failed (retrying): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Open and closed cycle-speed trades in memory (for a page or a log). */
export function cycleSpeedTrades(): CycleTrade[] {
  return [...engines.values()].flatMap((e) => e.trades.map((t) => ({ ...t })));
}

/** The full weekly NIFTY chain ids of `expiry` from Dhan's instrument master (one walk, no option-chain call). */
export async function loadNiftyWeeklyChain(expiry: string): Promise<ChainRow[]> {
  const rows: ((name: string) => string)[] = [];
  await readScripWhere((line) => line.startsWith("NSE,") && line.includes("OPTIDX") && line.includes(",NIFTY-"), (col, header) => {
    rows.push((name) => col[header.indexOf(name)] ?? "");
  });
  return niftyChainFromRows(rows, expiry);
}
