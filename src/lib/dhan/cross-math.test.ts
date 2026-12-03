import assert from "node:assert/strict";
import test from "node:test";
import { nextDayFile } from "./day-tape.ts";
import { DEFAULT_DYN, DEFAULT_EXIT, DEFAULT_TUNE, WATCH_EXIT, costUnit, legNoise, dynPlanFor, EMPTY_BOOK, LIVE_COOLDOWN_MS, LIVE_HOLD_MS, crossFrame, crossPnl, crossTune, flipOf, givebackOf, reduceAtm, type BookSnap, type CrossTrade, type CrossTune, type WaveLeg } from "./cross-math.ts";
import { contractIsLive, niftyWeekday, pickExpiry } from "./week.ts";

/** Wednesday 21 Oct 2026, minute offset from 09:15 IST. */
function at(minute: number): number {
  return Date.UTC(2026, 9, 21, 3, 45 + minute, 0);
}

function leg(id: string, type: "CE" | "PE", strike: number, points: [number, number][]): WaveLeg {
  return {
    contract: { securityId: id, type, strike },
    ltp: points[points.length - 1]?.[1] ?? 0,
    bars: points.map(([t, c]) => ({ t, c })),
    prints: [],
  };
}

test("a one-rupee wiggle does not close the buy", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 6],
        [at(2), 5.4],
        [at(3), 5.6],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 6],
        [at(1), 10],
        [at(2), 6.4],
        [at(3), 6.2],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(4),
  );
  assert.equal(book.total, 1);
  assert.equal(book.trades[0]?.status, "open");
  assert.equal(book.trades[0]?.buy.type, "PE");
  assert.equal(book.trades[0]?.lots, 1);
});

test("the buy closes at the real high, not at the next circle", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 6],
        [at(2), 4],
        [at(3), 2],
        [at(4), 5],
        [at(5), 12],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 6],
        [at(1), 10],
        [at(2), 12],
        [at(3), 14],
        [at(4), 10],
        [at(5), 6],
      ]),
      leg("c2", "CE", 22950, [
        [at(0), 12],
        [at(1), 4],
      ]),
      leg("p2", "PE", 22950, [
        [at(0), 4],
        [at(1), 12],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(6),
  );
  assert.equal(book.total, 2);
  const closed = book.trades.find((trade) => trade.status === "closed");
  assert.equal(closed?.buy.type, "PE");
  assert.equal(closed?.buy.exit, 14);
  assert.equal(closed?.exitTs, at(3));
  assert.equal(book.trades.find((trade) => trade.status === "open")?.buy.type, "CE");
});

test("a failed circle closes when the other leg takes the lead, and does not switch", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23050, [
        [at(46), 150],
        [at(47), 167],
        [at(48), 160],
        [at(49), 142],
      ]),
      leg("p", "PE", 23050, [
        [at(46), 184],
        [at(47), 166],
        [at(48), 172],
        [at(49), 198],
      ]),
    ],
    65,
    "2026-10-27",
    23050,
    at(50),
  );
  assert.equal(book.total, 1);
  const trade = book.trades[0];
  assert.equal(trade?.status, "closed");
  assert.equal(trade?.buy.type, "CE");
  assert.equal(trade?.exitWhy, "flipped");
  assert.equal(trade?.buy.exit, 160);
  assert.equal(trade?.exitTs, at(48));
  assert.ok(crossPnl(trade!, trade!.buy.exit ?? 0, true) > (142 - 167) * 65);
  const again = reduceAtm(book, [
    leg("c", "CE", 23050, [
      [at(46), 150],
      [at(47), 167],
      [at(48), 160],
      [at(49), 142],
    ]),
    leg("p", "PE", 23050, [
      [at(46), 184],
      [at(47), 166],
      [at(48), 172],
      [at(49), 198],
    ]),
  ], 65, "2026-10-27", 23050, at(50));
  assert.equal(again.total, 1);
});

test("a new circle after the exit can be bought, the flip itself cannot", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23050, [
        [at(46), 150],
        [at(47), 167],
        [at(48), 160],
        [at(49), 150],
        [at(52), 140],
        [at(53), 155],
      ]),
      leg("p", "PE", 23050, [
        [at(46), 184],
        [at(47), 166],
        [at(48), 172],
        [at(49), 180],
        [at(52), 170],
        [at(53), 150],
      ]),
    ],
    65,
    "2026-10-27",
    23050,
    at(54),
  );
  assert.equal(book.total, 2);
  const closed = book.trades.find((trade) => trade.status === "closed");
  const open = book.trades.find((trade) => trade.status === "open");
  assert.equal(closed?.exitWhy, "flipped");
  assert.equal(closed?.buy.exit, 160);
  assert.equal(open?.buy.type, "CE");
  assert.ok((open?.entryTs ?? 0) > (closed?.exitTs ?? 0));
});

test("a spike is not a cross and not the high", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 10],
        [at(2), 10],
        [at(3), 10],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 8],
        [at(1), 80],
        [at(2), 8],
        [at(3), 8],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(4),
  );
  assert.equal(book.total, 0);
});

test("nothing new opens after 15:20, and 15:29 flattens what is open", () => {
  const open = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 6],
        [at(360), 5],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 6],
        [at(1), 10],
        [at(360), 11],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(380),
  );
  assert.equal(open.trades.filter((trade) => trade.status === "open").length, 0);
  assert.equal(open.trades[0]?.status, "closed");
  assert.equal(open.trades[0]?.exitTs, at(360));
});

test("a desk cut flats at 15:20 without moving the cash-session default", () => {
  const cut = { lastEntry: 15 * 60 + 20, flat: 15 * 60 + 20 };
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 6],
        [at(365), 5],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 6],
        [at(1), 10],
        [at(365), 11],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(370),
    cut,
  );
  assert.equal(book.trades.filter((trade) => trade.status === "open").length, 0);
  assert.equal(book.trades[0]?.status, "closed");
  assert.equal(book.trades[0]?.exitWhy, "flat");
  assert.equal(book.trades[0]?.exitTs, at(365));
});

test("one lot profit is the premium move times 65, then sixty off", () => {
  const trade = { lots: 1, lot: 65, buy: { entry: 100, mark: 110 } } as CrossTrade;
  assert.equal(crossPnl(trade, 110, false), 650);
  assert.equal(crossPnl(trade, 110, true), 590);
});

test("Wednesday does not keep Tuesday's expiry, and the next day starts empty", () => {
  assert.equal(pickExpiry(["2026-10-20", "2026-10-27"], "2026-10-21"), "2026-10-27");
  assert.equal(pickExpiry(["2026-10-20"], "2026-10-20"), "2026-10-20");
  assert.equal(contractIsLive("2026-11-23", "2026-11-25"), false);
  assert.equal(contractIsLive("2026-12-29", "2026-11-25"), true);
  assert.equal(niftyWeekday(new Date(Date.UTC(2026, 9, 21, 4, 0))), "Wednesday · day 1");
  assert.equal(niftyWeekday(new Date(Date.UTC(2026, 9, 20, 4, 0))), "Tuesday · expiry");
  const rolled = nextDayFile(
    { date: "2026-10-20", expiry: "2026-10-20", legs: { c: [{ t: 1, c: 10 }] } },
    "2026-10-21",
    "2026-10-27",
  );
  assert.deepEqual(rolled.legs, {});
  assert.equal(rolled.expiry, "2026-10-27");
});


/** IST 15:02 plus `sec` seconds on the same Wednesday, as used in the 27 Nov lag report. */
function at152(sec: number): number {
  return at(5 * 60 + 47) + sec * 1000;
}

function liveLeg(id: string, type: "CE" | "PE", strike: number, points: [number, number][]): WaveLeg {
  return {
    contract: { securityId: id, type, strike },
    ltp: points[points.length - 1]?.[1] ?? 0,
    bars: [],
    prints: points.map(([t, c]) => ({ t, c })),
  };
}

function walk(ce: [number, number][], pe: [number, number][], now: number) {
  return reduceAtm(EMPTY_BOOK, [liveLeg("c", "CE", 63300, ce), liveLeg("p", "PE", 63300, pe)], 30, "2026-12-29", 63300, now, undefined, "live");
}

test("the desk defaults to confirmed candle closes; live and 1m are opt-in", () => {
  assert.equal(crossFrame({}), "close");
  assert.equal(crossFrame({ ARTHA_CROSS_FRAME: "close" }), "close");
  assert.equal(crossFrame({ ARTHA_CROSS_FRAME: "junk" }), "close");
  assert.equal(crossFrame({ ARTHA_CROSS_FRAME: "1m" }), "1m");
  assert.equal(crossFrame({ ARTHA_CROSS_FRAME: "live" }), "live");
});

test("live frame buys at the confirming LTP the second the cross clears ₹1, not on the next candle close", () => {
  // CE starts ahead; PE rises through and is ₹1.50 ahead at 15:02:18.
  const ce: [number, number][] = [
    [at152(10), 1270],
    [at152(17), 1266],
    [at152(18), 1265],
  ];
  const pe: [number, number][] = [
    [at152(10), 1260],
    [at152(17), 1265.5],
    [at152(18), 1266.5],
  ];
  const live = walk(ce, pe, at152(18));
  assert.equal(live.total, 1);
  assert.equal(live.trades[0]?.status, "open");
  assert.equal(live.trades[0]?.buy.type, "PE");
  assert.equal(live.trades[0]?.frame, "live");
  assert.equal(live.trades[0]?.entryTs, at152(18));
  assert.equal(live.trades[0]?.buy.entry, 1266.5);
  // Same prints, 1m frame: no closed 1-minute bar yet, so no trade until the minute closes.
  const candle = reduceAtm(EMPTY_BOOK, [liveLeg("c", "CE", 63300, ce), liveLeg("p", "PE", 63300, pe)], 30, "2026-12-29", 63300, at152(18));
  assert.equal(candle.total, 0);
});

test("1m frame waits for the next close, so a 15:02:18 cross is only seen at 15:04", () => {
  // Bars are stamped at the minute start and hold the close. A cross between the 15:02 and 15:03
  // closes is interpolated around 15:02:18, but samplesOf drops the forming bar, so it appears
  // only once 15:03 has closed (15:04:00).
  const ce = leg("c", "CE", 63300, [
    [at152(0) - 60_000, 1274],
    [at152(0), 1270],
    [at152(0) + 60_000, 1260],
  ]);
  const pe = leg("p", "PE", 63300, [
    [at152(0) - 60_000, 1256],
    [at152(0), 1260],
    [at152(0) + 60_000, 1272],
  ]);
  const beforeClose = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-29", 63300, at152(0) + 60_000 + 30_000);
  assert.equal(beforeClose.total, 0);
  const afterClose = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-29", 63300, at152(0) + 2 * 60_000);
  assert.equal(afterClose.total, 1);
  assert.equal(afterClose.trades[0]?.buy.type, "PE");
  assert.ok((afterClose.trades[0]?.entryTs ?? 0) > at152(0));
  assert.ok((afterClose.trades[0]?.entryTs ?? 0) < at152(0) + 60_000);
});

test("live frame exits a turn at the confirming LTP, in the same minute, not at the peak and not on the next close", () => {
  const ce: [number, number][] = [
    [at152(10), 1270],
    [at152(18), 1265],
    [at152(40), 1260],
    [at152(70), 1254],
    [at152(100), 1258],
  ];
  const pe: [number, number][] = [
    [at152(10), 1260],
    [at152(18), 1266.5],
    [at152(40), 1268],
    [at152(70), 1272], // lead 18, the peak
    [at152(100), 1268], // giveback of ₹6 from the peak, still ahead
  ];
  const open = walk(ce.slice(0, 2), pe.slice(0, 2), at152(18));
  assert.equal(open.trades[0]?.status, "open");
  const closed = reduceAtm(open, [liveLeg("c", "CE", 63300, ce), liveLeg("p", "PE", 63300, pe)], 30, "2026-12-29", 63300, at152(100), undefined, "live");
  assert.equal(closed.trades[0]?.status, "closed");
  assert.equal(closed.trades[0]?.exitWhy, "turned");
  assert.equal(closed.trades[0]?.exitTs, at152(100));
  assert.equal(closed.trades[0]?.buy.exit, 1268);
});

test("a live flicker of less than ₹1 through the cross is not a buy", () => {
  const ce: [number, number][] = [
    [at152(10), 1266],
    [at152(18), 1265.4],
    [at152(19), 1265.8],
  ];
  const pe: [number, number][] = [
    [at152(10), 1265],
    [at152(18), 1265.8], // PE ahead ₹0.40, then it crosses back
    [at152(19), 1265.2],
  ];
  const book = walk(ce, pe, at152(19));
  assert.equal(book.total, 0);
});

test("live frame does not exit in the first 3 s, and does not re-enter until the cooldown has passed", () => {
  // Enter late in 15:01 so the 15 s cooldown overlaps the next minute (hit ids are per minute).
  const entry = at152(0) - 10_000;
  const tooSoon = entry + LIVE_HOLD_MS - 500;
  const ceOpen: [number, number][] = [
    [entry - 8_000, 1270],
    [entry, 1265],
    [tooSoon, 1272],
  ];
  const peOpen: [number, number][] = [
    [entry - 8_000, 1260],
    [entry, 1266.5],
    [tooSoon, 1260],
  ];
  const held = reduceAtm(EMPTY_BOOK, [liveLeg("c", "CE", 63300, ceOpen), liveLeg("p", "PE", 63300, peOpen)], 30, "2026-12-29", 63300, tooSoon, undefined, "live");
  assert.equal(held.trades[0]?.status, "open");

  const flipAt = entry + LIVE_HOLD_MS + 500;
  const ceFlip: [number, number][] = [...ceOpen, [flipAt, 1274]];
  const peFlip: [number, number][] = [...peOpen, [flipAt, 1260]];
  const flipped = reduceAtm(held, [liveLeg("c", "CE", 63300, ceFlip), liveLeg("p", "PE", 63300, peFlip)], 30, "2026-12-29", 63300, flipAt, undefined, "live");
  assert.equal(flipped.trades[0]?.status, "closed");
  assert.equal(flipped.trades[0]?.exitWhy, "flipped");

  const midCool = flipAt + LIVE_COOLDOWN_MS - 1000; // 15:02:xx, new minute, still cooling
  const ceRe: [number, number][] = [...ceFlip, [midCool - 2000, 1274], [midCool, 1260]];
  const peRe: [number, number][] = [...peFlip, [midCool - 2000, 1260], [midCool, 1272]];
  const cooling = reduceAtm(flipped, [liveLeg("c", "CE", 63300, ceRe), liveLeg("p", "PE", 63300, peRe)], 30, "2026-12-29", 63300, midCool, undefined, "live");
  assert.equal(cooling.total, 1);

  const afterCool = at152(0) + 70_000; // 15:03:10, new minute and past the 15 s cooldown
  const ceGo: [number, number][] = [...ceFlip, [afterCool - 2000, 1274], [afterCool, 1260]];
  const peGo: [number, number][] = [...peFlip, [afterCool - 2000, 1260], [afterCool, 1272]];
  const again = reduceAtm(flipped, [liveLeg("c", "CE", 63300, ceGo), liveLeg("p", "PE", 63300, peGo)], 30, "2026-12-29", 63300, afterCool, undefined, "live");
  assert.equal(again.total, 2);
  assert.equal(again.trades.find((trade) => trade.status === "open")?.buy.type, "PE");
});


// ---------- "close" frame: confirmed 1-minute candle closes, acted on at the close ----------

/** The old exit rule (ARTHA_EXIT_MODE=turned): these tests pin it; the exit watcher has its own tests. */
const TURNED: CrossTune = { ...DEFAULT_TUNE, exit: { ...DEFAULT_EXIT, mode: "turned" } };

/** 1 Dec 2026 (Tuesday), IST hh:mm:ss. */
function ist(h: number, m: number, sec = 0): number {
  return Date.UTC(2026, 11, 1, h - 5, m - 30, sec);
}

/** Feed prints into legs the way watcher onTicks does (minute bars keyed by minute start holding the
 *  last price, plus 1 s prints), and call reduceAtm once per `every` ms, as the desk does per tick. */
function replay(frame: "close" | "live", ce: [number, number][], pe: [number, number][], from: number, to: number, every = 1000, tune: CrossTune = TURNED): BookSnap {
  const mk = (id: string, type: "CE" | "PE"): WaveLeg => ({ contract: { securityId: id, type, strike: 64400 }, ltp: 0, bars: [], prints: [] });
  const legs = [mk("c", "CE"), mk("p", "PE")];
  const feeds = [ce, pe];
  const at = [0, 0];
  let book: BookSnap = EMPTY_BOOK;
  for (let now = from; now <= to; now += every) {
    for (let k = 0; k < 2; k++) {
      const leg = legs[k]!;
      const feed = feeds[k]!;
      while (at[k]! < feed.length && feed[at[k]!]![0] <= now) {
        const [t, c] = feed[at[k]!]!;
        at[k] = at[k]! + 1;
        leg.ltp = c;
        const bucket = Math.floor(t / 60_000) * 60_000;
        const last = leg.bars[leg.bars.length - 1];
        if (!last || last.t !== bucket) leg.bars.push({ t: bucket, c });
        else last.c = c;
        leg.prints.push({ t, c });
      }
    }
    book = reduceAtm(book, legs, 30, "2026-12-30", 64400, now, undefined, frame, tune);
  }
  return book;
}

/** Closes per minute (stamped at minute start), for small hand-written cases. */
function closes(id: string, type: "CE" | "PE", values: [number, number][]): WaveLeg {
  return { contract: { securityId: id, type, strike: 64400 }, ltp: values[values.length - 1]?.[1] ?? 0, bars: values.map(([t, c]) => ({ t, c })), prints: [] };
}

test("tunables come from env with safe fallbacks", () => {
  assert.deepEqual(crossTune({}), DEFAULT_TUNE);
  const t = crossTune({ ARTHA_CROSS_MIN_GAP: "3", ARTHA_CROSS_MIN_GAP_PCT: "0.25", ARTHA_CROSS_CONFIRM_BARS: "2" });
  assert.equal(t.minGap, 3);
  assert.equal(t.minGapPct, 0.25);
  assert.equal(t.confirmBars, 2);
  assert.equal(t.maxWaitBars, 3);
  const bad = crossTune({ ARTHA_CROSS_MIN_GAP: "-1", ARTHA_CROSS_CONFIRM_BARS: "abc" });
  assert.equal(bad.minGap, DEFAULT_TUNE.minGap);
  assert.equal(bad.confirmBars, DEFAULT_TUNE.confirmBars);
});

test("replay of 1 Dec 09:15–09:55: tick crosses every few seconds; close frame takes only the real cross", () => {
  // PE − CE = trend + noise. Noise swings ±11 on ticks (periods 10 s and 6 s), so the legs cross on
  // ticks every few seconds, but every candle closes at the same phase (−7.3), as on the chart where
  // the closes do not cross. The trend moves from −6 to +12 between 09:35 and 09:39: one real cross.
  const ce: [number, number][] = [];
  const pe: [number, number][] = [];
  const start = ist(9, 15);
  for (let k = 0; k < 40 * 60; k++) {
    const t = start + k * 1000;
    const min = k / 60;
    const trend = min < 20 ? -6 : min < 24 ? -6 + ((min - 20) / 4) * 18 : 12;
    const noise = 8 * Math.sin((2 * Math.PI * k) / 10) + 3 * Math.sin((2 * Math.PI * k) / 6);
    const d = trend + noise;
    ce.push([t, 700 - d / 2]);
    pe.push([t, 700 + d / 2]);
  }
  const end = ist(9, 55);
  const live = replay("live", ce, pe, start, end, 1000);
  const close = replay("close", ce, pe, start, end, 1000);
  assert.ok(live.total >= 8, `live took ${live.total} trades`);
  const short = live.trades.filter((t) => t.exitTs && t.exitTs - t.entryTs < 10_000).length;
  assert.ok(short >= 5, `live had ${short} trades shorter than 10 s`);
  assert.equal(close.total, 1);
  const trade = close.trades[0]!;
  assert.equal(trade.frame, "close");
  assert.equal(trade.buy.type, "PE");
  assert.equal(trade.status, "open");
  // Entry stamped exactly at a candle close (a minute boundary), between 09:36 and 09:40.
  assert.equal(trade.entryTs % 60_000, 0);
  assert.ok(trade.entryTs > ist(9, 35) && trade.entryTs <= ist(9, 40));
  // Paper price is that candle's close: the last print of the minute before entryTs.
  const closePx = pe.filter(([t]) => t < trade.entryTs).at(-1)![1];
  assert.equal(trade.buy.entry, closePx);
});

test("close frame: the entry exists from the first tick after the confirming close, not a candle later", () => {
  // Closes: 09:20 CE 710 / PE 700; 09:21 CE 698 / PE 706 (crossed, PE ahead ₹8).
  const ce = closes("c", "CE", [[ist(9, 19), 712], [ist(9, 20), 710], [ist(9, 21), 698]]);
  const pe = closes("p", "PE", [[ist(9, 19), 698], [ist(9, 20), 700], [ist(9, 21), 706]]);
  const before = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 21, 59), undefined, "close");
  assert.equal(before.total, 0); // 09:21 candle still forming
  const after = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 22, 0) + 300, undefined, "close");
  assert.equal(after.total, 1);
  assert.equal(after.trades[0]?.entryTs, ist(9, 22)); // close of the 09:21 candle
  assert.equal(after.trades[0]?.buy.entry, 706);
  assert.equal(after.trades[0]?.reason, "Put rising");
});

test("close frame: a cross smaller than the gap waits a candle; one that never widens is skipped", () => {
  // Premium ~700: need max(₹1, 0.5% of 700) = ₹3.50. 09:21 lead is ₹0.40, 09:22 lead ₹4 → enter at 09:23:00.
  const ce = closes("c", "CE", [[ist(9, 20), 702], [ist(9, 21), 699.8], [ist(9, 22), 698]]);
  const pe = closes("p", "PE", [[ist(9, 20), 698], [ist(9, 21), 700.2], [ist(9, 22), 702]]);
  const book = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 23, 1), undefined, "close");
  assert.equal(book.total, 1);
  assert.equal(book.trades[0]?.entryTs, ist(9, 23));
  // Never widens past ₹1 in 2 candles, then drifts back: no trade.
  const ce2 = closes("c", "CE", [[ist(9, 20), 702], [ist(9, 21), 699.8], [ist(9, 22), 699.7], [ist(9, 23), 699.6]]);
  const pe2 = closes("p", "PE", [[ist(9, 20), 698], [ist(9, 21), 700.2], [ist(9, 22), 700.3], [ist(9, 23), 700.4]]);
  const none = reduceAtm(EMPTY_BOOK, [ce2, pe2], 30, "2026-12-30", 64400, ist(9, 24, 1), undefined, "close");
  assert.equal(none.total, 0);
});

test("close frame: ARTHA_CROSS_CONFIRM_BARS=2 waits for a second close on the new side", () => {
  const ce = closes("c", "CE", [[ist(9, 20), 710], [ist(9, 21), 698], [ist(9, 22), 695]]);
  const pe = closes("p", "PE", [[ist(9, 20), 700], [ist(9, 21), 706], [ist(9, 22), 709]]);
  const tune = { ...DEFAULT_TUNE, confirmBars: 2, maxWaitBars: 3 };
  const one = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 22, 30), undefined, "close", tune);
  assert.equal(one.total, 0);
  const two = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 23, 0) + 200, undefined, "close", tune);
  assert.equal(two.total, 1);
  assert.equal(two.trades[0]?.entryTs, ist(9, 23));
});

test("close frame: a turn exits at the close that confirms it (one candle after the peak), stamped there", () => {
  const ce = closes("c", "CE", [[ist(9, 20), 710], [ist(9, 21), 698], [ist(9, 22), 690], [ist(9, 23), 694]]);
  const pe = closes("p", "PE", [[ist(9, 20), 700], [ist(9, 21), 706], [ist(9, 22), 714], [ist(9, 23), 711]]);
  // lead: 09:21 → 8, 09:22 → 24 (peak), 09:23 → 17 (gave back 7)
  const open = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 23, 30), undefined, "close", TURNED);
  assert.equal(open.trades[0]?.status, "open");
  const closed = reduceAtm(open, [ce, pe], 30, "2026-12-30", 64400, ist(9, 24, 0) + 200, undefined, "close", TURNED);
  assert.equal(closed.trades[0]?.status, "closed");
  assert.equal(closed.trades[0]?.exitWhy, "turned");
  assert.equal(closed.trades[0]?.exitTs, ist(9, 24)); // close of 09:23, not the 09:22 peak
  assert.equal(closed.trades[0]?.buy.exit, 711);
});

test("close frame: a flip exit on a confirmed opposite circle reverses into the other leg on that close", () => {
  const ce = closes("c", "CE", [[ist(9, 20), 710], [ist(9, 21), 698], [ist(9, 22), 712]]);
  const pe = closes("p", "PE", [[ist(9, 20), 700], [ist(9, 21), 706], [ist(9, 22), 696]]);
  const book = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 23, 1), undefined, "close", TURNED);
  assert.equal(book.total, 2);
  const [rev, first] = book.trades;
  assert.equal(first?.buy.type, "PE");
  assert.equal(first?.exitWhy, "flipped");
  assert.equal(first?.exitTs, ist(9, 23));
  assert.equal(rev?.buy.type, "CE");
  assert.equal(rev?.entryTs, ist(9, 23)); // same close as the exit
  assert.equal(rev?.buy.entry, 712);
  assert.equal(rev?.status, "open");
  // ARTHA_CROSS_REVERSE=0: the old rule (exit, then wait for a new circle).
  const old = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 23, 1), undefined, "close", crossTune({ ARTHA_CROSS_REVERSE: "0", ARTHA_EXIT_MODE: "turned" }));
  assert.equal(old.total, 1);
  assert.equal(old.trades[0]?.exitWhy, "flipped");
});

test("close frame: no reverse into a weak opposite cross (gap under the minimum)", () => {
  // 09:22: CE back ahead by ₹2.40 (flip exit), needed ₹3.52; 09:23 swaps back by ₹0.50 (also weak): no trade.
  const ce = closes("c", "CE", [[ist(9, 20), 710], [ist(9, 21), 698], [ist(9, 22), 704.2], [ist(9, 23), 703]]);
  const pe = closes("p", "PE", [[ist(9, 20), 700], [ist(9, 21), 706], [ist(9, 22), 701.8], [ist(9, 23), 703.5]]);
  const book = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 24, 1), undefined, "close", TURNED);
  assert.equal(book.total, 1);
  assert.equal(book.trades[0]?.exitWhy, "flipped");
});

test("close frame: a flip whose opposite circle confirms a candle after the exit is bought then", () => {
  // 09:21 close: PE bought. 09:22 close: CE back ahead by ₹2, which is both the flip exit and the
  // CE circle (under the ₹3.51 gap). 09:23 widens to ₹10, confirming that circle: reverse into CE at
  // the 09:24:00 close @ 707. With ARTHA_CROSS_REVERSE=0 it is not bought (old rule).
  const ce = closes("c", "CE", [[ist(9, 20), 710], [ist(9, 21), 698], [ist(9, 22), 702.5], [ist(9, 23), 707]]);
  const pe = closes("p", "PE", [[ist(9, 20), 700], [ist(9, 21), 706], [ist(9, 22), 700.5], [ist(9, 23), 697]]);
  const book = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 24, 1), undefined, "close", TURNED);
  assert.equal(book.total, 2);
  assert.equal(book.trades[1]?.exitWhy, "flipped");
  assert.equal(book.trades[0]?.buy.type, "CE");
  assert.equal(book.trades[0]?.entryTs, ist(9, 24));
  assert.equal(book.trades[0]?.buy.entry, 707);
  const old = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-30", 64400, ist(9, 24, 1), undefined, "close", crossTune({ ARTHA_CROSS_REVERSE: "off", ARTHA_EXIT_MODE: "turned" }));
  assert.equal(old.total, 1);
});

/** 23100 CE/PE, 1-second prints with ±amp tick noise per leg (gap noise ±2·amp). CE takes the lead
 *  after the 09:30:39 circle, the gap expands to ~₹22 by 09:38 and gives back, PE takes the lead after
 *  the 09:44:51 circle. */
function chartDay(amp: number): { ce: [number, number][]; pe: [number, number][]; start: number; peak: number } {
  const ce: [number, number][] = [];
  const pe: [number, number][] = [];
  const start = ist(9, 25);
  const circle1 = ist(9, 30, 39);
  const peak = ist(9, 38);
  const circle2 = ist(9, 44, 51);
  for (let t = start; t <= ist(9, 52); t += 1000) {
    let gap: number; // CE − PE
    if (t < circle1) gap = -6 * ((circle1 - t) / (circle1 - start)) - 0.01;
    else if (t < peak) gap = 22 * ((t - circle1) / (peak - circle1));
    else if (t < circle2) gap = 22 * ((circle2 - t) / (circle2 - peak));
    else gap = -12 * ((t - circle2) / (ist(9, 52) - circle2));
    const k = (t - start) / 1000;
    const noise = amp * Math.sin((2 * Math.PI * k) / 7);
    ce.push([t, 168.96 + gap / 2 + noise]);
    pe.push([t, 168.96 - gap / 2 - noise]);
  }
  return { ce, pe, start, peak };
}

test("user's 1 Dec chart: circle 09:30:39, expansion, next circle 09:44:51 → one trade per circle", () => {
  const { ce, pe, start, peak } = chartDay(0.6);
  const close = replay("close", ce, pe, start, ist(9, 52), 1000);
  const trades = [...close.trades].sort((a, b) => a.entryTs - b.entryTs);
  assert.equal(close.total, 2, `close took ${close.total}`);
  // First: CE, entered at the 09:30 candle close (21 s after the circle), exited on the turn after the high.
  assert.equal(trades[0]?.buy.type, "CE");
  assert.equal(trades[0]?.entryTs, ist(9, 31));
  assert.equal(trades[0]?.exitWhy, "turned");
  assert.ok((trades[0]?.exitTs ?? 0) > peak && (trades[0]?.exitTs ?? 0) <= peak + 3 * 60_000);
  // No re-entry until the new circle. At the 09:44 close (09:45:00) PE leads by only ~₹0.25, under the
  // ₹1 gap, so the entry confirms at the next close, 09:46:00.
  assert.equal(trades[1]?.buy.type, "PE");
  assert.equal(trades[1]?.entryTs, ist(9, 46));
});

test("choppy closes around the circle: ARTHA_CROSS_CONFIRM_BARS=2 still gives one trade per circle", () => {
  // Gap noise ±₹3 makes candle closes cross back and forth right at each circle.
  const { ce, pe } = chartDay(1.5);
  const tune = { ...TURNED, confirmBars: 2, maxWaitBars: 3 };
  let book: BookSnap = EMPTY_BOOK;
  const legs: WaveLeg[] = [
    { contract: { securityId: "c", type: "CE", strike: 64400 }, ltp: 0, bars: [], prints: [] },
    { contract: { securityId: "p", type: "PE", strike: 64400 }, ltp: 0, bars: [], prints: [] },
  ];
  for (let i = 0; i < ce.length; i++) {
    const now = ce[i]![0];
    for (const [k, feed] of [ce, pe].entries()) {
      const leg = legs[k]!;
      const c = feed[i]![1];
      leg.ltp = c;
      const bucket = Math.floor(now / 60_000) * 60_000;
      const last = leg.bars[leg.bars.length - 1];
      if (!last || last.t !== bucket) leg.bars.push({ t: bucket, c });
      else last.c = c;
    }
    book = reduceAtm(book, legs, 30, "2026-12-30", 64400, now, undefined, "close", tune);
  }
  const trades = [...book.trades].sort((a, b) => a.entryTs - b.entryTs);
  assert.equal(book.total, 2);
  assert.deepEqual(trades.map((t) => t.buy.type), ["CE", "PE"]);
  assert.equal(trades[0]?.entryTs, ist(9, 32));
  assert.equal(trades[0]?.exitWhy, "turned");
});

// ---------- ten1 exit watcher (ARTHA_EXIT_MODE=watch; the default is "dyn" since dyn1) ----------

const WATCH: CrossTune = { ...DEFAULT_TUNE, exit: WATCH_EXIT };

/** 10:00–10:05 PE ahead (CE 100 / PE 106); the 10:05 candle closes CE 104 / PE 98, so CE is bought at
 *  the 10:06:00 close @ 104 with a ₹6 lead. `after` = [sec after 10:06, ce, pe] prints. */
function watchDay(after: [number, number, number][]): { ce: [number, number][]; pe: [number, number][] } {
  const ce: [number, number][] = [];
  const pe: [number, number][] = [];
  for (let t = ist(10, 0); t < ist(10, 5); t += 10_000) {
    ce.push([t, 100]);
    pe.push([t, 106]);
  }
  for (let t = ist(10, 5); t < ist(10, 6); t += 10_000) {
    ce.push([t, 104]);
    pe.push([t, 98]);
  }
  for (const [sec, c, p] of after) {
    ce.push([ist(10, 6, sec), c]);
    pe.push([ist(10, 6, sec), p]);
  }
  return { ce, pe };
}

test("watcher: sells when the lead falls from its peak by max(₹3, 30% of the gain), on the tick", () => {
  // lead: 6 at entry -> 12 -> 15 (peak, gain 9: giveback max(3, 2.7) = 3) -> 13 (down 2, hold) -> 11.5 (down 3.5, sell)
  const { ce, pe } = watchDay([[10, 108, 96], [20, 110, 95], [30, 109, 96], [40, 108, 96.5], [50, 107, 97]]);
  const book = replay("close", ce, pe, ist(10, 0), ist(10, 8), 1000, WATCH);
  const trade = book.trades.find((t) => t.buy.type === "CE")!;
  assert.equal(trade.entryTs, ist(10, 6));
  assert.equal(trade.buy.entry, 104);
  assert.equal(trade.status, "closed");
  assert.equal(trade.exitWhy, "shrank");
  assert.equal(trade.exitTs, ist(10, 6, 40));
  assert.equal(trade.buy.exit, 108);
});

test("watcher: starts at the entry (no ₹5 arming): a ₹3 drop from the entry lead sells", () => {
  const { ce, pe } = watchDay([[10, 103, 99.5], [20, 102, 99], [30, 102, 99]]);
  const watch = replay("close", ce, pe, ist(10, 0), ist(10, 7), 1000, WATCH);
  const trade = watch.trades.find((t) => t.buy.type === "CE")!;
  assert.equal(trade.exitWhy, "shrank");
  assert.equal(trade.exitTs, ist(10, 6, 20));
  // The old rule needs ₹5 of expansion first, so it is still holding.
  const old = replay("close", ce, pe, ist(10, 0), ist(10, 7), 1000, TURNED);
  assert.equal(old.trades.find((t) => t.buy.type === "CE")!.status, "open");
});

test("watcher: a big run gets a bigger giveback (30% of the gain)", () => {
  // lead 6 -> 36 (gain 30: giveback 9) -> 29 (down 7: hold) -> 26 (down 10: sell)
  const { ce, pe } = watchDay([[10, 120, 90], [20, 125, 89], [30, 120, 91], [40, 118, 92]]);
  const book = replay("close", ce, pe, ist(10, 0), ist(10, 7), 1000, WATCH);
  const trade = book.trades.find((t) => t.buy.type === "CE")!;
  assert.equal(trade.exitTs, ist(10, 6, 40));
  assert.equal(trade.buy.exit, 118);
});

test("watcher: giveback and flip scale; cheap premiums get a smaller flip", () => {
  assert.equal(givebackOf(WATCH_EXIT, 100, 0), 3);
  assert.equal(givebackOf(WATCH_EXIT, 100, 20), 6);
  assert.equal(givebackOf(WATCH_EXIT, 100, -4), 3);
  assert.equal(givebackOf({ ...WATCH_EXIT, giveMin: 1, giveMinPct: 2 }, 300, 0), 6);
  assert.equal(givebackOf({ ...WATCH_EXIT, giveMin: 1.5, givePct: 10 }, 20, 10), 1.5);
  assert.equal(flipOf(WATCH_EXIT, 100), 2);
  assert.equal(flipOf(WATCH_EXIT, 20), 1);
  assert.equal(flipOf(WATCH_EXIT, 4), 0.5);
  assert.equal(flipOf({ ...WATCH_EXIT, flipPct: 0 }, 4), 2);
});

test("exit tunables come from env with safe fallbacks; dyn is the default", () => {
  assert.deepEqual(crossTune({}).exit, DEFAULT_EXIT);
  assert.equal(DEFAULT_EXIT.mode, "dyn");
  const w = crossTune({ ARTHA_EXIT_MODE: "watch", ARTHA_EXIT_GIVE_MIN: "1.5", ARTHA_EXIT_GIVE_PCT: "10", ARTHA_EXIT_GIVE_MIN_PCT: "2", ARTHA_EXIT_FLIP_PCT: "0" }).exit!;
  assert.deepEqual({ ...w, dyn: undefined }, { mode: "watch", giveMin: 1.5, giveMinPct: 2, givePct: 10, flipPct: 0, dyn: undefined });
  const d = crossTune({ ARTHA_EXIT_K: "3", ARTHA_EXIT_NOISE_MINS: "20", ARTHA_EXIT_FLOOR_PCT: "0.5", ARTHA_EXIT_CAP_PCT: "8", ARTHA_EXIT_FALLBACK_PCT: "1.5", ARTHA_EXIT_LOCK_AT: "0" }).exit!;
  assert.deepEqual(d.dyn, { k: 3, kInit: DEFAULT_DYN.kInit, armK: DEFAULT_DYN.armK, noiseMins: 20, floorPct: 0.5, capPct: 8, minSamples: DEFAULT_DYN.minSamples, fallbackPct: 1.5, lockAt: 0 });
  const d2 = crossTune({ ARTHA_EXIT_K_INIT: "6", ARTHA_EXIT_ARM_K: "1" }).exit!;
  assert.equal(d2.dyn!.kInit, 6);
  assert.equal(d2.dyn!.armK, 1);
  const bad = crossTune({ ARTHA_EXIT_GIVE_MIN: "0", ARTHA_EXIT_GIVE_PCT: "200", ARTHA_EXIT_MODE: "whatever", ARTHA_EXIT_K: "-1", ARTHA_EXIT_FLOOR_PCT: "abc", ARTHA_EXIT_CAP_PCT: "99" }).exit!;
  assert.equal(bad.giveMin, WATCH_EXIT.giveMin);
  assert.equal(bad.givePct, WATCH_EXIT.givePct);
  assert.equal(bad.mode, "dyn");
  assert.equal(bad.dyn!.k, DEFAULT_DYN.k);
  assert.equal(bad.dyn!.floorPct, DEFAULT_DYN.floorPct);
  assert.equal(bad.dyn!.capPct, DEFAULT_DYN.capPct);
  assert.equal(crossTune({ ARTHA_EXIT_MODE: " Turned " }).exit!.mode, "turned");
  assert.equal(crossTune({ ARTHA_EXIT_MODE: "WATCH" }).exit!.mode, "watch");
});

// ---------- dyn exit: peak LTP of the held leg, giveback from that contract's own noise ----------

/** 09:50–10:05: CE wobbles 100 / 100.5 and PE 106 / 105.5 minute to minute (CE noise ₹0.5); the 10:05
 *  candle closes CE 104 / PE 98, so CE is bought at the 10:06:00 close @ 104. Everything × `scale`.
 *  `after` = [sec after 10:06, ce, pe] prints (unscaled). */
function dynDay(after: [number, number, number][], scale = 1): { ce: [number, number][]; pe: [number, number][] } {
  const ce: [number, number][] = [];
  const pe: [number, number][] = [];
  for (let m = 50; m < 65; m++) {
    const t = ist(9 + Math.floor(m / 60), m % 60);
    const up = m % 2 === 0;
    ce.push([t + 30_000, (up ? 100.5 : 100) * scale]);
    pe.push([t + 30_000, (up ? 105.5 : 106) * scale]);
  }
  ce.push([ist(10, 5, 30), 104 * scale]);
  pe.push([ist(10, 5, 30), 98 * scale]);
  for (const [sec, c, p] of after) {
    ce.push([ist(10, 6, sec), c * scale]);
    pe.push([ist(10, 6, sec), p * scale]);
  }
  return { ce, pe };
}
const dynTune = (dyn: Partial<typeof DEFAULT_DYN>): CrossTune => ({ ...DEFAULT_TUNE, exit: { ...DEFAULT_EXIT, mode: "dyn", dyn: { ...DEFAULT_DYN, ...dyn } } });

test("dyn: exits as soon as the held LTP is back from its peak by k × its own noise (near the max)", () => {
  // CE noise 0.5, k 2 -> giveback ₹1.0. CE 104 -> 105 -> 106.5 (peak) -> 106 (0.5 back: hold) -> 105.4 (1.1 back: sell)
  const { ce, pe } = dynDay([[10, 105, 97], [20, 106.5, 96], [30, 106, 96.5], [40, 105.4, 97], [50, 103, 99]]);
  const book = replay("close", ce, pe, ist(9, 50), ist(10, 8), 1000, dynTune({ k: 2, floorPct: 0.5, lockAt: 0 }));
  const trade = book.trades.find((t) => t.buy.type === "CE")!;
  assert.equal(trade.entryTs, ist(10, 6));
  assert.equal(trade.buy.entry, 104);
  assert.equal(trade.exitWhy, "shrank");
  assert.equal(trade.exitTs, ist(10, 6, 40));
  assert.equal(trade.buy.exit, 105.4);
});

test("dyn: no fixed rupees: the same day at 3× the premium exits at the same moment at 3× the price", () => {
  const path: [number, number, number][] = [[10, 105, 97], [20, 106.5, 96], [30, 106, 96.5], [40, 105.4, 97], [50, 103, 99]];
  const a = dynDay(path, 1);
  const b = dynDay(path, 3);
  const tune = dynTune({ k: 2, floorPct: 0.5, lockAt: 0 });
  const t1 = replay("close", a.ce, a.pe, ist(9, 50), ist(10, 8), 1000, tune).trades.find((t) => t.buy.type === "CE")!;
  const t3 = replay("close", b.ce, b.pe, ist(9, 50), ist(10, 8), 1000, tune).trades.find((t) => t.buy.type === "CE")!;
  assert.equal(t3.exitTs, t1.exitTs);
  assert.ok(Math.abs(t3.buy.exit! - 3 * t1.buy.exit!) < 1e-6);
  // The ten1 rule (fixed ₹3) holds the cheap one through the whole pullback.
  const old = replay("close", a.ce, a.pe, ist(9, 50), ist(10, 8), 1000, WATCH).trades.find((t) => t.buy.type === "CE")!;
  assert.ok(old.exitTs == null || old.exitTs > t1.exitTs!);
});

test("dyn: profit lock: once the trade paid 2× its costs it is not given back into a loss", () => {
  // lot 30: costUnit = 60/30 + 0.10 = ₹2.10 -> armed at 104 + 4.2 = 108.2, exits at 104 + 2.1 = 106.1.
  // A huge k keeps the giveback at the 10% cap (₹10.4), so only the lock can fire here.
  const { ce, pe } = dynDay([[10, 106, 96], [20, 109, 94], [30, 107, 95], [40, 106, 96], [50, 104, 98]]);
  const book = replay("close", ce, pe, ist(9, 50), ist(10, 8), 1000, dynTune({ k: 10, floorPct: 0.5, capPct: 10, lockAt: 2 }));
  const trade = book.trades.find((t) => t.buy.type === "CE")!;
  assert.equal(trade.exitWhy, "locked");
  assert.equal(trade.exitTs, ist(10, 6, 40));
  assert.equal(trade.buy.exit, 106);
  assert.ok(Math.abs(costUnit({ lots: 1, lot: 30 }) - 2.1) < 1e-9);
});

test("dyn: noise is the median 1-minute move of the held leg; gaps break the chain; few samples fall back to % of premium", () => {
  const q = (h: number, m: number, ce: number, pe: number) => ({ t: ist(h, m), ce, pe });
  const closes = [q(9, 16, 10, 20), q(9, 17, 10.5, 20), q(9, 18, 10.2, 21), q(9, 19, 10.4, 21), q(9, 21, 30, 21), q(9, 22, 30.1, 21), q(9, 23, 30.4, 21)];
  // CE moves: .5 .3 .2 | (09:19 -> 09:21 is not one minute: skipped) | .1 .3 -> median .3
  assert.ok(Math.abs(legNoise(closes, "CE", ist(9, 23), 15, 3) - 0.3) < 1e-9);
  assert.ok(Number.isNaN(legNoise(closes, "CE", ist(9, 23), 15, 6)));
  const plan = dynPlanFor({ k: 2, minSamples: 6, fallbackPct: 2, floorPct: 0.5, capPct: 10, lockAt: 0 }, "CE", 50, ist(9, 23), 1, 100, closes);
  assert.equal(plan.fallback, true);
  assert.ok(Math.abs(plan.give - 2) < 1e-9); // 2 × (2% of 50)
  // Floor and cap are % of the entry price.
  assert.ok(Math.abs(dynPlanFor({ k: 0.5, minSamples: 3, floorPct: 1, capPct: 10 }, "CE", 50, ist(9, 23), 1, 100, closes).give - 0.5) < 1e-9);
  assert.ok(Math.abs(dynPlanFor({ k: 50, minSamples: 3, floorPct: 1, capPct: 10 }, "CE", 50, ist(9, 23), 1, 100, closes).give - 5) < 1e-9);
});

test("dyn: the flip exit is a percent of the premium (5% of 104 = ₹5.20), checked at closes", () => {
  // Giveback capped at 10% (₹10.4) so only the flip can fire: at the 10:07:00 close PE leads by ₹6 >= ₹5.20.
  const { ce, pe } = dynDay([[10, 102, 99], [50, 98, 104]]);
  const book = replay("close", ce, pe, ist(9, 50), ist(10, 8), 1000, dynTune({ k: 50, kInit: 50, capPct: 10, lockAt: 0 }));
  const trade = book.trades.find((t) => t.buy.type === "CE")!;
  assert.equal(trade.exitWhy, "flipped");
  assert.equal(trade.exitTs, ist(10, 7));
  assert.equal(trade.buy.exit, 98);
});

test("dyn: survives the first dip (initial stop = kInit × noise), then trails tight from the peak once armed", () => {
  // noise 0.5: stop 104 − 4×0.5 = 102, armed at 104 + 2×0.5 = 105, trail 2×0.5 = 1.0.
  // 102.5 (dip, above the stop) -> 106 (armed) -> 108 (peak) -> 107.2 (0.8 back: hold) -> 106.9 (1.1 back: sell near the max)
  const { ce, pe } = dynDay([[10, 102.5, 99.5], [20, 106, 96], [30, 108, 94], [40, 107.2, 95], [50, 106.9, 95.5]]);
  const tune = dynTune({ k: 2, kInit: 4, armK: 2, floorPct: 0.5, lockAt: 0 });
  const trade = replay("close", ce, pe, ist(9, 50), ist(10, 8), 1000, tune).trades.find((t) => t.buy.type === "CE")!;
  assert.equal(trade.exitWhy, "shrank");
  assert.equal(trade.exitTs, ist(10, 6, 50));
  assert.equal(trade.buy.exit, 106.9);
  // A dip through the initial stop before it is armed is cut there.
  const bad = dynDay([[10, 101.9, 100], [20, 106, 96]]);
  const cut = replay("close", bad.ce, bad.pe, ist(9, 50), ist(10, 8), 1000, tune).trades.find((t) => t.buy.type === "CE")!;
  assert.equal(cut.exitWhy, "stopped");
  assert.equal(cut.exitTs, ist(10, 6, 10));
  assert.equal(cut.buy.exit, 101.9);
});
