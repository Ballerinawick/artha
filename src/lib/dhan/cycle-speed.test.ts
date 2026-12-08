import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CycleEngine, CYCLE_TUNE, costPerShare, fillPrice, parityStrike, statutory, STRATEGY_ID, type LegQuote, type Obs } from "./cycle-speed.ts";

const T0 = Date.UTC(2026, 11, 8, 4, 30); // 10:00 IST
const minOf = (t: number) => Math.floor(t / 60_000 + 330) % 1440;

/** Drive one engine through [seconds, ce, pe, future] keyframes, linearly interpolated per second. */
function run(eng: CycleEngine, keys: [number, number, number, number][], t0 = T0) {
  const out = [];
  const px = new Map<string, number>();
  const priceOf = (id: string): LegQuote | undefined => {
    const ltp = px.get(id);
    return ltp == null ? undefined : { id, ltp, quote: { bid: ltp - 0.1, ask: ltp + 0.1, t: now } };
  };
  let now = t0;
  for (let i = 0; i + 1 < keys.length; i++) {
    const [s0, c0, p0, f0] = keys[i]!, [s1, c1, p1, f1] = keys[i + 1]!;
    for (let s = s0; s < s1 || (i + 2 === keys.length && s === s1); s++) {
      const w = (s - s0) / (s1 - s0);
      now = t0 + s * 1000;
      const ce = c0 + (c1 - c0) * w, pe = p0 + (p1 - p0) * w, fut = f0 + (f1 - f0) * w;
      px.set("ce", ce); px.set("pe", pe);
      const o: Obs = { t: now, minute: minOf(now), ce: priceOf("ce")!, pe: priceOf("pe")!, strike: 26000, future: fut };
      out.push(...eng.step(o, priceOf));
    }
  }
  return out;
}

test("costs: statutory and the per-share round trip are in the researched range", () => {
  const c = statutory(100 * 65, 100 * 65);
  assert.ok(c > 55 && c < 70, `statutory ${c}`);
  assert.ok(costPerShare(100, 65) > 1.5 && costPerShare(100, 65) < 2.5);
  assert.equal(fillPrice(100, "buy", { bid: 99.9, ask: 100.1, t: 0 }, 1000), 100.1);
  assert.equal(fillPrice(100, "sell", undefined, 0), 99.5); // no quote: LTP − 0.5 %
});

test("full cycle: circle -> speed ok -> A exits at max expansion -> B at point 3 -> B exits at next circle", () => {
  const eng = new CycleEngine("NIFTY", 65);
  const tr = run(eng, [
    [0, 100, 103, 26000],
    [5, 104, 100, 26000], // circle: CE goes on top
    [65, 106, 99, 26020], // +60 s: gap 7 (≈3.5 costs), future +20 pts the CE way -> enter A
    [125, 116, 92, 26060], // max expansion: gap 24
    [140, 108, 96, 26040], // gives back > 35 % of the widening -> exit A; PE up from its low -> B
    [200, 100, 110, 25980], // PE crosses on top -> next circle closes B
  ]);
  const closed = eng.trades.filter((t) => t.status === "closed");
  assert.equal(eng.trades.length, 2, JSON.stringify(eng.trades.map((t) => [t.leg, t.kind, t.exitWhy])));
  const [a, b] = closed;
  assert.equal(a!.leg, "A"); assert.equal(a!.kind, "CE"); assert.equal(a!.exitWhy, "max-expansion");
  assert.equal(b!.leg, "B"); assert.equal(b!.kind, "PE"); assert.equal(b!.exitWhy, "next-circle");
  for (const t of closed) {
    assert.equal(t.strategy, STRATEGY_ID);
    assert.ok(t.id.startsWith("cycle-speed|NIFTY|"));
    assert.ok(Math.abs(t.pnlApp! - ((t.exitLtp! - t.entryLtp) * 65 - 60)) < 1e-9);
    assert.ok(Math.abs(t.pnlReal! - ((t.exitFill! - t.entryFill) * 65 - t.costReal!)) < 1e-9);
    assert.ok(t.pnlReal! < t.pnlApp! + 60, "realistic P&L pays the spread and charges");
  }
  assert.ok(a!.entryTs - a!.circleTs >= CYCLE_TUNE.decideSec * 1000);
  assert.ok(tr.length >= 4);
});

test("speed filter: future moving against the circle -> no entry", () => {
  const eng = new CycleEngine("NIFTY", 65);
  run(eng, [[0, 100, 103, 26000], [5, 104, 100, 26000], [65, 106, 99, 25990], [120, 110, 96, 25980]]);
  assert.equal(eng.trades.length, 0);
  assert.match(eng.cyc!.skipped!, /futSpd/);
});

test("speed filter: gap already too wide (> 4.27 costs) at +60 s -> no entry", () => {
  const eng = new CycleEngine("NIFTY", 65);
  run(eng, [[0, 100, 103, 26000], [5, 104, 100, 26000], [65, 112, 92, 26030], [90, 113, 91, 26030]]);
  assert.equal(eng.trades.length, 0);
  assert.match(eng.cyc!.skipped!, /gapCost/);
});

test("no entries before 09:30 and everything is flat at 15:15", () => {
  const early = new CycleEngine("NIFTY", 65);
  run(early, [[0, 100, 103, 26000], [5, 104, 100, 26000], [65, 106, 99, 26020], [90, 107, 98, 26025]], Date.UTC(2026, 11, 8, 3, 50)); // 09:20 IST
  assert.equal(early.trades.length, 0);
  const late = new CycleEngine("NIFTY", 65);
  // circle at 14:58:55, entry at 14:59:55, still open at 15:15 -> flat
  run(late, [[0, 100, 103, 26000], [5, 104, 100, 26000], [65, 106, 99, 26020], [1100, 106.5, 98.8, 26022]], Date.UTC(2026, 11, 8, 9, 28, 50));
  assert.equal(late.trades.length, 1);
  assert.equal(late.trades[0]!.exitWhy, "flat");
});

test("parity ATM keeps the current strike unless a neighbour is clearly closer", () => {
  const pairs = [{ strike: 100, ce: 10, pe: 12 }, { strike: 105, ce: 8, pe: 9.7 }];
  assert.equal(parityStrike(pairs, null), 105);
  assert.equal(parityStrike(pairs, 100), 100); // 1.7 is not < 80 % of 2
  assert.equal(parityStrike([{ strike: 100, ce: 10, pe: 12 }, { strike: 105, ce: 8, pe: 8.5 }], 100), 105);
});

test("hard paper: the strategy files have no order path and never read the live switches", () => {
  for (const f of ["cycle-speed.ts", "cycle-speed.server.ts"]) {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const bad of [/order-gate/, /realOrderGate/, /liveOrdersEnabled/, /ARTHA_LIVE/, /live_order/, /placeOrder|orders?\.dhan|\/v2\/orders/i, /from "\.\/(dhan|client|orders|watcher)/, /\bfetch\(/, /desk_setting/]) {
      assert.doesNotMatch(src, bad, `${f} must not reference ${bad}`);
    }
  }
  const server = readFileSync(new URL("./cycle-speed.server.ts", import.meta.url), "utf8");
  assert.match(server, /where nifty_trade\.strategy = 'cycle-speed'/, "upsert can never overwrite a desk row");
});

test("parity forward on today's numbers: K 26000, CE 18.15, PE 157.70 -> 25860.45, nearest strike 25850 (not 26150)", async () => {
  const { parityForward, parityCentre } = await import("./cycle-speed.ts");
  const f = parityForward([{ strike: 26000, ce: 18.15, pe: 157.7 }])!;
  assert.ok(Math.abs(f - 25860.45) < 1e-9);
  const strikes = Array.from({ length: 21 }, (_, i) => 25600 + 50 * i);
  assert.equal(parityCentre(strikes, f, null), 25850);
});

test("parity forward is the median over priced pairs and ignores unpriced ones", async () => {
  const { parityForward } = await import("./cycle-speed.ts");
  const f = parityForward([
    { strike: 25900, ce: 40, pe: 80 }, // 25860
    { strike: 26000, ce: 18.15, pe: 157.7 }, // 25860.45
    { strike: 26100, ce: 5, pe: 244 }, // 25861
    { strike: 26200, ce: 0, pe: 0 }, // not priced: ignored
  ])!;
  assert.ok(Math.abs(f - 25860.45) < 1e-9);
  assert.equal(parityForward([{ strike: 26000, ce: 0, pe: 5 }]), null);
});

test("NIFTY window = desk ATM±2 around the future plus parity±4; desk window always included", async () => {
  const { niftyWindow } = await import("./cycle-speed.ts");
  const strikes = Array.from({ length: 31 }, (_, i) => 25300 + 50 * i);
  const w = niftyWindow(strikes, 26000, 25850);
  assert.deepEqual(w, [25650, 25700, 25750, 25800, 25850, 25900, 25950, 26000, 26050, 26100]);
  for (const s of [25900, 25950, 26000, 26050, 26100]) assert.ok(w.includes(s));
  assert.deepEqual(niftyWindow(strikes, 26000, null), [25900, 25950, 26000, 26050, 26100]); // no parity yet: unchanged
});

test("re-centring has hysteresis: small drifts keep the centre, a clear move re-centres", async () => {
  const { parityCentre } = await import("./cycle-speed.ts");
  const strikes = Array.from({ length: 31 }, (_, i) => 25300 + 50 * i);
  assert.equal(parityCentre(strikes, 25872, 25850), 25850); // 22 pts: nearest still 25850
  assert.equal(parityCentre(strikes, 25880, 25850), 25850); // 30 pts past 25850 = 0.6 step, gain 0.2 step < band 0.5
  assert.equal(parityCentre(strikes, 25890, 25850), 25900); // 40 pts: gain 0.6 step -> re-centre
  assert.equal(parityCentre(strikes, 25870, 25900), 25900); // drifting back a little: stays 25900
  assert.equal(parityCentre(strikes, 25860, 25900), 25850); // clearly back
  assert.equal(parityCentre(strikes, null, 25850), 25850); // no priced pair: keep
});

test("fallback: with no chain, strike->ids are built from the legs the run follows (needs both CE and PE)", async () => {
  const { chainFromLegs, parityForward, parityCentre, niftyWindow } = await import("./cycle-speed.ts");
  const legs = new Map<string, { kind: string; strike: number }>([
    ["1", { kind: "CE", strike: 26000 }], ["2", { kind: "PE", strike: 26000 }],
    ["3", { kind: "CE", strike: 26050 }], ["4", { kind: "PE", strike: 26050 }],
    ["5", { kind: "CE", strike: 26100 }], // no PE: dropped
    ["9", { kind: "FUT", strike: 0 }],
  ]);
  const chain = chainFromLegs(legs.entries());
  assert.deepEqual(chain, [{ strike: 26000, ce: "1", pe: "2" }, { strike: 26050, ce: "3", pe: "4" }]);
  // today's 09:41 numbers: 26000 CE 13.85 / PE 149.65 -> forward 25864.20; the ladder-only chain centres on 26000
  // (its nearest strike) and the window is still built, so nothing throws and nothing is skipped silently
  const f = parityForward([{ strike: 26000, ce: 13.85, pe: 149.65 }])!;
  assert.ok(Math.abs(f - 25864.2) < 1e-9);
  const c = parityCentre(chain.map((r) => r.strike), f, null);
  assert.equal(c, 26000);
  assert.deepEqual(niftyWindow(chain.map((r) => r.strike), 26075, c), [26000, 26050]);
});

test("full weekly chain from instrument-master rows: only NSE OPTIDX of exactly NIFTY on that expiry, both legs", async () => {
  const { niftyChainFromRows, parityForward, parityCentre, niftyWindow } = await import("./cycle-speed.ts");
  const mk = (o: Record<string, string>) => (name: string) => o[name] ?? "";
  const rows = [];
  let id = 100;
  for (let k = 25600; k <= 26400; k += 50) for (const t of ["CE", "PE"]) rows.push(mk({ SEM_EXM_EXCH_ID: "NSE", SEM_INSTRUMENT_NAME: "OPTIDX", SEM_TRADING_SYMBOL: `NIFTY-08Dec2026-${k}-${t}`, SEM_EXPIRY_DATE: "2026-12-08 14:30:00", SEM_SMST_SECURITY_ID: String(id++), SEM_OPTION_TYPE: t, SEM_STRIKE_PRICE: String(k) }));
  rows.push(mk({ SEM_EXM_EXCH_ID: "NSE", SEM_INSTRUMENT_NAME: "OPTIDX", SEM_TRADING_SYMBOL: "BANKNIFTY-08Dec2026-58000-CE", SEM_EXPIRY_DATE: "2026-12-08 14:30:00", SEM_SMST_SECURITY_ID: "1", SEM_OPTION_TYPE: "CE", SEM_STRIKE_PRICE: "58000" }));
  rows.push(mk({ SEM_EXM_EXCH_ID: "NSE", SEM_INSTRUMENT_NAME: "OPTIDX", SEM_TRADING_SYMBOL: "NIFTY-15Dec2026-26000-CE", SEM_EXPIRY_DATE: "2026-12-15 14:30:00", SEM_SMST_SECURITY_ID: "2", SEM_OPTION_TYPE: "CE", SEM_STRIKE_PRICE: "26000" }));
  const chain = niftyChainFromRows(rows, "2026-12-08");
  assert.equal(chain.length, 17);
  assert.equal(chain[0]!.strike, 25600);
  const strikes = chain.map((r) => r.strike);
  const c = parityCentre(strikes, parityForward([{ strike: 26000, ce: 13.85, pe: 149.65 }]), null);
  assert.equal(c, 25850);
  const w = niftyWindow(strikes, 26075, c);
  assert.ok(w.includes(25650) && w.includes(26100), `window ${w}`); // parity±4 reaches 25650..26050, desk ATM±2 reaches 26150
  assert.ok(w.includes(25850) && w.includes(26150));
});

test("diagnostic line carries chain size, priced pairs, forward, centre and subscribed strikes", async () => {
  const { parityCheckLine } = await import("./cycle-speed.ts");
  const line = parityCheckLine({ symbol: "NIFTY", chain: 41, pairs: 3, forward: 25864.2, centre: 25850, subscribed: [25850, 25900], anchor: 26075, source: "run chain" });
  assert.match(line, /^\[cycle-speed\] NIFTY parity check: chain 41 strikes \(run chain\), priced pairs 3, forward 25864\.20, centre 25850, future 26075\.00, subscribed strikes \[25850,25900\]$/);
  assert.match(parityCheckLine({ symbol: "NIFTY", chain: 0, pairs: 0, forward: null, centre: null, subscribed: [], anchor: 0, source: "no chain" }), /forward n\/a, centre n\/a, future 0 \(no price yet\)/);
});

test("trading days left: weekdays after today up to the expiry; 0 on expiry day; holidays skipped", async () => {
  const { tradingDaysLeft, dayTypeOf } = await import("./cycle-speed.ts");
  assert.equal(tradingDaysLeft("2026-12-08", "2026-12-08"), 0); // Tuesday, NIFTY weekly expiry today
  assert.equal(tradingDaysLeft("2026-12-07", "2026-12-08"), 1);
  assert.equal(tradingDaysLeft("2026-12-04", "2026-12-08"), 2); // Fri -> Mon, Tue
  assert.equal(tradingDaysLeft("2026-12-08", "2026-12-15"), 5);
  assert.equal(tradingDaysLeft("2026-12-04", "2026-12-08", new Set(["2026-12-07"])), 1);
  assert.equal(tradingDaysLeft("2026-12-08", "2026-12-29"), 15); // a stock's monthly expiry: normal
  assert.equal(tradingDaysLeft("2026-12-09", "2026-12-08"), 0);
  assert.deepEqual([0, 1, 2, 3, 5].map(dayTypeOf), ["expiry-day", "expiry-week", "expiry-week", "normal", "normal"]);
});

test("dayProfile: normal = CYCLE_TUNE; expiry-week give 30; expiry-day give 25, 10 min hold, no entries from 13:30", async () => {
  const { dayProfile } = await import("./cycle-speed.ts");
  assert.deepEqual(dayProfile(3), { dte: 3, dayType: "normal", givePct: 35, maxHoldMs: null, lastEntryMin: 900 });
  assert.deepEqual(dayProfile(15), { dte: 15, dayType: "normal", givePct: CYCLE_TUNE.givePct, maxHoldMs: null, lastEntryMin: CYCLE_TUNE.lastEntryMin });
  assert.deepEqual(dayProfile(2), { dte: 2, dayType: "expiry-week", givePct: 30, maxHoldMs: null, lastEntryMin: 900 });
  assert.deepEqual(dayProfile(1), { dte: 1, dayType: "expiry-week", givePct: 30, maxHoldMs: null, lastEntryMin: 900 });
  assert.deepEqual(dayProfile(0), { dte: 0, dayType: "expiry-day", givePct: 25, maxHoldMs: 600_000, lastEntryMin: 810 });
  assert.equal(CYCLE_TUNE.flatMin, 915); // square-off is 15:15 on every day type
});

test("expiry-day: a trade is closed after 10 minutes with exit reason dte-maxhold and carries dte/day_type", async () => {
  const { dayProfile } = await import("./cycle-speed.ts");
  const eng = new CycleEngine("NIFTY", 65);
  eng.setProfile(dayProfile(0));
  // enter A at +60 s, then the gap keeps widening slowly (never gives back) and the legs hover
  run(eng, [[0, 100, 103, 26000], [5, 104, 100, 26000], [65, 106, 99, 26020], [700, 110, 98, 26060]]);
  const a = eng.trades.find((t) => t.leg === "A")!;
  assert.equal(a.exitWhy, "dte-maxhold");
  assert.ok(a.exitTs! - a.entryTs >= 600_000 && a.exitTs! - a.entryTs < 602_000);
  assert.equal(a.dte, 0); assert.equal(a.dayType, "expiry-day");
  // the same path on a normal day is NOT closed by time
  const normal = new CycleEngine("NIFTY", 65);
  normal.setProfile(dayProfile(5));
  run(normal, [[0, 100, 103, 26000], [5, 104, 100, 26000], [65, 106, 99, 26020], [700, 110, 98, 26060]]);
  const n = normal.trades.find((t) => t.leg === "A")!;
  assert.notEqual(n.exitWhy, "dte-maxhold");
  assert.equal(n.dayType, "normal");
});

test("expiry-day: no new entry from 13:30 IST, but a normal day still enters at that time", async () => {
  const { dayProfile } = await import("./cycle-speed.ts");
  const start = Date.UTC(2026, 11, 8, 7, 59, 50); // 13:29:50 IST: circle at +5 s, decision at 13:30:55
  const day0 = new CycleEngine("NIFTY", 65); day0.setProfile(dayProfile(0));
  run(day0, [[0, 100, 103, 26000], [5, 104, 100, 26000], [65, 106, 99, 26020], [90, 107, 98, 26025]], start);
  assert.equal(day0.trades.length, 0);
  assert.match(day0.cyc!.skipped!, /outside entry window/);
  const normal = new CycleEngine("NIFTY", 65); normal.setProfile(dayProfile(4));
  run(normal, [[0, 100, 103, 26000], [5, 104, 100, 26000], [65, 106, 99, 26020], [90, 107, 98, 26025]], start);
  assert.equal(normal.trades.length, 1);
});

test("expiry-day trail gives back 25 %: exits earlier in the retrace than the 35 % normal-day trail", async () => {
  const { dayProfile } = await import("./cycle-speed.ts");
  const path: [number, number, number, number][] = [[0, 100, 103, 26000], [5, 104, 100, 26000], [65, 106, 99, 26020], [125, 116, 92, 26060], [160, 112, 95, 26050], [200, 108, 97, 26040]];
  const exitAt = (dte: number) => { const e = new CycleEngine("NIFTY", 65); e.setProfile(dayProfile(dte)); run(e, path); return e.trades.find((t) => t.leg === "A")!.exitTs!; };
  assert.ok(exitAt(0) <= exitAt(5));
  assert.ok(exitAt(2) <= exitAt(5));
});
