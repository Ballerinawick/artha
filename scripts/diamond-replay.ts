// Replay of cycle-speed v2 "diamond" (and v1 for comparison) on stored 1 s prices. READ-ONLY: SELECT only.
//   node --experimental-strip-types scripts/diamond-replay.ts [--dump=DAY:FILE] 2026-12-07 2026-12-08 2026-12-09
// Days the database no longer holds come from a read-only dump file (rows [symbol, id, kind, strike, t, close, px[], bid[], ask[]]).
// Pair: stocks follow pickAtm on the future every second (as the live desk); NIFTY uses the parity strike. The v2 engine
// keeps its gap history across the replayed days (cold start on the first day). Fills: recorded bid/ask of that second
// when ≤ 30 s old, else LTP ± the contract's typical half spread (est.). Writes nothing.
import { readFileSync, writeFileSync } from "node:fs";
import { CycleEngine, parityStrike, type LegQuote } from "../src/lib/dhan/cycle-speed.ts";
import { CycleTracker, type CycleRec } from "../src/lib/dhan/cycle-log.ts";
import { pickAtm } from "../src/lib/dhan/atm-follow.ts";
import { ro } from "./ro-query.ts";

const OLD = process.env.OLD_ENGINE ?? "/workspace/artha-cycledata/src/lib/dhan/cycle-speed.ts";
const LOT: Record<string, number> = { NIFTY: 65, RELIANCE: 500, HDFCBANK: 550, ICICIBANK: 700, INFY: 400, SBIN: 750, TCS: 225, AXISBANK: 625, BHARTIARTL: 475, LT: 175, KOTAKBANK: 400 };
const SYMS = Object.keys(LOT);
type Row = { symbol: string; id: string; kind: string; strike: number; t: number; px: (number | null)[]; bid: (number | null)[] | null; ask: (number | null)[] | null };
const arr = (s: string | null) => (s == null || s === "" ? null : s.split(",").map((v) => (v === "" ? null : Number(v))));

type Res = { day: string; sym: string; v: string; cycles: number; trades: number; wins: number; losses: number; app: number; real: number; est: number; fills: number; p1: number; p3: number; x2: number; x4: number; xf: number };

function replay(sym: string, day: string, lot: number, rs: Row[], v2: CycleEngine, OldEngine: new (s: string, l: number) => any): { res: Res[]; recs: CycleRec[] } {
  const legs = new Map<string, { kind: string; strike: number; px: Map<number, number>; bid: Map<number, number>; ask: Map<number, number> }>();
  let t0 = Infinity, t1 = 0;
  for (const r of rs) {
    const L = legs.get(r.id) ?? legs.set(r.id, { kind: r.kind, strike: r.strike, px: new Map(), bid: new Map(), ask: new Map() }).get(r.id)!;
    r.px.forEach((v, i) => { if (v && v > 0) { const ts = r.t + i * 1000; L.px.set(ts, v); t0 = Math.min(t0, ts); t1 = Math.max(t1, ts); } });
    r.bid?.forEach((v, i) => v && v > 0 && L.bid.set(r.t + i * 1000, v));
    r.ask?.forEach((v, i) => v && v > 0 && L.ask.set(r.t + i * 1000, v));
  }
  const fut = [...legs].find(([, l]) => l.kind === "FUT")?.[0];
  const by = new Map<number, { ce?: string; pe?: string }>();
  for (const [id, l] of legs) if (l.kind === "CE" || l.kind === "PE") { const r = by.get(l.strike) ?? {}; (r as Record<string, string>)[l.kind.toLowerCase()] = id; by.set(l.strike, r); }
  const last = new Map<string, LegQuote>();
  const old = new OldEngine(sym, lot);
  const trk = new CycleTracker(sym, lot);
  const recs = new Map<string, CycleRec>();
  const nTrades0 = v2.trades.length;
  v2.newDay();
  let cur: number | null = null;
  for (let t = t0; t <= t1; t += 1000) {
    for (const [id, l] of legs) {
      const v = l.px.get(t);
      if (v) last.set(id, { id, ltp: v, quote: l.bid.get(t) && l.ask.get(t) ? { bid: l.bid.get(t)!, ask: l.ask.get(t)!, t } : last.get(id)?.quote });
    }
    const F = fut ? last.get(fut)?.ltp ?? 0 : 0;
    const ready = [...by].filter(([, r]) => r.ce && r.pe && last.get(r.ce) && last.get(r.pe));
    if (sym === "NIFTY") cur = parityStrike(ready.map(([s, r]) => ({ strike: s, ce: last.get(r.ce!)!.ltp, pe: last.get(r.pe!)!.ltp })), cur);
    else if (F) cur = pickAtm(ready.map(([s]) => s).sort((a, b) => a - b), F, cur);
    const r = cur != null ? by.get(cur) : undefined;
    const ce = r?.ce ? last.get(r.ce) : undefined, pe = r?.pe ? last.get(r.pe) : undefined;
    const o = { t, minute: Math.floor(t / 60000 + 330) % 1440, ce: ce ?? { id: "", ltp: 0 }, pe: pe ?? { id: "", ltp: 0 }, strike: cur ?? 0, future: F };
    const priceOf = (id: string) => last.get(id);
    v2.step(o, priceOf);
    for (const rec of trk.observe(v2, o, priceOf, { day, expiry: "" })) recs.set(rec.id, rec);
    old.step(o, priceOf);
  }
  // close anything still open at the data's end at its last price (paper)
  const sum = (v: string, trades: any[], cycles: number): Res => {
    const closed = trades.filter((x) => x.status === "closed");
    return {
      day, sym, v, cycles, trades: closed.length, wins: closed.filter((x) => x.pnlReal > 0).length, losses: closed.filter((x) => x.pnlReal <= 0).length,
      app: closed.reduce((s, x) => s + x.pnlApp, 0), real: closed.reduce((s, x) => s + x.pnlReal, 0),
      est: closed.filter((x) => x.fillEst).length, fills: closed.length,
      p1: closed.filter((x) => x.entryPoint === "1").length, p3: closed.filter((x) => x.entryPoint === "3").length,
      x2: closed.filter((x) => x.exitPoint === "2").length, x4: closed.filter((x) => x.exitPoint === "4").length, xf: closed.filter((x) => x.exitPoint === "flat").length,
    };
  };
  const finalT = t1;
  for (const e of [v2, old]) if (e.open) { const q = last.get(e.open.securityId); if (q) (e as any).close(e.open, q, finalT, "data-end", "flat"); }
  const recList = [...recs.values()];
  return { res: [sum("v2", v2.trades.slice(nTrades0), recList.length), sum("v1", old.trades, 0)], recs: recList };
}

async function main() {
  const days = process.argv.slice(2).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const dumps = new Map(process.argv.filter((a) => a.startsWith("--dump=")).map((a) => { const [d, f] = a.slice(7).split(":"); return [d!, f!]; }));
  const { CycleEngine: OldEngine } = await import(OLD);
  const engines = new Map<string, CycleEngine>();
  const all: Res[] = [];
  const allRecs: CycleRec[] = [];
  for (const day of days) {
    let bySym = new Map<string, Row[]>();
    if (dumps.has(day)) {
      const dump = JSON.parse(readFileSync(dumps.get(day)!, "utf8")) as [string, string, string, number, number, number, (number | null)[], (number | null)[] | null, (number | null)[] | null][];
      for (const [s, id, kind, strike, t, , px, bid, ask] of dump) {
        if (!SYMS.includes(s) || (kind !== "CE" && kind !== "PE" && kind !== "FUT")) continue;
        (bySym.get(s) ?? bySym.set(s, []).get(s)!).push({ symbol: s, id: String(id), kind, strike: Number(strike), t: Number(t), px, bid, ask });
      }
    } else {
      for (const sym of SYMS) {
        const rows = await ro("select symbol, security_id::text, kind, strike::text, t::text, array_to_string(px, ',', ''), array_to_string(bid, ',', ''), array_to_string(ask, ',', '') from tick_minute where day = $1 and symbol = $2 and kind in ('CE','PE','FUT') order by t", [day, sym]);
        bySym.set(sym, rows.map(([s, id, kind, strike, t, px, bid, ask]) => ({ symbol: s!, id: id!, kind: kind!, strike: Number(strike), t: Number(t), px: arr(px!) ?? [], bid: arr(bid ?? null), ask: arr(ask ?? null) })));
      }
    }
    for (const sym of SYMS) {
      const rs = bySym.get(sym) ?? [];
      if (!rs.some((r) => r.kind === "CE")) { console.error(day + " " + sym + ": no option rows"); continue; }
      const eng = engines.get(sym) ?? engines.set(sym, new CycleEngine(sym, LOT[sym]!)).get(sym)!;
      const { res, recs } = replay(sym, day, LOT[sym]!, rs, eng, OldEngine);
      all.push(...res); allRecs.push(...recs);
      console.error(day + " " + sym + ": rows " + rs.length + " v2 " + res[0]!.trades + " trades app " + res[0]!.app.toFixed(0) + " real " + res[0]!.real.toFixed(0) + " | v1 app " + res[1]!.app.toFixed(0));
    }
    bySym = new Map();
  }
  writeFileSync(process.env.OUT ?? "/workspace/artha-diamond-out/replay.json", JSON.stringify({ all, recs: allRecs.map((r) => ({ ...r, events: r.events })) }));
}
main().catch((e) => { console.error("replay failed: " + (e instanceof Error ? e.stack : e)); process.exit(1); });
