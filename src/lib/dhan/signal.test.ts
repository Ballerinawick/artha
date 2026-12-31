import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSignals, isHit, pointTwoProbability, summarizeSignals, dayEndTs,
  type SignalCycle, type SignalTrade, type PriceAt,
} from "./signal.ts";

const DAY = "2026-12-30";
const at = (hms: string, day = DAY) => Date.parse(day + "T" + hms + "+05:30");

function cyc(p: Partial<SignalCycle> & { startTs: number; strike: number; topKind: "CE" | "PE" }): SignalCycle {
  return {
    id: "cycle|" + (p.symbol ?? "NIFTY") + "|" + p.strike + "|" + p.startTs,
    day: DAY, symbol: "NIFTY", endTs: null, p23Ts: null, p23PeakTs: null, peakTopPx: null, peakBotPx: null,
    skipped: null, exit2Ts: null, subPeaksJson: null, ...p,
  };
}

const prices = new Map<string, number>();
const priceAt: PriceAt = (day, sym, kind, strike, ts) => prices.get([day, sym, kind, strike, ts].join("|")) ?? null;

test("every point 3 becomes a signal, with or without a paper entry; point 2 is the next same-strike 2/3 with the bottom leg on top", () => {
  const a = cyc({ startTs: at("10:00:00"), strike: 25150, topKind: "PE", p23Ts: at("10:02:00"), p23PeakTs: at("10:01:30"), peakBotPx: 150 });
  const b = cyc({ startTs: at("10:10:00"), strike: 25150, topKind: "CE", p23Ts: at("10:12:00"), p23PeakTs: at("10:11:40"), peakTopPx: 155 });
  const other = cyc({ startTs: at("10:05:00"), strike: 25200, topKind: "CE", p23Ts: at("10:06:00"), peakTopPx: 140 });
  prices.set([DAY, "NIFTY", "CE", 25150, at("10:02:00")].join("|"), 151.2);
  prices.set([DAY, "NIFTY", "CE", 25150, at("10:12:00")].join("|"), 154.8);
  const sigs = buildSignals([a, b, other], [], priceAt, at("11:00:00"));
  assert.equal(sigs.length, 3);
  const s = sigs.find((x) => x.id === a.id)!;
  assert.equal(s.entered, false);
  assert.equal(s.kind, "CE");
  assert.equal(s.p3Px, 151.2);
  assert.equal(s.p2Ts, at("10:12:00"));
  assert.equal(s.p2PeakTs, at("10:11:40"));
  assert.equal(s.p2Px, 154.8);
  assert.equal(s.hit, true);
  // the other strike's point 3 is its own signal and does not end the 25150 signal
  const o = sigs.find((x) => x.id === other.id)!;
  assert.equal(o.strike, 25200);
});

test("hit rule: point 2 exit above entry before charges; stop, square-off and no point 2 by day end are misses", () => {
  assert.equal(isHit({ endKind: "2", p2Px: 101, avgEntry: 100 }), true);
  assert.equal(isHit({ endKind: "2", p2Px: 100, avgEntry: 100 }), false);
  assert.equal(isHit({ endKind: "2", p2Px: 99, avgEntry: 100 }), false);
  assert.equal(isHit({ endKind: "stop", p2Px: 120, avgEntry: 100 }), false);
  assert.equal(isHit({ endKind: "flat", p2Px: 120, avgEntry: 100 }), false);
  assert.equal(isHit({ endKind: "eod", p2Px: null, avgEntry: 100 }), false);

  const a = cyc({ startTs: at("10:00:00"), strike: 25150, topKind: "PE", p23Ts: at("10:02:00") });
  const trade: SignalTrade = {
    id: "t1", day: DAY, symbol: "NIFTY", strike: 25150, kind: "CE", securityId: "1", circleTs: a.startTs,
    entryTs: at("10:02:00"), entry: 150, exitTs: at("10:30:00"), exit: 151, status: "closed", exitPoint: "2",
    lots: 2, lot: 65, pnlReal: -10, adds: [{ label: "3.1", ts: at("10:10:00"), ltp: 154 }],
  };
  // average entry = (150 + 154) / 2 = 152; exit 151 is below it -> miss even though above the first entry
  const [s] = buildSignals([a], [trade], priceAt, at("11:00:00"));
  assert.equal(s.entered, true);
  assert.equal(s.avgEntry, 152);
  assert.equal(s.hit, false);

  const stop = { ...trade, exitPoint: "stop", exit: 160 };
  assert.equal(buildSignals([a], [stop], priceAt, at("11:00:00"))[0]!.hit, false);

  const noNext = cyc({ startTs: at("14:00:00"), strike: 25300, topKind: "CE", p23Ts: at("14:02:00") });
  const eod = buildSignals([noNext], [], priceAt, at("15:31:00"))[0]!;
  assert.equal(eod.endKind, "eod");
  assert.equal(eod.endTs, dayEndTs(DAY));
  assert.equal(eod.hit, false);
  const stillOpen = buildSignals([noNext], [], priceAt, at("14:30:00"))[0]!;
  assert.equal(stillOpen.status, "active");
  assert.equal(stillOpen.hit, null);
});

function trade(day: string, strike: number, p3: string, p2: string | null, symbol = "NIFTY"): { c: SignalCycle; t: SignalTrade } {
  const c = cyc({ day, symbol, startTs: at("09:30:00", day), strike, topKind: "PE", p23Ts: at(p3, day) });
  const t: SignalTrade = {
    id: "t|" + symbol + "|" + strike + "|" + day, day, symbol, strike, kind: "CE", securityId: "1", circleTs: c.startTs,
    entryTs: at(p3, day), entry: 100, exitTs: p2 ? at(p2, day) : at("15:15:00", day), exit: p2 ? 101 : 90,
    status: "closed", exitPoint: p2 ? "2" : "flat", lots: 1, lot: 65, pnlReal: null, adds: [],
  };
  return { c, t };
}

test("probability is causal: only outcomes known before now count, conditioned on the same elapsed time", () => {
  const past = [
    ...Array.from({ length: 6 }, (_, i) => trade("2026-12-29", 25000 + i * 50, "10:00:00", "10:04:00")),
    ...Array.from({ length: 6 }, (_, i) => trade("2026-12-29", 26000 + i * 50, "10:00:00", null)),
    trade("2026-12-29", 1000, "10:00:00", "10:01:00", "SBIN"),
  ];
  const live = cyc({ startTs: at("10:00:00"), strike: 25150, topKind: "PE", p23Ts: at("10:00:00") });
  const cycles = [...past.map((x) => x.c), live];
  const trades = past.map((x) => x.t);
  const now = at("10:02:00");
  const sigs = buildSignals(cycles, trades, priceAt, now);
  const sig = sigs.find((s) => s.id === live.id)!;
  assert.equal(sig.status, "active");
  const p = pointTwoProbability(sig, sigs, 10, now);
  // elapsed 2 min: all 12 NIFTY past signals were still waiting at 2 min; 6 of them reached point 2 by 10 min
  assert.equal(p.n, 12);
  assert.equal(p.hits, 6);
  assert.equal(p.pct, 50);

  // At 10:05 the 6 fast ones already reached point 2, so only the 6 slow ones are comparable -> not enough history
  const later = at("10:05:00");
  const sigs2 = buildSignals(cycles, trades, priceAt, later);
  const q = pointTwoProbability(sigs2.find((s) => s.id === live.id)!, sigs2, 10, later);
  assert.equal(q.n, 6);
  assert.equal(q.pct, null);
  assert.equal(q.enough, false);

  // After the window the probability is 0 and marked passed
  const r = pointTwoProbability(sig, sigs, 10, at("10:10:00"));
  assert.equal(r.passed, true);
  assert.equal(r.pct, 0);
});

test("probability ignores outcomes that were not known yet (no look-ahead)", () => {
  const past = Array.from({ length: 10 }, (_, i) => trade("2026-12-29", 25000 + i * 50, "10:00:00", "10:03:00"));
  // today's earlier signals: unresolved at 10:02 (window ends 10:05), they reach point 2 at 10:04
  const earlier = Array.from({ length: 5 }, (_, i) => trade(DAY, 24000 + i * 50, "09:55:00", "10:04:00"));
  const live = cyc({ startTs: at("10:00:00"), strike: 25150, topKind: "PE", p23Ts: at("10:00:00") });
  const cycles = [...past.map((x) => x.c), ...earlier.map((x) => x.c), live];
  const trades = [...past.map((x) => x.t), ...earlier.map((x) => x.t)];
  const now = at("10:02:00");
  const before = buildSignals(cycles, trades, priceAt, now);
  const pBefore = pointTwoProbability(before.find((s) => s.id === live.id)!, before, 10, now);
  assert.equal(pBefore.n, 10);
  assert.equal(pBefore.pct, 100);

  // evaluated at the same 10:02 but with the later exits present in the data: same answer
  const withFuture = buildSignals(cycles, trades, priceAt, at("12:00:00"));
  const pSame = pointTwoProbability(withFuture.find((s) => s.id === live.id)!, withFuture, 10, now);
  assert.equal(pSame.n, 10);
  assert.equal(pSame.hits, pBefore.hits);
});

test("summary counts signals, hit share of finished signals and average point 3 to point 2 time", () => {
  const a = cyc({ startTs: at("10:00:00"), strike: 25150, topKind: "PE", p23Ts: at("10:00:00"), peakBotPx: 100 });
  const b = cyc({ startTs: at("10:05:00"), strike: 25150, topKind: "CE", p23Ts: at("10:10:00"), peakTopPx: 105 });
  const s = summarizeSignals(buildSignals([a, b], [], priceAt, at("15:31:00")));
  assert.equal(s.signals, 2);
  assert.equal(s.finished, 2);
  assert.equal(s.hits, 1);
  assert.equal(s.hitPct, 50);
  assert.equal(s.avgP2Sec, 600);
});
