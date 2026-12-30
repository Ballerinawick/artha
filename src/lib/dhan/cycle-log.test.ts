import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CycleEngine, V3_PARAMS, type LegQuote, type Obs } from "./cycle-speed.ts";
import { CycleTracker, V5_COLS, cycleRowOf, isSmall, summarizeDays, v5ColType, v5FromRow, type CycleRec } from "./cycle-log.ts";
import { V5Engine } from "./cycle-v5.ts";

const T0 = Date.UTC(2026, 11, 8, 4, 30); // 10:00 IST
const minOf = (t: number) => Math.floor(t / 60_000 + 330) % 1440;

/** Same driver as cycle-speed.test.ts, with a tracker observing the engine after every step. */
function run(keys: [number, number, number, number][], t0 = T0, endMinute?: number) {
  const eng = new CycleEngine("NIFTY", 65, V3_PARAMS);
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

test("the tracker only reads the engine: the same trades happen with and without it", () => {
  const { eng } = run(FULL);
  const plain = new CycleEngine("NIFTY", 65, V3_PARAMS);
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
  assert.equal(row.length, 35 + V5_COLS.length);
  assert.ok(Array.isArray(JSON.parse(row[23] as string)));
  // the insert names the 35 fixed columns, then the v5 columns (placeholders $36..), then cycle_no
  const sql = readFileSync(new URL("./cycle-log.server.ts", import.meta.url), "utf8");
  const cols = sql.slice(sql.indexOf("insert into cycle_log (") + 23, sql.indexOf(")", sql.indexOf("insert into cycle_log ("))).split(",").map((c) => c.trim());
  assert.equal(cols.length, 35 + 1 + 1); // 35 names + "${V5_LIST}" + cycle_no
  assert.equal(cols.at(-1), "cycle_no");
  assert.ok(sql.includes("$35,${V5_PH},") && sql.includes("$${36 + i}"));
  // every v5 column exists in the schema with the type the row carries
  const schema = readFileSync(new URL("../nifty-db.server.ts", import.meta.url), "utf8");
  for (const [c] of V5_COLS) assert.ok(schema.includes(`alter table cycle_log add column if not exists ${c} ${v5ColType(c)};`), c);
});

test("multi-strike CycleTracker records every monitored strike without id collisions, flushes subPeaks immediately, and excludes non-ATM rows from summarizeDays", () => {
  const eng = new V5Engine("NIFTY", 65, { k: 3, floorTicks: 2, tick: 0.05, sepK: 0, confHoldSec: 2, confRetrace: 0.3, maxLotsPerPos: 2, maxLossInr: null, strikeLocked: true });
  const tracker = new CycleTracker("NIFTY", 65);
  const pairs = [
    { strike: 25150, ceId: "c150", peId: "p150" },
    { strike: 25200, ceId: "c200", peId: "p200" },
  ];
  const px = new Map<string, LegQuote>();
  const set = (id: string, v: number, t: number) => px.set(id, { id, ltp: v, t, quote: { bid: v - 0.05, ask: v + 0.05, t } });
  const byId = new Map<string, CycleRec>();
  let sawSubPeakEmit = false;

  // Both strikes cross at the exact same second (s=5); 25150 is ATM, 25200 is non-ATM shadow strike.
  const pts: [number, number, number][] = [
    [0, 101, 99],
    [5, 99, 101],   // simultaneous cross on both 25150 and 25200
    [15, 94, 106],  // 2/3 peak
    [22, 97, 103],
    [26, 97, 103],  // 2/3 locks after 2s hold
    [42, 80, 120],  // 2.1/3.1 peak (gap 40)
    [50, 92, 108],  // pullback to gap 16
    [58, 92, 108],  // 2.1/3.1 locks (maxGap did NOT change here -> sig must detect subPeaks!)
  ];
  for (let i = 0; i + 1 < pts.length; i++) {
    const [s0, c0, p0] = pts[i]!, [s1, c1, p1] = pts[i + 1]!;
    for (let s = s0; s < s1; s++) {
      const w = (s - s0) / (s1 - s0);
      const t = T0 + s * 1000;
      const c = c0 + (c1 - c0) * w, p = p0 + (p1 - p0) * w;
      set("c150", c, t); set("p150", p, t);
      set("c200", c, t); set("p200", p, t);
      const o: Obs = { t, minute: minOf(t), ce: px.get("c150")!, pe: px.get("p150")!, strike: 25150, future: 25150 };
      eng.step(o, (id) => px.get(id), pairs);
      const emitted = tracker.observe(eng, o, (id) => px.get(id), { day: "2026-12-08", expiry: "2026-12-08" });
      for (const r of emitted) {
        byId.set(r.id, r);
        if (r.strike === 25150 && r.v5?.subPeaksJson) sawSubPeakEmit = true;
      }
    }
  }

  const recs = [...byId.values()];
  assert.equal(recs.length, 2, "both 25150 and 25200 recorded with distinct strike-qualified ids");
  const r150 = recs.find((r) => r.strike === 25150)!;
  const r200 = recs.find((r) => r.strike === 25200)!;
  assert.notEqual(r150.id, r200.id, "no id collision even on simultaneous cross");
  assert.ok(r150.id.includes("|25150|") && r200.id.includes("|25200|"));
  assert.equal(r150.v5?.isAtm, 1, "ATM strike marked primary");
  assert.equal(r200.v5?.isAtm, 0, "non-ATM strike marked shadow");
  assert.ok(sawSubPeakEmit, "confirming 2.1/3.1 emitted immediately via subPeaks in sig");
  assert.equal(JSON.parse(r150.v5!.subPeaksJson!).length, 1);
  assert.equal(r150.nEntries, 1, "trade linked to 25150 only");
  assert.equal(r200.nEntries, 0, "trade did NOT leak to 25200 even with identical circleTs");

  // summarizeDays must NOT duplicate stats with non-ATM shadow cycles
  const sum = summarizeDays(recs);
  assert.equal(sum.length, 1);
  assert.equal(sum[0]!.cycles, 1, "Cycles page summary counts only primary ATM cycles");
});

test("v5FromRow preserves sub_peaks_json as a string rather than coercing to NaN", () => {
  const sp = JSON.stringify([{ index: 1, label2: "2.1", label3: "3.1", peakTs: 1000, confTs: 2000, gap: 37.3, topPx: 182.05, botPx: 144.75 }]);
  const v = v5FromRow({ cross_px: 158, sub_peaks_json: sp, is_atm: 1 });
  assert.equal(v?.subPeaksJson, sp);
  assert.equal(v?.isAtm, 1);
});
