/**
 * Live price bus (server, in memory): the watcher drops every option tick here (one map write); the /api/live
 * Server-Sent-Events route reads it, throttled per client. Pure and dependency-free so it is unit-tested.
 * Kept on globalThis so the watcher and the route share one bus even if a dev server loads a module twice.
 * READ ONLY for the strategy: nothing here can place an order or change a trade.
 */
import type { LiveGapSnap } from "./cycle-v5.ts";
export type LivePx = { id: string; kind: string; strike: number; ltp: number; bid: number | null; ask: number | null; vol?: number | null; t: number };
/** The CE/PE pair the paper strategy watches for a symbol (NIFTY: the weekly parity ATM), and its option expiry. */
export type LivePair = { strike: number; ceId: string; peId: string; expiry: string; t: number };
export type LiveEvent = { symbol: string; type: "trade" | "cycle"; t: number };

type Bus = {
  px: Map<string, Map<string, LivePx>>;
  pair: Map<string, LivePair>;
  gaps: Map<string, Map<number, LiveGapSnap>>;
  listeners: Set<(e: LiveEvent) => void>;
  version: Map<string, number>;
};
const ref = globalThis as typeof globalThis & { __arthaLiveBus?: Bus };
function bus(): Bus {
  return (ref.__arthaLiveBus ??= { px: new Map(), pair: new Map(), gaps: new Map(), listeners: new Set(), version: new Map() });
}

/** One tick (called by the watcher for every option/future tick of a desk leg). Never throws. */
export function liveTick(symbol: string, id: string, kind: string, strike: number, ltp: number, bid: number, ask: number, t: number, vol = 0): void {
  if (!(ltp > 0) || !id) return;
  const b = bus();
  const m = b.px.get(symbol) ?? b.px.set(symbol, new Map()).get(symbol)!;
  m.set(id, { id, kind, strike, ltp, bid: bid > 0 ? bid : null, ask: ask > 0 ? ask : null, vol: vol > 0 ? vol : null, t });
  b.version.set(symbol, (b.version.get(symbol) ?? 0) + 1);
}
export function livePair(symbol: string, pair: LivePair | null): void {
  const b = bus();
  if (pair) b.pair.set(symbol, pair); else b.pair.delete(symbol);
}
export function liveGap(symbol: string, strike: number, snap: LiveGapSnap | null): void {
  const b = bus();
  let m = b.gaps.get(symbol);
  if (!m) { m = new Map(); b.gaps.set(symbol, m); }
  if (snap) m.set(strike, snap); else m.delete(strike);
}
/** Symbols that have any live price on the bus. */
export function liveSymbols(): string[] {
  return [...bus().px.keys()].sort();
}
/** Latest price of every contract of a symbol seen on the live bus (read only; used by the Signal page). */
export function livePricesOf(symbol: string): Map<string, LivePx> {
  const m = bus().px.get(symbol);
  return m ? new Map(m) : new Map();
}
export function liveGapsOf(symbol: string): LiveGapSnap[] {
  const m = bus().gaps.get(symbol);
  return m ? [...m.values()].sort((a, b) => a.strike - b.strike) : [];
}
/** A paper trade or cycle of this symbol changed: clients reload the marks. */
export function liveEvent(symbol: string, type: LiveEvent["type"], t = Date.now()): void {
  for (const fn of bus().listeners) { try { fn({ symbol, type, t }); } catch { /* a dead client */ } }
}
export function liveSubscribe(fn: (e: LiveEvent) => void): () => void {
  const b = bus();
  b.listeners.add(fn);
  return () => { b.listeners.delete(fn); };
}
export function liveListeners(): number { return bus().listeners.size; }
export function liveVersion(symbol: string): number { return bus().version.get(symbol) ?? 0; }

/** The snapshot one SSE message carries: the strategy's pair and only its CE and PE prices. Null with no pair or no price. */
export function liveSnapshot(symbol: string, now = Date.now(), wantedStrike?: number | null): { symbol: string; t: number; strike: number; atmStrike: number; expiry: string; ce: LivePx | null; pe: LivePx | null; gap?: LiveGapSnap | null } | null {
  const b = bus();
  const p = b.pair.get(symbol);
  const m = b.px.get(symbol);
  if (!p || !m) return null;
  if (wantedStrike != null && wantedStrike > 0 && wantedStrike !== p.strike) {
    let ce: LivePx | null = null, pe: LivePx | null = null;
    for (const px of m.values()) {
      if (px.strike !== wantedStrike) continue;
      if (px.kind === "CE") ce = px;
      else if (px.kind === "PE") pe = px;
    }
    if (ce || pe) return { symbol, t: now, strike: wantedStrike, atmStrike: p.strike, expiry: p.expiry, ce, pe, gap: b.gaps.get(symbol)?.get(wantedStrike) ?? null };
  }
  const ce = m.get(p.ceId) ?? null, pe = m.get(p.peId) ?? null;
  if (!ce && !pe) return null;
  return { symbol, t: now, strike: p.strike, atmStrike: p.strike, expiry: p.expiry, ce, pe, gap: b.gaps.get(symbol)?.get(p.strike) ?? null };
}

/** Client side: throttle for the SSE stream in ms (phones: never faster than 250 ms, never slower than 2 s). */
export function liveThrottle(asked: unknown): number {
  const n = Number(asked);
  return Number.isFinite(n) ? Math.min(2000, Math.max(250, Math.round(n))) : 500;
}

/** One SSE frame. */
export function sseFrame(event: string, data: unknown, id?: number): string {
  return (id != null ? `id: ${id}\n` : "") + `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
