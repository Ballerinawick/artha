import { test } from "node:test";
import assert from "node:assert/strict";
import { angleLabel, angleSplit, cyclePoints, shapeTitle, strikeAt, v5Marks, type CycleMark } from "./cycle-points.ts";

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
