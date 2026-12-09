// Grid replay of cycle-speed with many parameter sets in ONE pass over stored 1 s prices. READ-ONLY (SELECT only).
//   CONFIGS=/path/configs.json OUT=/path/out.json node --experimental-strip-types scripts/v4-grid.ts [--dump=DAY:FILE] DAY...
// configs.json: [{ "name": "...", "params": { ...Partial<CycleParams> } }]. Each config gets its own engine per instrument,
// carried across the listed days in order (history kept, cycle state reset per day). Open trades at the data's end are
// closed at the last price ("data-end"). Writes only OUT.
import { readFileSync, writeFileSync } from "node:fs";
import { CycleEngine, parityStrike, type CycleParams, type LegQuote } from "../src/lib/dhan/cycle-speed.ts";
import { pickAtm } from "../src/lib/dhan/atm-follow.ts";
import { ro } from "./ro-query.ts";

const LOT: Record<string, number> = { NIFTY: 65, RELIANCE: 500, HDFCBANK: 550, ICICIBANK: 700, INFY: 400, SBIN: 750, TCS: 225, AXISBANK: 625, BHARTIARTL: 475, LT: 175, KOTAKBANK: 400 };
const SYMS = Object.keys(LOT);
type Row = { id: string; kind: string; strike: number; t: number; px: (number | null)[]; bid: (number | null)[] | null; ask: (number | null)[] | null };
const arr = (s: string | null) => (s == null || s === "" ? null : s.split(",").map((v) => (v === "" ? null : Number(v))));
type Cfg = { name: string; params: Partial<CycleParams> };
type Agg = { trades: number; wins: number; app: number; real: number; est: number; byExit: Record<string, { n: number; wins: number; real: number; app: number }> };

async function main() {
  const days = process.argv.slice(2).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const dumps = new Map(process.argv.filter((a) => a.startsWith("--dump=")).map((a) => { const [d, f] = a.slice(7).split(":"); return [d!, f!]; }));
  const cfgs = JSON.parse(readFileSync(process.env.CONFIGS!, "utf8")) as Cfg[];
  const engines = new Map<string, CycleEngine>(); // cfg|sym
  const out: Record<string, Record<string, Record<string, Agg>>> = {}; // cfg -> day -> sym
  for (const day of days) {
    const bySym = new Map<string, Row[]>();
    if (dumps.has(day)) {
      for (const [s, id, kind, strike, t, , px, bid, ask] of JSON.parse(readFileSync(dumps.get(day)!, "utf8")) as any[]) {
        if (!SYMS.includes(s) || (kind !== "CE" && kind !== "PE" && kind !== "FUT")) continue;
        (bySym.get(s) ?? bySym.set(s, []).get(s)!).push({ id: String(id), kind, strike: Number(strike), t: Number(t), px, bid, ask });
      }
    } else {
      for (const sym of SYMS) {
        const rows = await ro("select security_id::text, kind, strike::text, t::text, array_to_string(px, ',', ''), array_to_string(bid, ',', ''), array_to_string(ask, ',', '') from tick_minute where day = $1 and symbol = $2 and kind in ('CE','PE','FUT') order by t", [day, sym]);
        bySym.set(sym, rows.map(([id, kind, strike, t, px, bid, ask]) => ({ id: id!, kind: kind!, strike: Number(strike), t: Number(t), px: arr(px!) ?? [], bid: arr(bid ?? null), ask: arr(ask ?? null) })));
      }
    }
    for (const sym of SYMS) {
      const rs = bySym.get(sym) ?? [];
      if (!rs.some((r) => r.kind === "CE")) continue;
      const lot = LOT[sym]!;
      const legs = new Map<string, { kind: string; strike: number; px: Map<number, number>; bid: Map<number, number>; ask: Map<number, number> }>();
      let t0 = Infinity, t1 = 0;
      for (const r of rs) {
        const L = legs.get(r.id) ?? legs.set(r.id, { kind: r.kind, strike: r.strike, px: new Map(), bid: new Map(), ask: new Map() }).get(r.id)!;
        r.px.forEach((v, i) => { if (v && v > 0) { const ts = r.t + i * 1000; L.px.set(ts, v); t0 = Math.min(t0, ts); t1 = Math.max(t1, ts); } });
        r.bid?.forEach((v, i) => v && v > 0 && L.bid.set(r.t + i * 1000, v));
        r.ask?.forEach((v, i) => v && v > 0 && L.ask.set(r.t + i * 1000, v));
      }
      const fut = [...legs].find(([, l]) => l.kind === "FUT")?.[0];
      const by = new Map<number, { ce?: string; pe?: string }>();
      for (const [id, l] of legs) if (l.kind === "CE" || l.kind === "PE") { const r = by.get(l.strike) ?? {}; (r as Record<string, string>)[l.kind.toLowerCase()] = id; by.set(l.strike, r); }
      const engs = cfgs.map((c) => {
        const k = c.name + "|" + sym;
        const e = engines.get(k) ?? engines.set(k, new CycleEngine(sym, lot, c.params)).get(k)!;
        e.newDay();
        return { c, e, n0: e.trades.length };
      });
      const last = new Map<string, LegQuote>();
      let cur: number | null = null;
      const priceOf = (id: string) => last.get(id);
      for (let t = t0; t <= t1; t += 1000) {
        for (const [id, l] of legs) {
          const v = l.px.get(t);
          if (v) last.set(id, { id, ltp: v, quote: l.bid.get(t) && l.ask.get(t) ? { bid: l.bid.get(t)!, ask: l.ask.get(t)!, t } : last.get(id)?.quote });
        }
        const F = fut ? last.get(fut)?.ltp ?? 0 : 0;
        const ready = [...by].filter(([, r]) => r.ce && r.pe && last.get(r.ce) && last.get(r.pe));
        if (sym === "NIFTY") cur = parityStrike(ready.map(([s, r]) => ({ strike: s, ce: last.get(r.ce!)!.ltp, pe: last.get(r.pe!)!.ltp })), cur);
        else if (F) cur = pickAtm(ready.map(([s]) => s).sort((a, b) => a - b), F, cur);
        const r = cur != null ? by.get(cur) : undefined;
        const ce = r?.ce ? last.get(r.ce) : undefined, pe = r?.pe ? last.get(r.pe) : undefined;
        const o = { t, minute: Math.floor(t / 60000 + 330) % 1440, ce: ce ?? { id: "", ltp: 0 }, pe: pe ?? { id: "", ltp: 0 }, strike: cur ?? 0, future: F };
        for (const x of engs) x.e.step(o, priceOf);
      }
      for (const { c, e, n0 } of engs) {
        if (e.open) { const q = last.get(e.open.securityId); if (q) (e as any).close(e.open, q, t1, "data-end", "flat"); }
        const a: Agg = { trades: 0, wins: 0, app: 0, real: 0, est: 0, byExit: {} };
        for (const tr of e.trades.slice(n0)) {
          if (tr.status !== "closed") continue;
          a.trades++; a.wins += tr.pnlReal! > 0 ? 1 : 0; a.app += tr.pnlApp!; a.real += tr.pnlReal!; a.est += tr.fillEst ? 1 : 0;
          const b = (a.byExit[tr.exitPoint ?? "?"] ??= { n: 0, wins: 0, real: 0, app: 0 });
          b.n++; b.wins += tr.pnlReal! > 0 ? 1 : 0; b.real += tr.pnlReal!; b.app += tr.pnlApp!;
        }
        ((out[c.name] ??= {})[day] ??= {})[sym] = a;
      }
      console.error(day + " " + sym + " done (" + cfgs.length + " configs)");
    }
  }
  writeFileSync(process.env.OUT!, JSON.stringify(out));
}
main().catch((e) => { console.error("grid failed: " + (e instanceof Error ? e.stack : e)); process.exit(1); });
