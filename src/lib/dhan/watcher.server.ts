import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setDefaultResultOrder } from "node:dns";
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { istDateKey } from "@/lib/market/hours";
import { lockQuery, niftyQuery } from "@/lib/nifty-db.server";
import { sendOrder } from "./board";
import { dhan, DhanError } from "./client";
import { crossFrame, crossPnl, crossTune, EMPTY_BOOK, markTrades, type BookSnap, type CrossTrade, type WaveLeg } from "./cross-math";
import { forgetAccessToken, mintAccessToken, readDhanEnv, type DhanEnv } from "./dhan-auth.server";
import {
  deskHoldings,
  lockAfterBeat,
  pauseReason,
  type LockState,
  exitTag,
  FRESH_MS,
  gateOrder,
  intentIsFresh,
  liveOrdersEnabled,
  nextIntent,
  orderIntents,
  orderTag,
  planExits,
  signedNet,
  symbolOfIndex,
  type BrokerOrder,
  type OrderIntent,
} from "./live-sync";
import { loadNiftyBook, type NiftyBook } from "./nifty";
import { keepTwoDays } from "./session-api";
import { deskCut, deskPhase, msUntilSession, ordersAllowed, type DeskPhase } from "./session-clock";
import { maxLots, realOrderGate, realQty, tradedSymbols } from "./order-gate";
import { currentSettings, refreshSettings, settingsFresh, startSettingsPoll } from "./desk-settings.server";
import { parseFeed, type FeedTick } from "./ticks";
import { breadthConfig, breadthGate } from "./breadth";
// Paper-only cycle strategy: reads prices, never orders (see cycle-speed.server.ts).
import { cycleSpeedQuote, cycleSpeedStep, loadNiftyWeeklyChain } from "./cycle-speed.server";
// Live chart stream (/api/live): one map write per tick, read by the SSE route. Never affects the desk.
import { liveTick } from "./live-bus";
import { chainFromLegs, NIFTY_DESK_WING, NIFTY_PARITY_WING, niftyWindow, parityCentre, parityCheckLine, parityForward } from "./cycle-speed";
import { observeOrders, recordTick } from "./tick-history.server";
import { feedMessages, type ChainStrike } from "./tick-history";
import { circleTimeOf, followStep, startState, windowStrikes, type FollowState } from "./atm-follow";
import { breadthSymbols, NIFTY50, stockList, type StockBook } from "./stock-desk";
import { loadBreadthFutures, loadStockBooks } from "./stock-desk.server";
import { contractIsLive } from "./week";

setDefaultResultOrder("ipv4first");

type Leg = WaveLeg & { kind: "FUT" | "CE" | "PE"; strike: number };
type Run = {
  /** NIFTY (index) and the configured stocks; real orders only through order-gate.ts (ten1). */
  kind: "index" | "stock";
  symbol: string;
  lot: number;
  expiry: string;
  futureExpiry: string;
  futureId: string;
  legs: Map<string, Leg>;
  book: BookSnap;
  /** Every strike of the expiry (ids only). ATM±2 around the future is subscribed from it as the future moves. */
  chain: ChainStrike[];
  /** Which strike the desk treats as ATM now, and since when (see atm-follow.ts). */
  follow: FollowState;
};
type Fill = { buyOrderId?: string; sellOrderId?: string; error?: string; tries?: number; buyAt?: number; cancelAsked?: boolean };
type Creds = { clientId: string; accessToken: string };

/** Lock owner names the machine and process, so a log can say who holds the desk. */
// Shared on globalThis: Nitro bundles this file twice (plugin chunk and SSR chunk); both copies must
// name the same owner.
const ownerGlobal = globalThis as typeof globalThis & { __arthaDeskOwner?: string };
ownerGlobal.__arthaDeskOwner ??= `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
const owner = ownerGlobal.__arthaDeskOwner;
const claimed = new Set<string>();
const fills = new Map<string, Fill>();
const pending = new Map<string, OrderIntent>();
const draining = new Set<string>();
const flatWaits = new Map<string, number>();
const watched = new Map<string, Set<string>>();
const tickBuf: { day: string; t: number; securityId: string; kind: string; strike: number; ltp: number }[] = [];

/** Exit sync: the broker is made to match the paper book (see reconcile()). */
const STUCK_MS = 20_000;
const SYNC_MS = 5000;
let activeRuns: Run[] = [];
const exitWork = new Map<string, { tag: string; orderId: string; sentAt: number; cancelAsked?: boolean }>();
const exitRetryAt = new Map<string, number>();
const warnedAt = new Map<string, number>();
const staleLogged = new Set<string>();
let reconcileBusy = false;
let reconcileAgain = false;

/** HH:MM:SS IST. */
function hms(ts: number): string {
  const d = new Date(ts + (5 * 60 + 30) * 60_000);
  return d.toISOString().slice(11, 19);
}

function flattenUnknown(): boolean {
  return process.env.ARTHA_FLATTEN_UNKNOWN === "1";
}

/** IST wall time on every desk log line. pm2 writes console.log to artha-out.log and console.warn/error to
 *  artha-error.log, and `pm2 logs` prints the tail of each file one after the other, so without a time
 *  an old warning (even from an earlier process) reads as if it came after the newest lines. */
function stamp(): string {
  return new Date(Date.now() + (5 * 60 + 30) * 60_000).toISOString().slice(0, 23).replace("T", " ") + " IST";
}

/** Same warning at most once a minute per key. */
function warnOnce(key: string, message: string) {
  const now = Date.now();
  if ((warnedAt.get(key) ?? 0) > now - 60_000) return;
  warnedAt.set(key, now);
  console.warn(`${stamp()} ${message}`);
}

let started = false;
let owns = false;
let acceptOrders = false;
let holdsLock = false;
let brokerSynced = false;
let note = "The phone is a mirror. The Mumbai login is not on this machine.";
let phase: DeskPhase = "sleep";
let niftyBook: BookSnap = freshBook();
let expiry = "";
/** Stock runs of the current session (also in activeRuns: they reach the order path through the gate). */
let stockRuns: Run[] = [];
/**
 * Breadth-only futures: the current-month future of every Nifty 50 stock the desk does not trade. Watch-only:
 * subscribed, minute bars kept for the isolated-cross gate, minutes stored in tick_minute. They are NOT runs,
 * so they have no options, no paper book, no /settings switch, no chip and never reach the order path.
 */
type WatchFut = { symbol: string; expiry: string; leg: Leg };
let breadthFuts: WatchFut[] = [];
let breadthById = new Map<string, WatchFut>();

function watchId(symbol: string, securityId: string) {
  if (!securityId) return;
  const ids = watched.get(symbol) ?? new Set<string>();
  ids.add(securityId);
  watched.set(symbol, ids);
}

function freshBook(): BookSnap {
  return { trades: [], seen: [], total: 0, closedPnl: 0 };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type DeskSnap = {
  owns: boolean;
  note: string;
  phase: DeskPhase;
  live: boolean;
  book: BookSnap;
  expiry: string;
  orders: Record<string, Fill>;
  /** Exchange lot per traded symbol this session (for /settings). */
  lots?: Record<string, number>;
  /** Stock option desks. */
  stocks?: Record<string, { book: BookSnap; expiry: string; lot: number }>;
  /** What the running desk believes right now (read-only diagnostics). */
  desk?: { lock: boolean; ordersOn: boolean; brokerSynced: boolean; owner: string; lastBeatOkSec: number | null };
};

/** The build bundles this file twice (the Nitro plugin chunk and the SSR chunk the page calls).
 *  Each copy has its own module state, so without this both started a desk in one process:
 *  two Dhan logins, two feeds, two lock owners, and the page read the copy that was not trading.
 *  The first copy to start registers here; every other copy only reads its snapshot. */
const deskGlobal = globalThis as typeof globalThis & { __arthaDesk?: { snapshot: () => DeskSnap } };

export function deskSnapshot(): DeskSnap {
  const running = deskGlobal.__arthaDesk;
  if (running && running.snapshot !== localSnapshot) return running.snapshot();
  return localSnapshot();
}

function localSnapshot(): DeskSnap {
  phase = deskPhase();
  return {
    owns,
    note,
    phase,
    live: liveOrdersEnabled(),
    book: niftyBook,
    expiry,
    orders: Object.fromEntries(fills),
    lots: Object.fromEntries(activeRuns.map((run) => [run.symbol, run.lot])),
    stocks: Object.fromEntries(stockRuns.map((run) => [run.symbol, { book: run.book, expiry: run.expiry, lot: run.lot }])),
    desk: {
      lock: holdsLock,
      ordersOn: acceptOrders,
      brokerSynced,
      owner,
      lastBeatOkSec: lastBeatOk ? Math.round((Date.now() - lastBeatOk) / 1000) : null,
    },
  };
}

export function startDesk() {
  if (started || deskGlobal.__arthaDesk) return;
  // A serverless deployment (Vercel sets VERCEL=1) cannot hold a feed, but with DHAN_* and the same
  // DATABASE_URL it used to take the desk lock whenever the Lightsail beat lapsed and log in to Dhan,
  // which ended Lightsail's token. It never runs the desk unless ARTHA_DESK=1 says so.
  if (process.env.VERCEL && process.env.ARTHA_DESK !== "1") return;
  const env = readDhanEnv();
  if (!env) return;
  deskGlobal.__arthaDesk = { snapshot: localSnapshot };
  started = true;
  owns = true;
  note = "Lightsail owns the book. The feed wakes at 09:08 IST. Live orders start at 09:15.";
  const frame = crossFrame();
  const tune = crossTune();
  const frameLabel =
    frame === "close"
      ? `close (confirmed 1m candle close, gap >= max(₹${tune.minGap}, ${tune.minGapPct}%), ${tune.confirmBars} close${tune.confirmBars > 1 ? "s" : ""})`
      : frame === "live"
        ? "live (LTP ticks)"
        : "1m (interpolated, legacy)";
  console.log(`${stamp()} [desk] started. live orders ${liveOrdersEnabled() ? "ON (ARTHA_LIVE=1)" : "OFF"} · cross frame ${frameLabel}`);
  void main(env);
}

async function main(env: DhanEnv) {
  for (;;) {
    const wait = msUntilSession();
    phase = deskPhase();
    if (wait > 0) {
      acceptOrders = false;
      note = phase === "shutdown" ? "Lightsail is asleep until the next weekday 09:08 IST." : "Lightsail is asleep until 09:08 IST. No orders before 09:15.";
      await sleep(Math.min(wait, 30_000));
      continue;
    }
    let lockWait = false;
    try {
      await runSession(env);
    } catch (err) {
      lockWait = err instanceof LockBusy;
      acceptOrders = false;
      note = err instanceof Error ? err.message : "The Mumbai watcher stopped.";
      if (!lockWait) console.error(`${stamp()} [desk] session stopped:`, note);
    }
    phase = deskPhase();
    if (phase === "shutdown" || phase === "sleep") continue;
    const login = /login failed|too many attempts|every 2 minutes|access token|invalid totp/i.test(note);
    await sleep(login ? 130_000 : lockWait ? 15_000 : 2000);
  }
}

class LockBusy extends Error {}

async function lockHolder(): Promise<string> {
  try {
    const rows = await lockQuery<{ owner: string; age: number }>(
      "select owner, extract(epoch from now() - beat)::float8 as age from desk_lock where id = 1",
    );
    const row = rows[0];
    return row ? `${row.owner || "(nobody)"}, last beat ${Math.round(Number(row.age))}s ago` : "(no lock row)";
  } catch (err) {
    return `unknown (${err instanceof Error ? err.message : "database error"})`;
  }
}

async function runSession(env: DhanEnv) {
  note = "Taking the desk lock.";
  holdsLock = (await within(tryLock(), 12_000, "The database")) === "held";
  if (!holdsLock) {
    // Only the lock holder logs in. A second process minting tokens with the same TOTP secret ends the
    // holder's token (Dhan keeps one, one new token per 2 minutes) and gets "Invalid TOTP" / "once every
    // 2 minutes" itself, which broke the holder's orders. A dead holder's lock lapses after 20 s.
    const who = await lockHolder();
    note = `Another process holds the desk (${who}). Waiting; no Dhan login from this one.`;
    warnOnce("lock-busy", `[desk] desk lock held by ${who}; this process (${owner}) waits and does not log in to Dhan`);
    throw new LockBusy(note);
  }
  lastBeatOk = Date.now();
  console.log(`${stamp()} [desk] desk lock held by this process (${owner})`);
  // Keep the lock fresh while the chains load (can take longer than the 20 s lapse); the feed's own
  // heartbeat takes over once it runs.
  const setupBeat = setInterval(() => void heartbeat(env), BEAT_MS);
  try {
    await openSession(env);
  } finally {
    clearInterval(setupBeat);
    sessionLive = false;
  }
}

async function openSession(env: DhanEnv) {
  note = "Logging in to Dhan.";
  const token = await within(mintAccessToken(env), 50_000, "Dhan login");
  const creds = { clientId: env.clientId, accessToken: token };
  note = "Reading the Nifty chain.";
  const chain = await within(loadNiftyBook(creds), 90_000, "The Nifty chain");
  // BANKNIFTY is not traded or followed any more (ten1); its old rows stay in the database untouched.
  const nifty = seedRun("NIFTY", chain);
  expiry = chain.expiry;
  await restore(nifty);
  // Stock options. A failure here never stops the index desk.
  const stocks = await loadStocks();
  breadthFuts = await loadBreadth(stocks);
  breadthById = new Map(breadthFuts.map((f) => [f.leg.contract.securityId, f]));
  niftyBook = nifty.book;
  await refreshSettings();
  startSettingsPoll();
  acceptOrders = false;
  brokerSynced = false;
  if (liveOrdersEnabled() && holdsLock) {
    try {
      await syncBrokerTags(creds);
      brokerSynced = true;
      acceptOrders = true;
      note = "Lightsail is live. Real orders go out only for instruments switched ON in /settings.";
    } catch {
      note = "Live orders are paused. Today's Dhan order list could not be read, so nothing will be sent twice.";
    }
  } else if (!liveOrdersEnabled()) {
    note = holdsLock
      ? "Paper is running on Lightsail. Set ARTHA_LIVE=1 to send the market orders."
      : "Paper only. This process does not hold the desk lock.";
  } else {
    note = "Another Lightsail process holds the desk. This one will not send orders.";
  }
  console.log(`${stamp()} [desk] session ready: ${note} (lock ${holdsLock ? "held" : "not held"})`);
  sessionLive = true;
  const runs = [nifty];
  // NIFTY and the stocks reach the order path (reconcile reads activeRuns); every real order still has
  // to pass realOrderGate (ARTHA_LIVE=1, the instrument's /settings switch, the entry window).
  activeRuns = [nifty, ...stocks];
  stockRuns = stocks;
  if (stocks.length) console.log(`${stamp()} [desk] stock desk: ${stocks.map((run) => `${run.symbol} lot ${run.lot} exp ${run.expiry}`).join(", ")}`);
  {
    const settings = currentSettings();
    const on = activeRuns.filter((run) => settings.get(run.symbol)?.live === true).map((run) => run.symbol);
    const cut = deskCut();
    console.log(`${stamp()} [desk] real-order switches ON: ${on.length ? on.join(", ") : "none"} · ARTHA_LIVE ${liveOrdersEnabled() ? "1" : "off"} · max lots ${maxLots()} · entries ${String(Math.floor((cut.firstEntry ?? 555) / 60)).padStart(2, "0")}:${String((cut.firstEntry ?? 555) % 60).padStart(2, "0")}–${String(Math.floor(cut.flat / 60)).padStart(2, "0")}:${String(cut.flat % 60).padStart(2, "0")}, square-off ${String(Math.floor(cut.flat / 60)).padStart(2, "0")}:${String(cut.flat % 60).padStart(2, "0")}`);
  }
  for (const run of activeRuns) {
    const open = run.book.trades.find((trade) => trade.status === "open");
    console.log(`${stamp()} [desk] ${run.symbol} lot ${run.lot}, expiry ${run.expiry}, paper open: ${open ? `${open.buy.type} ${open.buy.strike} (${open.buy.securityId})` : "none"}`);
  }
  // Startup reconcile: a desk position the restored paper book does not hold is closed; anything else is reported.
  if (acceptOrders) void reconcile(env, "startup");
  const all = [...runs, ...stocks];
  try {
    await feed(env, creds, all);
  } finally {
    activeRuns = [];
    stockRuns = [];
    breadthFuts = [];
    breadthById = new Map();
  }
  await flushTicks();
  await persistBooks(all);
}

async function loadStocks(): Promise<Run[]> {
  const symbols = stockList();
  if (!symbols.length) return [];
  try {
    note = "Reading the stock option list.";
    const books = await within(loadStockBooks(symbols), 60_000, "Dhan's instrument list");
    const missing = symbols.filter((sym) => !books.has(sym));
    if (missing.length) console.warn(`${stamp()} [desk] no live monthly options found for ${missing.join(", ")}; skipped`);
    const runs = [...books.values()].map(seedStock);
    await restoreStocks(runs);
    return runs;
  } catch (err) {
    console.warn(`${stamp()} [desk] stock desk off this session: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** Watch-only futures of the Nifty 50 stocks not traded (breadth). A failure never stops a desk. */
async function loadBreadth(stocks: Run[]): Promise<WatchFut[]> {
  if (!stocks.length) return [];
  const symbols = breadthSymbols(stocks.map((run) => run.symbol));
  try {
    const futs = await within(loadBreadthFutures(symbols), 60_000, "Dhan's instrument list (breadth futures)");
    const missing = symbols.filter((sym) => !futs.has(sym));
    const out = [...futs.values()].map((f) => ({
      symbol: f.symbol,
      expiry: f.expiry,
      leg: { kind: "FUT" as const, strike: 0, contract: { securityId: f.securityId, type: "FUT", strike: 0 }, ltp: 0, bars: [], prints: [] },
    }));
    console.log(`${stamp()} [desk] breadth futures (watch only, never traded): ${out.length} of ${symbols.length}${missing.length ? `; not found: ${missing.join(", ")}` : ""}`);
    return out;
  } catch (err) {
    console.warn(`${stamp()} [desk] breadth futures off this session: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

function seedStock(book: StockBook): Run {
  const legs = new Map<string, Leg>();
  legs.set(book.future.securityId, {
    kind: "FUT",
    strike: 0,
    contract: { securityId: book.future.securityId, type: "FUT", strike: 0 },
    ltp: 0,
    bars: [],
    prints: [],
  });
  return {
    kind: "stock",
    symbol: book.symbol,
    lot: book.lot,
    expiry: book.expiry,
    futureExpiry: book.future.expiry,
    futureId: book.future.securityId,
    legs,
    book: freshBook(),
    chain: book.chain,
    follow: startState(Date.now()),
  };
}

async function trySync(env: DhanEnv): Promise<void> {
  try {
    const token = await mintAccessToken(env);
    await syncBrokerTags({ clientId: env.clientId, accessToken: token });
    brokerSynced = true;
    console.log(`${stamp()} [desk] broker order list read; live orders can go out.`);
  } catch (err) {
    warnOnce("sync", `[desk] broker order list still unreadable: ${err instanceof Error ? err.message : err}`);
  }
}

function seedRun(symbol: "NIFTY", chain: NiftyBook): Run {
  const legs = new Map<string, Leg>();
  const seed = (contract: NiftyBook["future"], kind: Leg["kind"], bars: { t: number; c: number }[]) => {
    legs.set(contract.securityId, {
      kind,
      strike: contract.strike,
      contract: { securityId: contract.securityId, type: kind === "FUT" ? "FUT" : kind, strike: contract.strike },
      ltp: contract.ltp,
      bars: bars.map((bar) => ({ t: bar.t, c: bar.c })),
      prints: [],
    });
  };
  seed(chain.future, "FUT", chain.history.future);
  for (const contract of chain.ladder) seed(contract, contract.type === "PE" ? "PE" : "CE", chain.history.ladder[contract.securityId] ?? []);
  return {
    kind: "index",
    symbol,
    lot: chain.lot,
    expiry: chain.expiry,
    futureExpiry: chain.future.why,
    futureId: chain.future.securityId,
    legs,
    book: freshBook(),
    chain: Array.isArray(chain.chain) ? chain.chain : [],
    follow: startState(Date.now()),
  };
}

function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not answer.`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function feed(env: DhanEnv, _creds: Creds, runs: Run[]) {
  await new Promise<void>((resolve) => {
    let stopped = false;
    let socket: WebSocket | null = null;
    let reconnect: ReturnType<typeof setTimeout> | null = null;
    let opening = false;
    let pause = 3000;
    const clock = setInterval(() => {
      phase = deskPhase();
      const today = istDateKey();
      const expired = runs.some((run) => !contractIsLive(run.expiry, today) || !contractIsLive(run.futureExpiry, today));
      if (expired) note = "The contract expired. Lightsail is loading the next one.";
      if (phase === "shutdown" || phase === "sleep" || expired) finish();
    }, 500);
    // The session's heartbeat (runSession) keeps the lock and the live-order switch up to date.
    // One flush and one save at a time: unguarded, a slow database stacked these up in the shared
    // pool's queue without limit.
    let flushing = false;
    let saving = false;
    const ticksFlush = setInterval(() => {
      if (flushing) return;
      flushing = true;
      void flushTicks().finally(() => {
        flushing = false;
      });
    }, 250);
    const bookFlush = setInterval(() => {
      if (saving) return;
      saving = true;
      void persistBooks(runs)
        .catch((err) => warnOnce("persist", `[desk] book save failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          saving = false;
        });
    }, 2000);
    const exitSync = setInterval(() => void reconcile(env, "timer"), SYNC_MS);
    // Follow the future: subscribe ATM±2 (CE and PE) of every run as the future moves.
    const legTimer = setInterval(() => {
      if (!stopped) syncLegs(runs, socket);
    }, LEGS_MS);
    const finish = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(clock);
      clearInterval(legTimer);
      clearInterval(ticksFlush);
      clearInterval(bookFlush);
      clearInterval(exitSync);
      if (reconnect) clearTimeout(reconnect);
      socket?.close();
      resolve();
    };
    const connect = () => {
      if (stopped || opening) return;
      opening = true;
      if (reconnect) {
        clearTimeout(reconnect);
        reconnect = null;
      }
      void mintAccessToken(env)
        .then((token) => {
          if (stopped) return;
          const previous = socket;
          if (previous && previous.readyState !== WebSocket.CLOSED) previous.close();
          const url = `wss://api-feed.dhan.co?version=2&token=${encodeURIComponent(token)}&clientId=${encodeURIComponent(env.clientId)}&authType=2`;
          const next = new WebSocket(url);
          socket = next;
          next.binaryType = "arraybuffer";
          next.addEventListener("open", () => {
            if (stopped || next !== socket) return;
            opening = false;
            pause = 3000;
            syncLegs(runs, null);
            // Desk legs, then the watch-only breadth futures (subscribed and recorded, never traded).
            const ids = [...new Set([...runs.flatMap((run) => [...run.legs.keys()]), ...breadthFuts.map((f) => f.leg.contract.securityId)])];
            const list = [
              { ExchangeSegment: "IDX_I", SecurityId: "13" },
              ...ids.map((id) => ({ ExchangeSegment: "NSE_FNO", SecurityId: id })),
            ];
            // Dhan takes at most 100 instruments per message; the first one is the same as before.
            for (const message of feedMessages(list)) next.send(message);
            if (!note.startsWith("Live orders are paused") && !note.startsWith("Paper")) {
              note = acceptOrders ? "Mumbai feed is on. Market orders fire with the paper." : "Mumbai feed is on. This process is not sending orders.";
            }
          });
          next.addEventListener("message", (event) => {
            const data = event.data;
            if (!(data instanceof ArrayBuffer) || stopped || next !== socket) return;
            onTicks(parseFeed(data), runs, env);
          });
          next.addEventListener("close", (event) => {
            opening = false;
            if (stopped || next !== socket) return;
            const why = event.reason ? ` ${event.reason}` : "";
            note = `Mumbai feed dropped (${event.code}${why}). Lightsail is reconnecting.`;
            if (reconnect) return;
            reconnect = setTimeout(() => {
              reconnect = null;
              connect();
            }, pause);
            pause = Math.min(pause * 2, 15_000);
          });
          next.addEventListener("error", () => {
            if (next.readyState === WebSocket.OPEN || next.readyState === WebSocket.CONNECTING) next.close();
          });
        })
        .catch((err) => {
          opening = false;
          if (stopped) return;
          note = err instanceof Error ? err.message : "The Mumbai feed could not reconnect.";
          if (reconnect) return;
          reconnect = setTimeout(() => {
            reconnect = null;
            connect();
          }, 60_000);
        });
    };
    connect();
  });
}

const LEGS_MS = 5000;
/** Most option legs one run may follow in a session (stocks ATM±2 = 10, NIFTY ATM±4 = 18; each strike move adds 2). */
const LEG_CAP = 40;
const NIFTY_LEG_CAP = 50;
/** Last NIFTY parity-ATM centre of the subscription window (cycle-speed); subscriptions only. */
const parityCentreOf = new Map<string, number>();

/** Last time each run's weekly chain was (re)loaded from the instrument master, and whether a load runs now. */
const chainLoadAt = new Map<string, number>();
const chainLoading = new Set<string>();
const parityDiagAt = new Map<string, number>();

/** NIFTY only: when the run has fewer than 12 strikes (the option-chain call gave none or a few), read the whole
 *  weekly chain ids from the instrument master in the background. Never blocks, never throws; retried every 2 min. */
function ensureIndexChain(run: Run): void {
  if (run.kind !== "index" || run.chain.length >= 12 || chainLoading.has(run.symbol)) return;
  const now = Date.now();
  if (now - (chainLoadAt.get(run.symbol) ?? 0) < 120_000) return;
  chainLoadAt.set(run.symbol, now);
  chainLoading.add(run.symbol);
  void loadNiftyWeeklyChain(run.expiry)
    .then((chain) => {
      if (chain.length > run.chain.length) {
        console.log(`${stamp()} [cycle-speed] ${run.symbol} weekly chain ${run.expiry}: ${chain.length} strikes loaded from the instrument master (the run had ${run.chain.length})`);
        run.chain = chain;
      } else {
        console.log(`${stamp()} [cycle-speed] ${run.symbol} weekly chain ${run.expiry}: master gave ${chain.length} strikes, the run keeps ${run.chain.length}`);
      }
    })
    .catch((err) => warnOnce("niftychain", `[cycle-speed] ${run.symbol} weekly chain from the instrument master failed: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => chainLoading.delete(run.symbol));
}

/** Add CE and PE of ATM±2 around each run's future to the run and the feed. Never throws. */
function syncLegs(runs: Run[], socket: WebSocket | null): void {
  try {
    const added: string[] = [];
    for (const run of runs) {
      const anchor = run.legs.get(run.futureId)?.ltp ?? 0;
      const index = run.kind === "index";
      if (index) ensureIndexChain(run);
      // NIFTY with no (or a short) chain: use what the run follows (the ladder), so the desk's own ATM±2 and the
      // parity window still work. Stocks keep their chain as it was.
      const full = run.chain;
      const chain = index && full.length < 3 ? chainFromLegs(run.legs.entries()) : full;
      if (!(anchor > 0) || !chain.length) {
        if (index) diagLine(run, chain.length, 0, null, parityCentreOf.get(run.symbol) ?? null, anchor, full.length ? "run chain" : "no chain", [], true);
        continue;
      }
      let options = [...run.legs.values()].filter((leg) => leg.kind !== "FUT").length;
      const strikes = chain.map((row) => row.strike);
      const deskWing = index ? NIFTY_DESK_WING : 2;
      let want = new Set(windowStrikes(strikes, anchor, deskWing));
      let centre: number | null = null;
      let forward: number | null = null;
      let pricedPairs = 0;
      if (index) {
        // NIFTY only: also subscribe parity ATM±4, where the weekly parity forward K + CE − PE of the
        // priced pairs puts it (cycle-speed watches that pair). The desk's own ATM±2 stays included and
        // the desk's ATM choice (followStep) is untouched. Subscriptions only.
        const pairs = chain.map((row) => ({ strike: row.strike, ce: run.legs.get(row.ce)?.ltp ?? 0, pe: run.legs.get(row.pe)?.ltp ?? 0 }));
        pricedPairs = pairs.filter((p) => p.ce > 0 && p.pe > 0).length;
        forward = parityForward(pairs);
        const before = parityCentreOf.get(run.symbol) ?? null;
        centre = parityCentre(strikes, forward, before);
        if (centre != null) parityCentreOf.set(run.symbol, centre);
        if (centre !== before && centre != null) {
          console.log(`${stamp()} [cycle-speed] ${run.symbol} parity ATM ${before ?? "-"} -> ${centre} (forward ${forward?.toFixed(2)}; window parity±4 + desk ATM±2, subscriptions only)`);
        }
        want = new Set(niftyWindow(strikes, anchor, centre, NIFTY_DESK_WING, NIFTY_PARITY_WING));
      }
      // Desk window first (NIFTY ATM±4, stocks ATM±2), so the desk's own window is never crowded out
      // if the leg cap binds; then the parity±4 strikes nearest the parity centre.
      const deskWant = new Set(windowStrikes(strikes, anchor, deskWing));
      const legCap = index ? NIFTY_LEG_CAP : LEG_CAP;
      const centreNow = index ? centre ?? anchor : anchor;
      const ordered = index ? [...chain].sort((a, b) =>
        Number(!deskWant.has(a.strike)) - Number(!deskWant.has(b.strike)) || Math.abs(a.strike - centreNow) - Math.abs(b.strike - centreNow)) : chain;
      for (const row of ordered) {
        if (!want.has(row.strike)) continue;
        for (const [kind, id] of [["CE", row.ce], ["PE", row.pe]] as const) {
          if (!/^\d+$/.test(id) || run.legs.has(id)) continue;
          if (options >= legCap) {
            warnOnce(`legcap:${run.symbol}`, `[desk] ${run.symbol} follows ${legCap} option legs already; ${row.strike} ${kind} not added`);
            continue;
          }
          run.legs.set(id, { kind, strike: row.strike, contract: { securityId: id, type: kind, strike: row.strike }, ltp: 0, bars: [], prints: [] });
          options += 1;
          added.push(id);
        }
      }
      if (index) {
        const have = [...new Set([...run.legs.values()].filter((leg) => leg.kind !== "FUT").map((leg) => leg.strike))].sort((x, y) => x - y);
        diagLine(run, chain.length, pricedPairs, forward, centre, anchor, full.length >= 3 ? "run chain" : "ladder legs", have, false);
      }
    }
    // Not open yet: the "open" handler subscribes every leg.
    if (added.length && socket && socket.readyState === WebSocket.OPEN) {
      for (const message of feedMessages(added.map((id) => ({ ExchangeSegment: "NSE_FNO", SecurityId: id })))) socket.send(message);
    }
  } catch (err) {
    // console.log as well as the warning: pm2 keeps warnings in the error log, which is easy to miss.
    console.log(`${stamp()} [cycle-speed] strike follow failed: ${err instanceof Error ? err.message : String(err)}`);
    warnOnce("legs", `[desk] strike follow skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One parity-check line per minute per instrument (always on stdout), even when the window cannot be built. */
function diagLine(run: Run, chain: number, pairs: number, forward: number | null, centre: number | null, anchor: number, source: string, subscribed: number[], _skipped: boolean) {
  const now = Date.now();
  if (now - (parityDiagAt.get(run.symbol) ?? 0) < 60_000) return;
  parityDiagAt.set(run.symbol, now);
  console.log(`${stamp()} ${parityCheckLine({ symbol: run.symbol, chain, pairs, forward, centre, subscribed, anchor, source })}`);
}

function onTicks(ticks: FeedTick[], runs: Run[], env: DhanEnv) {
  for (const tick of ticks) {
    if (!(tick.ltp > 0)) continue;
    for (const run of runs) {
      const leg = run.legs.get(tick.securityId);
      if (!leg) continue;
      leg.ltp = tick.ltp;
      const ts = tick.ts || Date.now();
      const bucket = Math.floor(ts / 60_000) * 60_000;
      const last = leg.bars[leg.bars.length - 1];
      if (!last || last.t !== bucket) {
        leg.bars.push({ t: bucket, c: tick.ltp });
        if (leg.bars.length > 400) leg.bars.shift();
      } else {
        last.c = tick.ltp;
      }
      const second = Math.floor(ts / 1000) * 1000;
      const lastPrint = leg.prints[leg.prints.length - 1];
      if (!lastPrint || lastPrint.t !== second) {
        leg.prints.push({ t: second, c: tick.ltp });
        // ~3 h of 1 s prints per leg: the exit watcher reads an open trade's prints since its entry
        // (older than that it falls back to the minute closes, which are kept for the whole day).
        if (leg.prints.length > PRINT_CAP) leg.prints.shift();
      } else {
        lastPrint.c = tick.ltp;
      }
      // Raw ticks (nifty_tick) for the index desks only; every desk leg goes to tick_minute below.
      if (run.kind === "index") tickBuf.push({
        day: istDateKey(),
        t: tick.ts || Date.now(),
        securityId: leg.contract.securityId,
        kind: leg.kind,
        strike: leg.strike,
        ltp: tick.ltp,
      });
      // Chart history: memory only, never throws, written later on its own connection.
      recordTick(run.symbol, leg.contract.securityId, leg.kind, leg.strike, ts, tick.ltp, tick.bid, tick.ask, false, tick.volume);
      try {
        cycleSpeedQuote(leg.contract.securityId, tick.bid, tick.ask, ts, Date.now(), tick.volume);
      } catch {
        // paper-only side strategy; never affects the desk
      }
      try {
        liveTick(run.symbol, leg.contract.securityId, leg.kind, leg.strike, tick.ltp, tick.bid, tick.ask, Date.now(), tick.volume);
      } catch {
        // chart stream only
      }
    }
    const watch = breadthById.get(tick.securityId);
    if (watch) {
      // Breadth-only future: minute bars for the gate, and its minutes stored like any future. Nothing else.
      const leg = watch.leg;
      leg.ltp = tick.ltp;
      const ts = tick.ts || Date.now();
      const bucket = Math.floor(ts / 60_000) * 60_000;
      const last = leg.bars[leg.bars.length - 1];
      if (!last || last.t !== bucket) {
        leg.bars.push({ t: bucket, c: tick.ltp });
        if (leg.bars.length > 400) leg.bars.shift();
      } else {
        last.c = tick.ltp;
      }
      recordTick(watch.symbol, leg.contract.securityId, "FUT", 0, ts, tick.ltp, tick.bid, tick.ask);
    }
  }
  if (tickBuf.length > 5000) tickBuf.splice(0, tickBuf.length - 5000);
  queueStep(runs, env);
}

const PRINT_CAP = 10_800;
let stepQueued = false;
/** Every desk, for the isolated-cross gate (breadth.ts) to read the other Nifty 50 stocks' futures. */
let deskRuns: Run[] = [];

/** The optional isolated-cross entry gate (stocks only; undefined = OFF unless ARTHA_BREADTH_GATE=contra). */
function gateFor(run: Run) {
  if (run.kind !== "stock") return undefined;
  return breadthGate(
    breadthConfig(),
    // Every readable Nifty 50 future except this stock's: the traded stocks' futures plus the watch-only ones.
    () => [
      ...deskRuns.filter((r) => r.kind === "stock" && r.symbol !== run.symbol && NIFTY50.includes(r.symbol)).map((r) => r.legs.get(r.futureId)?.bars ?? []),
      ...breadthFuts.filter((f) => f.symbol !== run.symbol).map((f) => f.leg.bars),
    ],
    (skip) => console.log(`${stamp()} [desk] ${run.symbol} isolated-cross gate skipped ${skip.side} ${skip.strike} circle at ${hms(skip.t)}: ${skip.aligned}/${skip.all} other Nifty 50 stocks moved the same way (paper entry skipped, no order)`),
  );
}
const STOCK_STEP_MS = 500;
const stockStepAt = new Map<string, number>();

/** One desk step with the ATM following the live future (atm-follow.ts); cross-math is unchanged. */
function followRun(run: Run, now: number) {
  const anchor = run.legs.get(run.futureId)?.ltp || 0;
  const priceOf = (id: string) => run.legs.get(id)?.ltp;
  const marked = markTrades(run.book.trades, priceOf);
  const base = marked === run.book.trades ? run.book : { ...run.book, trades: marked };
  const before = run.follow.strike;
  const out = followStep({
    book: base,
    state: run.follow,
    legs: [...run.legs.values()],
    anchor,
    now,
    lot: run.lot,
    expiry: run.expiry,
    cut: deskCut(),
    frame: crossFrame(),
    tune: crossTune(),
    ready: (leg) => leg.ltp > 0,
    gate: gateFor(run),
  });
  run.follow = out.state;
  if (out.state.strike !== before) {
    console.log(`${stamp()} [desk] ${run.symbol} ATM ${before ?? "-"} -> ${out.state.strike} (future ${anchor.toFixed(2)}); circles on ${out.state.strike} count from ${hms(out.state.since)}`);
  }
  return { next: out.book, priceOf };
}

function queueStep(runs: Run[], env: DhanEnv) {
  if (stepQueued) return;
  stepQueued = true;
  deskRuns = runs;
  setImmediate(() => {
    stepQueued = false;
    phase = deskPhase();
    if (phase === "shutdown" || phase === "sleep") return;
    const now = Date.now();
    for (const run of runs) {
      if (run.kind === "index") step(run, phase, env);
      else if (now - (stockStepAt.get(run.symbol) ?? 0) >= STOCK_STEP_MS) {
        // Stocks: at most every STOCK_STEP_MS (entries only change at a candle close; the exit watcher
        // reads every 1 s print since the entry, so a 0.5 s step misses none).
        stockStepAt.set(run.symbol, now);
        step(run, phase, env);
      }
    }
    const nifty = runs.find((run) => run.symbol === "NIFTY");
    if (nifty) niftyBook = nifty.book;
    try {
      // Paper-only cycle strategy beside the desk: its own engines and rows, no orders, no desk books.
      cycleSpeedStep(runs, now);
    } catch {
      // never affects the desk
    }
  });
}

function step(run: Run, nowPhase: DeskPhase, env: DhanEnv) {
  const symbol: OrderIntent["symbol"] = run.symbol;
  const now = Date.now();
  const { next: stepped, priceOf } = followRun(run, now);
  let next = stepped;
  if (nowPhase === "flatten") next = clampFlat(next, priceOf, now);
  const raw = orderIntents(run.book, next, symbol);
  const buys: OrderIntent[] = [];
  for (const intent of raw) {
    if (intent.side !== "BUY") continue;
    const trade = next.trades.find((row) => row.id === intent.tradeId);
    if (!trade) continue;
    const ltp = run.legs.get(trade.buy.securityId)?.ltp ?? 0;
    // "close": paper is the confirming candle close (time and price); this buy goes out on the first
    // tick after it. "live": paper is the LTP at detection. "1m": interpolated, reads 1–2 min early.
    const label = `${run.symbol} ${trade.buy.type} ${trade.buy.strike} (${trade.buy.securityId}) x${intent.qty} [paper ${hms(trade.entryTs)} @ ${trade.buy.entry.toFixed(2)}, seen ${hms(now)} LTP ${ltp.toFixed(2)}]`;
    if (!ordersAllowed(nowPhase, "BUY")) {
      console.log(`${stamp()} [desk] paper entry ${label}: no live buy, entries are closed (phase ${nowPhase}, window ${hms(now)})`);
      continue;
    }
    if (!liveOrdersEnabled()) continue; // paper only; the pause line below says why
    const gate = realOrderGate({ side: "BUY", symbol, traded: tradedSymbols(), settings: currentSettings(now), now: new Date(now), cut: deskCut() });
    if (!gate.ok) {
      const why = !settingsFresh(now) ? `${gate.reason}; settings could not be read for 30 s, so every switch counts as OFF` : gate.reason;
      console.log(`${stamp()} [desk] paper entry ${label}: no real buy (${why})`);
      continue;
    }
    intent.lot = run.lot;
    intent.qty = realQty(gate.lots, run.lot);
    if (!(intent.qty > 0)) continue;
    if (!intentIsFresh(trade, "BUY", now)) {
      // A late entry is not chased: the price the paper used is gone. Logged so it is not silent.
      if (!staleLogged.has(trade.id)) {
        staleLogged.add(trade.id);
        console.warn(`${stamp()} [desk] paper entry ${label} is ${Math.round((now - trade.entryTs) / 1000)}s old (> ${FRESH_MS / 1000}s); live buy skipped`);
      }
      continue;
    }
    console.log(`${stamp()} [desk] paper entry ${label} -> live BUY`);
    buys.push(intent);
  }
  // Exits are not sent from the paper diff any more. Any paper exit (shrank, turned, flipped, flat) just
  // triggers reconcile(), which sells whatever the desk holds that no open paper holds. That also covers
  // exits seen late, exits while orders were paused, restarts, and a buy that fills after its paper closed.
  const exits = raw.filter((intent) => intent.side === "SELL");
  for (const intent of exits) {
    const trade = next.trades.find((row) => row.id === intent.tradeId);
    const ltp = run.legs.get(intent.securityId)?.ltp ?? 0;
    const at = trade?.exitTs ? `${hms(trade.exitTs)} @ ${(trade.buy.exit ?? 0).toFixed(2)}` : "?";
    console.log(`${stamp()} [desk] paper exit ${run.symbol} ${trade?.buy.type ?? ""} ${trade?.buy.strike ?? ""} (${intent.securityId}) ${trade?.exitWhy ?? ""} [paper ${at}, seen ${hms(now)} LTP ${ltp.toFixed(2)}] -> live SELL sync`);
  }
  run.book = next;
  if (!acceptOrders || !holdsLock) {
    if (raw.length) console.warn(`${stamp()} [desk] ${run.symbol} paper changed but live orders are paused (${pauseReason({ lock: holdsLock, synced: brokerSynced, live: liveOrdersEnabled() })}; lock ${holdsLock ? "held" : "not held"}); exits are synced when they resume`);
    return;
  }
  for (const intent of buys) {
    watchId(intent.symbol, intent.securityId);
    const tag = orderTag(intent.tradeId, intent.side);
    if (!claimed.has(tag)) pending.set(tag, intent);
  }
  if (pending.size) void drain(run.symbol, env);
  if (exits.length) void reconcile(env, `paper exit ${run.symbol}`);
}

function clampFlat(book: BookSnap, priceOf: (id: string) => number | undefined, now: number): BookSnap {
  const open = book.trades.find((trade) => trade.status === "open");
  if (!open) return book;
  const px = priceOf(open.buy.securityId);
  if (!(px && px > 0)) return book;
  const closed: CrossTrade = {
    ...open,
    status: "closed",
    exitTs: now,
    exitWhy: "flat",
    buy: { ...open.buy, exit: px, mark: px },
  };
  return {
    ...book,
    trades: book.trades.map((trade) => (trade.id === closed.id ? closed : trade)),
    closedPnl: book.closedPnl + crossPnl(closed, px, true),
  };
}

async function drain(symbol: OrderIntent["symbol"], env: DhanEnv) {
  if (draining.has(symbol)) return;
  draining.add(symbol);
  try {
    while (acceptOrders && holdsLock) {
      const phaseNow = deskPhase();
      const queued = [...pending.values()].filter((intent) => intent.symbol === symbol);
      if (!ordersAllowed(phaseNow, "BUY")) {
        for (const intent of queued) if (intent.side === "BUY") pending.delete(orderTag(intent.tradeId, "BUY"));
      }
      const intent = nextIntent(
        [...pending.values()].filter((row) => row.symbol === symbol),
        ordersAllowed(phaseNow, "BUY"),
        ordersAllowed(phaseNow, "SELL"),
      );
      if (!intent) break;
      const outcome = await send(intent, env);
      if (outcome === "wait") await sleep(300);
    }
  } finally {
    draining.delete(symbol);
  }
}

async function send(intent: OrderIntent, env: DhanEnv): Promise<"done" | "wait"> {
  const tag = orderTag(intent.tradeId, intent.side);
  if (!liveOrdersEnabled() || !acceptOrders || !holdsLock) return "wait";
  // Last gate before Dhan (settings may have changed since the intent was queued).
  const gateNow = realOrderGate({ side: intent.side, symbol: intent.symbol, traded: tradedSymbols(), settings: currentSettings(), now: new Date(), cut: deskCut() });
  if (!gateNow.ok) {
    pending.delete(tag);
    warnOnce(`gate:${intent.symbol}:${intent.side}`, `[desk] ${intent.symbol} ${intent.side} ${intent.securityId} refused: ${gateNow.reason}`);
    return "done";
  }
  if (intent.side === "BUY") {
    const qty = realQty(gateNow.lots, intent.lot ?? 0);
    if (!(qty > 0)) {
      pending.delete(tag);
      warnOnce(`qty:${intent.symbol}`, `[desk] ${intent.symbol} BUY ${intent.securityId} refused: lot size unknown`);
      return "done";
    }
    intent.qty = qty;
  }
  if (claimed.has(tag)) {
    pending.delete(tag);
    return "done";
  }
  if (!ordersAllowed(deskPhase(), intent.side)) return "wait";
  if (intent.side === "BUY" && intent.ts && Date.now() - intent.ts > FRESH_MS && !fills.get(intent.tradeId)?.buyOrderId) {
    // Waited too long (open lot not flat yet, login, a cancelled stuck order): do not chase the entry.
    claimed.add(tag);
    pending.delete(tag);
    note = `${intent.symbol} entry window passed; the live buy was not sent.`;
    console.warn(`${stamp()} [desk] ${intent.symbol} BUY ${intent.securityId} dropped: entry is older than ${FRESH_MS / 1000}s`);
    return "done";
  }
  let token: string;
  try {
    token = await mintAccessToken(env);
  } catch (err) {
    note = `${intent.symbol} ${intent.side} is waiting for a Dhan login. ${err instanceof Error ? err.message : ""}`.trim();
    console.error(`${stamp()} [desk] login before order failed:`, note);
    await sleep(5000);
    return "wait";
  }
  const creds = { clientId: env.clientId, accessToken: token };
  const known = fills.get(intent.tradeId) ?? {};
  const existingId = intent.side === "BUY" ? known.buyOrderId : known.sellOrderId;
  if (existingId) {
    const state = await orderState(creds, existingId);
    if (state === "TRADED") {
      claimed.add(tag);
      pending.delete(tag);
      flatWaits.delete(tag);
      void remember(tag, intent, existingId);
      console.log(`${stamp()} [desk] ${intent.symbol} ${intent.side} ${intent.securityId} filled · ${existingId}`);
      void reconcile(env, "entry filled");
      return "done";
    }
    if (state === "REJECTED" || state === "CANCELLED" || state === "EXPIRED") {
      console.warn(`${stamp()} [desk] ${intent.symbol} ${intent.side} ${intent.securityId} ${state} at Dhan · ${existingId}`);
      const weCancelled = !!known.cancelAsked;
      if (intent.side === "BUY") known.buyOrderId = undefined;
      else known.sellOrderId = undefined;
      known.cancelAsked = false;
      fills.set(intent.tradeId, known);
      // A rejected entry is not retried, and an entry we cancelled for sitting unfilled is not chased.
      // Any part that did fill is a desk position, so reconcile() sells it with the paper exit.
      if (intent.side === "BUY" && (state === "REJECTED" || weCancelled)) {
        claimed.add(tag);
        pending.delete(tag);
        return "done";
      }
    } else {
      // Dhan turns API market orders into limit orders with price protection, so one can sit unfilled.
      // After STUCK_MS it is cancelled; a fresh entry is re-sent once, a stale one is dropped above.
      if (!known.cancelAsked && known.buyAt && Date.now() - known.buyAt > STUCK_MS) {
        known.cancelAsked = true;
        fills.set(intent.tradeId, known);
        try {
          await cancelOrder(creds, existingId);
          console.warn(`${stamp()} [desk] ${intent.symbol} ${intent.side} ${intent.securityId} unfilled after ${STUCK_MS / 1000}s (${state || "unknown"}); cancel sent · ${existingId}`);
        } catch (err) {
          console.error(`${stamp()} [desk] cancel of ${existingId} failed: ${err instanceof Error ? err.message : err}`);
        }
      }
      note = `${intent.symbol} ${intent.side} is still working at Dhan (${state || "status unknown"}).`;
      return "wait";
    }
  }
  let nets: { securityId: string; netQty: number }[] = [];
  try {
    nets = await indexNets(creds, intent.symbol);
  } catch {
    note = `${intent.symbol} position book could not be read. No order was sent.`;
    return "wait";
  }
  const gate = gateOrder({ side: intent.side, securityId: intent.securityId, qty: intent.qty, nets, busy: false });
  if (!gate.ok && gate.reason === "flat") {
    if (!claimed.has(orderTag(intent.tradeId, "BUY"))) {
      note = `${intent.symbol} sell is waiting until its buy is filled.`;
      return "wait";
    }
    const seen = (flatWaits.get(tag) ?? 0) + 1;
    flatWaits.set(tag, seen);
    if (seen < 6) {
      note = `${intent.symbol} sell is waiting for Dhan to show the long.`;
      return "wait";
    }
    claimed.add(tag);
    pending.delete(tag);
    note = `${intent.symbol} is already flat at Dhan. No short was opened.`;
    return "done";
  }
  if (!gate.ok) {
    note = `${intent.symbol} buy is waiting. The open lot has to be flat before the next ATM.`;
    return "wait";
  }
  try {
    const res = await sendOrder(creds, {
      securityId: intent.securityId,
      segment: "NSE_FNO",
      side: intent.side,
      qty: gate.qty,
      symbol: intent.symbol,
      correlationId: tag,
    });
    const fill = fills.get(intent.tradeId) ?? {};
    if (intent.side === "BUY") {
      fill.buyOrderId = res.orderId;
      fill.buyAt = Date.now();
      fill.cancelAsked = false;
    } else fill.sellOrderId = res.orderId;
    delete fill.error;
    fills.set(intent.tradeId, fill);
    note = `${intent.symbol} ${intent.side} market ${gate.qty} · ${res.orderId}`;
    console.log(`${stamp()} [desk] order sent:`, tag, note);
    const state = await orderState(creds, res.orderId);
    if (state === "TRADED") {
      claimed.add(tag);
      pending.delete(tag);
      flatWaits.delete(tag);
      void remember(tag, { ...intent, qty: gate.qty }, res.orderId);
      console.log(`${stamp()} [desk] ${intent.symbol} ${intent.side} ${intent.securityId} filled · ${res.orderId}`);
      void reconcile(env, "entry filled");
      return "done";
    }
    if (state === "REJECTED" || state === "CANCELLED" || state === "EXPIRED") {
      throw new Error(`Dhan ${state.toLowerCase()} the ${intent.side.toLowerCase()}.`);
    }
    note = `${intent.symbol} ${intent.side} is with Dhan. Nothing else is sent until it finishes.`;
    return "wait";
  } catch (err) {
    const message = err instanceof Error ? err.message : "Order failed.";
    const fill = fills.get(intent.tradeId) ?? {};
    fill.tries = (fill.tries ?? 0) + 1;
    fill.error = message;
    fills.set(intent.tradeId, fill);
    note = `${intent.symbol} ${intent.side} failed. ${message}`;
    console.error(`${stamp()} [desk] order failed:`, tag, intent.symbol, intent.side, intent.securityId, gate.qty, err instanceof DhanError ? err.status : "", message);
    if (err instanceof DhanError && err.status === 401) forgetAccessToken(token);
    try {
      const existing = await findOrder(creds, tag);
      if (existing) {
        if (intent.side === "BUY") fill.buyOrderId = existing;
        else fill.sellOrderId = existing;
        fills.set(intent.tradeId, fill);
        return "wait";
      }
    } catch {
      /* the next pass reads the book again */
    }
    const rejected = err instanceof DhanError && err.status >= 400 && err.status < 500 && err.status !== 429 && err.status !== 401;
    if (rejected || (fill.tries ?? 0) >= 5) {
      claimed.add(tag);
      pending.delete(tag);
    }
    return "wait";
  }
}

async function brokerPositions(creds: Creds): Promise<Record<string, unknown>[]> {
  const body = await dhan<unknown>(creds, "/positions");
  const rows = Array.isArray(body) ? body : ((body as { data?: unknown }).data ?? []);
  if (!Array.isArray(rows)) throw new Error("Dhan positions were not readable.");
  return rows.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
}

/** Open NSE_FNO intraday nets of one index. Exact index name, plus any contract this desk traded. */
function netsFor(rows: Record<string, unknown>[], symbol: OrderIntent["symbol"]): { securityId: string; netQty: number }[] {
  const nets: { securityId: string; netQty: number }[] = [];
  for (const rec of rows) {
    if (String(rec.exchangeSegment ?? "") !== "NSE_FNO") continue;
    if (String(rec.productType ?? "") !== "INTRADAY") continue;
    const id = String(rec.securityId ?? "");
    const named = symbolOfIndex(symbol, String(rec.tradingSymbol ?? ""));
    if (!named && !watched.get(symbol)?.has(id)) continue;
    const netQty = signedNet(String(rec.positionType ?? ""), Number(rec.netQty) || 0);
    if (netQty === 0) continue;
    nets.push({ securityId: id, netQty });
  }
  return nets;
}

async function indexNets(creds: Creds, symbol: OrderIntent["symbol"]): Promise<{ securityId: string; netQty: number }[]> {
  return netsFor(await brokerPositions(creds), symbol);
}

async function brokerOrders(creds: Creds): Promise<BrokerOrder[]> {
  const body = await dhan<unknown>(creds, "/orders");
  const rows = Array.isArray(body) ? body : ((body as { data?: unknown }).data ?? []);
  if (!Array.isArray(rows)) throw new Error("Dhan order list was not readable.");
  return rows as BrokerOrder[];
}

async function cancelOrder(creds: Creds, orderId: string): Promise<void> {
  await dhan<unknown>(creds, `/orders/${encodeURIComponent(orderId)}`, { method: "DELETE" });
}

/**
 * Make the broker match the paper book, for both indices. Runs on every paper exit, after every entry
 * fill, at startup, when orders resume, and every SYNC_MS as a safety net.
 * Sells only what this desk bought (from today's Dhan order book) and only while no open paper holds it.
 * From 15:20 (flatten) every desk position is sold whatever the paper says.
 */
async function reconcile(env: DhanEnv, why: string): Promise<void> {
  if (reconcileBusy) {
    reconcileAgain = true;
    return;
  }
  reconcileBusy = true;
  try {
    do {
      reconcileAgain = false;
      await reconcileOnce(env, why);
    } while (reconcileAgain);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof DhanError && err.status === 401) forgetAccessToken();
    warnOnce(`reconcile:${message}`, `[desk] exit sync failed (${why}): ${message}`);
  } finally {
    reconcileBusy = false;
  }
}

async function reconcileOnce(env: DhanEnv, why: string): Promise<void> {
  if (!liveOrdersEnabled() || !acceptOrders || !holdsLock || !activeRuns.length) return;
  const phaseNow = deskPhase();
  if (!ordersAllowed(phaseNow, "SELL")) return;
  const token = await mintAccessToken(env);
  const creds = { clientId: env.clientId, accessToken: token };
  const [orders, rows] = await Promise.all([brokerOrders(creds), brokerPositions(creds)]);
  observeOrders(orders); // chart history of fills: memory only, never throws
  const desk = deskHoldings(orders);
  const touched = new Set<string>();
  for (const run of activeRuns) {
    const symbol = run.symbol;
    if (!tradedSymbols().includes(symbol)) continue; // never BANKNIFTY or an unconfigured symbol
    const nets = netsFor(rows, symbol);
    const held = new Set<string>();
    if (phaseNow !== "flatten") {
      for (const trade of run.book.trades) if (trade.status === "open") held.add(trade.buy.securityId);
    }
    const plan = planExits({ nets, desk, held, flattenUnknown: phaseNow === "flatten" && flattenUnknown() });
    for (const row of plan.unknown) {
      warnOnce(
        `unknown:${row.securityId}`,
        `[desk] ${run.symbol} long ${row.netQty} in ${row.securityId} was not opened by this desk; left alone` +
          ` (it blocks new ${run.symbol} entries; set ARTHA_FLATTEN_UNKNOWN=1 to sell it at 15:20)`,
      );
    }
    for (const row of plan.shorts) {
      warnOnce(`short:${row.securityId}`, `[desk] ${run.symbol} short ${row.netQty} in ${row.securityId}; this desk never sells short and leaves it alone`);
    }
    for (const sell of plan.sells) {
      touched.add(sell.securityId);
      await exitPosition(creds, run, sell, why);
    }
  }
  // Exit orders whose position is already flat: confirm the fill and clear them.
  for (const [id, work] of exitWork) {
    if (touched.has(id)) continue;
    const state = await orderState(creds, work.orderId);
    if (state === "TRADED" || state === "REJECTED" || state === "CANCELLED" || state === "EXPIRED") {
      exitWork.delete(id);
      console.log(`${stamp()} [desk] exit ${id} ${state === "TRADED" ? "filled" : state} · ${work.orderId}`);
    }
  }
}

async function exitPosition(
  creds: Creds,
  run: Run,
  sell: { securityId: string; qty: number; why: string },
  why: string,
): Promise<void> {
  const symbol = run.symbol;
  if (!tradedSymbols().includes(symbol) || !liveOrdersEnabled()) return;
  const id = sell.securityId;
  const now = Date.now();
  const work = exitWork.get(id);
  if (work) {
    const state = await orderState(creds, work.orderId);
    if (state === "TRADED") {
      exitWork.delete(id);
      exitRetryAt.set(id, now + 4000); // let the position book catch up before another look
      console.log(`${stamp()} [desk] ${run.symbol} exit ${id} filled · ${work.orderId}`);
      return;
    }
    if (state === "REJECTED" || state === "CANCELLED" || state === "EXPIRED") {
      exitWork.delete(id);
      if (state === "REJECTED") exitRetryAt.set(id, now + 30_000);
      console.warn(`${stamp()} [desk] ${run.symbol} exit ${id} ${state} at Dhan · ${work.orderId}; ${state === "REJECTED" ? "retry in 30s" : "re-sending"}`);
      if (state === "REJECTED") return;
    } else {
      if (!work.cancelAsked && now - work.sentAt > STUCK_MS) {
        work.cancelAsked = true;
        try {
          await cancelOrder(creds, work.orderId);
          console.warn(`${stamp()} [desk] ${run.symbol} exit ${id} unfilled after ${STUCK_MS / 1000}s (${state || "unknown"}); cancelled to re-send at a fresh price · ${work.orderId}`);
        } catch (err) {
          console.error(`${stamp()} [desk] cancel of exit ${work.orderId} failed: ${err instanceof Error ? err.message : err}`);
        }
      }
      return;
    }
  }
  if ((exitRetryAt.get(id) ?? 0) > now) return;
  const tag = exitTag(id, now);
  try {
    const res = await sendOrder(creds, { securityId: id, segment: "NSE_FNO", side: "SELL", qty: sell.qty, symbol: run.symbol, correlationId: tag });
    exitWork.set(id, { tag, orderId: res.orderId, sentAt: now });
    watchId(run.symbol, id);
    note = `${run.symbol} SELL market ${sell.qty} · ${res.orderId}`;
    console.log(`${stamp()} [desk] ${run.symbol} exit SELL ${id} x${sell.qty} sent (${sell.why}; ${why}) · ${res.orderId}`);
    const closed = run.book.trades.find((trade) => trade.status === "closed" && trade.buy.securityId === id);
    if (closed) {
      const fill = fills.get(closed.id) ?? {};
      fill.sellOrderId = res.orderId;
      fills.set(closed.id, fill);
    }
    void remember(tag, { tradeId: closed?.id ?? `exit:${id}`, side: "SELL", securityId: id, qty: sell.qty, symbol }, res.orderId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = err instanceof DhanError ? err.status : 0;
    console.error(`${stamp()} [desk] ${run.symbol} exit SELL ${id} x${sell.qty} failed (${status || "network"}): ${message}`);
    note = `${run.symbol} exit failed. ${message}`;
    if (status === 401) forgetAccessToken(creds.accessToken);
    try {
      const existing = await findOrder(creds, tag);
      if (existing) {
        exitWork.set(id, { tag, orderId: existing, sentAt: now });
        return;
      }
    } catch {
      /* next pass reads the order book again */
    }
    exitRetryAt.set(id, now + (status >= 400 && status < 500 && status !== 429 && status !== 401 ? 30_000 : 5000));
  }
}

async function orderState(creds: Creds, orderId: string): Promise<string> {
  try {
    const body = await dhan<unknown>(creds, `/orders/${encodeURIComponent(orderId)}`);
    const row = Array.isArray(body) ? body[0] : ((body as { data?: unknown }).data ?? body);
    const rec = (Array.isArray(row) ? row[0] : row) as { orderStatus?: string } | undefined;
    return String(rec?.orderStatus ?? "").toUpperCase();
  } catch {
    return "";
  }
}

async function findOrder(creds: Creds, tag: string): Promise<string | null> {
  const body = await dhan<unknown>(creds, "/orders");
  const rows = Array.isArray(body) ? body : ((body as { data?: unknown }).data ?? []);
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rec = row as { correlationId?: string; orderId?: string };
    if (rec.correlationId === tag && rec.orderId) return String(rec.orderId);
  }
  return null;
}

async function syncBrokerTags(creds: Creds) {
  const body = await dhan<unknown>(creds, "/orders");
  const rows = Array.isArray(body) ? body : ((body as { data?: unknown }).data ?? []);
  if (!Array.isArray(rows)) throw new Error("Dhan order list was not readable.");
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const tag = String((row as { correlationId?: string }).correlationId ?? "");
    if (tag.length >= 8) claimed.add(tag);
  }
}

/** "held": we own the row. "busy": another owner beat within 20 s. "error": the database did not answer. */
async function tryLock(): Promise<LockState> {
  try {
    const rows = await lockQuery<{ owner: string }>(
      `update desk_lock set owner = $1, beat = now()
       where id = 1 and (owner = $1 or owner = '' or beat < now() - interval '20 seconds')
       returning owner`,
      [owner],
    );
    return rows.length > 0 ? "held" : "busy";
  } catch (err) {
    warnOnce("lock-error", `[desk] desk lock heartbeat failed: ${err instanceof Error ? err.message : String(err)}`);
    return "error";
  }
}

/** Beat every 5 s; the row lapses after 20 s. A failed beat keeps the lock for up to LOCK_GRACE_MS after
 *  the last good one (nobody else can take it before 20 s), so one slow query no longer pauses orders. */
const BEAT_MS = 5_000;
const LOCK_GRACE_MS = 12_000;
let lastBeatOk = 0;
let lastStatus = 0;
let sessionLive = false;
let beating = false;

async function heartbeat(env: DhanEnv) {
  if (beating) return;
  beating = true;
  try {
    const state = await tryLock();
    const now = Date.now();
    if (state === "held") lastBeatOk = now;
    const was = holdsLock;
    holdsLock = lockAfterBeat(holdsLock, state, now, lastBeatOk, LOCK_GRACE_MS);
    if (was && !holdsLock) {
      const who = state === "busy" ? await lockHolder() : `no answer from the database for ${Math.round((now - lastBeatOk) / 1000)}s`;
      console.warn(`${stamp()} [desk] desk lock lost (${state}): ${who}; this process is ${owner}`);
    }
    // Before "session ready" the session sets acceptOrders itself; the beat only keeps the row fresh.
    if (!sessionLive) return;
    if (holdsLock && liveOrdersEnabled() && !brokerSynced) await trySync(env);
    const before = acceptOrders;
    acceptOrders = holdsLock && brokerSynced && liveOrdersEnabled();
    if (before !== acceptOrders) {
      console.warn(`${stamp()} [desk] live orders ${acceptOrders ? "back ON" : `PAUSED (${pauseReason({ lock: holdsLock, synced: brokerSynced, live: liveOrdersEnabled(), state })})`}`);
      if (acceptOrders) void reconcile(env, "lock regained");
    }
    if (now - lastStatus >= 60_000) {
      lastStatus = now;
      console.log(`${stamp()} [desk] status: lock ${holdsLock ? "held" : "NOT held"} (${state}), live orders ${acceptOrders ? "ON" : `OFF (${pauseReason({ lock: holdsLock, synced: brokerSynced, live: liveOrdersEnabled(), state })})`}, broker list ${brokerSynced ? "read" : "not read"}, owner ${owner}`);
    }
  } finally {
    beating = false;
  }
}

async function restore(nifty: Run) {
  try {
    const rows = await niftyQuery<{ book: unknown; expiry: string }>("select book, expiry from nifty_session where day = $1", [istDateKey()]);
    const row = rows[0];
    if (row?.expiry === nifty.expiry) nifty.book = asBook(row.book);
  } catch {
    /* a missing database still lets the paper run in memory */
  }
  try {
    const tags = await niftyQuery<{ tag: string; symbol: string; security_id: string }>(
      "select tag, symbol, security_id from live_order where day = $1",
      [istDateKey()],
    );
    for (const tag of tags) {
      claimed.add(tag.tag);
      watchId(tag.symbol, tag.security_id);
    }
  } catch {
    /* no order tags yet */
  }
}

/** Today's stock paper books (paper_book), when the option expiry still matches. */
async function restoreStocks(runs: Run[]) {
  if (!runs.length) return;
  try {
    const rows = await niftyQuery<{ symbol: string; expiry: string; book: unknown }>(
      "select symbol, expiry, book from paper_book where day = $1",
      [istDateKey()],
    );
    for (const run of runs) {
      const row = rows.find((r) => r.symbol === run.symbol);
      if (row && row.expiry === run.expiry) run.book = asBook(row.book);
    }
  } catch {
    /* fresh paper in memory */
  }
}

function asBook(value: unknown): BookSnap {
  let source = value;
  if (typeof source === "string") {
    try {
      source = JSON.parse(source) as unknown;
    } catch {
      return freshBook();
    }
  }
  if (!source || typeof source !== "object") return freshBook();
  const row = source as BookSnap;
  return {
    trades: Array.isArray(row.trades) ? row.trades : [],
    seen: Array.isArray(row.seen) ? row.seen.map(String) : [],
    total: Number(row.total) || 0,
    closedPnl: Number(row.closedPnl) || 0,
  };
}

async function remember(tag: string, intent: OrderIntent, orderId: string) {
  try {
    await niftyQuery(
      `insert into live_order (tag, day, symbol, trade_id, side, security_id, qty, order_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (tag) do update set order_id = coalesce(excluded.order_id, live_order.order_id)`,
      [tag, istDateKey(), intent.symbol, intent.tradeId, intent.side, intent.securityId, intent.qty, orderId],
    );
  } catch {
    /* the in-memory claim still blocks a second send */
  }
}

async function flushTicks() {
  if (!tickBuf.length) return;
  const rows = tickBuf.splice(0, 800);
  try {
    await niftyQuery(
      `insert into nifty_tick (day, ts, security_id, kind, strike, ltp)
       select * from unnest($1::text[], $2::bigint[], $3::text[], $4::text[], $5::float8[], $6::float8[])`,
      [
        rows.map((row) => row.day),
        rows.map((row) => row.t),
        rows.map((row) => row.securityId),
        rows.map((row) => row.kind),
        rows.map((row) => row.strike),
        rows.map((row) => row.ltp),
      ],
    );
  } catch {
    tickBuf.unshift(...rows);
    if (tickBuf.length > 5000) tickBuf.splice(0, tickBuf.length - 5000);
  }
}

const savedMinute = new Set<string>();
/** Circle time per trade id, worked out once from the desk's own candles. */
const circleAt = new Map<string, number>();
let lastTrim = 0;

async function persistBooks(runs: Run[]) {
  const day = istDateKey();
  const nifty = runs.find((run) => run.symbol === "NIFTY");
  if (!nifty) return;
  const dir = process.env.ARTHA_DATA_DIR?.trim() || "/var/lib/artha";
  const rows = runs.filter((run) => run.kind === "index").flatMap((run) =>
    [...run.legs.values()].flatMap((leg) =>
      leg.bars.filter((bar) => bar.c > 0).map((bar) => ({
        t: bar.t,
        securityId: leg.contract.securityId,
        kind: leg.kind,
        strike: leg.strike,
        ltp: bar.c,
      })),
    ),
  );
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${day}.json`), JSON.stringify({ day, expiry: nifty.expiry, rows }));
    const names = (await readdir(dir)).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
    for (const name of names.slice(0, -2)) await unlink(join(dir, name));
  } catch {
    /* the database copy is the one the mirror reads */
  }
  await niftyQuery(
    `insert into nifty_session (day, expiry, legs, book, bank_expiry, bank_book)
     values ($1, $2, '{}'::jsonb, $3::jsonb, $4, $5::jsonb)
     on conflict (day) do update set
       expiry = excluded.expiry,
       book = excluded.book,
       bank_expiry = excluded.bank_expiry,
       bank_book = excluded.bank_book,
       updated_at = now()`,
    // BANKNIFTY is no longer traded: today's row stores no bank book (earlier days are not touched).
    [day, nifty.expiry, JSON.stringify(nifty.book), null, JSON.stringify(EMPTY_BOOK)],
  );
  const stocks = runs.filter((run) => run.kind === "stock");
  if (stocks.length) {
    await niftyQuery(
      `insert into paper_book (day, symbol, expiry, book)
       select $1, symbol, expiry, book::jsonb from unnest($2::text[], $3::text[], $4::text[]) as u(symbol, expiry, book)
       on conflict (day, symbol) do update set expiry = excluded.expiry, book = excluded.book, updated_at = now()`,
      [day, stocks.map((run) => run.symbol), stocks.map((run) => run.expiry), stocks.map((run) => JSON.stringify(run.book))],
    );
  }
  const trades = runs.flatMap((run) =>
    run.book.trades.map((trade) => {
      if (circleAt.size > 5000) circleAt.clear();
      let circle = circleAt.get(trade.id);
      if (circle == null) {
        circle = circleTimeOf(trade, [...run.legs.values()]);
        circleAt.set(trade.id, circle);
      }
      return { symbol: run.symbol, expiry: run.expiry, trade, circle };
    }),
  );
  if (trades.length) {
    await niftyQuery(
      `insert into nifty_trade
         (id, day, expiry, security_id, kind, strike, entry_ts, exit_ts, entry, exit, status, reason, exit_why, lots, lot, pnl, symbol, buy_order_id, sell_order_id, circle_ts)
       select * from unnest(
         $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::float8[],
         $7::bigint[], $8::bigint[], $9::float8[], $10::float8[], $11::text[], $12::text[],
         $13::text[], $14::int[], $15::int[], $16::float8[], $17::text[], $18::text[], $19::text[], $20::bigint[]
       )
       on conflict (id) do update set
         exit_ts = excluded.exit_ts, exit = excluded.exit, status = excluded.status,
         exit_why = excluded.exit_why, pnl = excluded.pnl, symbol = excluded.symbol,
         buy_order_id = coalesce(excluded.buy_order_id, nifty_trade.buy_order_id),
         sell_order_id = coalesce(excluded.sell_order_id, nifty_trade.sell_order_id),
         circle_ts = coalesce(nifty_trade.circle_ts, excluded.circle_ts),
         updated_at = now()`,
      [
        trades.map((row) => row.trade.id),
        trades.map(() => day),
        trades.map((row) => row.expiry),
        trades.map((row) => row.trade.buy.securityId),
        trades.map((row) => row.trade.buy.type),
        trades.map((row) => row.trade.buy.strike),
        trades.map((row) => row.trade.entryTs),
        trades.map((row) => row.trade.exitTs ?? null),
        trades.map((row) => row.trade.buy.entry),
        trades.map((row) => row.trade.buy.exit ?? null),
        trades.map((row) => row.trade.status),
        trades.map((row) => row.trade.reason),
        trades.map((row) => row.trade.exitWhy ?? null),
        trades.map((row) => row.trade.lots),
        trades.map((row) => row.trade.lot),
        trades.map((row) =>
          row.trade.status === "closed" && row.trade.buy.exit != null
            ? (row.trade.buy.exit - row.trade.buy.entry) * row.trade.lots * row.trade.lot - 60
            : null,
        ),
        trades.map((row) => row.symbol),
        trades.map((row) => fills.get(row.trade.id)?.buyOrderId ?? null),
        trades.map((row) => fills.get(row.trade.id)?.sellOrderId ?? null),
        trades.map((row) => row.circle),
      ],
    );
  }
  const forming = Math.floor(Date.now() / 60_000) * 60_000;
  const fresh = rows.filter((row) => {
    if (row.t >= forming) return false;
    const key = `${row.securityId}:${row.t}`;
    if (savedMinute.has(key)) return false;
    savedMinute.add(key);
    return true;
  });
  if (fresh.length) {
    await niftyQuery(
      `insert into nifty_tick (day, ts, security_id, kind, strike, ltp)
       select * from unnest($1::text[], $2::bigint[], $3::text[], $4::text[], $5::float8[], $6::float8[])`,
      [fresh.map(() => day), fresh.map((row) => row.t), fresh.map((row) => row.securityId), fresh.map((row) => row.kind), fresh.map((row) => row.strike), fresh.map((row) => row.ltp)],
    );
  }
  if (Date.now() - lastTrim > 60_000) {
    lastTrim = Date.now();
    await keepTwoDays();
  }
}
