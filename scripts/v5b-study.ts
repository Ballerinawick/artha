// v5 study (research only): replays configs of the v5 engine on the cached 1 s prices (CACHE, see v5-replay.ts) and records, per cycle,
// the confirmed peak vs the cycle's final widest point, and per trade the live P&L and a HINDSIGHT P&L (fills at the widest tick
// of the entry / exit cycle; not achievable live). Reads only CACHE files, writes only OUT.
//   CONFIGS=cfg.json OUT=out.json [SYMS=NIFTY] node --experimental-strip-types scripts/v5b-study.ts DAY...
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { parityStrike, dayProfile, tradingDaysLeft, statutory, type LegQuote, type CycleTrade } from "../src/lib/dhan/cycle-speed.ts";
import { V5Engine, type V5Cycle } from "../src/lib/dhan/cycle-v5.ts";
import { pickAtm } from "../src/lib/dhan/atm-follow.ts";

const LOT: Record<string, number> = { NIFTY: 65, RELIANCE: 500, HDFCBANK: 550, ICICIBANK: 700, INFY: 400, SBIN: 750, TCS: 175, AXISBANK: 625, BHARTIARTL: 475, LT: 175, KOTAKBANK: 2000 };
const SYMS = (process.env.SYMS ?? Object.keys(LOT).join(",")).split(",");
const CACHE = process.env.CACHE ?? "/workspace/artha-v5/data";
type Row = { id: string; kind: string; strike: number; t: number; px: (number | null)[]; bid: (number | null)[] | null; ask: (number | null)[] | null };
type Cfg = { name: string; params: Record<string, number> };
const niftyExpiry = (day: string) => (day <= "2026-12-08" ? "2026-12-08" : "2026-12-15");

const days = process.argv.slice(2).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
const cfgs = JSON.parse(readFileSync(process.env.CONFIGS!, "utf8")) as Cfg[];
const trades: Record<string, unknown>[] = [];
const cycles: Record<string, unknown>[] = [];
for (const day of days) {
  for (const sym of SYMS) {
    const f = CACHE + "/" + day + "_" + sym + ".json";
    if (!existsSync(f)) continue;
    const rs = JSON.parse(readFileSync(f, "utf8")) as Row[];
    if (!rs.some((r) => r.kind === "CE")) continue;
    const lot = LOT[sym]!;
    const legs = new Map<string, { kind: string; strike: number; px: Map<number, number> }>();
    const bidM = new Map<string, Map<number, number>>(), askM = new Map<string, Map<number, number>>();
    let t0 = Infinity, t1 = 0;
    for (const r of rs) {
      const L = legs.get(r.id) ?? legs.set(r.id, { kind: r.kind, strike: Number(r.strike), px: new Map() }).get(r.id)!;
      const B = bidM.get(r.id) ?? bidM.set(r.id, new Map()).get(r.id)!, A = askM.get(r.id) ?? askM.set(r.id, new Map()).get(r.id)!;
      r.px.forEach((v, i) => { if (v && v > 0) { const ts = r.t + i * 1000; L.px.set(ts, v); t0 = Math.min(t0, ts); t1 = Math.max(t1, ts); } });
      r.bid?.forEach((v, i) => { if (v && v > 0) B.set(r.t + i * 1000, v); });
      r.ask?.forEach((v, i) => { if (v && v > 0) A.set(r.t + i * 1000, v); });
    }
    const fut = [...legs].find(([, l]) => l.kind === "FUT")?.[0];
    const by = new Map<number, { ce?: string; pe?: string }>();
    for (const [id, l] of legs) if (l.kind === "CE" || l.kind === "PE") { const r = by.get(l.strike) ?? {}; if (l.kind === "CE") r.ce = id; else r.pe = id; by.set(l.strike, r); }
    const expiry = sym === "NIFTY" ? niftyExpiry(day) : "2026-12-29";
    const prof = dayProfile(tradingDaysLeft(day, expiry, new Set(["2026-12-25"])));
    const engs = cfgs.map((c) => { const e = new V5Engine(sym, lot, c.params); e.setProfile(prof); return { c, e, prev: null as V5Cycle | null, done: [] as V5Cycle[] }; });
    const last = new Map<string, LegQuote>();
    let cur: number | null = null;
    const priceOf = (id: string) => last.get(id);
    for (let t = t0; t <= t1; t += 1000) {
      for (const [id, l] of legs) {
        const v = l.px.get(t), b = bidM.get(id)!.get(t), a = askM.get(id)!.get(t);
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
        if (x.prev && x.prev !== x.e.cyc) x.done.push(x.prev);
        x.prev = x.e.cyc;
      }
    }
    // price of a contract at t (last print at or before t, up to 120 s back)
    const pxAt = (id: string, t: number) => { const m = legs.get(id)?.px; if (!m) return null; for (let s = t; s >= t - 120_000; s -= 1000) { const v = m.get(s); if (v) return v; } return null; };
    for (const x of engs) {
      if (x.prev) x.done.push(x.prev);
      const e = x.e;
      if (e.open) { const q = last.get(e.open.securityId); if (q) e.close(e.open, q, t1, "data-end", "flat"); }
      const byT0 = new Map(x.done.map((c) => [c.t0, c]));
      const exitCyc = new Map<string, V5Cycle>();
      for (const c of x.done) if (c.v5.exit) exitCyc.set(c.v5.exit.tradeId, c);
      for (const c of x.done) cycles.push({ cfg: x.c.name, sym, day, t0: c.t0, crossTs: c.shape.crossTs, end: c.endTs, p23: c.p23Ts, peak: c.p23PeakTs, p23Gap: c.p23Gap, finalMax: c.maxGap, finalT: c.tMax, gap0: c.gap0, theta: c.v5.theta, mid: c.shape.mid0, p23Bot: c.shape.p23Bot, finalBot: c.shape.botPeak, p23Top: c.shape.p23Top, finalTop: c.shape.topPeak, entry: !!c.v5.entry, exit: !!c.v5.exit, open: c.shape.openAngleDeg, skipped: c.skipped ?? null });
      for (const tr of e.trades as CycleTrade[]) {
        if (tr.status !== "closed") continue;
        const ec = byT0.get(tr.circleTs), xc = exitCyc.get(tr.id);
        let hind: number | null = null;
        if (ec) {
          const inLtp = pxAt(tr.securityId, ec.tMax);
          const outT = xc ? xc.tMax : tr.exitTs!;
          const outLtp = xc ? pxAt(tr.securityId, outT) : tr.exitLtp!;
          if (inLtp && outLtp) {
            const inF = inLtp + (tr.entryFill - tr.entryLtp), outF = outLtp + (tr.exitFill! - tr.exitLtp!);
            hind = (outF - inF) * tr.lot - statutory(inF * tr.lot, outF * tr.lot);
          }
        }
        trades.push({ cfg: x.c.name, sym, day, kind: tr.kind, entryTs: tr.entryTs, exitTs: tr.exitTs, exitPoint: tr.exitPoint, real: tr.pnlReal, app: tr.pnlApp, hind, entryCycPeak: ec?.p23PeakTs ?? null, entryCycFinal: ec?.tMax ?? null, exitCycConf: xc?.p23Ts ?? null, exitCycPeak: xc?.p23PeakTs ?? null, exitCycFinal: xc?.tMax ?? null });
      }
    }
    console.error(day + " " + sym + " done");
  }
}
writeFileSync(process.env.OUT!, JSON.stringify({ trades, cycles }));
