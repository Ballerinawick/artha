import assert from "node:assert/strict";
import test from "node:test";
import { clampLots, maxLots, realOrderGate, realQty, settingFor, tradedSymbols, type DeskSetting } from "./order-gate.ts";
import { deskCut } from "./session-clock.ts";
import { DEFAULT_STOCKS } from "./stock-desk.ts";
import { pinConfigured, pinMatches, PinLimiter } from "./settings-pin.ts";
import { feedMessages } from "./tick-history.ts";

/** 1 Dec 2026 (Tuesday) IST. */
const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 1, h - 5, m - 30));
const ALL = ["NIFTY", ...DEFAULT_STOCKS];
const cut = deskCut({});
const allOn = new Map<string, DeskSetting>(ALL.map((symbol) => [symbol, { symbol, live: true, lots: 1 }]));
// Every minute of a weekday session, plus a weekend.
const times = [...Array.from({ length: 6 * 60 + 30 }, (_, i) => at(9, 0 + i)), new Date(Date.UTC(2026, 11, 5, 5, 0))];

test("the desk trades NIFTY and the ten stocks, never BANKNIFTY", () => {
  assert.deepEqual(tradedSymbols({}), ["NIFTY", "RELIANCE", "HDFCBANK", "ICICIBANK", "INFY", "SBIN", "TCS", "AXISBANK", "BHARTIARTL", "LT", "KOTAKBANK"]);
  assert.equal(tradedSymbols({ ARTHA_STOCKS: "BANKNIFTY,TCS" }).includes("BANKNIFTY"), false);
});

test("defaults (no settings rows): no real BUY for any instrument at any time, even with ARTHA_LIVE=1", () => {
  for (const symbol of [...ALL, "BANKNIFTY"]) {
    for (const now of times) {
      const gate = realOrderGate({ side: "BUY", symbol, traded: tradedSymbols({}), settings: new Map(), now, cut, env: { ARTHA_LIVE: "1" } });
      assert.equal(gate.ok, false, `${symbol} ${now.toISOString()}`);
    }
  }
});

test("ARTHA_LIVE off (unset, 0, true, ' 1'): no real order of either side, even with every switch ON", () => {
  for (const env of [{}, { ARTHA_LIVE: "0" }, { ARTHA_LIVE: "true" }, { ARTHA_LIVE: " 1" }, { ARTHA_LIVE: "" }]) {
    for (const symbol of ALL) {
      for (const side of ["BUY", "SELL"] as const) {
        for (const now of [at(9, 45), at(12, 0), at(15, 16)]) {
          const gate = realOrderGate({ side, symbol, traded: tradedSymbols({}), settings: allOn, now, cut, env });
          assert.deepEqual(gate, { ok: false, reason: "ARTHA_LIVE is not 1" }, `${symbol} ${side} ${JSON.stringify(env)}`);
        }
      }
    }
  }
});

test("a BUY needs live + its own switch + the entry window (09:30-15:15); one switch never opens another", () => {
  const env = { ARTHA_LIVE: "1" };
  const onlyTcs = new Map([["TCS", { symbol: "TCS", live: true, lots: 1 }]]);
  for (const symbol of ALL) {
    const gate = realOrderGate({ side: "BUY", symbol, traded: tradedSymbols({}), settings: onlyTcs, now: at(11, 0), cut, env });
    assert.equal(gate.ok, symbol === "TCS", symbol);
  }
  const buy = (now: Date) => realOrderGate({ side: "BUY", symbol: "NIFTY", traded: tradedSymbols({}), settings: allOn, now, cut, env }).ok;
  assert.equal(buy(at(9, 15)), false, "09:15 blocked");
  assert.equal(buy(at(9, 29)), false, "09:29 blocked");
  assert.equal(buy(at(9, 30)), true);
  assert.equal(buy(at(15, 14)), true);
  assert.equal(buy(at(15, 15)), false, "15:15 blocked");
  assert.equal(buy(at(15, 25)), false);
  // BANKNIFTY, or a symbol not configured, never passes, whatever the settings say.
  const bank = new Map([["BANKNIFTY", { symbol: "BANKNIFTY", live: true, lots: 1 }]]);
  assert.equal(realOrderGate({ side: "BUY", symbol: "BANKNIFTY", traded: [...tradedSymbols({}), "BANKNIFTY"], settings: bank, now: at(11, 0), cut, env }).ok, false);
  assert.equal(realOrderGate({ side: "BUY", symbol: "TCS", traded: tradedSymbols({ ARTHA_STOCKS: "INFY" }), settings: allOn, now: at(11, 0), cut, env }).ok, false);
});

test("a SELL (closing a lot the desk bought) needs ARTHA_LIVE=1 only: a switch turned OFF or 15:15 never strands it", () => {
  const env = { ARTHA_LIVE: "1" };
  for (const symbol of ALL) {
    for (const now of [at(9, 20), at(12, 0), at(15, 15), at(15, 20)]) {
      assert.equal(realOrderGate({ side: "SELL", symbol, traded: tradedSymbols({}), settings: new Map(), now, cut, env }).ok, true, `${symbol} ${now.toISOString()}`);
    }
  }
});

test("lots: clamped to 1..ARTHA_MAX_LOTS (default 1); quantity is lots x exchange lot", () => {
  assert.equal(maxLots({}), 1);
  assert.equal(maxLots({ ARTHA_MAX_LOTS: "3" }), 3);
  for (const bad of ["0", "-2", "2.5", "abc", "21", "999"]) assert.equal(maxLots({ ARTHA_MAX_LOTS: bad }), 1, bad);
  assert.equal(clampLots(5, 1), 1);
  assert.equal(clampLots(5, 3), 3);
  assert.equal(clampLots("x", 3), 1);
  assert.equal(clampLots(0, 3), 1);
  const five = new Map([["NIFTY", { symbol: "NIFTY", live: true, lots: 5 }]]);
  const gate = (env: NodeJS.Dict<string>) => realOrderGate({ side: "BUY", symbol: "NIFTY", traded: ["NIFTY"], settings: five, now: at(11, 0), cut, env });
  assert.deepEqual(gate({ ARTHA_LIVE: "1" }), { ok: true, lots: 1 }, "5 lots asked, cap 1");
  assert.deepEqual(gate({ ARTHA_LIVE: "1", ARTHA_MAX_LOTS: "2" }), { ok: true, lots: 2 });
  assert.equal(realQty(2, 65), 130);
  assert.equal(realQty(1, 0), 0, "unknown lot -> nothing");
  assert.deepEqual(settingFor(new Map(), "INFY"), { symbol: "INFY", live: false, lots: 1 });
});

test("settings PIN: required, compared on the server, wrong PINs rate-limited", () => {
  assert.equal(pinConfigured({}), false);
  assert.equal(pinConfigured({ ARTHA_SETTINGS_PIN: "12" }), false, "too short");
  assert.equal(pinMatches("1234", {}), false, "no PIN configured -> every change refused");
  const env = { ARTHA_SETTINGS_PIN: "4821" };
  assert.equal(pinMatches("4821", env), true);
  assert.equal(pinMatches(" 4821 ", env), true);
  assert.equal(pinMatches("4822", env), false);
  assert.equal(pinMatches("", env), false);
  assert.equal(pinMatches(4821 as unknown as string, env), false);
  const limiter = new PinLimiter(3, 60_000);
  for (let i = 0; i < 3; i++) {
    assert.equal(limiter.blocked(i), false);
    limiter.fail(i);
  }
  assert.equal(limiter.blocked(10), true);
  assert.equal(limiter.blocked(60_005), false, "window passed");
});

test("feed subscription: NIFTY + ten stocks at the leg cap stays far under Dhan's 5000, at most 100 per message", () => {
  const LEG_CAP = 40; // watcher.server.ts: most option legs one run follows in a session
  const runs = ALL.length;
  const list = [{ ExchangeSegment: "IDX_I", SecurityId: "13" }, ...Array.from({ length: runs * (LEG_CAP + 1) }, (_, i) => ({ ExchangeSegment: "NSE_FNO", SecurityId: String(1000 + i) }))];
  assert.equal(list.length, 452);
  assert.ok(list.length <= 5000);
  const messages = feedMessages(list);
  assert.equal(messages.length, 5);
  for (const m of messages) assert.ok(JSON.parse(m).InstrumentList.length <= 100);
  assert.equal(messages.reduce((n, m) => n + JSON.parse(m).InstrumentCount, 0), 452);
});

test("averaging adds are blocked even when ARTHA_LIVE=1 and NIFTY live switch is ON", () => {
  const settings = new Map([["NIFTY", { symbol: "NIFTY", live: true, lots: 2 }]]);
  const res = realOrderGate({
    side: "BUY",
    symbol: "NIFTY",
    traded: tradedSymbols({}),
    settings,
    now: at(11, 0),
    cut,
    isAveragingAdd: true,
    env: { ARTHA_LIVE: "1" },
  });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.reason, /paper only/i);
});
