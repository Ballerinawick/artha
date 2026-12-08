import { test } from "node:test";
import assert from "node:assert/strict";
import { CycleEngine, type LegQuote, type Obs } from "./cycle-speed.ts";
import { CycleTracker, cycleRowOf, isSmall, summarizeDays, type CycleRec } from "./cycle-log.ts";

const T0 = Date.UTC(2026, 11, 8, 4, 30); // 10:00 IST
const minOf = (t: number) => Math.floor(t / 60_000 + 330) % 1440;

/** Same driver as cycle-speed.test.ts, with a tracker observing the engine after every step. */
function run(keys: [number, number, number, number][], t0 = T0, endMinute?: number) {
  const eng = new CycleEngine("NIFTY", 65);
  const tracker = new CycleTracker("NIFTY", 65);
  const recs = new Map<string, CycleRec>();
  const px = new Map<string, number>();
  let now = t0;
  const priceOf = (id: string): LegQuote | undefined => {
    const ltp = px.get(id);
    return ltp == null ? undefined : { id, ltp, quote: { bid: ltp - 0.1, ask: ltp + 0.1, t: now } };
  };
  for (let i = 0; i + 1 < keys.length; i++) {
    const [s0, c0, p0, f0] = keys[i]!, [s1, c1, p1, f1] = keys[i + 1]!;
    for (let s = s0; s < s1 || (i + 2 === keys.length && s === s1); s++) {
      const w = (s - s0) / (s1 - s0);
      now = t0 + s * 1000;
      px.set("ce", c0 + (c1 - c0) * w); px.set("pe", p0 + (p1 - p0) * w);
      const o: Obs = { t: now, minute: endMinute ?? minOf(now), ce: priceOf("ce")!, pe: priceOf("pe")!, strike: 26000, future: f0 + (f1 - f0) * w };
      eng.step(o, priceOf);
      for (const r of tracker.observe(eng, o, priceOf, { day: "2026-12-08", expiry: "2026-12-08" })) recs.set(r.id, r);
    }
  }
  return { eng, recs: [...recs.values()].sort((a, b) => a.startTs - b.startTs) };
}

const FULL: [number, number, number, number][] = [
  [0, 100, 103, 26000],
  [5, 104, 100, 26000], // circle 1: CE on top
  [65, 106, 99, 26020], // +60 s: enter A
  [125, 116, 92, 26060], // max expansion, gap 24
  [140, 108, 96, 26040], // A exits; B enters
  [200, 100, 110, 25980], // circle 2 closes B
  [260, 100, 110, 25980],
];

test("a cycle runs from one circle to the next, with its max gap in ₹ and %, speed and trades inside it", () => {
  const { recs } = run(FULL);
  assert.equal(recs.length, 2);
  const [c1, c2] = recs;
  assert.equal(c1!.status, "closed");
  assert.equal(c1!.endReason, "circle");
  assert.equal(c1!.endTs, c2!.startTs, "cycle 1 ends exactly at the circle that starts cycle 2");
  assert.ok(c1!.startTs >= T0 + 3000 && c1!.startTs <= T0 + 6000, `start ${c1!.startTs - T0}`);
  assert.equal(c1!.topKind, "CE");
  assert.ok(Math.abs(c1!.maxGap - 24) < 0.5, `max gap ${c1!.maxGap}`);
  assert.ok(c1!.maxGapPct > 20 && c1!.maxGapPct < 30, `max gap % ${c1!.maxGapPct}`); // 24 / ~104 average premium
  assert.ok(Math.abs(c1!.tMaxSec - 120) < 3, `time of max ${c1!.tMaxSec}`);
  assert.ok(c1!.gapSpeed > 0.1 && c1!.gapSpeed < 0.3, `gap speed ${c1!.gapSpeed}`); // (24-4)/120
  assert.equal(c1!.nEntries, 2);
  assert.equal(c1!.nExits, 2);
  assert.deepEqual(c1!.events.map((e) => [e.leg, e.kind, e.exitWhy]), [["A", "CE", "max-expansion"], ["B", "PE", "next-circle"]]);
  assert.ok(c1!.events.every((e) => e.holdSec > 0 && e.exitTs! > e.entryTs));
  assert.ok(Math.abs(c1!.holdSec - c1!.events.reduce((s, e) => s + e.holdSec, 0)) < 1e-9);
  assert.equal(c1!.small, false);
  assert.equal(c2!.status, "open");
  assert.equal(c2!.nEntries, 0);
});

test("the tracker only reads the engine: the same trades happen with and without it", () => {
  const { eng } = run(FULL);
  const plain = new CycleEngine("NIFTY", 65);
  const px = new Map<string, number>();
  let now = T0;
  const priceOf = (id: string): LegQuote | undefined => { const ltp = px.get(id); return ltp == null ? undefined : { id, ltp, quote: { bid: ltp - 0.1, ask: ltp + 0.1, t: now } }; };
  for (let i = 0; i + 1 < FULL.length; i++) {
    const [s0, c0, p0, f0] = FULL[i]!, [s1, c1, p1, f1] = FULL[i + 1]!;
    for (let s = s0; s < s1 || (i + 2 === FULL.length && s === s1); s++) {
      const w = (s - s0) / (s1 - s0); now = T0 + s * 1000;
      px.set("ce", c0 + (c1 - c0) * w); px.set("pe", p0 + (p1 - p0) * w);
      plain.step({ t: now, minute: minOf(now), ce: priceOf("ce")!, pe: priceOf("pe")!, strike: 26000, future: f0 + (f1 - f0) * w }, priceOf);
    }
  }
  assert.deepEqual(eng.trades.map((t) => [t.id, t.entryFill, t.exitFill, t.exitWhy]), plain.trades.map((t) => [t.id, t.entryFill, t.exitFill, t.exitWhy]));
});

test("small cycle: short and shallow is flagged small", () => {
  const { recs } = run([
    [0, 100, 103, 26000],
    [5, 103, 101, 26000], // circle 1
    [30, 103, 101, 26000], // gap stays tiny (about 1 round-trip cost)
    [40, 101, 103, 26000], // circle 2 after about 35 s: cycle 1 is small
    [110, 108, 99, 26030],
    [111, 99, 108, 25990], // circle 3
    [200, 99, 108, 25990],
  ]);
  assert.equal(recs[0]!.small, true, JSON.stringify(recs[0]));
  assert.equal(recs[0]!.status, "closed");
  assert.ok(recs.length >= 2);
  assert.equal(isSmall(100, 1.9), true);
  assert.equal(isSmall(200, 1.9), false);
  assert.equal(isSmall(100, 2.1), false);
});

test("the running cycle ends at the session end and is not started again", () => {
  const { recs } = run(FULL.slice(0, 3).concat([[130, 110, 96, 26040]]), T0, 15 * 60 + 31);
  const last = recs[recs.length - 1]!;
  assert.equal(last.status, "closed");
  assert.equal(last.endReason, "session-end");
  assert.equal(new Set(recs.map((r) => r.id)).size, recs.length);
});

test("day summary: count, small count, average and max gap (₹ and %), average duration", () => {
  const mk = (over: Partial<CycleRec>): CycleRec => ({
    id: "x", symbol: "NIFTY", day: "2026-12-08", expiry: "", startTs: 0, endTs: 1, status: "closed", endReason: "circle", durationSec: 100, strike: 26000, topKind: "CE",
    gap0: 2, maxGap: 10, maxGapPct: 5, tMaxSec: 50, gapSpeed: 0.1, maxGapCost: 3, small: false, skipped: null, skippedSmall: false, decided: true, dte: 0, dayType: "expiry-day",
    events: [], nEntries: 0, nExits: 0, holdSec: 0, ...over,
  });
  const [s, ...rest] = summarizeDays([
    mk({ maxGap: 10, maxGapPct: 5, durationSec: 100 }),
    mk({ maxGap: 30, maxGapPct: 15, durationSec: 200, small: true, nEntries: 2, nExits: 2 }),
    mk({ status: "open", maxGap: 99, durationSec: 5 }),
    mk({ symbol: "SBIN", maxGap: 1, maxGapPct: 2 }),
  ]);
  assert.equal(rest.length, 1);
  assert.equal(s!.symbol, "NIFTY");
  assert.equal(s!.cycles, 3);
  assert.equal(s!.open, 1);
  assert.equal(s!.small, 1);
  assert.equal(s!.avgGap, 20); // finished cycles only
  assert.equal(s!.maxGap, 30);
  assert.equal(s!.avgGapPct, 10);
  assert.equal(s!.maxGapPct, 15);
  assert.equal(s!.avgDurationSec, 150);
  assert.equal(s!.entries, 2);
});

test("row for the table has one value per column and a JSON events array", () => {
  const { recs } = run(FULL);
  const row = cycleRowOf(recs[0]!);
  assert.equal(row.length, 27);
  assert.equal(JSON.parse(row[23] as string).length, 2);
});
