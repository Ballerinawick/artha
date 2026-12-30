import assert from "node:assert/strict";
import test from "node:test";
import { VolumeForceTracker } from "./volume-force.ts";

test("volume-force: degrades gracefully when volume is absent (hasVolume=false, thetaMult=1)", () => {
  const vf = new VolumeForceTracker();
  const s1 = vf.observe({ pairKey: "1|2", side: 1, ceId: "1", peId: "2", gap: 5, maxGap: 5, t: 1000 });
  const s2 = vf.observe({ pairKey: "1|2", side: 1, ceId: "1", peId: "2", gap: 10, maxGap: 10, t: 2000 });
  const s3 = vf.observe({ pairKey: "1|2", side: 1, ceId: "1", peId: "2", gap: 8, maxGap: 10, t: 3000 });
  for (const s of [s1, s2, s3]) {
    assert.equal(s.hasVolume, false);
    assert.equal(s.thetaMult, 1.0);
    assert.equal(s.volForce, null);
    assert.equal(s.bounceWeight, null);
    assert.equal(s.predBouncePx, null);
  }
});

test("volume-force: strictly causal (prefix invariance — future ticks never change earlier output)", () => {
  const series = [
    { t: 1000, gap: 2, maxGap: 2, ceVol: 1000, peVol: 1000 },
    { t: 2000, gap: 6, maxGap: 6, ceVol: 1500, peVol: 1200 },
    { t: 3000, gap: 12, maxGap: 12, ceVol: 2400, peVol: 1400 },
    { t: 4000, gap: 15, maxGap: 15, ceVol: 3200, peVol: 1600 },
    { t: 5000, gap: 13, maxGap: 15, ceVol: 3500, peVol: 2900 },
    { t: 6000, gap: 10, maxGap: 15, ceVol: 3700, peVol: 4800 },
  ];
  const full = new VolumeForceTracker();
  const fullOut = series.map((p) => full.observe({ pairKey: "1|2", side: 1, ceId: "1", peId: "2", ...p }));

  for (let k = 1; k <= series.length; k++) {
    const pref = new VolumeForceTracker();
    const prefOut = series.slice(0, k).map((p) => pref.observe({ pairKey: "1|2", side: 1, ceId: "1", peId: "2", ...p }));
    assert.deepEqual(prefOut[k - 1], fullOut[k - 1], `prefix length ${k} must match full run`);
  }
});

test("volume-force: expansion surge produces negative force & thetaMult >= 1; reversal surge produces positive force, high bounceWeight & thetaMult < 1", () => {
  const vf = new VolumeForceTracker();
  let ceV = 10_000, peV = 10_000;
  let t = 10_000;
  // Seed baseline
  for (let i = 0; i < 6; i++) {
    t += 1000;
    ceV += 100;
    peV += 100;
    vf.observe({ pairKey: "1|2", side: 1, ceId: "1", peId: "2", ceVol: ceV, peVol: peV, gap: 2 + i * 0.5, maxGap: 2 + i * 0.5, t });
  }
  // Strong expansion with heavy CE volume
  let expSnap = vf.snapshot();
  for (let i = 0; i < 5; i++) {
    t += 1000;
    ceV += 1200;
    peV += 150;
    const g = 5 + (i + 1) * 3;
    expSnap = vf.observe({ pairKey: "1|2", side: 1, ceId: "1", peId: "2", ceVol: ceV, peVol: peV, gap: g, maxGap: g, t });
  }
  assert.equal(expSnap.hasVolume, true);
  assert.ok(expSnap.volForce! < -20, `expected negative expansion force, got ${expSnap.volForce}`);
  assert.ok(expSnap.thetaMult > 1.0 && expSnap.thetaMult <= 1.2, `expected thetaMult in (1, 1.2], got ${expSnap.thetaMult}`);

  // Now strong reversal with heavy PE (bottom leg) volume surge as gap pulls back from 20 -> 11
  let revSnap = expSnap;
  for (let i = 0; i < 6; i++) {
    t += 1000;
    ceV += 150;
    peV += 2200;
    const g = 20 - (i + 1) * 1.5;
    revSnap = vf.observe({ pairKey: "1|2", side: 1, ceId: "1", peId: "2", ceVol: ceV, peVol: peV, gap: g, maxGap: 20, t });
  }
  assert.equal(revSnap.hasVolume, true);
  assert.ok(revSnap.volForce! > 20, `expected positive reversal force, got ${revSnap.volForce}`);
  assert.ok(revSnap.bounceWeight! >= 0.65, `expected high bounceWeight, got ${revSnap.bounceWeight}`);
  assert.ok(revSnap.predBouncePx! > 8 && revSnap.predBouncePx! <= 17, `expected sensible predBouncePx, got ${revSnap.predBouncePx}`);
  assert.ok(revSnap.thetaMult >= 0.8 && revSnap.thetaMult < 1.0, `expected thetaMult in [0.8, 1), got ${revSnap.thetaMult}`);
});

import { V5Engine } from "./cycle-v5.ts";
import { NIFTY_DESK_WING, NIFTY_PARITY_WING, niftyWindow } from "./cycle-speed.ts";
import { livePair, liveSnapshot, liveTick } from "./live-bus.ts";

test("NIFTY ATM ± 4 strike window covers 9 strikes around future anchor", () => {
  const strikes = [25300, 25350, 25400, 25450, 25500, 25550, 25600, 25650, 25700, 25750, 25800, 25850, 25900];
  const w = niftyWindow(strikes, 25600, null, NIFTY_DESK_WING, NIFTY_PARITY_WING);
  assert.deepEqual(w, [25400, 25450, 25500, 25550, 25600, 25650, 25700, 25750, 25800]);
  assert.equal(w.length, 9);
});

test("liveSnapshot supports optional manual strike override while exposing atmStrike", () => {
  liveTick("TSTV", "101", "CE", 25600, 120, 119.8, 120.2, 5000, 15000);
  liveTick("TSTV", "102", "PE", 25600, 115, 114.8, 115.2, 5000, 14000);
  liveTick("TSTV", "103", "CE", 25700, 72, 71.8, 72.2, 5000, 9000);
  liveTick("TSTV", "104", "PE", 25700, 168, 167.8, 168.2, 5000, 8500);
  livePair("TSTV", { strike: 25600, ceId: "101", peId: "102", expiry: "2026-12-24", t: 5000 });
  const auto = liveSnapshot("TSTV", 5100);
  assert.equal(auto?.strike, 25600);
  assert.equal(auto?.atmStrike, 25600);
  assert.equal(auto?.ce?.vol, 15000);
  const manual = liveSnapshot("TSTV", 5100, 25700);
  assert.equal(manual?.strike, 25700);
  assert.equal(manual?.atmStrike, 25600);
  assert.equal(manual?.ce?.ltp, 72);
  assert.equal(manual?.pe?.ltp, 168);
});

test("V5Engine freezes live volume-force metrics on CycleShape at 2/3 confirmation", () => {
  const eng = new V5Engine("NIFTY", 75, { sepK: 0, confHoldSec: 0, confRetrace: 0 });
  eng.entriesReady = true;
  const baseT = Date.UTC(2026, 11, 18, 4, 30, 0); // 10:00 IST
  let ceV = 10_000, peV = 10_000;
  const step = (sec: number, ceLtp: number, peLtp: number, dCeV: number, dPeV: number) => {
    ceV += dCeV;
    peV += dPeV;
    const t = baseT + sec * 1000;
    const ce = { id: "c1", ltp: ceLtp, quote: { bid: ceLtp - 0.1, ask: ceLtp + 0.1, t }, t, volume: ceV };
    const pe = { id: "p1", ltp: peLtp, quote: { bid: peLtp - 0.1, ask: peLtp + 0.1, t }, t, volume: peV };
    eng.step({ t, minute: 600, ce, pe, strike: 25600, future: 25600 }, (id) => (id === "c1" ? ce : pe));
  };
  // Initial side: PE > CE, then cross to CE > PE
  step(0, 100, 105, 100, 100);
  step(1, 104, 100, 200, 150);
  // Expand CE > PE
  for (let i = 2; i <= 8; i++) step(i, 104 + (i - 1) * 2, 100 - (i - 1) * 1.5, 800, 150);
  // Pullback with heavy PE reversal volume
  for (let i = 9; i <= 16; i++) step(i, 118 - (i - 8) * 1.2, 89.5 + (i - 8) * 1.2, 120, 1800);
  assert.ok(eng.cyc != null, "cycle should be active");
  assert.ok(eng.cyc.p23Ts != null, "2/3 peak should confirm");
  assert.ok(eng.cyc.shape.volForce != null, "volForce should be frozen on shape");
  assert.ok(eng.cyc.shape.bounceWeight != null && eng.cyc.shape.bounceWeight > 0, "bounceWeight should be frozen");
  assert.ok(eng.cyc.shape.predBouncePx != null && eng.cyc.shape.predBouncePx > 0, "predBouncePx should be frozen");
  assert.ok(typeof eng.cyc.shape.volLabel === "string" && eng.cyc.shape.volLabel.length > 0);
});

test("restart handover: live day volume after a replay of saved deltas is not counted as a surge", () => {
  const run = (rebase: boolean) => {
    const v = new VolumeForceTracker();
    const at = (s: number, vol: number) => v.observe({ pairKey: "k", side: 1, ceId: "c", peId: "p", ceVol: vol, peVol: vol, gap: 10 + (s % 3), maxGap: 14, t: 1_000_000 + s * 1000 });
    for (let s = 1; s <= 60; s++) at(s, s * 100); // replay: sum of saved deltas
    if (rebase) v.rebaseCumulative();
    at(61, 50_000_000); // live: exchange day total
    return at(62, 50_000_100);
  };
  assert.ok(run(false).botRelVol! > 3, "without the handover the jump looks like a surge");
  const ok = run(true).botRelVol!;
  assert.ok(ok > 0.5 && ok < 1.5, `steady volume stays steady, got ${ok}`);
});
