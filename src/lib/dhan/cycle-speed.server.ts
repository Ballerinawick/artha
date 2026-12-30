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
import { V5Engine, RULE_VER_V5, replayTickMinutes, v5EnvParams, type StrikePair, type TickMinuteRow } from "./cycle-v5";
import { historyQuery } from "./tick-history.server";
import { liveEvent, liveGap, livePair } from "./live-bus";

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
/** Latest cumulative day volume per contract (from Dhan live binary packets). */
const volumes = new Map<string, number>();
/** When each contract was last heard of (tick arrival time, ms): v5 never acts on a contract older than its staleMs. */
const seen = new Map<string, number>();
type Engine = CycleEngine | V5Engine;
const engines = new Map<string, Engine>();
/** Restart recovery (v5): today's open paper rows + NIFTY tick_minute replay run once before any engine may enter. */
let restore: "todo" | "running" | "done" = "todo";
let restoreDay = "";
let restoreRows: CycleTrade[] = [];
let maxLossRows: { symbol: string; strike: number; circleTs: number }[] = [];
let replayTickRows: TickMinuteRow[] | null = null;
const replayedKeys = new Set<string>();
type LiveBufItem = { obs: { t: number; minute: number; ce: LegQuote; pe: LegQuote; strike: number; future: number }; allPairs: StrikePair[]; px: Map<string, LegQuote> };
let replayLiveBuf: LiveBufItem[] = [];
const restoredIds = new Set<string>();
let restoreTries = 0;
let restoreAt = 0;
const parity = new Map<string, number | null>();
const stepAt = new Map<string, number>();
const profileDay = new Map<string, string>();
const dirty = new Map<string, { trade: CycleTrade; expiry: string; day: string }>();
let announced = false;
let flushing = false;
let lastFlush = 0;
let cleaned = false;
let warned = 0;

/** Which rule the paper engines run: v5 (default) or v4 (ARTHA_CYCLE_RULE=v4, to go back). */
export function cycleRule(env: Record<string, string | undefined> = process.env): "v4" | "v5" {
  return (env.ARTHA_CYCLE_RULE ?? "v5").trim().toLowerCase() === "v4" ? "v4" : "v5";
}

export function cycleSpeedEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.ARTHA_CYCLE_SPEED ?? "on").trim().toLowerCase() !== "off";
}

/** Called for every feed tick (cheap: one map write). The quote is stamped with the time it ARRIVED: a full
 *  packet's own time is the last TRADE time, which on a thin stock option is often minutes old, so the 30 s
 *  freshness check failed and stock fills fell back to LTP ± 0.5 %. */
export function cycleSpeedQuote(securityId: string, bid: number, ask: number, _tradeTs: number, now = Date.now(), volume = 0): void {
  seen.set(securityId, now);
  if (bid > 0 && ask > 0 && ask >= bid) quotes.set(securityId, { bid, ask, t: now });
  if (volume > 0 && Number.isFinite(volume)) volumes.set(securityId, volume);
}

/** Recent finished cycles' max gap % per instrument from cycle_log (the engine's history, "extra sense"). SELECT only. */
const seeded = new Set<string>();
function seedHistory(eng: Engine): void {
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
    if (cycleRule() === "v5") startRestore(day, runs);
    for (const run of runs) {
      if (now - (stepAt.get(run.symbol) ?? 0) < 1000) continue;
      stepAt.set(run.symbol, now);
      let eng = engines.get(run.symbol);
      const rule = cycleRule();
      if (!eng || eng.lot !== run.lot || (rule === "v5") !== (eng instanceof V5Engine)) {
        eng = rule === "v5" ? new V5Engine(run.symbol, run.lot, v5EnvParams(run.symbol)) : new CycleEngine(run.symbol, run.lot);
        engines.set(run.symbol, eng);
        if (eng instanceof V5Engine) {
          eng.entriesReady = restore === "done";
          if (restore === "done") restoreInto(eng, run.expiry);
        }
      }
      seedHistory(eng);
      // The day's rules by trading days left to this instrument's option expiry (cycle-speed only). Set at the first
      // step of a session and again at each day roll; one log line per instrument per day.
      if (profileDay.get(run.symbol) !== day || eng.profile.dte === 99) {
        if (profileDay.has(run.symbol) && profileDay.get(run.symbol) !== day) {
          eng.newDay(); // day roll: no cycle carries over
          if (restoreDay && restoreDay !== day) {
            restoreDay = day;
            restoreRows = [];
            maxLossRows = [];
            replayTickRows = null;
            replayLiveBuf = [];
            restoredIds.clear();
          }
        }
        const dte = tradingDaysLeft(day, run.expiry, holidaysFrom());
        const profile = dayProfile(dte);
        eng.setProfile(profile);
        profileDay.set(run.symbol, day);
        const { dte: _d, dayType: _t, ...rules } = profile;
        console.log(`[cycle-speed] ${run.symbol} expiry ${run.expiry}, ${dte} trading days left (${profile.dayType}) -> profile ${JSON.stringify(rules)}`);
      }
      const pair = pairOf(run);
      try { livePair(run.symbol, pair ? { strike: pair.strike, ceId: pair.ce, peId: pair.pe, expiry: run.expiry, t: now } : null); } catch { /* chart only */ }
      const priceOf = (id: string): LegQuote | undefined => {
        const leg = run.legs.get(id);
        return leg ? { id, ltp: leg.ltp, quote: quotes.get(id), t: seen.get(id), volume: volumes.get(id) } : undefined;
      };
      const future = run.legs.get(run.futureId)?.ltp ?? 0;
      const allPairs: StrikePair[] | undefined = run.symbol === "NIFTY" && eng instanceof V5Engine ? allPairsOf(run) : undefined;
      const ce = pair ? priceOf(pair.ce) : undefined, pe = pair ? priceOf(pair.pe) : undefined;
      const obs = ce && pe && pair
        ? { t: now, minute: istMinute(now), ce, pe, strike: pair.strike, future }
        : { t: now, minute: istMinute(now), ce: { id: "", ltp: 0 }, pe: { id: "", ltp: 0 }, strike: 0, future };
      // While NIFTY startup replay is in flight, buffer live ticks so rebuild catches up seamlessly without gaps.
      if (run.symbol === "NIFTY" && eng instanceof V5Engine && restore !== "done" && allPairs && allPairs.length > 0 && replayLiveBuf.length < 120) {
        const pxSnap = new Map<string, LegQuote>();
        for (const p of allPairs) {
          const cq = priceOf(p.ceId), pq = priceOf(p.peId);
          if (cq) pxSnap.set(p.ceId, { ...cq, quote: cq.quote ? { ...cq.quote } : undefined });
          if (pq) pxSnap.set(p.peId, { ...pq, quote: pq.quote ? { ...pq.quote } : undefined });
        }
        replayLiveBuf.push({ obs: { ...obs, ce: { ...obs.ce }, pe: { ...obs.pe } }, allPairs: [...allPairs], px: pxSnap });
      }
      const changed = eng instanceof V5Engine ? eng.step(obs, priceOf, allPairs) : eng.step(obs, priceOf);
      if (eng instanceof V5Engine) {
        const strikesToPub = allPairs ? allPairs.map((p) => p.strike) : (pair ? [pair.strike] : []);
        for (const k of strikesToPub) {
          try { liveGap(run.symbol, k, eng.liveGapOf(k, priceOf, now)); } catch { /* chart only */ }
        }
      }
      // Cycle log (data only, never changes a rule): its own failure must not touch the strategy.
      let cycChanged = false;
      try { cycChanged = cycleLogObserve(eng, { t: now, minute: istMinute(now), ce: ce ?? { id: "", ltp: 0 }, pe: pe ?? { id: "", ltp: 0 }, strike: pair?.strike ?? 0, future }, priceOf, { day, expiry: run.expiry }); } catch { /* logging only */ }
      if (cycChanged) { try { liveEvent(run.symbol, "cycle", now); } catch { /* chart only */ } }
      if (changed.length) { try { liveEvent(run.symbol, "trade", now); } catch { /* chart only */ } }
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
    status: t.status, reason: t.reason, exit_why: t.exitWhy ?? null, lots: Math.max(1, t.lots ?? 1), lot: t.lot,
    adds_json: t.adds && t.adds.length > 0 ? JSON.stringify(t.adds) : null,
    pnl: t.pnlApp ?? null, symbol: t.symbol, circle_ts: t.circleTs,
    strategy: STRATEGY_ID, leg: t.leg, entry_fill: t.entryFill, exit_fill: t.exitFill ?? null,
    pnl_real: t.pnlReal ?? null, cost_real: t.costReal ?? null,
    dte: t.dte ?? null, day_type: t.dayType ?? null,
    rule_ver: t.ruleVer || RULE_VER, entry_point: t.entryPoint ?? null, exit_point: t.exitPoint ?? null,
  }));
}

async function flush(): Promise<void> {
  const items = [...dirty.values()];
  dirty.clear();
  try {
    if (!cleaned && restore === "done") {
      // Open cycle-speed rows left by an earlier process that were NOT restored (an older rule, another day): their
      // state is gone, so close them without P&L. A restored v5 row stays open (its engine holds it again).
      const keep = [...items.map((i) => i.trade.id), ...restoredIds];
      await niftyQuery(
        `update nifty_trade set status = 'closed', exit_why = 'restart (paper state lost)', updated_at = now()
          where strategy = $1 and status = 'open' and id <> all($2::text[])`,
        [STRATEGY_ID, keep],
      );
      cleaned = true;
    }
    const r = rowsOf(items);
    const col = <K extends keyof (typeof r)[number]>(k: K) => r.map((x) => x[k]);
    await niftyQuery(
      `insert into nifty_trade
         (id, day, expiry, security_id, kind, strike, entry_ts, exit_ts, entry, exit, status, reason, exit_why, lots, lot, pnl,
          symbol, circle_ts, strategy, leg, entry_fill, exit_fill, pnl_real, cost_real, dte, day_type, rule_ver, entry_point, exit_point, adds_json)
       select * from unnest(
         $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::float8[], $7::bigint[], $8::bigint[],
         $9::float8[], $10::float8[], $11::text[], $12::text[], $13::text[], $14::int[], $15::int[], $16::float8[],
         $17::text[], $18::bigint[], $19::text[], $20::text[], $21::float8[], $22::float8[], $23::float8[], $24::float8[], $25::int[], $26::text[], $27::text[], $28::text[], $29::text[], $30::text[]
       )
       on conflict (id) do update set
         entry = excluded.entry, entry_fill = excluded.entry_fill, lots = excluded.lots, reason = excluded.reason, adds_json = excluded.adds_json,
         exit_ts = excluded.exit_ts, exit = excluded.exit, status = excluded.status, exit_why = excluded.exit_why,
         pnl = excluded.pnl, exit_fill = excluded.exit_fill, pnl_real = excluded.pnl_real, cost_real = excluded.cost_real, exit_point = excluded.exit_point,
         updated_at = now()
       where nifty_trade.strategy = 'cycle-speed'`,
      [col("id"), col("day"), col("expiry"), col("security_id"), col("kind"), col("strike"), col("entry_ts"), col("exit_ts"),
       col("entry"), col("exit"), col("status"), col("reason"), col("exit_why"), col("lots"), col("lot"), col("pnl"),
       col("symbol"), col("circle_ts"), col("strategy"), col("leg"), col("entry_fill"), col("exit_fill"), col("pnl_real"), col("cost_real"), col("dte"), col("day_type"), col("rule_ver"), col("entry_point"), col("exit_point"), col("adds_json")],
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

/**
 * Restart recovery (v5 only): read today's open v5 paper rows once, before any engine may enter (no double buy).
 * On a DB error it retries every 10 s; entries stay blocked until it worked (exits and the cycle log keep running).
 */
function startRestore(day: string, runs: readonly CycleRun[]): void {
  if (restore !== "todo" || Date.now() - restoreAt < 10_000) return;
  restore = "running";
  restoreAt = Date.now();
  restoreTries += 1;
  const tStart = Date.now();
  void (async () => {
    const rows = await niftyQuery<{
      id: string; symbol: string; security_id: string; kind: string; strike: number; lots: number | null; lot: number;
      entry_ts: number; entry: number; entry_fill: number | null; circle_ts: number | null; reason: string;
      dte: number | null; day_type: string | null; leg: string | null; expiry: string; adds_json: string | null;
      status: string; exit_point: string | null; exit_why: string | null;
    }>(
      `select id, symbol, security_id, kind, strike, lots, lot, entry_ts::float8 as entry_ts, entry, entry_fill, circle_ts::float8 as circle_ts,
              reason, dte, day_type, leg, expiry, adds_json, status, exit_point, exit_why
         from nifty_trade
        where strategy = $1 and day = $2 and rule_ver = $3 and (status = 'open' or exit_point = 'stop')
        order by entry_ts`,
      [STRATEGY_ID, day, RULE_VER_V5],
    );
    restoreRows = rows.filter((r) => r.status === "open").map((r) => {
      let adds: CycleTrade["adds"] = [];
      if (r.adds_json) { try { adds = JSON.parse(r.adds_json); } catch { adds = []; } }
      const lots = Math.max(1, Number(r.lots ?? 1));
      return {
        id: r.id, strategy: STRATEGY_ID, ruleVer: RULE_VER_V5, symbol: r.symbol, leg: r.leg === "A" ? "A" : "B", kind: r.kind === "PE" ? "PE" : "CE",
        securityId: String(r.security_id), strike: Number(r.strike), lots, orderCount: Math.max(lots, 1 + (adds?.length ?? 0)), adds,
        lot: Number(r.lot), circleTs: Number(r.circle_ts ?? r.entry_ts), entryTs: Number(r.entry_ts),
        entryLtp: Number(r.entry), entryFill: Number(r.entry_fill ?? r.entry), entryPoint: "3", fillEst: r.entry_fill == null, status: "open", reason: r.reason,
        dte: r.dte ?? undefined, dayType: (r.day_type ?? undefined) as CycleTrade["dayType"],
      };
    });
    maxLossRows = rows
      .filter((r) => r.status === "closed" && r.exit_point === "stop" && (r.exit_why ?? "").toLowerCase().includes("max loss"))
      .map((r) => ({ symbol: r.symbol, strike: Number(r.strike), circleTs: Number(r.circle_ts ?? r.entry_ts) }));

    // Causally rebuild today's NIFTY cycles from saved 1s tick_minute rows. On DB error, fall back safely to trade-only restore.
    try {
      replayTickRows = await historyQuery<TickMinuteRow>(
        `select security_id, kind, strike, t::float8 as t, px, bid, ask, vol
           from tick_minute
          where day = $1 and symbol = 'NIFTY' and kind in ('CE', 'PE')
          order by t`,
        [day],
      );
    } catch (err) {
      replayTickRows = null;
      console.warn(`[cycle-speed] NIFTY cycle replay skipped (DB error, falling back): ${err instanceof Error ? err.message : String(err)}`);
    }

    restoreDay = day;
    restore = "done";
    for (const run of runs) {
      const eng = engines.get(run.symbol);
      if (eng instanceof V5Engine) restoreInto(eng, run.expiry);
    }
    console.log(`[cycle-speed] v5 restart check (${Date.now() - tStart}ms): ${restoreRows.length} open paper trade(s) restored${restoreRows.length ? ` (${restoreRows.map((t) => `${t.symbol} ${t.kind} ${t.strike}`).join(", ")})` : ""}; entries enabled`);
  })().catch((err) => {
    restore = "todo";
    if (restoreTries <= 3 || restoreTries % 30 === 0) console.warn(`[cycle-speed] v5 restart check failed (entries wait, retrying): ${err instanceof Error ? err.message : String(err)}`);
  });
}

/** Rebuild NIFTY's active strike cycles (if tick_minute rows were loaded) and attach any restored open trade. */
function restoreInto(eng: V5Engine, _expiry: string): void {
  const rk = `${restoreDay}|${eng.symbol}`;
  if (eng.symbol === "NIFTY" && !replayedKeys.has(rk)) {
    replayedKeys.add(rk);
    if (replayTickRows && replayTickRows.length > 0) {
      const t0 = Date.now();
      eng.newDay();
      const { seconds, strikes } = replayTickMinutes(eng, replayTickRows);
      for (const item of replayLiveBuf) {
        eng.replayStep(item.obs, (id) => item.px.get(id), item.allPairs);
      }
      eng.clearPending();
      for (const ml of maxLossRows) {
        if (ml.symbol === eng.symbol) eng.markMaxLossHit(ml.strike, ml.circleTs);
      }
      console.log(`[cycle-speed] NIFTY cycle replay: ${seconds}s replayed across ${strikes} active strike(s) in ${Date.now() - t0}ms`);
    }
    replayTickRows = null;
    replayLiveBuf = [];
  }
  const mine = restoreRows.filter((t) => t.symbol === eng.symbol && t.lot === eng.lot);
  const tr = mine[mine.length - 1];
  if (tr && !eng.open) { eng.restoreOpen(tr); restoredIds.add(tr.id); }
  eng.entriesReady = true;
}

/** v5 counters per instrument since the process started (peaks, entries, cost-guard skips, stale defers, …). */
export function cycleSpeedStats(): Record<string, unknown> {
  return Object.fromEntries([...engines].filter(([, e]) => e instanceof V5Engine).map(([s, e]) => [s, { ...(e as V5Engine).stats }]));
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

function allPairsOf(run: CycleRun): StrikePair[] {
  const byStrike = new Map<number, { ce?: string; pe?: string }>();
  for (const [id, leg] of run.legs) {
    if (leg.kind !== "CE" && leg.kind !== "PE") continue;
    const row = byStrike.get(leg.strike) ?? {};
    if (leg.kind === "CE") row.ce = id; else row.pe = id;
    byStrike.set(leg.strike, row);
  }
  const out: StrikePair[] = [];
  for (const [strike, r] of byStrike) {
    if (r.ce && r.pe) out.push({ strike, ceId: r.ce, peId: r.pe });
  }
  return out.sort((a, b) => a.strike - b.strike);
}

/** Read-only live snapshot of the NIFTY paper engine's open position and config (used by /nifty). */
export function liveNiftyOpenSnapshot(): { open: CycleTrade | null; maxLotsPerPos: number; maxLossInr: number | null } {
  const eng = engines.get("NIFTY");
  if (eng instanceof V5Engine) {
    return {
      open: eng.open ? { ...eng.open, adds: eng.open.adds ? [...eng.open.adds] : [] } : null,
      maxLotsPerPos: eng.params.maxLotsPerPos,
      maxLossInr: eng.params.maxLossInr,
    };
  }
  const def = new V5Engine("NIFTY", 65, v5EnvParams("NIFTY"));
  return { open: null, maxLotsPerPos: def.params.maxLotsPerPos, maxLossInr: def.params.maxLossInr };
}
