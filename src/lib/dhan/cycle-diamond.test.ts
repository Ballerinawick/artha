import { test } from "node:test";
import assert from "node:assert/strict";
import { CycleEngine, CYCLE_TUNE, RULE_VER, confirmFrac, dayProfile, deadBand, median, percentile, smallFloorPct, V3_PARAMS, V4_PARAMS, DEFAULT_PARAMS, type LegQuote, type Obs } from "./cycle-speed.ts";
import { CycleTracker, type CycleRec } from "./cycle-log.ts";

// v2 "diamond": 1 = cross (buy the rising leg), 2/3 = max gap (sell it, buy the other), 4/1 = next cross.
const T0 = Date.UTC(2026, 11, 9, 4, 30); // 10:00 IST
const minOf = (t: number) => Math.floor(t / 60_000 + 330) % 1440;
type Key = { s: number; a: [number, number]; b?: [number, number]; atm?: 1 | 2; f?: number };

/** Per-second linear interpolation of two strikes' CE/PE (pair 1: ce1/pe1 at 2700, pair 2: ce2/pe2 at 2720). */
function drive(eng: CycleEngine, keys: Key[], t0 = T0, tracker?: CycleTracker) {
  const px = new Map<string, number>();
  let now = t0;
  const recs = new Map<string, CycleRec>();
  const priceOf = (id: string): LegQuote | undefined => { const ltp = px.get(id); return ltp == null ? undefined : { id, ltp, quote: { bid: ltp - 0.05, ask: ltp + 0.05, t: now } }; };
  for (let i = 0; i + 1 < keys.length; i++) {
    const k0 = keys[i]!, k1 = keys[i + 1]!;
    for (let s = k0.s; s < k1.s || (i + 2 === keys.length && s === k1.s); s++) {
      const w = (s - k0.s) / (k1.s - k0.s);
      now = t0 + s * 1000;
      px.set("ce1", k0.a[0] + (k1.a[0] - k0.a[0]) * w); px.set("pe1", k0.a[1] + (k1.a[1] - k0.a[1]) * w);
      const b0 = k0.b ?? k0.a, b1 = k1.b ?? k1.a;
      px.set("ce2", b0[0] + (b1[0] - b0[0]) * w); px.set("pe2", b0[1] + (b1[1] - b0[1]) * w);
      const two = (k0.atm ?? 1) === 2;
      const o: Obs = { t: now, minute: minOf(now), ce: priceOf(two ? "ce2" : "ce1")!, pe: priceOf(two ? "pe2" : "pe1")!, strike: two ? 2720 : 2700, future: (k0.f ?? 2710) + ((k1.f ?? 2710) - (k0.f ?? 2710)) * w };
      eng.step(o, priceOf);
      if (tracker) for (const r of tracker.observe(eng, o, priceOf, { day: "2026-12-09", expiry: "2026-12-29" })) recs.set(r.id, r);
    }
  }
  return [...recs.values()].sort((x, y) => x.startTs - y.startTs);
}

const DIAMOND: Key[] = [
  { s: 0, a: [100, 103] },
  { s: 5, a: [104, 100] }, // the cross (point 1): CE goes on top
  { s: 125, a: [116, 92] }, // widest gap 24 (point 2/3)
  { s: 145, a: [108, 97] }, // pulled back 13 > 35 % of 24: switch CE -> PE
  { s: 200, a: [100, 110] }, // PE crosses on top: point 4, and the next point 1
  { s: 230, a: [99, 112] },
];

test("v3: 1 buys the rising leg at the cross (no delay), 2 sells at the max gap and stays flat, the next cross is the new 1", () => {
  const eng = new CycleEngine("TCS", 225, V3_PARAMS);
  drive(eng, DIAMOND);
  const [a, b, a2] = eng.trades;
  assert.equal(eng.trades.length, 2, JSON.stringify(eng.trades.map((t) => [t.leg, t.kind, t.entryPoint, t.exitPoint])));
  // 1: the first second CE leads by the dead band
  assert.equal(a!.leg, "A"); assert.equal(a!.kind, "CE"); assert.equal(a!.entryPoint, "1");
  assert.equal(a!.entryTs, a!.circleTs, "no +60 s delay");
  assert.ok(a!.entryTs - T0 <= 5000);
  // 2: sell CE at the confirmed max gap, and stay FLAT (no point-3 buy) until the next cross
  assert.equal(a!.exitPoint, "2"); assert.equal(a!.exitWhy, "point-2");
  assert.ok(a!.exitTs! > T0 + 125_000 && a!.exitTs! < T0 + 145_000, "confirmed after the peak, within the pull-back");
  assert.ok(a!.exitLtp! > a!.entryLtp, "sold the CE near its peak");
  // 4/1: the next cross (PE on top) is the new point 1: buy PE there
  assert.ok(b, "a new point 1 at the next cross");
  assert.equal(b!.entryPoint, "1"); assert.equal(b!.kind, "PE");
  assert.ok(b!.entryTs > a!.exitTs! && b!.entryTs >= T0 + 145_000, "entered at the next cross, after being flat");
  assert.equal(a2, undefined);
  assert.ok(eng.trades.every((t) => t.leg === "A" && t.entryPoint === "1"), "only point-1 buys");
  for (const t of eng.trades) { assert.equal(t.ruleVer, RULE_VER); assert.equal(t.strategy, "cycle-speed"); }
  assert.ok(Math.abs(a!.pnlApp! - ((a!.exitLtp! - a!.entryLtp) * 225 - 60)) < 1e-9);
  assert.ok(Math.abs(a!.pnlReal! - ((a!.exitFill! - a!.entryFill) * 225 - a!.costReal!)) < 1e-9);
});

test("cross dead band: tick flicker inside max(₹0.10, 0.3 % of premium) is not a cross", () => {
  assert.equal(deadBand(100, 100), 0.3);
  assert.equal(deadBand(10, 10), 0.1);
  const eng = new CycleEngine("TCS", 225, V3_PARAMS);
  drive(eng, [{ s: 0, a: [100, 101] }, { s: 10, a: [100, 100.8] }, { s: 11, a: [100.2, 100] }, { s: 12, a: [99.9, 100] }, { s: 13, a: [100.25, 100] }, { s: 30, a: [99.5, 100.5] }]);
  assert.equal(eng.cyc, null);
  assert.equal(eng.trades.length, 0);
});

test("no speed filter: the cross is bought even when the future moves against it", () => {
  const eng = new CycleEngine("TCS", 225, V3_PARAMS);
  drive(eng, [{ s: 0, a: [100, 103] }, { s: 5, a: [104, 100] }, { s: 20, a: [104, 100] }]);
  assert.equal(eng.trades.length, 1);
  assert.equal(eng.cyc!.skipped, undefined);
});

test("an ATM change never resets the cycle: point 4 comes from the cycle's own pair, the next 1 from a real cross on the new ATM pair", () => {
  const eng = new CycleEngine("TCS", 225, V3_PARAMS);
  const recs = drive(eng, [
    { s: 0, a: [100, 103], b: [92, 111] },
    { s: 5, a: [104, 100], b: [95, 108] }, // cross on 2700: point 1
    { s: 60, a: [108, 97], b: [99, 105], atm: 2 }, // ATM moves to 2720 (its PE still on top): the 2700 cycle keeps running
    { s: 120, a: [99, 104], b: [92, 111], atm: 2 }, // the 2700 pair crosses back: point 4 (2720 has not crossed: no new point 1)
    { s: 180, a: [99, 104], b: [92, 111], atm: 2 },
    { s: 240, a: [99, 104], b: [104, 99], atm: 2 }, // a real cross on 2720: the next point 1 there
    { s: 260, a: [99, 104], b: [105, 98], atm: 2 },
    ], T0, new CycleTracker("TCS", 225));
  const first = eng.trades[0]!;
  assert.equal(first.strike, 2700); assert.equal(first.securityId, "ce1");
  // v3: the CE was already sold at point 2, so the cross at ~120 s on 2700 ends the cycle (flat) with no exit trade
  assert.equal(first.exitPoint, "2");
  assert.ok(first.exitTs! > T0 + 60_000, "not closed by the ATM move");
  assert.ok(!eng.trades.some((t) => t.exitPoint === "4"));
  const next = eng.trades.filter((t) => t.entryPoint === "1").at(-1)!;
  assert.equal(next.strike, 2720); assert.equal(next.kind, "CE");
  assert.ok(next.entryTs > T0 + 180_000, "waits for a real cross on the new pair");
  const c = recs[0]!;
  assert.equal(c.endReason, "point-4"); assert.equal(c.strike, 2700);
  assert.ok(c.p4Ts! > T0 + 60_000 && c.p4Ts! <= T0 + 120_000, "cycle ends at the 2700 cross-back, after the ATM move");
});

test("2/3 fraction adapts to the instrument's gap history; small floor = 0.5 × median", () => {
  const hist = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(median(hist), 5.5);
  assert.equal(percentile(hist, 0.5), 0);
  assert.equal(percentile(hist, 10), 1);
  assert.equal(confirmFrac(hist, 0.5), CYCLE_TUNE.confHi); // small for this instrument: wait for a big pull-back
  assert.ok(Math.abs(confirmFrac(hist, 20) - CYCLE_TUNE.confLo) < 1e-12); // largest seen: confirm fast
  assert.ok(confirmFrac(hist, 5.5) < 0.4 && confirmFrac(hist, 5.5) > 0.3);
  assert.equal(confirmFrac([1, 2], 9), CYCLE_TUNE.confDefault); // < 5 cycles of history
  assert.equal(smallFloorPct(hist, 100, 225), 2.75);
  assert.ok(smallFloorPct([], 100, 225) > 2 && smallFloorPct([], 100, 225) < 5); // 2 round-trip costs
});

test("2/3 waits longer when the gap is small for this instrument, and confirms sooner when it is large", () => {
  const path: Key[] = [{ s: 0, a: [100, 103] }, { s: 5, a: [104, 100] }, { s: 65, a: [110, 96] }, { s: 125, a: [100, 103] }];
  const exitAt = (hist: number[]) => { const e = new CycleEngine("TCS", 225, V3_PARAMS); e.seedHistory(hist); drive(e, path); return e.trades[0]!.exitTs!; };
  const big = exitAt([2, 3, 4, 5, 6, 7, 8, 9]); // 14 ₹ ≈ 13.7 %: above all history -> 20 % pull-back
  const small = exitAt([20, 25, 30, 35, 40, 45, 50, 55]); // 13.7 % is below all history: floor 18.75 % never met -> no switch
  assert.ok(big < T0 + 85_000, "large gap: quick confirmation");
  const e = new CycleEngine("TCS", 225, V3_PARAMS); e.seedHistory([20, 25, 30, 35, 40, 45, 50, 55]); drive(e, path);
  assert.equal(e.trades[0]!.exitPoint, "4", "small for this instrument: held to the next cross, no switch on noise");
  assert.ok(small > big);
});

test("skip-small memory: after a short, shallow cycle the next point 1 is not bought, and nothing is bought at the expansion", () => {
  const eng = new CycleEngine("TCS", 225, V3_PARAMS);
  eng.seedHistory([4, 5, 6, 7, 8, 9]); // floor = 0.5 × 6.5 = 3.25 %
  drive(eng, [
    { s: 0, a: [100, 103] },
    { s: 5, a: [101, 100] }, // cross 1 (CE on top, gap stays ~1 %)
    { s: 40, a: [99.5, 100.5] }, // cross 2 after 35 s: cycle 1 was small
    { s: 100, a: [92, 108] }, // cycle 2 widens to 16 %
    { s: 130, a: [96, 102] }, // pulls back: 2/3
    { s: 160, a: [96.5, 101] },
  ]);
  const cyc2 = eng.cyc!;
  assert.match(cyc2.skipped ?? "", /previous cycle small/);
  assert.ok(!eng.trades.some((t) => t.circleTs === cyc2.t0), JSON.stringify(eng.trades.map((t) => [t.entryPoint, t.kind])));
});

test("entries 09:30-15:00 (13:30 on the expiry day), flat at 15:15", () => {
  const early = new CycleEngine("TCS", 225, V3_PARAMS);
  drive(early, [{ s: 0, a: [100, 103] }, { s: 5, a: [104, 100] }, { s: 20, a: [105, 99] }], Date.UTC(2026, 11, 9, 3, 50)); // 09:20
  assert.equal(early.trades.length, 0);
  const late = new CycleEngine("TCS", 225, V3_PARAMS);
  drive(late, [{ s: 0, a: [100, 103] }, { s: 5, a: [104, 100] }, { s: 1100, a: [104.5, 100.2] }], Date.UTC(2026, 11, 9, 9, 28, 50)); // 14:58:50
  assert.equal(late.trades.length, 1);
  assert.equal(late.trades[0]!.exitPoint, "flat");
  const exp = new CycleEngine("NIFTY", 65, V3_PARAMS); exp.setProfile(dayProfile(0));
  drive(exp, [{ s: 0, a: [100, 103] }, { s: 15, a: [100.5, 102.5] }, { s: 30, a: [104, 100] }, { s: 40, a: [105, 99] }], Date.UTC(2026, 11, 8, 7, 59, 50)); // cross after 13:30:05
  assert.ok(exp.cyc && exp.cyc.t0 >= Date.UTC(2026, 11, 8, 8, 0), "the cross itself is after 13:30");
  assert.equal(exp.trades.length, 0);
  assert.equal(dayProfile(0).lastEntryMin, 810);
  assert.equal(dayProfile(5).lastEntryMin, 900);
});

test("cycle log: P1, P2/3 (peak and confirmation), P4, previous gap and history percentile", () => {
  const eng = new CycleEngine("TCS", 225, V3_PARAMS);
  eng.seedHistory([5, 10, 15, 20, 25, 30]);
  const recs = drive(eng, DIAMOND, T0, new CycleTracker("TCS", 225));
  const [c1, c2] = recs;
  assert.equal(c1!.status, "closed");
  assert.equal(c1!.endReason, "point-4");
  assert.equal(c1!.p4Ts, c2!.startTs);
  assert.ok(Math.abs(c1!.p23PeakTs! - (T0 + 125_000)) <= 1000);
  assert.ok(c1!.p23Ts! > c1!.p23PeakTs!);
  assert.ok(Math.abs(c1!.p23Gap! - 24) < 0.5);
  assert.ok(c1!.gapPctile! > 0.5);
  assert.ok(Math.abs(c2!.prevGapPct! - c1!.maxGapPct) < 1e-9);
  assert.equal(c1!.ruleVer, RULE_VER);
  assert.deepEqual(c1!.events.map((e) => [e.leg, e.entryPoint, e.exitPoint]), [["A", "1", "2"]], "no point-3 leg");
  assert.ok(recs.every((r) => r.events.every((e) => e.entryPoint === "1")));
});

test("trend: the old pair never crosses back, so a real cross on the new ATM pair is point 4/1 (the switch itself is not)", () => {
  const eng = new CycleEngine("TCS", 225, V3_PARAMS);
  drive(eng, [
    { s: 0, a: [100, 103], b: [92, 111] },
    { s: 5, a: [104, 100], b: [95, 108] }, // cross on 2700: point 1 (CE)
    { s: 60, a: [112, 92], b: [104, 101], atm: 2 }, // ATM moves to 2720 where CE is already on top: no cross from the switch
    { s: 120, a: [113, 91], b: [99, 106], atm: 2 }, // 2720 crosses (PE on top); 2700 never crosses back
    { s: 140, a: [113, 91], b: [98, 107], atm: 2 },
  ]);
  const p4 = eng.trades.find((t) => t.exitPoint === "4")!;
  assert.ok(p4, JSON.stringify(eng.trades.map((t) => [t.strike, t.kind, t.entryPoint, t.exitPoint])));
  assert.ok(p4.exitTs! > T0 + 70_000 && p4.exitTs! < T0 + 90_000, "at the 2720 cross (~80 s), not at the switch (60 s)");
  const next = eng.trades.filter((t) => t.entryPoint === "1").at(-1)!;
  assert.equal(next.strike, 2720); assert.equal(next.kind, "PE"); assert.equal(next.entryTs, p4.exitTs);
});

// ---- v4 entry filters (each tested alone on top of V3_PARAMS) ----
test("v4 defaults: rule_ver v4, V4_PARAMS live (k=3, dir 30 s, cost ×3, chop >3 in 10 min), escape off", () => {
  assert.equal(RULE_VER, "v4");
  assert.equal(DEFAULT_PARAMS, V4_PARAMS);
  assert.deepEqual([V4_PARAMS.entryDead, V4_PARAMS.dirSec, V4_PARAMS.costMult, V4_PARAMS.chopMin, V4_PARAMS.chopMax, V4_PARAMS.escapeSec], [3, 30, 3, 10, 3, null]);
});

test("v4 entryDead: point 1 is still the cross, but the buy waits until the gap has opened 3 dead bands", () => {
  const slow: Key[] = [{ s: 0, a: [100, 101] }, { s: 20, a: [102, 99] }, { s: 40, a: [102, 99] }]; // gap +0.2/s, crosses at 5 s
  const v3 = new CycleEngine("TCS", 225, V3_PARAMS); drive(v3, slow);
  const v4 = new CycleEngine("TCS", 225, { ...V3_PARAMS, entryDead: 3 }); drive(v4, slow);
  const a3 = v3.trades[0]!, a4 = v4.trades[0]!;
  assert.equal(a4.entryPoint, "1"); assert.equal(a4.kind, "CE"); assert.equal(a4.circleTs, a3.circleTs);
  assert.ok(a4.entryTs - a3.entryTs >= 2000, "later than the cross: " + (a4.entryTs - a3.entryTs));
  assert.ok(a4.entryLtp - 0 > a3.entryLtp);
});

test("v4 direction: no buy when the future is flat or against the leg; buys CE when it rises", () => {
  const flat = new CycleEngine("TCS", 225, { ...V3_PARAMS, dirSec: 30 }); drive(flat, DIAMOND);
  assert.ok(!flat.trades.some((t) => t.kind === "CE"), "flat future: CE cross not bought");
  const up = new CycleEngine("TCS", 225, { ...V3_PARAMS, dirSec: 30 });
  drive(up, DIAMOND.map((k) => ({ ...k, f: 2700 + (k.s <= 125 ? k.s : 250 - k.s) / 5 })));
  assert.equal(up.trades[0]?.kind, "CE");
});

test("v4 quick escape: the gap never opens to escapeDead dead bands -> exit after escapeSec, exit point 'escape'", () => {
  const eng = new CycleEngine("TCS", 225, { ...V3_PARAMS, escapeSec: 20, escapeDead: 5 });
  drive(eng, [{ s: 0, a: [100, 103] }, { s: 5, a: [101.6, 100.6] }, { s: 90, a: [101.6, 100.6] }, { s: 120, a: [100, 103] }]);
  const a = eng.trades[0]!;
  assert.equal(a.exitPoint, "escape"); assert.match(a.exitWhy!, /^escape/);
  assert.ok(Math.abs(a.exitTs! - a.entryTs - 20_000) <= 1000);
  const off = new CycleEngine("TCS", 225, V3_PARAMS);
  drive(off, [{ s: 0, a: [100, 103] }, { s: 5, a: [101.6, 100.6] }, { s: 90, a: [101.6, 100.6] }, { s: 120, a: [100, 103] }]);
  assert.notEqual(off.trades[0]!.exitPoint, "escape");
});

test("v4 chop pause: more than chopMax crosses in chopMin minutes -> new cycles are not bought", () => {
  const zig: Key[] = [];
  for (let i = 0; i <= 16; i++) zig.push({ s: i * 30, a: i % 2 ? [106, 100] : [100, 106] });
  const v3 = new CycleEngine("TCS", 225, V3_PARAMS); drive(v3, zig);
  const chop = new CycleEngine("TCS", 225, { ...V3_PARAMS, chopMax: 3 }); drive(chop, zig);
  assert.ok(v3.trades.length >= 8, String(v3.trades.length));
  assert.ok(chop.trades.length <= 3 + 1, String(chop.trades.length));
  assert.ok(chop.trades.every((t) => t.entryTs < T0 + 4 * 30_000 + 5000));
});
