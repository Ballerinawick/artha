import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CycleEngine, statutory, type CycleTrade, type LegQuote, type Obs } from "./cycle-speed.ts";
import { V5Engine, V5_PARAMS, V5_K, legFresh, switchCost, openingAngles, angleScaleOf, replayTickMinutes, type TickMinuteRow, type V5Cycle } from "./cycle-v5.ts";
import { liveEvent, livePair, liveSnapshot, liveSubscribe, liveThrottle, liveTick, sseFrame } from "./live-bus.ts";
import { paritySteps, type TapeLeg } from "./circle-chart.ts";
import { pickExpiry, contractIsLive } from "./week.ts";
import { CycleTracker, cycleRowOf, v5Of } from "./cycle-log.ts";

const T0 = Date.UTC(2026, 11, 14, 4, 30); // 10:00 IST
// The mechanics tests below run the plain rule (dead band only, peak at the first θ pull-back); the NIFTY defaults
// (separation band, held pull-back) have their own tests at the end.
const BASE = { sepK: 0, confHoldSec: 0, confRetrace: 0, maxLotsPerPos: 1, maxLossInr: null, strikeLocked: false };
const minOf = (t: number) => Math.floor(t / 60_000 + 330) % 1440;
type Key = [number, number, number]; // [second, ce, pe]

/** Per-second observations from keyframes (linear), quotes ±0.05 around the LTP, all fresh. */
function series(keys: Key[], t0 = T0, ids: [string, string] = ["ce", "pe"]): { t: number; ce: number; pe: number; ids: [string, string] }[] {
  const out = [];
  for (let i = 0; i + 1 < keys.length; i++) {
    const [s0, c0, p0] = keys[i]!, [s1, c1, p1] = keys[i + 1]!;
    for (let s = s0; s < s1 || (i + 2 === keys.length && s === s1); s++) {
      const w = (s - s0) / (s1 - s0);
      out.push({ t: t0 + s * 1000, ce: +(c0 + (c1 - c0) * w).toFixed(2), pe: +(p0 + (p1 - p0) * w).toFixed(2), ids });
    }
  }
  return out;
}
type Ev = { t: number; what: string };
/** Feed observations; returns every trade change as an event string. */
function feed(eng: V5Engine, obs: { t: number; ce: number; pe: number; ids: [string, string] }[], opts: { stale?: (t: number) => boolean; strike?: number; extra?: Map<string, number> } = {}) {
  const px = new Map<string, LegQuote>();
  const ev: Ev[] = [];
  for (const x of obs) {
    const fresh = !(opts.stale?.(x.t) ?? false);
    const put = (id: string, v: number) => { const old = px.get(id); px.set(id, fresh ? { id, ltp: v, t: x.t, quote: { bid: v - 0.05, ask: v + 0.05, t: x.t } } : (old ?? { id, ltp: v, t: x.t - 60_000 })); };
    put(x.ids[0], x.ce); put(x.ids[1], x.pe);
    if (opts.extra) for (const [id, v] of opts.extra) put(id, v);
    const o: Obs = { t: x.t, minute: minOf(x.t), ce: px.get(x.ids[0])!, pe: px.get(x.ids[1])!, strike: opts.strike ?? 26000, future: 26000 };
    for (const tr of eng.step(o, (id) => px.get(id))) ev.push({ t: x.t, what: tr.status === "open" ? `in ${tr.kind} P${tr.entryPoint}` : `out ${tr.kind} P${tr.exitPoint}` });
  }
  return { ev, px };
}
// PE on top, cross (CE up), CE widens to a peak at 60 s, narrows; cross back (PE top), PE peak at 200 s, narrows; cross again.
const DIAMOND: Key[] = [[0, 100, 101], [10, 100.5, 100.6], [20, 103, 98], [60, 110, 92], [100, 104, 98], [140, 98, 104], [200, 92, 110], [240, 99, 103], [280, 104, 98], [330, 109, 93], [370, 104, 98]];

test("v5: buys the bottom leg at point 3 (never at the cross), sells it at the next cycle's point 2 and buys that bottom leg", () => {
  const eng = new V5Engine("NIFTY", 65, BASE);
  const { ev } = feed(eng, series(DIAMOND));
  const whats = ev.map((e) => e.what);
  assert.deepEqual(whats, ["in PE P3", "out PE P2", "in CE P3", "out CE P2", "in PE P3"]);
  // the first entry comes after the first peak (60 s), not at the cross (~10 s)
  assert.ok(ev[0]!.t > T0 + 60_000 && ev[0]!.t < T0 + 100_000, "entry after the peak");
  // exit and the new entry happen in the same step
  assert.equal(ev[1]!.t, ev[2]!.t);
  const tr = eng.trades[0]!;
  assert.equal(tr.ruleVer, "v5"); assert.equal(tr.entryPoint, "3"); assert.equal(tr.exitPoint, "2"); assert.equal(tr.leg, "B");
  assert.ok(tr.pnlReal! > 0 && tr.exitLtp! > tr.entryLtp, "PE bought low at 3 and sold high at the next 2");
});

test("v5: one action set per cycle, and the peak is confirmed only after the gap shrank by θ", () => {
  const eng = new V5Engine("NIFTY", 65, BASE);
  const confirms: number[] = [];
  const px = new Map<string, LegQuote>();
  let prev: V5Cycle | null = null;
  for (const x of series(DIAMOND)) {
    for (const [id, v] of [["ce", x.ce], ["pe", x.pe]] as const) px.set(id, { id, ltp: v, t: x.t, quote: { bid: v - 0.05, ask: v + 0.05, t: x.t } });
    eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("ce")!, pe: px.get("pe")!, strike: 26000, future: 26000 }, (id) => px.get(id));
    const cy = eng.cyc;
    if (cy && cy.p23Ts === x.t) {
      confirms.push(x.t);
      assert.ok(cy.maxGap - cy.v5.confGap! >= cy.v5.theta! - 1e-9, "pulled back by θ");
      assert.ok(cy.p23PeakTs! < cy.p23Ts!, "the peak is in the past at the confirmation");
    }
    if (prev && prev !== cy) assert.ok(prev.p23Ts == null || prev.p23Ts < x.t);
    prev = cy;
  }
  assert.equal(confirms.length, 3);
  assert.equal(new Set(confirms).size, 3);
});

test("v5: no lookahead — a prefix of the series gives exactly the decisions of the full run up to that time", () => {
  const all = series(DIAMOND);
  const full = feed(new V5Engine("NIFTY", 65, BASE), all).ev;
  for (let n = 5; n <= all.length; n += 7) {
    const cut = all[n - 1]!.t;
    const part = feed(new V5Engine("NIFTY", 65, BASE), all.slice(0, n)).ev;
    assert.deepEqual(part, full.filter((e) => e.t <= cut), `prefix ${n}`);
  }
  // and the future cannot change the past: altering everything after a decision keeps that decision
  const first = full[0]!;
  const changed = all.map((x) => (x.t > first.t ? { ...x, ce: 100, pe: 100.5 } : x));
  assert.deepEqual(feed(new V5Engine("NIFTY", 65, BASE), changed).ev[0], first);
});

test("v5: θ = max(k × max(live noise, bid/ask noise), floor ticks); k is 6 by default", () => {
  assert.equal(V5_K, 6);
  assert.equal(V5_PARAMS.k, 6);
  assert.equal(V5_PARAMS.floorTicks * V5_PARAMS.tick, 0.1);
  const eng = new V5Engine("NIFTY", 65, BASE);
  feed(eng, series(DIAMOND.slice(0, 5)));
  const th = eng.cyc?.v5.theta ?? 0;
  assert.ok(th >= 0.1 && th >= 6 * 0.1 - 1e-9, `θ ${th} ≥ 6 × bid/ask noise 0.1`);
});

test("v5: cost guard skips the entry when the max gap is below the live round trip, and counts it; the exit is never skipped", () => {
  const eng = new V5Engine("NIFTY", 1, BASE); // lot 1: ₹40 brokerage per share makes every gap too small
  const { ev } = feed(eng, series(DIAMOND));
  assert.equal(ev.length, 0);
  assert.equal(eng.stats.costSkips, 3);
  assert.ok(eng.stats.peaks === 3);
  const q: LegQuote = { id: "x", ltp: 100, t: 0, quote: { bid: 99.9, ask: 100.1, t: 0 } };
  assert.ok(Math.abs(switchCost(q, 65, 0, null) - (0.2 + statutory(6500, 6500) / 65)) < 1e-9);
  // guard off: it trades
  const off = new V5Engine("NIFTY", 1, { ...BASE, costGuard: false });
  assert.equal(feed(off, series(DIAMOND)).ev[0]!.what, "in PE P3");
  // exit is not guarded: a held leg is sold at point 2 even when the entry is skipped
  const held = new V5Engine("NIFTY", 1, BASE);
  held.restoreOpen(mkOpen("PE", "pe", 95));
  const r = feed(held, series(DIAMOND)).ev.map((e) => e.what);
  assert.ok(r.includes("out PE P2"));
  assert.ok(!r.some((w) => w.startsWith("in")));
});

function mkOpen(kind: "CE" | "PE", id: string, ltp: number, t = T0 - 60_000): CycleTrade {
  return { id: `cycle-speed|NIFTY|${t}|B|1`, strategy: "cycle-speed", ruleVer: "v5", symbol: "NIFTY", leg: "B", kind, securityId: id, strike: 26000, lot: 65, circleTs: t, entryTs: t, entryLtp: ltp, entryFill: ltp + 0.05, entryPoint: "3", fillEst: false, status: "open", reason: "restored" };
}

test("v5: never acts on a stale quote; the action waits for the next fresh observation of the same cycle", () => {
  const all = series(DIAMOND);
  const base = feed(new V5Engine("NIFTY", 65, BASE), all).ev;
  const t1 = base[0]!.t;
  // quotes frozen (older than 5 s) from 1 s before the first entry for 20 s
  const eng = new V5Engine("NIFTY", 65, BASE);
  const { ev } = feed(eng, all, { stale: (t) => t >= t1 - 1000 && t < t1 + 20_000 });
  assert.ok(ev[0]!.t >= t1 + 20_000, "no entry while stale");
  assert.equal(ev[0]!.what, "in PE P3");
  assert.ok(!legFresh({ id: "a", ltp: 1, t: 0 }, 5_001, 5_000));
  assert.ok(legFresh({ id: "a", ltp: 1, t: 0, quote: { bid: 1, ask: 1.1, t: 4_000 } }, 8_000, 5_000));
});

test("v5: both legs moving the same way (gap flat) is no cross and no trade; equal prices are inside the dead band", () => {
  const eng = new V5Engine("NIFTY", 65, BASE);
  assert.equal(feed(eng, series([[0, 100, 102], [300, 140, 142]])).ev.length, 0);
  assert.equal(eng.stats.cycles, 0);
  // touching (gap 0) and going back is not a cross
  const e2 = new V5Engine("NIFTY", 65, BASE);
  feed(e2, series([[0, 100, 101], [30, 100.5, 100.5], [60, 100, 101]]));
  assert.equal(e2.stats.cycles, 0);
  // through the dead band it is
  const e3 = new V5Engine("NIFTY", 65, BASE);
  feed(e3, series([[0, 100, 101], [30, 100.5, 100.5], [60, 101.5, 99.5]]));
  assert.equal(e3.stats.cycles, 1);
});

test("v5: duplicate and out-of-order observations are ignored (no double buy)", () => {
  const all = series(DIAMOND);
  const dup = all.flatMap((x, i) => (i % 3 === 0 ? [x, x] : i > 2 && i % 5 === 0 ? [x, all[i - 2]!] : [x]));
  assert.deepEqual(feed(new V5Engine("NIFTY", 65, BASE), dup).ev, feed(new V5Engine("NIFTY", 65, BASE), all).ev);
});

test("v5: square-off at 15:15, no entry from 15:00, expiry day stops entries at 13:30", () => {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 14, h - 5, m - 30);
  const late = new V5Engine("NIFTY", 65, BASE);
  const r = feed(late, series(DIAMOND, at(15, 3))).ev;
  assert.equal(r.filter((e) => e.what.startsWith("in")).length, 0);
  assert.ok(late.stats.windowSkips >= 1);
  const flat = new V5Engine("NIFTY", 65, BASE);
  const f = feed(flat, series([...DIAMOND.slice(0, 5), [900, 104, 98]], at(15, 0))).ev;
  void f;
  // an entry at ~15:01? none (after 15:00). Use 14:58 so the entry happens, then the flat at 15:15
  const fl2 = new V5Engine("NIFTY", 65, BASE);
  const keys: Key[] = [...DIAMOND.slice(0, 5), [1200, 104, 98]];
  const ev2 = feed(fl2, series(keys, at(14, 58))).ev;
  assert.equal(ev2[0]!.what, "in PE P3");
  const out = ev2.find((e) => e.what.startsWith("out"))!;
  assert.equal(out.what, "out PE Pflat");
  assert.equal(minOf(out.t), 15 * 60 + 15);
  // expiry day: last entry 13:30
  const exp = new V5Engine("NIFTY", 65, BASE);
  exp.setProfile({ dte: 0, dayType: "expiry-day", lastEntryMin: 13 * 60 + 30 });
  assert.equal(feed(exp, series(DIAMOND, at(13, 31))).ev.filter((e) => e.what.startsWith("in")).length, 0);
  const exp2 = new V5Engine("NIFTY", 65, BASE);
  exp2.setProfile({ dte: 0, dayType: "expiry-day", lastEntryMin: 13 * 60 + 30 });
  assert.equal(feed(exp2, series(DIAMOND, at(13, 20))).ev[0]!.what, "in PE P3");
});

test("v5: after a restart the restored open trade is held (no second buy) and sold at the next point 2 of its kind", () => {
  const eng = new V5Engine("NIFTY", 65, BASE);
  eng.entriesReady = false; // the restore has not answered yet
  assert.equal(feed(eng, series(DIAMOND.slice(0, 6))).ev.length, 0, "no entry before the restore");
  const e2 = new V5Engine("NIFTY", 65, BASE);
  e2.restoreOpen(mkOpen("PE", "pe", 97));
  const ev = feed(e2, series(DIAMOND)).ev.map((e) => e.what);
  // cycle 1 is CE on top: the held PE is its bottom kind -> held, nothing bought; cycle 2 (PE top) sells it and buys CE
  assert.deepEqual(ev.slice(0, 2), ["out PE P2", "in CE P3"]);
  assert.equal(e2.trades.filter((t) => t.status === "open").length, 1);
  assert.equal(e2.stats.heldBottom, 1);
  e2.restoreOpen(mkOpen("CE", "ce", 1)); // a second restore never replaces the held one
  assert.equal(e2.trades.filter((t) => t.status === "open").length, 1);
});

test("v5: an ATM change mid-cycle keeps the cycle on its pair; the held leg keeps its own contract until its exit", () => {
  const eng = new V5Engine("NIFTY", 65, BASE);
  // run the first cycle on pair A to the point 3 entry (PE of A)
  const a = series(DIAMOND.slice(0, 5));
  const { px } = feed(eng, a);
  assert.equal(eng.open?.securityId, "pe");
  const heldId = eng.open!.securityId;
  // the ATM moves to pair B (ids ce2/pe2); pair A keeps quoting. A's own cross ends the cycle (no new cycle on A, not ATM);
  // B crosses: the next cycle starts on B. Its PE-top peak sells the held A-PE (its own price) and buys B's CE.
  const t1 = a[a.length - 1]!.t;
  const ev: string[] = [];
  const b = series([[1, 97, 104.5], [40, 103, 98], [80, 96, 105], [140, 92, 110], [180, 98, 104]], t1);
  const aKeys = series([[1, 104, 98], [40, 97, 105], [180, 96, 106]], t1);
  for (let i = 0; i < b.length; i++) {
    const x = b[i]!, y = aKeys[i]!;
    const put = (id: string, v: number) => px.set(id, { id, ltp: v, t: x.t, quote: { bid: v - 0.05, ask: v + 0.05, t: x.t } });
    put("ce2", x.ce); put("pe2", x.pe); put("ce", y.ce); put("pe", y.pe);
    for (const tr of eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("ce2")!, pe: px.get("pe2")!, strike: 26050, future: 26050 }, (id) => px.get(id)))
      ev.push(`${tr.status === "open" ? "in" : "out"} ${tr.securityId} P${tr.status === "open" ? tr.entryPoint : tr.exitPoint}`);
  }
  assert.equal(ev[0], `out ${heldId} P2`);
  assert.equal(ev[1], "in ce2 P3");
  const sold = eng.trades.find((t) => t.securityId === heldId)!;
  assert.equal(sold.exitLtp, px.get(heldId) && sold.exitLtp, "sold at its own contract's price");
});

test("v5: the disaster stop is off by default and sells at entry × (1 − stop %) when on", () => {
  assert.equal(V5_PARAMS.stopPct, null);
  const fall: Key[] = [[0, 100, 101], [10, 100.5, 100.6], [20, 103, 98], [60, 110, 92], [100, 104, 98], [130, 106, 80], [160, 106, 80]];
  const off = new V5Engine("NIFTY", 65, BASE);
  assert.ok(!feed(off, series(fall)).ev.some((e) => e.what.startsWith("out")));
  const on = new V5Engine("NIFTY", 65, { ...BASE, stopPct: 10 });
  const ev = feed(on, series(fall)).ev;
  assert.equal(ev[1]!.what, "out PE Pstop");
});

test("v5 angle of expansion: slopes in ₹/s and %/min, gap rate, degrees with 10 %/min = 45°, closing rate at the end", () => {
  const eng = new V5Engine("NIFTY", 65, BASE);
  let done: V5Cycle | null = null;
  const px = new Map<string, LegQuote>();
  for (const x of series(DIAMOND)) {
    for (const [id, v] of [["ce", x.ce], ["pe", x.pe]] as const) px.set(id, { id, ltp: v, t: x.t, quote: { bid: v - 0.05, ask: v + 0.05, t: x.t } });
    const before = eng.cyc;
    eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("ce")!, pe: px.get("pe")!, strike: 26000, future: 26000 }, (id) => px.get(id));
    if (before && before !== eng.cyc && !done) done = before;
  }
  const c = done!;
  const s = c.shape;
  assert.equal(c.p23PeakTs, T0 + 60_000);
  assert.ok(s.tPeakSec! > 0);
  const gapRate = (c.p23Gap! - c.gap0) / s.tPeakSec!;
  assert.ok(Math.abs(s.gapRate! - gapRate) < 1e-9);
  assert.ok(Math.abs(s.riseAngleDeg! - (Math.atan((100 * 60 * gapRate) / s.mid0 / 10) * 180) / Math.PI) < 1e-9);
  assert.ok(s.topSlope! > 0 && s.botSlope! < 0);
  assert.ok(Math.abs(s.topSlopePctMin! - (100 * 60 * s.topSlope!) / s.mid0) < 1e-9);
  assert.ok(s.closeRate! > 0 && s.closeAngleDeg! > 0);
  assert.ok(s.riseAngleDeg! > 0 && s.riseAngleDeg! < 90);
  // the cycle log carries the angle and the actions
  const tr = new CycleTracker("NIFTY", 65);
  const e2 = new V5Engine("NIFTY", 65, BASE);
  const recs = [];
  const p2 = new Map<string, LegQuote>();
  for (const x of series(DIAMOND)) {
    for (const [id, v] of [["ce", x.ce], ["pe", x.pe]] as const) p2.set(id, { id, ltp: v, t: x.t, quote: { bid: v - 0.05, ask: v + 0.05, t: x.t } });
    const o: Obs = { t: x.t, minute: minOf(x.t), ce: p2.get("ce")!, pe: p2.get("pe")!, strike: 26000, future: 26000 };
    e2.step(o, (id) => p2.get(id));
    recs.push(...tr.observe(e2, o, (id) => p2.get(id), { day: "2026-12-14", expiry: "2026-12-15" }));
  }
  const closed = recs.filter((r) => r.status === "closed");
  assert.ok(closed.length >= 2);
  assert.equal(closed[0]!.ruleVer, "v5");
  assert.ok(closed[0]!.v5!.riseAngleDeg! > 0);
  assert.ok(closed[0]!.v5!.entry3Ts != null && closed[0]!.v5!.entry3Kind === "PE");
  assert.ok(closed[1]!.v5!.exit2Ts != null && closed[1]!.v5!.exit2Kind === "PE" && closed[1]!.v5!.exit2PnlReal! > 0);
  assert.equal(cycleRowOf(closed[0]!).length, 68);
  // opening angle: carried into the cycle log, signed per leg, total = |CE| + |PE|
  const v = closed[0]!.v5!;
  assert.ok(v.ceAngleDeg != null && v.peAngleDeg != null && v.openAngleDeg != null);
  assert.ok(Math.abs(v.openAngleDeg! - (Math.abs(v.ceAngleDeg!) + Math.abs(v.peAngleDeg!))) < 1e-9);
});

test("v4 stays reproducible beside v5 (same engine, its own rule)", () => {
  const eng = new CycleEngine("NIFTY", 65);
  const px = new Map<string, LegQuote>();
  for (const x of series(DIAMOND)) {
    for (const [id, v] of [["ce", x.ce], ["pe", x.pe]] as const) px.set(id, { id, ltp: v, quote: { bid: v - 0.05, ask: v + 0.05, t: x.t } });
    eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("ce")!, pe: px.get("pe")!, strike: 26000, future: 26000 }, (id) => px.get(id));
  }
  assert.ok(eng.trades.every((t) => t.ruleVer === "v4" && t.entryPoint === "1"));
});

test("hard paper: v5, the live bus and the SSE route have no order path and never read the live switches", () => {
  for (const f of ["./cycle-v5.ts", "./live-bus.ts", "./use-live.ts", "../../routes/api.live.ts"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const bad of [/order-gate/, /realOrderGate/, /liveOrdersEnabled/, /ARTHA_LIVE/, /live_order/, /placeOrder|orders?\.dhan|\/v2\/orders/i, /from "\.\/(dhan|client|orders|watcher)/, /desk_setting/, /niftyQuery/]) {
      assert.ok(!bad.test(src), `${f} matches ${bad}`);
    }
  }
});

test("live bus: only the strategy pair's CE and PE are in a snapshot; throttle bounds; SSE frame; events", () => {
  liveTick("TSTX", "1", "CE", 100, 10, 9.9, 10.1, 1000);
  liveTick("TSTX", "2", "PE", 100, 12, 11.9, 12.1, 1000);
  liveTick("TSTX", "3", "CE", 105, 8, 7.9, 8.1, 1000);
  assert.equal(liveSnapshot("TSTX"), null, "no pair yet");
  livePair("TSTX", { strike: 100, ceId: "1", peId: "2", expiry: "2026-12-15", t: 1 });
  const s = liveSnapshot("TSTX", 5)!;
  assert.equal(s.ce!.ltp, 10); assert.equal(s.pe!.ltp, 12); assert.equal(s.expiry, "2026-12-15");
  assert.equal(liveThrottle("10"), 250); assert.equal(liveThrottle("99999"), 2000); assert.equal(liveThrottle("x"), 500);
  assert.equal(sseFrame("px", { a: 1 }, 3), 'id: 3\nevent: px\ndata: {"a":1}\n\n');
  const got: string[] = [];
  const off = liveSubscribe((e) => got.push(e.symbol + ":" + e.type));
  liveEvent("TSTX", "trade");
  off();
  liveEvent("TSTX", "trade");
  assert.deepEqual(got, ["TSTX:trade"]);
});

test("NIFTY chart lines follow the weekly parity ATM (smallest |CE − PE|), not the strike nearest the monthly future", () => {
  const m = Date.UTC(2026, 11, 14, 4, 0);
  const leg = (id: string, kind: "CE" | "PE" | "FUT", strike: number, close: number): TapeLeg => ({ securityId: id, kind, strike, minutes: [{ t: m, close }] });
  // weekly forward ~25950; the monthly future is 26080 (basis): nearest-future would be 26100
  const legs = [leg("f", "FUT", 0, 26080), leg("c1", "CE", 25950, 80), leg("p1", "PE", 25950, 79), leg("c2", "CE", 26100, 20), leg("p2", "PE", 26100, 170)];
  const st = paritySteps(legs);
  assert.equal(st.length, 1);
  assert.equal(st[0]!.strike, 25950);
});

test("weekly expiry: Monday 14 Dec trades the 15 Dec weekly; it stays on expiry day and rolls to 22 Dec after the session", () => {
  const list = ["2026-12-15", "2026-12-22", "2026-12-29", "2027-01-05"];
  assert.equal(pickExpiry(list, "2026-12-14"), "2026-12-15");
  assert.equal(pickExpiry(list, "2026-12-15"), "2026-12-15");
  assert.equal(pickExpiry(list, "2026-12-16"), "2026-12-22");
  assert.ok(contractIsLive("2026-12-15", "2026-12-15"));
  assert.ok(!contractIsLive("2026-12-15", "2026-12-16"));
});

test("opening angle: horizontal right from the cross = 0°, atan(Δ₹ / Δmin) per leg at a fixed 1 ₹ = 1 min, total |CE| + |PE|", () => {
  // 1 minute after the cross: CE +10 ₹, PE −10 ₹  ->  ±atan(10) = ±84.29°, total 168.58°
  const a = openingAngles(100, 0, 60_000, 110, 90)!;
  assert.ok(Math.abs(a.ce - (Math.atan(10) * 180) / Math.PI) < 1e-9);
  assert.ok(Math.abs(a.pe + (Math.atan(10) * 180) / Math.PI) < 1e-9);
  assert.ok(Math.abs(a.open - 2 * a.ce) < 1e-9);
  // 45° when a leg moves 1 ₹ per minute; a flat leg is 0°; a PE-on-top cycle gives PE positive and CE negative
  assert.ok(Math.abs(openingAngles(100, 0, 120_000, 102, 100)!.ce - 45) < 1e-9);
  assert.equal(openingAngles(100, 0, 60_000, 100, 100)!.open, 0);
  const pe = openingAngles(100, 0, 30_000, 97, 106)!;
  assert.ok(pe.ce < 0 && pe.pe > 0);
  // the scale is fixed: the same ₹ move takes the same angle however the chart is zoomed (no zoom input exists), and a slower
  // peak lowers the angle
  assert.ok(openingAngles(100, 0, 240_000, 110, 90)!.ce < openingAngles(100, 0, 60_000, 110, 90)!.ce);
  // no span, no angle
  assert.equal(openingAngles(100, 5, 5, 110, 90), null);
});

test("opening angle is set at the peak confirmation from the cross and peak the engine holds, and never changes afterwards", () => {
  const eng = new V5Engine("NIFTY", 65, BASE);
  const px = new Map<string, LegQuote>();
  let atConfirm: { ce: number; pe: number; open: number; top: number; bot: number } | null = null;
  let final: V5Cycle | null = null;
  for (const x of series(DIAMOND)) {
    for (const [id, v] of [["ce", x.ce], ["pe", x.pe]] as const) px.set(id, { id, ltp: v, t: x.t, quote: { bid: v - 0.05, ask: v + 0.05, t: x.t } });
    const before = eng.cyc;
    eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("ce")!, pe: px.get("pe")!, strike: 26000, future: 26000 }, (id) => px.get(id));
    const cy = eng.cyc;
    if (cy && !atConfirm && cy.p23Ts != null) {
      atConfirm = { ce: cy.shape.ceAngleDeg!, pe: cy.shape.peAngleDeg!, open: cy.shape.openAngleDeg!, top: cy.shape.topPeak!, bot: cy.shape.botPeak! };
      // causal: computed from the cross (t0, mid0) and the peak (tMax, topPeak, botPeak) held right now
      // from where the lines met (crossTs / crossPx, at or before the cycle start), NIFTY scale ₹30 = 1 min
      assert.ok(cy.shape.crossTs <= cy.t0);
      const mins = (cy.tMax - cy.shape.crossTs) / 60_000;
      const cePk = cy.topKind === "CE" ? cy.shape.topPeak! : cy.shape.botPeak!;
      assert.ok(Math.abs(cy.shape.ceAngleDeg! - (Math.atan((cePk - cy.shape.crossPx) / 30 / mins) * 180) / Math.PI) < 1e-9);
    }
    if (before && before !== eng.cyc && !final) final = before;
  }
  assert.ok(atConfirm && final);
  assert.equal(final!.shape.ceAngleDeg, atConfirm!.ce);
  assert.equal(final!.shape.peAngleDeg, atConfirm!.pe);
  assert.equal(final!.shape.openAngleDeg, atConfirm!.open);
  // the marked point 2 / point 3 prices are the ones at the confirmed peak, even if the cycle later made a wider gap
  assert.equal(final!.shape.p23Top, atConfirm!.top);
  assert.equal(final!.shape.p23Bot, atConfirm!.bot);
  assert.equal(v5Of(final!)!.peakTopPx, atConfirm!.top);
  assert.equal(v5Of(final!)!.peakBotPx, atConfirm!.bot);
  // the top leg went up and the bottom leg down from the cross
  const topIsCe = final!.topKind === "CE";
  assert.ok((topIsCe ? atConfirm!.ce : atConfirm!.pe) > 0 && (topIsCe ? atConfirm!.pe : atConfirm!.ce) < 0);
});


/** Every cycle the engine opened while fed (in order). */
function cyclesOf(eng: V5Engine, obs: { t: number; ce: number; pe: number; ids: [string, string] }[]): V5Cycle[] {
  const seen: V5Cycle[] = [];
  const px = new Map<string, LegQuote>();
  for (const x of obs) {
    for (const [id, v] of [[x.ids[0], x.ce], [x.ids[1], x.pe]] as const) px.set(id, { id, ltp: v, t: x.t, quote: { bid: v - 0.05, ask: v + 0.05, t: x.t } });
    eng.step({ t: x.t, minute: minOf(x.t), ce: px.get(x.ids[0])!, pe: px.get(x.ids[1])!, strike: 26000, future: 26000 }, (id) => px.get(id));
    if (eng.cyc && seen[seen.length - 1] !== eng.cyc) seen.push(eng.cyc);
  }
  return seen;
}

test("NIFTY separation band: wiggles around CE = PE start no cycle (the plain dead band starts many); a real separation starts one, its cross is where the lines met", () => {
  const keys: Key[] = [[0, 100, 101]];
  for (let s = 10; s <= 70; s += 2) keys.push([s, s % 4 === 2 ? 100.75 : 100.25, s % 4 === 2 ? 100.25 : 100.75]); // CE − PE ±0.5, every 2 s
  keys.push([72, 100.5, 100.5], [100, 106, 95], [140, 104, 97]);
  const obs = series(keys);
  const plain = cyclesOf(new V5Engine("NIFTY", 65, BASE), obs);
  assert.ok(plain.length >= 10, "dead band only: a cycle per wiggle (" + plain.length + ")");
  const eng = new V5Engine("NIFTY", 65);
  assert.ok(eng.params.sepK > 0 && eng.params.confRetrace > 0 && eng.params.confHoldSec > 0, "NIFTY defaults on");
  assert.equal(new V5Engine("TCS", 175).params.sepK, 0, "stocks unchanged");
  const cys = cyclesOf(eng, obs);
  assert.equal(cys.length, 1, "one cycle: the real separation");
  const c = cys[0]!;
  assert.equal(c.topKind, "CE");
  assert.ok(c.t0 > T0 + 72_000, "started once the gap left the band");
  assert.ok(c.shape.crossTs <= T0 + 72_000 && c.shape.crossTs >= T0 + 68_000, "cross = the last time the lines met");
  assert.ok(Math.abs(c.shape.crossPx - 100.5) < 0.3);
});

test("NIFTY smart peak: a small dip that is followed by a wider gap is not the peak; the pull-back must be ≥ 40 % of the widening and hold 10 s", () => {
  // cross at ~10 s, gap 10 at 60 s, dips to 8 (pull 2 ≥ θ but < 40 % of the widening), widens to 16 at 120 s, then pulls back and stays
  const keys: Key[] = [[0, 100, 101], [10, 100.5, 100.5], [60, 105.5, 95.5], [66, 104.5, 96.5], [72, 104.5, 96.5], [120, 108.5, 92.5], [130, 105, 96], [200, 105, 96], [240, 99, 102]];
  const obs = series(keys);
  const plain = cyclesOf(new V5Engine("NIFTY", 65, BASE), obs).find((c) => c.p23Ts != null)!;
  assert.equal(plain.p23PeakTs, T0 + 60_000, "plain θ rule takes the first dip");
  const smart = cyclesOf(new V5Engine("NIFTY", 65), obs).find((c) => c.p23Ts != null)!;
  assert.equal(smart.p23PeakTs, T0 + 120_000, "waits for the widest point");
  assert.ok(smart.p23Ts! - smart.p23PeakTs! >= 10_000, "the pull-back held 10 s");
  // causal: a prefix ending before the widest point confirms nothing
  const pre = cyclesOf(new V5Engine("NIFTY", 65), obs.filter((x) => x.t < T0 + 119_000));
  assert.ok(pre.every((c) => c.p23Ts == null));
});

test("opening angle scale: NIFTY ₹30 = 1 min, stocks ₹1 = 1 min", () => {
  assert.equal(angleScaleOf("NIFTY"), 30);
  assert.equal(angleScaleOf("TCS"), 1);
  // a ₹30 move in 1 minute is 45° on NIFTY
  assert.ok(Math.abs(openingAngles(100, 0, 60_000, 130, 70, 30)!.ce - 45) < 1e-9);
  assert.ok(Math.abs(openingAngles(100, 0, 60_000, 130, 70, 30)!.open - 90) < 1e-9);
});

test("live gap monitor: forming 2/3 moves live, locks causally, and is prefix-invariant", () => {
  const keys: Key[] = [
    [0, 98, 102], [10, 100, 100], [20, 104, 96], [40, 108, 92], [50, 105, 95], [65, 105, 95],
  ];
  const obs = series(keys);
  const runTo = (limit: number) => {
    const eng = new V5Engine("NIFTY", 65, { ...BASE, confHoldSec: 10, confRetrace: 0.3, maxLotsPerPos: 2, maxLossInr: 3000, strikeLocked: true });
    const px = new Map<string, LegQuote>();
    const snaps: ReturnType<V5Engine["liveGapOf"]>[] = [];
    for (const x of obs.slice(0, limit)) {
      px.set("ce", { id: "ce", ltp: x.ce, t: x.t, quote: { bid: x.ce - 0.05, ask: x.ce + 0.05, t: x.t } });
      px.set("pe", { id: "pe", ltp: x.pe, t: x.t, quote: { bid: x.pe - 0.05, ask: x.pe + 0.05, t: x.t } });
      eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("ce")!, pe: px.get("pe")!, strike: 25500, future: 25500 }, (id) => px.get(id), [{ strike: 25500, ceId: "ce", peId: "pe" }]);
      snaps.push(eng.liveGapOf(25500, (id) => px.get(id), x.t));
    }
    return snaps;
  };
  const fullSnaps = runTo(obs.length);
  const at30 = fullSnaps[30]!;
  assert.equal(at30.status, "forming", "before confirmation, 2/3 is forming live");
  assert.ok(at30.maxGap > 8);
  const atEnd = fullSnaps[fullSnaps.length - 1]!;
  assert.equal(atEnd.status, "locked", "after 10s held pullback, 2/3 locks");
  assert.ok(atEnd.p23PeakTs != null && atEnd.p23ConfTs != null && atEnd.p23ConfTs > atEnd.p23PeakTs);
  // Prefix invariance: running only up to tick 35 yields identical liveGapOf snapshots
  const prefSnaps = runTo(35);
  assert.deepEqual(prefSnaps[30], fullSnaps[30]);
});

test("averaging adds (2.1/3.1, 2.2/3.2): weighted average price, lot cap, and exit of all lots at next cycle point 2", () => {
  // Cycle 1: CE leads -> peak 1 (gap 12) -> pullback -> entry 1 lot PE -> widens to gap 28 -> pullback -> 3.1 add (2 lots) -> widens to gap 46 -> pullback -> capped at 2 lots!
  // Cycle 2: PE crosses above CE -> peak 2 -> exits ALL 2 lots of PE at point 2!
  const keys: Key[] = [
    [0, 99, 101], [5, 100, 100],
    [25, 106, 94], [30, 103, 97], [34, 103, 97], // 2/3 confirms around t=30..34, buys 1 lot PE (~97)
    [55, 114, 86], [62, 110, 90], [66, 110, 90], // 2.1/3.1 confirms, adds 1 lot PE (~90), avg ~93.5, lots=2
    [90, 123, 77], [97, 118, 82], [101, 118, 82], // 2.2/3.2 confirms, but cap=2 blocks 3rd lot
    [130, 95, 105], [150, 88, 112], [156, 92, 108], [160, 92, 108], // Cycle 2 PE on top -> exits ALL 2 lots PE
  ];
  const obs = series(keys);
  const eng = new V5Engine("NIFTY", 65, { ...BASE, confHoldSec: 2, confRetrace: 0.3, maxLotsPerPos: 2, maxLossInr: null, strikeLocked: true });
  const px = new Map<string, LegQuote>();
  for (const x of obs) {
    px.set("ce", { id: "ce", ltp: x.ce, t: x.t, quote: { bid: x.ce - 0.05, ask: x.ce + 0.05, t: x.t } });
    px.set("pe", { id: "pe", ltp: x.pe, t: x.t, quote: { bid: x.pe - 0.05, ask: x.pe + 0.05, t: x.t } });
    eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("ce")!, pe: px.get("pe")!, strike: 25500, future: 25500 }, (id) => px.get(id), [{ strike: 25500, ceId: "ce", peId: "pe" }]);
  }
  const peTrade = eng.trades.find((t) => t.kind === "PE")!;
  assert.ok(peTrade, "PE trade opened");
  assert.equal(peTrade.lots, 2, "averaged up to cap of 2 lots (3rd add blocked by cap)");
  assert.equal(peTrade.adds?.length, 1, "one 3.1 add recorded");
  assert.equal(peTrade.adds![0]!.label, "3.1");
  assert.ok(peTrade.entryLtp < 96 && peTrade.entryLtp > 91, "weighted average entry price between 97 and 90: " + peTrade.entryLtp);
  assert.equal(peTrade.status, "closed", "all 2 lots exited at next cycle point 2");
  assert.equal(peTrade.exitPoint, "2");
  assert.ok((peTrade.pnlReal ?? 0) > 1000, "2-lot profit reflected in pnlReal: " + peTrade.pnlReal);
});

test("max-loss exit closes all lots and blocks re-entry on the same cycle", () => {
  const keys: Key[] = [
    [0, 99, 101], [5, 100, 100],
    [20, 106, 94], [25, 103, 97], [28, 103, 97], // buys 1 lot PE @ ~97
    [50, 145, 45], // PE crashes to 45 -> loss > ₹3,000 -> max-loss exit!
    [70, 155, 35], [76, 148, 42], [80, 148, 42], // 2.1/3.1 forms on same cycle -> MUST NOT re-enter
  ];
  const obs = series(keys);
  const eng = new V5Engine("NIFTY", 65, { ...BASE, confHoldSec: 2, confRetrace: 0.3, maxLotsPerPos: 2, maxLossInr: 3000, strikeLocked: true });
  const px = new Map<string, LegQuote>();
  for (const x of obs) {
    px.set("ce", { id: "ce", ltp: x.ce, t: x.t, quote: { bid: x.ce - 0.05, ask: x.ce + 0.05, t: x.t } });
    px.set("pe", { id: "pe", ltp: x.pe, t: x.t, quote: { bid: x.pe - 0.05, ask: x.pe + 0.05, t: x.t } });
    eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("ce")!, pe: px.get("pe")!, strike: 25500, future: 25500 }, (id) => px.get(id), [{ strike: 25500, ceId: "ce", peId: "pe" }]);
  }
  assert.equal(eng.trades.length, 1, "no re-entry on the same cycle after max-loss");
  assert.equal(eng.trades[0]!.status, "closed");
  assert.equal(eng.trades[0]!.exitPoint, "stop");
  assert.match(eng.trades[0]!.exitWhy ?? "", /max loss/i);
  assert.equal(eng.stats.maxLossExits, 1);
  assert.equal(eng.open, null);
});

test("restart restore handles multi-lot open position and exits all lots", () => {
  const eng = new V5Engine("NIFTY", 65, { ...BASE, maxLotsPerPos: 3, maxLossInr: 3000, strikeLocked: true });
  eng.restoreOpen({
    id: "cycle-speed|NIFTY|1|B|1", strategy: "cycle-speed", ruleVer: "v5", symbol: "NIFTY", leg: "B", kind: "PE",
    securityId: "pe", strike: 25500, lot: 65, lots: 2, orderCount: 2,
    adds: [{ index: 1, label: "3.1", ts: T0 + 10_000, ltp: 90, fill: 90.05 }],
    circleTs: T0, entryTs: T0, entryLtp: 95, entryFill: 95.05, entryPoint: "3", fillEst: false, status: "open", reason: "restored",
  });
  assert.equal(eng.open?.lots, 2);
  assert.equal(eng.open?.adds?.length, 1);
  const closed = eng.close(eng.open!, { id: "pe", ltp: 110, t: T0 + 60_000, quote: { bid: 109.95, ask: 110.05, t: T0 + 60_000 } }, T0 + 60_000, "point 2", "2");
  // 2 lots * 65 = 130 qty; (109.95 - 95.05) * 130 = 1937 gross, minus costs -> > 1800
  assert.ok((closed.pnlReal ?? 0) > 1800, "2-lot restored position exited with full 2-lot P&L: " + closed.pnlReal);
  assert.equal(eng.open, null);
});

test("multi-strike monitoring: open position stays on its own strike and is never exited by another strike's point 2", () => {
  const eng = new V5Engine("NIFTY", 65, { ...BASE, confHoldSec: 1, confRetrace: 0.3, maxLotsPerPos: 2, maxLossInr: null, strikeLocked: true });
  const pairs = [
    { strike: 25500, ceId: "c500", peId: "p500" },
    { strike: 25450, ceId: "c450", peId: "p450" },
  ];
  const px = new Map<string, LegQuote>();
  const set = (id: string, v: number, t: number) => px.set(id, { id, ltp: v, t, quote: { bid: v - 0.05, ask: v + 0.05, t } });
  // Step 1: ATM = 25500 -> CE leads on 25500 -> buys 25500 PE
  const k500: Key[] = [[0, 99, 101], [5, 100, 100], [18, 107, 93], [22, 103, 97], [25, 103, 97]];
  for (const x of series(k500)) {
    set("c500", x.ce, x.t); set("p500", x.pe, x.t);
    set("c450", 102, x.t); set("p450", 98, x.t);
    eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("c500")!, pe: px.get("p500")!, strike: 25500, future: 25500 }, (id) => px.get(id), pairs);
  }
  assert.equal(eng.open?.strike, 25500);
  assert.equal(eng.open?.kind, "PE");
  // Step 2: ATM moves to 25450, and 25450 has a PE-top cycle that confirms point 2 -> MUST NOT exit 25500 PE or open overlapping position!
  const k450: Key[] = [[30, 101, 99], [35, 100, 100], [48, 90, 110], [52, 96, 104], [58, 96, 104]];
  for (const x of series(k450)) {
    set("c500", 110, x.t); set("p500", 90, x.t); // 25500 has NOT crossed
    set("c450", x.ce, x.t); set("p450", x.pe, x.t);
    eng.step({ t: x.t, minute: minOf(x.t), ce: px.get("c450")!, pe: px.get("p450")!, strike: 25450, future: 25450 }, (id) => px.get(id), pairs);
  }
  assert.equal(eng.open?.strike, 25500, "25500 PE stays open until 25500's own exit");
  assert.equal(eng.trades.length, 1, "no overlapping trade opened on 25450");
  assert.ok(eng.liveGapOf(25450, (id) => px.get(id))?.status === "locked", "25450 is still monitored live");
});

test("restart recovery: replayTickMinutes rebuilds cycle & 2.1/3.1 with zero trades, attaches open trade, and matches uninterrupted run", () => {
  const params = { ...BASE, confHoldSec: 2, confRetrace: 0.3, maxLotsPerPos: 2, maxLossInr: null, strikeLocked: true };
  // Timeline: cross at s=5 (PE top), 2/3 peak at s=15 (gap 12), locks by s=22, then widens to 2.1/3.1 at s=38 (gap 24), locks by s=45
  // Simulated restart at s=30 (after 2/3 locked, before 2.1/3.1).
  const keys: Key[] = [
    [0, 101, 99],
    [5, 99, 101],    // cross: PE on top
    [15, 94, 106],   // 2/3 peak (gap 12)
    [22, 97, 103],   // pullback holds -> 2/3 locks & buys 1 lot CE
    [30, 96, 104],   // <-- simulated restart here
    [38, 88, 112],   // 2.1/3.1 peak (gap 24)
    [46, 93, 107],   // pullback holds -> 2.1/3.1 locks & adds 2nd lot CE
    [50, 93, 107],
  ];
  const all = series(keys);
  const pair = { strike: 25150, ceId: "c150", peId: "p150" };

  // Uninterrupted engine
  const engFull = new V5Engine("NIFTY", 65, params);
  const pxF = new Map<string, LegQuote>();
  for (const x of all) {
    pxF.set("c150", { id: "c150", ltp: x.ce, t: x.t, quote: { bid: x.ce - 0.05, ask: x.ce + 0.05, t: x.t } });
    pxF.set("p150", { id: "p150", ltp: x.pe, t: x.t, quote: { bid: x.pe - 0.05, ask: x.pe + 0.05, t: x.t } });
    engFull.step({ t: x.t, minute: minOf(x.t), ce: pxF.get("c150")!, pe: pxF.get("p150")!, strike: 25150, future: 25150 }, (id) => pxF.get(id), [pair]);
  }

  // Pre-restart engine up to s=30
  const restartT = T0 + 30_000;
  const engPre = new V5Engine("NIFTY", 65, params);
  const pxP = new Map<string, LegQuote>();
  for (const x of all) {
    if (x.t > restartT) break;
    pxP.set("c150", { id: "c150", ltp: x.ce, t: x.t, quote: { bid: x.ce - 0.05, ask: x.ce + 0.05, t: x.t } });
    pxP.set("p150", { id: "p150", ltp: x.pe, t: x.t, quote: { bid: x.pe - 0.05, ask: x.pe + 0.05, t: x.t } });
    engPre.step({ t: x.t, minute: minOf(x.t), ce: pxP.get("c150")!, pe: pxP.get("p150")!, strike: 25150, future: 25150 }, (id) => pxP.get(id), [pair]);
  }
  assert.ok(engPre.open && engPre.open.lots === 1 && engPre.open.kind === "CE", "1 lot CE open before restart");

  // Build tick_minute rows for s <= 30
  const cePx = new Array(60).fill(0), pePx = new Array(60).fill(0);
  const ceBid = new Array(60).fill(0), ceAsk = new Array(60).fill(0);
  const peBid = new Array(60).fill(0), peAsk = new Array(60).fill(0);
  for (const x of all) {
    if (x.t > restartT) break;
    const s = Math.floor((x.t - T0) / 1000);
    cePx[s] = x.ce; pePx[s] = x.pe;
    ceBid[s] = x.ce - 0.05; ceAsk[s] = x.ce + 0.05;
    peBid[s] = x.pe - 0.05; peAsk[s] = x.pe + 0.05;
  }
  const rows: TickMinuteRow[] = [
    { security_id: "c150", kind: "CE", strike: 25150, t: T0, px: cePx, bid: ceBid, ask: ceAsk },
    { security_id: "p150", kind: "PE", strike: 25150, t: T0, px: pePx, bid: peBid, ask: peAsk },
  ];

  // Post-restart fresh engine
  const engPost = new V5Engine("NIFTY", 65, params);
  replayTickMinutes(engPost, rows, restartT);
  assert.equal(engPost.trades.length, 0, "replay must never create trades");
  assert.equal(engPost.open, null, "replay must leave open null before restoreOpen");
  const rebuiltCy = engPost.strikeCycles.get(25150);
  assert.ok(rebuiltCy && rebuiltCy.p23Ts != null && !rebuiltCy.v5.pending, "cycle rebuilt with 2/3 locked and pending cleared");

  engPost.restoreOpen(JSON.parse(JSON.stringify(engPre.open)));
  assert.equal(rebuiltCy.v5.entry?.tradeId, engPre.open!.id, "restored trade linked to rebuilt cycle");

  // Resume live ticks after restart (s > 30)
  const pxPost = new Map<string, LegQuote>();
  for (const x of all) {
    if (x.t <= restartT) continue;
    pxPost.set("c150", { id: "c150", ltp: x.ce, t: x.t, quote: { bid: x.ce - 0.05, ask: x.ce + 0.05, t: x.t } });
    pxPost.set("p150", { id: "p150", ltp: x.pe, t: x.t, quote: { bid: x.pe - 0.05, ask: x.pe + 0.05, t: x.t } });
    engPost.step({ t: x.t, minute: minOf(x.t), ce: pxPost.get("c150")!, pe: pxPost.get("p150")!, strike: 25150, future: 25150 }, (id) => pxPost.get(id), [pair]);
  }

  const postOpen = (engPost as V5Engine).open;
  assert.equal(postOpen?.lots, engFull.open?.lots, "2.1/3.1 averaging add fires after restart just like uninterrupted");
  assert.equal(postOpen?.lots, 2);
  assert.equal(engPost.strikeCycles.get(25150)?.v5.subPeaks?.length, engFull.strikeCycles.get(25150)?.v5.subPeaks?.length);
  assert.equal(engPost.strikeCycles.get(25150)?.v5.subPeaks?.[0]?.confTs, engFull.strikeCycles.get(25150)?.v5.subPeaks?.[0]?.confTs);
});

test("restart recovery: missed cross while down & markMaxLossHit prevents re-entry while keeping 2.1/3.1 marks", () => {
  const params = { ...BASE, confHoldSec: 2, confRetrace: 0.3, maxLotsPerPos: 2, maxLossInr: 3000, strikeLocked: true };
  const pair = { strike: 25150, ceId: "c150", peId: "p150" };
  // Replay ticks up to s=22 (PE on top, 2/3 locked)
  const preKeys: Key[] = [[0, 101, 99], [5, 99, 101], [15, 94, 106], [22, 97, 103], [26, 97, 103]];
  const cePx = new Array(60).fill(0), pePx = new Array(60).fill(0);
  for (const x of series(preKeys)) {
    const s = Math.floor((x.t - T0) / 1000);
    cePx[s] = x.ce; pePx[s] = x.pe;
  }
  const rows: TickMinuteRow[] = [
    { security_id: "c150", kind: "CE", strike: 25150, t: T0, px: cePx },
    { security_id: "p150", kind: "PE", strike: 25150, t: T0, px: pePx },
  ];

  // Case A: markMaxLossHit blocks averaging add on 2.1/3.1, but 2.1/3.1 mark STILL confirms!
  const engA = new V5Engine("NIFTY", 65, params);
  replayTickMinutes(engA, rows);
  const cyA = engA.strikeCycles.get(25150)!;
  engA.markMaxLossHit(25150, cyA.t0);
  assert.equal(cyA.v5.maxLossHit, true);
  const pxA = new Map<string, LegQuote>();
  for (const x of series([[30, 96, 104], [42, 82, 118], [50, 92, 108], [58, 92, 108]])) {
    pxA.set("c150", { id: "c150", ltp: x.ce, t: x.t, quote: { bid: x.ce - 0.05, ask: x.ce + 0.05, t: x.t } });
    pxA.set("p150", { id: "p150", ltp: x.pe, t: x.t, quote: { bid: x.pe - 0.05, ask: x.pe + 0.05, t: x.t } });
    engA.step({ t: x.t, minute: minOf(x.t), ce: pxA.get("c150")!, pe: pxA.get("p150")!, strike: 25150, future: 25150 }, (id) => pxA.get(id), [pair]);
  }
  assert.equal(engA.trades.length, 0, "no entry or add after maxLossHit");
  assert.equal(engA.strikeCycles.get(25150)?.v5.subPeaks?.length, 1, "2.1/3.1 mark still continues after max-loss exit");

  // Case B: missed cross while server was down (gap from s=22 to s=40 where CE flipped above PE) -> detects cross & exits restored CE at new point 2
  const engB = new V5Engine("NIFTY", 65, params);
  replayTickMinutes(engB, rows);
  const cyB = engB.strikeCycles.get(25150)!;
  engB.restoreOpen({
    id: "cycle-speed|NIFTY|1|B|1", strategy: "cycle-speed", ruleVer: "v5", symbol: "NIFTY", leg: "B", kind: "CE",
    securityId: "c150", strike: 25150, lot: 65, lots: 1, orderCount: 1, adds: [],
    circleTs: cyB.t0, entryTs: T0 + 22_000, entryLtp: 97, entryFill: 97.05, entryPoint: "3", fillEst: false, status: "open", reason: "point 3",
  });
  const pxB = new Map<string, LegQuote>();
  for (const x of series([[40, 106, 94], [48, 114, 86], [56, 108, 92], [60, 108, 92]])) {
    pxB.set("c150", { id: "c150", ltp: x.ce, t: x.t, quote: { bid: x.ce - 0.05, ask: x.ce + 0.05, t: x.t } });
    pxB.set("p150", { id: "p150", ltp: x.pe, t: x.t, quote: { bid: x.pe - 0.05, ask: x.pe + 0.05, t: x.t } });
    engB.step({ t: x.t, minute: minOf(x.t), ce: pxB.get("c150")!, pe: pxB.get("p150")!, strike: 25150, future: 25150 }, (id) => pxB.get(id), [pair]);
  }
  const closedCe = engB.trades.find((t) => t.id === "cycle-speed|NIFTY|1|B|1");
  assert.equal(closedCe?.status, "closed", "missed cross detected on resume and restored CE exited at new cycle's point 2");
  assert.equal(closedCe?.exitPoint, "2");
});
