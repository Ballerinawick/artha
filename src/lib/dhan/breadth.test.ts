import { test } from "node:test";
import assert from "node:assert/strict";
import { alignedShare, breadthConfig, breadthGate, BREADTH_OFF } from "./breadth.ts";

const T = Date.UTC(2026, 11, 4, 5, 0); // 10:30 IST, a minute boundary
const bars = (from: number, to: number) => [{ t: T - 6 * 60_000, c: from }, { t: T - 1 * 60_000, c: to }];
const hit = (ce: boolean) => ({ id: "x", t: T, ceId: "c", peId: "p", ceStrike: 100, peStrike: 100, ce: 10, pe: 9, ceDelta: ce ? 1 : -1, peDelta: ce ? -1 : 1, crossT: T });

test("config is off unless ARTHA_BREADTH_GATE=contra; bad numbers fall back", () => {
  assert.deepEqual(breadthConfig({}), BREADTH_OFF);
  assert.deepEqual(breadthConfig({ ARTHA_BREADTH_GATE: "contra", ARTHA_BREADTH_MINS: "10", ARTHA_BREADTH_MAX: "0.3" }), { mode: "contra", mins: 10, maxAligned: 0.3 });
  assert.deepEqual(breadthConfig({ ARTHA_BREADTH_GATE: "CONTRA", ARTHA_BREADTH_MINS: "0", ARTHA_BREADTH_MAX: "7" }), { mode: "contra", mins: 5, maxAligned: 0.4 });
  assert.equal(breadthGate(BREADTH_OFF, () => []), undefined);
});

test("aligned share counts other futures moving with the leg; under 3 readable is NaN", () => {
  const up = bars(100, 101), down = bars(100, 99);
  assert.equal(alignedShare([up, up, down, down], "CE", T, 5), 0.5);
  assert.equal(alignedShare([up, up, up, down], "PE", T, 5), 0.25);
  assert.ok(Number.isNaN(alignedShare([up, down], "CE", T, 5)));
  // the forming minute (bar starting at T) is never read
  assert.equal(alignedShare([[...up, { t: T, c: 50 }], up, up], "CE", T, 5), 1);
});

test("contra gate takes only isolated crosses, and takes when there is no information", () => {
  const up = bars(100, 101), down = bars(100, 99);
  const gate = breadthGate({ mode: "contra", mins: 5, maxAligned: 0.4 }, () => [up, up, up, up, down])!;
  assert.equal(gate(hit(true)), false); // CE while 80% of the market rose: a late echo, skip
  assert.equal(gate(hit(false)), true); // PE against a rising market: isolated, take
  const none = breadthGate({ mode: "contra", mins: 5, maxAligned: 0.4 }, () => [up])!;
  assert.equal(none(hit(true)), true);
});

test("a skipped circle is reported (for the desk log and the /circles legend)", () => {
  const up = bars(100, 101);
  const seen: unknown[] = [];
  const gate = breadthGate({ mode: "contra", mins: 5, maxAligned: 0.4 }, () => [up, up, up], (s) => seen.push(s))!;
  assert.equal(gate(hit(true)), false);
  assert.deepEqual(seen, [{ t: T, side: "CE", strike: 100, aligned: 3, all: 3 }]);
  assert.equal(gate(hit(false)), true);
  assert.equal(seen.length, 1);
});

test("49 other Nifty 50 futures: counts every readable one, e.g. 31/49 moved the same way", () => {
  const up = bars(100, 101), down = bars(100, 99);
  const others = [...Array(31).fill(up), ...Array(18).fill(down)];
  const seen: { aligned: number; all: number }[] = [];
  const gate = breadthGate({ mode: "contra", mins: 5, maxAligned: 0.4 }, () => others, (s) => seen.push(s))!;
  assert.equal(gate(hit(true)), false);
  assert.deepEqual([seen[0]!.aligned, seen[0]!.all], [31, 49]);
  assert.equal(gate(hit(false)), true); // 18/49 = 37% for a PE: isolated, take
});

test("futures with under 5 minutes of history are not counted; under 3 readable passes through", () => {
  const up = bars(100, 101), down = bars(100, 99);
  const fresh = [{ t: T - 2 * 60_000, c: 50 }, { t: T - 1 * 60_000, c: 51 }]; // subscribed 2 minutes ago
  const gate = breadthGate({ mode: "contra", mins: 5, maxAligned: 0.4 }, () => [up, down, down, ...Array(40).fill(fresh)])!;
  assert.equal(gate(hit(true)), true); // 1/3 readable moved up: take
  const few = breadthGate({ mode: "contra", mins: 5, maxAligned: 0.4 }, () => [up, up, ...Array(40).fill(fresh)])!;
  assert.equal(few(hit(true)), true); // only 2 readable: no information, take
});
