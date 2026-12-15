// 30-day backtest of cycle-speed v4 vs v5 (and v5 k variants) on Dhan 1-minute bars of LISTED contracts
// (scripts/bt30-pull-intraday.ts). Research only: reads cached files, calls nothing, writes only OUT_DIR.
//   DATA=/workspace/artha-30d/data OUT_DIR=/workspace/artha-30d/out [SPREAD=p75] [FAR_MULT=2] [TAG=x] node --experimental-strip-types scripts/bt30-replay.ts
// Adaptations from the 1 s live engine (documented in out/README.md):
//   - one observation per 1-minute bar at the bar's close time (bar start + 60 s); price = the bar close (last trade)
//   - a contract with no trade in a minute keeps its last close for up to STALE_MIN minutes, then has no price
//   - chain per day: the nearest expiry that has a real chain that day (stocks: 2026-12-29 monthly; NIFTY: the
//     2026-12-09 weekly from its listing, else the 2026-12-29 monthly); the "future" is the Dec future (as the live desk)
//   - ATM re-picked every minute: stocks pickAtm(strikes, future), NIFTY parityStrike over strikes within 4 of the future
//   - quotes: bid/ask = close -/+ h, h = the instrument's median half spread (% of mid, premium bucket) recorded in
//     tick_minute on 2026-12-08/09 (near-month contracts), floor ₹0.025; SPREAD=p75 uses the 75th percentile; FAR_MULT
//     multiplies h on days the contract was NOT yet the near expiry (far months are less liquid)
//   - dirSec scaled to bars: 60 = vs the previous bar, 120 = vs 2 bars back (30 s would always see 0 move)
//   - lot sizes: the Dec-2026 contracts' lots from the scrip master
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { CycleEngine, parityStrike, dayProfile, statutory, V3_PARAMS, V4_PARAMS, type CycleParams, type LegQuote, type CycleTrade, type Cycle } from "../src/lib/dhan/cycle-speed.ts";
import { pickAtm } from "../src/lib/dhan/atm-follow.ts";
import { V5Engine } from "../src/lib/dhan/cycle-v5.ts";

const DATA = process.env.DATA ?? "/workspace/artha-30d/data";
const OUT = process.env.OUT_DIR ?? "/workspace/artha-v5/bt30";
const TAG = process.env.TAG ?? "";
const STALE_MIN = 3;
const LOT: Record<string, number> = { NIFTY: 65, RELIANCE: 500, HDFCBANK: 550, ICICIBANK: 700, INFY: 400, SBIN: 750, TCS: 225, AXISBANK: 625, BHARTIARTL: 475, LT: 175, KOTAKBANK: 400 };
// The Dec-2026 contracts' lot from the scrip master (index.json) wins over the old map (HDFCBANK 650, KOTAKBANK 2000 now).
for (const x of JSON.parse(readFileSync((process.env.DATA ?? "/workspace/artha-30d/data") + "/index.json", "utf8")) as { sym: string; lot?: number }[]) if (x.lot && x.lot > 0) LOT[x.sym] = x.lot;
const SYMS = (process.env.SYMS ?? Object.keys(LOT).join(",")).split(",");
// The previous expiry of each series: a day after it is a "near" day for that contract.
const PREV_EXP: Record<string, string> = { "2026-12-09": "2026-12-02", "NIFTY|2026-12-29": "2026-12-22", "2026-12-29": "2026-11-24" };
const isNear = (sym: string, exp: string, day: string) => day > (PREV_EXP[sym + "|" + exp] ?? PREV_EXP[exp] ?? "9999");
const spread = JSON.parse(readFileSync(DATA + "/spread.json", "utf8")) as Record<string, { medPct: number; p75Pct: number; buckets: Record<string, { n: number; medPct: number }> }>;
const STRESS = process.env.SPREAD === "p75";
const FAR_MULT = Number(process.env.FAR_MULT ?? 1);
function halfSpread(sym: string, px: number, near: boolean): number {
  const s = spread[sym]!;
  const k = px < 20 ? "<20" : px < 50 ? "20-50" : px < 100 ? "50-100" : ">=100";
  let pct = s.buckets[k] && s.buckets[k]!.n >= 200 ? s.buckets[k]!.medPct : s.medPct;
  if (STRESS) pct *= s.p75Pct / s.medPct;
  if (!near) pct *= FAR_MULT;
  return Math.max(0.025, (pct / 100) * px);
}
const istDay = (ms: number) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);
const istMin = (ms: number) => Math.floor(ms / 60000 + 330) % 1440;

type Contract = { id: string; sym: string; kind: "CE" | "PE" | "FUT"; strike: number; expiry: string; t: number[]; c: number[] };
type Leg = { kind: "CE" | "PE"; strike: number; px: Map<number, number> };
type DayData = { expiry: string; fut: Map<number, number>; legs: Map<string, Leg> };
function load(sym: string): Map<string, DayData> {
  const index = JSON.parse(readFileSync(DATA + "/index.json", "utf8")) as { id: string; sym: string }[];
  const cs: Contract[] = [];
  for (const x of index.filter((x) => x.sym === sym)) { try { cs.push(JSON.parse(readFileSync(DATA + "/c_" + x.id + ".json", "utf8"))); } catch { /* not pulled */ } }
  const perDay = new Map<string, Map<string, Map<string, Leg>>>(); // day -> expiry -> id -> leg
  const fut = new Map<string, Map<number, number>>();
  for (const c of cs) c.t.forEach((ts, i) => {
    const px = c.c[i]!; if (!(px > 0)) return;
    const m = istMin(ts * 1000); if (m < 9 * 60 + 15 || m >= 15 * 60 + 30) return;
    const d = istDay(ts * 1000), t = (ts + 60) * 1000;
    if (c.kind === "FUT") { (fut.get(d) ?? fut.set(d, new Map()).get(d)!).set(t, px); return; }
    const E = perDay.get(d) ?? perDay.set(d, new Map()).get(d)!;
    const L = E.get(c.expiry) ?? E.set(c.expiry, new Map()).get(c.expiry)!;
    const leg = L.get(c.id) ?? L.set(c.id, { kind: c.kind as "CE" | "PE", strike: c.strike, px: new Map() }).get(c.id)!;
    leg.px.set(t, px);
  });
  const out = new Map<string, DayData>();
  for (const [d, E] of perDay) {
    if (!fut.has(d)) continue;
    const e = [...E.keys()].filter((e) => e >= d).sort().find((e) => [...E.get(e)!.values()].filter((l) => l.px.size >= 30).length >= 6);
    if (e) out.set(d, { expiry: e, fut: fut.get(d)!, legs: E.get(e)! });
  }
  return out;
}
let maxDay = "";
function dte(day: string, exp: string, tradingDays: Set<string>): number {
  let n = 0;
  for (let t = Date.parse(day + "T00:00:00Z") + 86400000; t <= Date.parse(exp + "T00:00:00Z"); t += 86400000) {
    const s = new Date(t).toISOString().slice(0, 10), wd = new Date(t).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    if (s <= maxDay ? tradingDays.has(s) : s !== "2026-12-25") n++;
  }
  return n;
}

type Cfg = { name: string; rule?: "v5"; params: Record<string, unknown> };
// v5 on 1-minute bars: one observation per minute, so a quote is "fresh" for the bar it came from (staleMs = STALE_MIN).
const V5_STALE = STALE_MIN * 60000 + 1;
// CONFIGS=file.json: [{ name, params }] v5 configs instead of the default set (staleMs is set to the bar rule here).
const CONFIGS: Cfg[] = process.env.CONFIGS
  ? (JSON.parse(readFileSync(process.env.CONFIGS, "utf8")) as Cfg[]).map((c) => ({ name: c.name, rule: "v5" as const, params: { ...c.params, staleMs: V5_STALE } }))
  : [
      { name: "v4", params: { ...V4_PARAMS, dirSec: 60 } },
      ...[2, 3, 6].map((k) => ({ name: "v5_k" + k, rule: "v5" as const, params: { k, staleMs: V5_STALE } })),
    ];
type TradeRow = { cfg: string; sym: string; day: string; expiry: string; near: boolean; dte: number; dayType: string; exit: string; app: number; real: number; entryTs: number; exitTs: number; kind: string; staleExit: boolean; entryLtp: number };
type CycRow = { sym: string; day: string; near: boolean; t0: number; end: number; maxGap: number; mid: number; pct: number; reached2: boolean; beats3x: boolean };

function main() {
  mkdirSync(OUT, { recursive: true });
  const trades: TradeRow[] = [], cycles: CycRow[] = [];
  const coverage: Record<string, { days: number; nearDays: number; first: string; last: string; expiries: Record<string, number>; atmPairFreshPct: number; offAtmMin: number }> = {};
  const loaded = new Map(SYMS.map((s) => [s, load(s)]));
  const allDays = [...new Set([...loaded.values()].flatMap((m) => [...m.keys()]))].sort();
  const tradingDays = new Set(allDays);
  maxDay = allDays[allDays.length - 1] ?? "";
  for (const sym of SYMS) {
    const days = loaded.get(sym)!;
    const dl = [...days.keys()].sort();
    const lot = LOT[sym]!;
    const engs = CONFIGS.map((c) => ({ c, e: (c.rule === "v5" ? new V5Engine(sym, lot, c.params) : new CycleEngine(sym, lot, c.params)) as CycleEngine | V5Engine }));
    let obsAll = 0, obsFresh = 0, offAll = 0;
    const exps: Record<string, number> = {};
    for (const day of dl) {
      const D = days.get(day)!;
      exps[D.expiry] = (exps[D.expiry] ?? 0) + 1;
      const near = isNear(sym, D.expiry, day);
      const n = dte(day, D.expiry, tradingDays), prof = dayProfile(n);
      const byStrike = new Map<number, { ce?: string; pe?: string }>();
      for (const [id, l] of D.legs) { const r = byStrike.get(l.strike) ?? {}; r[l.kind === "CE" ? "ce" : "pe"] = id; byStrike.set(l.strike, r); }
      const pairs = [...byStrike].filter(([, r]) => r.ce && r.pe).sort((a, b) => a[0] - b[0]);
      const diffs = pairs.slice(1).map(([k], i) => k - pairs[i]![0]).sort((a, b) => a - b), step = diffs.length ? diffs[Math.floor(diffs.length / 2)]! : 0; // median strike step
      const last = new Map<string, LegQuote & { seen: number }>();
      let curT = 0, cur: number | null = null, F = 0, offMin = 0;
      const priceOf = (x: string) => { const q = last.get(x); return q && q.seen >= curT - STALE_MIN * 60000 ? q : undefined; };
      const n0 = engs.map(({ e }) => { e.newDay(); e.setProfile(prof); return e.trades.length; });
      const cycEng = engs[0]!.e as CycleEngine;
      let prevCyc: Cycle | null = null;
      const pushCyc = (c: Cycle) => {
        const pct = c.midAtMax > 0 ? (100 * c.maxGap) / c.midAtMax : 0;
        const prem = c.midAtMax, h = halfSpread(sym, prem, near), cost = statutory(prem * lot, prem * lot) / lot + 2 * h;
        cycles.push({ sym, day, near, t0: c.t0, end: c.endTs!, maxGap: c.maxGap, mid: prem, pct, reached2: c.p23Ts != null, beats3x: c.maxGap >= 3 * cost });
      };
      const d0 = Date.parse(day + "T09:16:00+05:30"), d1 = Date.parse(day + "T15:30:00+05:30");
      for (let t = d0; t <= d1; t += 60000) {
        curT = t;
        F = D.fut.get(t) ?? F;
        for (const [id, l] of D.legs) { const c = l.px.get(t); if (c) { const h = halfSpread(sym, c, near); last.set(id, { id, ltp: c, t, quote: { bid: Math.max(0.05, c - h), ask: c + h, t }, seen: t }); } }
        if (!(F > 0)) continue;
        const ready = pairs.filter(([, r]) => priceOf(r.ce!) && priceOf(r.pe!));
        if (sym === "NIFTY") {
          const near4 = ready.filter(([k]) => Math.abs(k - F) <= 4 * 50 + 25);
          cur = parityStrike(near4.map(([k, r]) => ({ strike: k, ce: priceOf(r.ce!)!.ltp, pe: priceOf(r.pe!)!.ltp })), cur);
        } else cur = pickAtm(ready.map(([k]) => k), F, cur);
        let r = cur != null ? byStrike.get(cur) : undefined;
        let ce = r?.ce ? priceOf(r.ce) : undefined, pe = r?.pe ? priceOf(r.pe) : undefined;
        // guard: the listed strikes must really reach the ATM (an edge strike far from the money is not "ATM")
        
        const offAtm = sym === "NIFTY" ? !(ce && pe && Math.abs(ce.ltp - pe.ltp) <= 75) : !(cur != null && Math.abs(cur - F) <= 1.5 * step);
        if (offAtm) { offMin++; r = undefined; ce = undefined; pe = undefined; }
        if (istMin(t) >= 9 * 60 + 30 && istMin(t) < 15 * 60 + 15) { obsAll++; if (r?.ce && r?.pe && D.legs.get(r.ce)!.px.has(t) && D.legs.get(r.pe)!.px.has(t)) obsFresh++; }
        const o = { t, minute: istMin(t), ce: ce ?? { id: "", ltp: 0 }, pe: pe ?? { id: "", ltp: 0 }, strike: cur ?? 0, future: F };
        for (const { e } of engs) {
          if (e.open && o.minute >= 15 * 60 + 15 && !priceOf(e.open.securityId)) { const q = last.get(e.open.securityId); if (q) { const tr = e.open; (e as any).close(tr, q, t, "flat (stale contract)", "flat"); (tr as any).staleExit = true; } }
          e.step(o, priceOf);
        }
        const cy = cycEng.cyc;
        if (prevCyc && prevCyc !== cy && prevCyc.endTs != null) pushCyc(prevCyc);
        prevCyc = cy;
      }
      offAll += offMin;
      engs.forEach(({ c, e }, i) => {
        if (e.open) { const q = last.get(e.open.securityId); if (q) (e as any).close(e.open, q, curT, "data-end", "flat"); }
        for (const tr of e.trades.slice(n0[i]) as (CycleTrade & { staleExit?: boolean })[]) if (tr.status === "closed")
          trades.push({ cfg: c.name, sym, day, expiry: D.expiry, near, dte: n, dayType: prof.dayType, exit: tr.exitPoint!, app: tr.pnlApp!, real: tr.pnlReal!, entryTs: tr.entryTs, exitTs: tr.exitTs!, kind: tr.kind, staleExit: !!tr.staleExit, entryLtp: tr.entryLtp });
      });
    }
    coverage[sym] = { days: dl.length, nearDays: dl.filter((d) => isNear(sym, days.get(d)!.expiry, d)).length, first: dl[0] ?? "", last: dl[dl.length - 1] ?? "", expiries: exps, atmPairFreshPct: +(obsAll ? (100 * obsFresh) / obsAll : 0).toFixed(1), offAtmMin: offAll };
    console.error(sym + ": " + JSON.stringify(coverage[sym]));
  }
  writeFileSync(OUT + "/trades" + TAG + ".json", JSON.stringify(trades));
  writeFileSync(OUT + "/cycles" + TAG + ".json", JSON.stringify(cycles));
  writeFileSync(OUT + "/coverage" + TAG + ".json", JSON.stringify({ tradingDays: allDays, coverage }, null, 1));
  console.error("trades " + trades.length + ", cycles " + cycles.length);
}
main();
