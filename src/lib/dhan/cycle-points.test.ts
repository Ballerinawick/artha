import { test } from "node:test";
import assert from "node:assert/strict";
import { angleLabel, angleSplit, cyclePoints, nearestOnSegs, shapeTitle, strikeAt, v5Marks, type CycleMark } from "./cycle-points.ts";

const T = Date.UTC(2026, 11, 9, 5, 30);
const mk = (o: Partial<CycleMark> & { startTs: number }): CycleMark => ({
  id: `cycle|TCS|${o.startTs}`, endTs: null, no: 1, small: false, skipped: null, maxGap: 5, maxGapPct: 6, strike: 2700, topKind: "CE",
  p23PeakTs: null, p23Ts: null, p23Gap: null, p4Ts: null, endReason: null, ...o,
});

test("chart points: 1 at the first cross, 2/3 at the peak, 4/1 where a cycle's 4 is the next 1, 4 when nothing starts there; @strike when it differs", () => {
  const cycles = [
    mk({ startTs: T, endTs: T + 300_000, p4Ts: T + 300_000, endReason: "point-4", p23PeakTs: T + 120_000, p23Ts: T + 140_000, p23Gap: 8 }),
    mk({ startTs: T + 300_000, endTs: T + 900_000, p4Ts: T + 900_000, endReason: "point-4", p23PeakTs: T + 500_000, p23Ts: T + 520_000 }),
  ];
  const steps = [{ t: T - 60_000, strike: 2700 }, { t: T + 600_000, strike: 2720 }] as never;
  const pts = cyclePoints(cycles, { t0: T - 1, t1: T + 3_600_000 }, (t) => strikeAt(steps, t));
  assert.deepEqual(pts.map((p) => [p.t - T, p.label, p.strikeNote]), [
    [0, "1", null], [120_000, "2/3", null], [300_000, "4/1", null], [500_000, "2/3", null], [900_000, "4", 2700],
  ]);
});

test("angle label is the total opening; the split (CE / PE, signed) is in the title; old rows without it give none", () => {
  const v5 = { crossPx: 100, peakTopPx: 112, peakBotPx: 91, ceAngleDeg: 32.4, peAngleDeg: -27.6, openAngleDeg: 60, riseAngleDeg: 40, gapRate: 0.3 } as unknown as CycleMark["v5"];
  const c = mk({ startTs: T, p23PeakTs: T + 90_000, p23Ts: T + 100_000, v5 });
  assert.equal(angleLabel(c), "∠60°");
  assert.equal(angleSplit(c), "∠ CE +32° · PE −28° = 60°");
  assert.ok(shapeTitle(c).includes("∠ CE +32° · PE −28° = 60°"));
  assert.equal(angleLabel(mk({ startTs: T, p23PeakTs: T + 90_000, v5: { ...v5, openAngleDeg: null } as never })), null);
  const m = v5Marks([c], { t0: T - 1, t1: T + 3_600_000 });
  assert.equal(m.peaks[0]!.label, "∠60°");
  assert.equal(m.peaks[0]!.topKind, "CE");
  assert.equal(m.crosses.length, 1);
});


test("v5 marks sit on the lines: ▼ 2 out on the point 2 and ▲ 3 in on the point 3 of the cycle that traded, fills in the title only", () => {
  const v5 = (o: Record<string, unknown>) => ({ crossPx: 100, crossTs: null, peakTopPx: 110, peakBotPx: 90, ceAngleDeg: 30, peAngleDeg: -30, openAngleDeg: 60, entry3Ts: null, exit2Ts: null, ...o }) as unknown as CycleMark["v5"];
  const a = mk({ startTs: T, strike: 2700, p23PeakTs: T + 60_000, p23Ts: T + 75_000, v5: v5({ entry3Ts: T + 75_000, entry3Kind: "PE", entry3Fill: 90.1, exit2Ts: T + 75_000, exit2Kind: "CE", exit2Fill: 109.9, exit2PnlReal: 500 }) });
  // b runs on 2700 while the chart already shows 2720: its marks are anchored in time on the plotted lines
  const b = mk({ startTs: T + 600_000, strike: 2700, topKind: "PE", p23PeakTs: T + 700_000, p23Ts: T + 710_000, v5: v5({ peakTopPx: 140, peakBotPx: 40, exit2Ts: T + 710_000, exit2Kind: "PE", exit2Fill: 139 }) });
  const trades = [
    { id: "t1", leg: "B", kind: "CE", strike: 2700, entryTs: T - 100_000, entryFill: 95, exitTs: T + 75_000, exitFill: 109.9, status: "closed", exitWhy: "point 2", circleTs: null, entryPoint: "3", exitPoint: "2", entryLtp: 95, exitLtp: 110, ruleVer: "v5", pnlReal: 500, pnlApp: 600 },
    { id: "t2", leg: "B", kind: "PE", strike: 2700, entryTs: T + 75_000, entryFill: 90.1, exitTs: T + 710_000, exitFill: 139, status: "closed", exitWhy: "point 2", circleTs: null, entryPoint: "3", exitPoint: "2", entryLtp: 90, exitLtp: 140, ruleVer: "v5", pnlReal: 3000, pnlApp: 3100 },
    { id: "t3", leg: "B", kind: "CE", strike: 2720, entryTs: T + 710_000, entryFill: 50, exitTs: T + 900_000, exitFill: 52, status: "closed", exitWhy: "flat 15:15", circleTs: null, entryPoint: "3", exitPoint: "flat", entryLtp: 50, exitLtp: 52, ruleVer: "v5", pnlReal: 50, pnlApp: 60 },
  ] as never;
  const steps = [{ t: T - 60_000, strike: 2700 }, { t: T + 300_000, strike: 2720 }] as never;
  const lineAt = (k: "CE" | "PE", t: number) => (t < T + 300_000 ? (k === "CE" ? 110 : 90) : k === "CE" ? 55 : 60);
  const m = v5Marks([a, b], { t0: T - 1, t1: T + 3_600_000 }, { lineStrike: (t) => strikeAt(steps, t), lineAt, trades });
  const out = m.acts.filter((x) => !x.up), ins = m.acts.filter((x) => x.up);
  const aOut = out.find((x) => x.key === a.id + "|o")!, aIn = ins.find((x) => x.key === a.id + "|i")!;
  assert.equal(aOut.t, T + 60_000); assert.equal(aOut.y, 110); // on point 2 (top leg) of cycle a
  assert.equal(aIn.t, T + 60_000); assert.equal(aIn.y, 90); // on point 3 (bottom leg), the same moment
  assert.ok(aOut.title.includes("109.90") && aIn.title.includes("90.10"), "fills in the title");
  const bOut = out.find((x) => x.key === b.id + "|o")!;
  assert.equal(bOut.t, T + 700_000);
  assert.equal(bOut.y, 60, "anchored on the plotted PE line, not at ₹140 of the old strike");
  assert.ok(bOut.title.includes("runs on 2700") && !bOut.tag.includes("@"), "strike only in the title");
  const pb = m.peaks.find((p) => p.key === b.id + "|p")!;
  assert.deepEqual([pb.top, pb.bot], [60, 55]);
  // the 15:15 flat exit (no cycle) is on the line of its kind at that time
  const flat = m.acts.find((x) => x.key === "t3|o")!;
  assert.equal(flat.y, 55); assert.equal(flat.tag, "flat");
  // every mark is on a line value
  for (const x of m.acts) assert.ok([110, 90, 55, 60].includes(x.y), x.key + " off the lines at " + x.y);
});

test("cross mark at crossTs (where the lines met) when the row has it; nearestOnSegs reads the drawn line", () => {
  const c = mk({ startTs: T + 30_000, v5: { crossPx: 100, crossTs: T + 5_000, peakTopPx: null, peakBotPx: null } as never });
  assert.equal(v5Marks([c], { t0: T - 1, t1: T + 600_000 }).crosses[0]!.t, T + 5_000);
  const segs = [[{ t: 0, v: 1 }, { t: 10_000, v: 2 }, { t: 20_000, v: 3 }], [{ t: 500_000, v: 9 }]];
  assert.equal(nearestOnSegs(segs, 12_000), 2);
  assert.equal(nearestOnSegs(segs, 490_000), 9);
  assert.equal(nearestOnSegs(segs, 250_000), null);
});

import { availableStrikes, singleStrikeSteps, type TapeLeg } from "./circle-chart.ts";

test("availableStrikes and singleStrikeSteps: strictly one strike end-to-end, never stitched", () => {
  const legs: TapeLeg[] = [
    { securityId: "f", kind: "FUT", strike: 0, minutes: [{ t: T, close: 25600 }, { t: T + 60_000, close: 25700 }] },
    { securityId: "c1", kind: "CE", strike: 25600, minutes: [{ t: T, close: 120 }, { t: T + 60_000, close: 155 }] },
    { securityId: "p1", kind: "PE", strike: 25600, minutes: [{ t: T, close: 118 }, { t: T + 60_000, close: 88 }] },
    { securityId: "c2", kind: "CE", strike: 25700, minutes: [{ t: T, close: 70 }, { t: T + 60_000, close: 102 }] },
    { securityId: "p2", kind: "PE", strike: 25700, minutes: [{ t: T, close: 168 }, { t: T + 60_000, close: 132 }] },
    { securityId: "c3", kind: "CE", strike: 25800, minutes: [{ t: T, close: 40 }] }, // missing PE: excluded
  ];
  assert.deepEqual(availableStrikes(legs), [25600, 25700]);
  const s25600 = singleStrikeSteps(legs, 25600);
  assert.equal(s25600.length, 2);
  assert.ok(s25600.every((st) => st.strike === 25600 && st.ceId === "c1" && st.peId === "p1"));
  const s25700 = singleStrikeSteps(legs, 25700);
  assert.equal(s25700.length, 2);
  assert.ok(s25700.every((st) => st.strike === 25700 && st.ceId === "c2" && st.peId === "p2"));
});

test("v5Marks strikeFilter isolates marks to one strike and populates PeakDetail with volume-force & entry/exit", () => {
  const c1 = mk({
    id: "c25600", strike: 25600, topKind: "CE", no: 1, maxGap: 24, maxGapPct: 20,
    startTs: T, p23PeakTs: T + 60_000, p23Ts: T + 70_000, p23Gap: 24,
    v5: {
      crossPx: 110, crossTs: T, peakTopPx: 122, peakBotPx: 98, openAngleDeg: 58, ceAngleDeg: 30, peAngleDeg: -28,
      entry3Ts: T + 70_000, entry3Kind: "PE", entry3Px: 98.5, entry3Fill: 98.6,
      exit2Ts: T + 70_000, exit2Kind: "CE", exit2Px: 121.5, exit2Fill: 121.4, exit2PnlReal: 920, exit2PnlApp: 980,
      volForce: 42.5, bounceWeight: 0.78, predBouncePx: 16.3, volLabel: "Reversal surge",
    } as never,
  });
  const c2 = mk({
    id: "c25700", strike: 25700, topKind: "PE", no: 2, maxGap: 18, maxGapPct: 15,
    startTs: T + 120_000, p23PeakTs: T + 180_000, p23Ts: T + 190_000, p23Gap: 18,
    v5: { crossPx: 100, crossTs: T + 120_000, peakTopPx: 109, peakBotPx: 91, openAngleDeg: 45 } as never,
  });
  const m = v5Marks([c1, c2], { t0: T - 1, t1: T + 600_000 }, { strikeFilter: 25600 });
  assert.equal(m.crosses.length, 1);
  assert.equal(m.peaks.length, 1);
  assert.equal(m.peaks[0]!.cycleId, "c25600");
  const d = m.peaks[0]!.detail;
  assert.equal(d.strike, 25600);
  assert.equal(d.topPx, 122);
  assert.equal(d.botPx, 98);
  assert.equal(d.maxGap, 24);
  assert.equal(d.entry3?.px, 98.5);
  assert.equal(d.exit2?.px, 121.5);
  assert.equal(d.volForce, 42.5);
  assert.equal(d.bounceWeight, 0.78);
  assert.equal(d.predBouncePx, 16.3);
  assert.equal(d.volLabel, "Reversal surge");
  assert.ok(m.acts.every((a) => a.cycleId === "c25600"));
});

test("v5Marks: cross-strike exit is labelled with its true strike and never plotted as this strike's exit mark", () => {
  const t0 = Date.UTC(2026, 11, 30, 5, 10, 35);
  const peakTs = t0 + 10_000;
  const confTs = t0 + 64_000;
  const cycle = {
    id: "c18", no: 18, startTs: t0, endTs: t0 + 96_000, strike: 25450, topKind: "CE" as const,
    maxGap: 14.55, maxGapPct: 9.8, small: false, skipped: null,
    p23PeakTs: peakTs, p23Ts: confTs, p23Gap: 14.55, p4Ts: t0 + 96_000, endReason: "point-4",
    tMaxSec: 10, durationSec: 96,
    v5: {
      crossPx: 148, crossTs: t0, peakTopPx: 154.55, peakBotPx: 140.0,
      topSlope: 0.6, botSlope: -0.8, topSlopePctMin: 24, botSlopePctMin: -32,
      gapRate: 1.4, riseAngleDeg: 55, closeRate: 0.5, closeAngleDeg: 20, theta: 6.28,
      ceAngleDeg: 35, peAngleDeg: -38, openAngleDeg: 73,
      entry3Ts: confTs, entry3Kind: "PE", entry3Px: 145.5, entry3Fill: 145.55,
      exit2Ts: confTs, exit2Kind: "CE", exit2Px: 103.55, exit2Fill: 103.5, exit2PnlReal: -2827, exit2PnlApp: -2750,
      exit2Strike: 25550,
      subPeaksJson: JSON.stringify([{ index: 1, label2: "2.1", label3: "3.1", peakTs: peakTs + 20_000, confTs: confTs + 20_000, gap: 28.4, topPx: 162, botPx: 133.6, fillTs: confTs + 20_000, fillPx: 135.2, addDone: true }]),
    },
  };
  const m = v5Marks([cycle], { t0: t0 - 60_000, t1: t0 + 180_000 }, { strikeFilter: 25450 });
  assert.equal(m.peaks.length, 1);
  assert.equal(m.peaks[0]!.detail.exit2?.strike, 25550);
  assert.equal(m.peaks[0]!.detail.exit2?.otherStrike, true);
  assert.equal(m.acts.some((a) => a.tag === "2 out"), false, "other-strike exit must NOT be plotted on 25450");
  assert.equal(m.subPeaks.length, 1, "2.1/3.1 sub-peak is emitted");
  assert.equal(m.subPeaks[0]!.label2, "2.1");
  assert.equal(m.subPeaks[0]!.label3, "3.1");
});
