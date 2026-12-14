// Replay of cycle-speed v4 / v5 on the recorded 1 s prices (tick_minute px/bid/ask). READ-ONLY (SELECT only).
//   CONFIGS=/path/configs.json OUT=/path/out.json CACHE=/workspace/artha-v5/data node --experimental-strip-types scripts/v5-replay.ts DAY...
// configs.json: [{ "name": "...", "rule": "v4" | "v5", "params": {...} }]. One engine per config and instrument, carried across the days
// (cycle state reset per day). Every observation is causal: the engine sees second t only after second t-1.
// Quotes: a contract's LegQuote.t = the last second it printed a price or a bid/ask, so the v5 staleness rule works as live.
// A trade still open at the data's end is closed at the last price ("data-end", counted as flat). Writes only OUT and CACHE.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { CycleEngine, V4_PARAMS, parityStrike, dayProfile, tradingDaysLeft, type LegQuote, type CycleTrade } from "../src/lib/dhan/cycle-speed.ts";
import { V5Engine, type V5Cycle } from "../src/lib/dhan/cycle-v5.ts";
import { pickAtm } from "../src/lib/dhan/atm-follow.ts";

const LOT: Record<string, number> = { NIFTY: 65, RELIANCE: 500, HDFCBANK: 550, ICICIBANK: 700, INFY: 400, SBIN: 750, TCS: 175, AXISBANK: 625, BHARTIARTL: 475, LT: 175, KOTAKBANK: 2000 };
const SYMS = (process.env.SYMS ?? Object.keys(LOT).join(",")).split(",");
const CACHE = process.env.CACHE ?? "/workspace/artha-v5/data";
type Row = { id: string; kind: string; strike: number; t: number; px: (number | null)[]; bid: (number | null)[] | null; ask: (number | null)[] | null };
const arr = (s: string | null) => (s == null || s === "" ? null : s.split(",").map((v) => (v === "" ? null : Number(v))));
type Cfg = { name: string; rule: "v4" | "v5"; params: Record<string, unknown> };
type Eng = CycleEngine | V5Engine;

async function dayRows(day: string, sym: string): Promise<Row[]> {
  mkdirSync(CACHE, { recursive: true });
  const f = CACHE + "/" + day + "_" + sym + ".json";
  if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
  const { ro } = await import("./ro-query.ts");
  const rows = await ro("select security_id::text, kind, strike::text, t::text, array_to_string(px, ',', ''), array_to_string(bid, ',', ''), array_to_string(ask, ',', '') from tick_minute where day = $1 and symbol = $2 and kind in ('CE','PE','FUT') and not watch order by t", [day, sym]);
  const out = rows.map(([id, kind, strike, t, px, bid, ask]) => ({ id: id!, kind: kind!, strike: Number(strike), t: Number(t), px: arr(px!) ?? [], bid: arr(bid ?? null), ask: arr(ask ?? null) }));
  writeFileSync(f, JSON.stringify(out));
  return out;
}

const EXPIRY: Record<string, string> = { NIFTY_2026_W: "", STOCK: "2026-12-29" };
function niftyExpiry(day: string): string { return day <= "2026-12-08" ? "2026-12-08" : "2026-12-15"; }

async function main() {
  const days = process.argv.slice(2).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const cfgs = JSON.parse(readFileSync(process.env.CONFIGS!, "utf8")) as Cfg[];
  const engines = new Map<string, Eng>();
  const trades: Record<string, unknown>[] = [];
  const cycles: Record<string, unknown>[] = [];
  const stats: Record<string, Record<string, unknown>> = {};
  for (const day of days) {
    for (const sym of SYMS) {
      const rs = await dayRows(day, sym);
      if (!rs.some((r) => r.kind === "CE")) continue;
      const lot = LOT[sym]!;
      const legs = new Map<string, { kind: string; strike: number; px: Map<number, number>; bid: Map<number, number>; ask: Map<number, number> }>();
      let t0 = Infinity, t1 = 0;
      for (const r of rs) {
        const L = legs.get(r.id) ?? legs.set(r.id, { kind: r.kind, strike: r.strike, px: new Map(), bid: new Map(), ask: new Map() }).get(r.id)!;
        r.px.forEach((v, i) => { if (v && v > 0) { const ts = r.t + i * 1000; L.px.set(ts, v); t0 = Math.min(t0, ts); t1 = Math.max(t1, ts); } });
        r.bid?.forEach((v, i) => { if (v && v > 0) L.bid.set(r.t + i * 1000, v); });
        r.ask?.forEach((v, i) => { if (v && v > 0) L.ask.set(r.t + i * 1000, v); });
      }
      const fut = [...legs].find(([, l]) => l.kind === "FUT")?.[0];
      const by = new Map<number, { ce?: string; pe?: string }>();
      for (const [id, l] of legs) if (l.kind === "CE" || l.kind === "PE") { const r = by.get(l.strike) ?? {}; if (l.kind === "CE") r.ce = id; else r.pe = id; by.set(l.strike, r); }
      const expiry = sym === "NIFTY" ? niftyExpiry(day) : EXPIRY.STOCK!;
      const prof = dayProfile(tradingDaysLeft(day, expiry, new Set(["2026-12-25"])));
      const engs = cfgs.map((c) => {
        const k = c.name + "|" + sym;
        let e = engines.get(k);
        if (!e) { e = c.rule === "v5" ? new V5Engine(sym, lot, c.params) : new CycleEngine(sym, lot, { ...V4_PARAMS, ...c.params }); engines.set(k, e); }
        e.newDay(); e.setProfile(prof);
        return { c, e, n0: e.trades.length, prev: null as V5Cycle | null };
      });
      const last = new Map<string, LegQuote>();
      let cur: number | null = null;
      const priceOf = (id: string) => last.get(id);
      for (let t = t0; t <= t1; t += 1000) {
        for (const [id, l] of legs) {
          const v = l.px.get(t), b = l.bid.get(t), a = l.ask.get(t);
          if (v == null && b == null) continue;
          const old = last.get(id);
          last.set(id, { id, ltp: v ?? old?.ltp ?? 0, t, quote: b && a && a >= b ? { bid: b, ask: a, t } : old?.quote });
        }
        const F = fut ? last.get(fut)?.ltp ?? 0 : 0;
        const ready = [...by].filter(([, r]) => r.ce && r.pe && (last.get(r.ce)?.ltp ?? 0) > 0 && (last.get(r.pe)?.ltp ?? 0) > 0);
        if (sym === "NIFTY") cur = parityStrike(ready.map(([s, r]) => ({ strike: s, ce: last.get(r.ce!)!.ltp, pe: last.get(r.pe!)!.ltp })), cur);
        else if (F) cur = pickAtm(ready.map(([s]) => s).sort((a, b) => a - b), F, cur);
        const r = cur != null ? by.get(cur) : undefined;
        const ce = r?.ce ? last.get(r.ce) : undefined, pe = r?.pe ? last.get(r.pe) : undefined;
        const o = { t, minute: Math.floor(t / 60000 + 330) % 1440, ce: ce ?? { id: "", ltp: 0 }, pe: pe ?? { id: "", ltp: 0 }, strike: cur ?? 0, future: F };
        for (const x of engs) {
          x.e.step(o, priceOf);
          if (x.e instanceof V5Engine) {
            if (x.prev && x.prev !== x.e.cyc) { cycles.push(cycRow(x.c.name, sym, day, x.prev)); }
            x.prev = x.e.cyc;
          }
        }
      }
      for (const x of engs) {
        const { c, e, n0 } = x;
        if (x.prev) cycles.push(cycRow(c.name, sym, day, x.prev));
        if (e.open) { const q = last.get(e.open.securityId); if (q) (e as any).close(e.open, q, t1, "data-end", "flat"); }
        for (const tr of e.trades.slice(n0) as CycleTrade[]) if (tr.status === "closed")
          trades.push({ cfg: c.name, sym, day, kind: tr.kind, entryTs: tr.entryTs, exitTs: tr.exitTs, entryPoint: tr.entryPoint, exitPoint: tr.exitPoint, app: tr.pnlApp, real: tr.pnlReal, est: tr.fillEst, circleTs: tr.circleTs, entryLtp: tr.entryLtp });
        if (e instanceof V5Engine) stats[c.name + "|" + sym] = { ...e.stats };
      }
      console.error(day + " " + sym + " done");
    }
  }
  writeFileSync(process.env.OUT!, JSON.stringify({ trades, cycles, stats }));
}
function cycRow(cfg: string, sym: string, day: string, c: V5Cycle) {
  return { cfg, sym, day, t0: c.t0, end: c.endTs, maxGap: c.maxGap, gap0: c.gap0, mid0: c.shape.mid0, pct: c.midAtMax > 0 ? (100 * c.maxGap) / c.midAtMax : 0, p23: c.p23Ts, peak: c.p23PeakTs, p23Gap: c.p23Gap, conf: c.v5.confGap, theta: c.v5.theta, skipped: c.skipped ?? null, ...c.shape, entry: c.v5.entry, exit: c.v5.exit };
}
main().catch((e) => { console.error("replay failed: " + (e instanceof Error ? e.stack : e)); process.exit(1); });
