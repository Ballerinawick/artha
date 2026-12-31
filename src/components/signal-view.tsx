import { useEffect, useMemo, useRef, useState } from "react";
import { loadSignalPage, type SignalPageData, type SignalRow } from "@/lib/dhan/signal-api";
import { SIGNAL_WINDOWS, type SignalWindow } from "@/lib/dhan/signal";
import { istDateKey } from "@/lib/market/hours";
import { cn } from "@/lib/utils";

const IST_MS = 5.5 * 3600_000;

function clock(ts: number | null | undefined): string {
  if (ts == null) return "–";
  const d = new Date(ts + IST_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  return p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + ":" + p(d.getUTCSeconds());
}

function dur(sec: number): string {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h ? h + ":" + p(m) + ":" + p(s) : p(m) + ":" + p(s);
}

function px(v: number | null | undefined): string {
  return v == null || !Number.isFinite(v) ? "–" : "₹" + v.toFixed(2);
}

function money(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "–";
  return (v < 0 ? "−" : v > 0 ? "+" : "") + "₹" + Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

type Filter = "all" | "NIFTY" | "stock";
type LivePx = { ltp: number; t: number };

const END_LABEL: Record<string, string> = { "2": "point 2", stop: "stop", flat: "end of day square-off", eod: "no point 2 by day end" };

export function SignalPanel({ initial, initialNow }: { initial?: SignalPageData; initialNow?: number }) {
  const today = initial?.today ?? istDateKey();
  const [day, setDay] = useState(initial?.day ?? today);
  const [win, setWin] = useState<SignalWindow>(initial?.windowMin ?? 10);
  const [filter, setFilter] = useState<Filter>("all");
  const [data, setData] = useState<SignalPageData | null>(initial ?? null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Record<string, LivePx>>({});
  const [stream, setStream] = useState<"off" | "live" | "down">("off");
  const [tick, setTick] = useState<number>(initialNow ?? Date.now());
  const reloadRef = useRef<() => void>(() => {});
  const isToday = day === today;

  useEffect(() => {
    if (initial && day === initial.day && win === initial.windowMin) return;
    let alive = true;
    const load = () => {
      loadSignalPage({ data: { day, window: win } })
        .then((res) => { if (alive) { setData(res); setError(null); } })
        .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    };
    reloadRef.current = load;
    load();
    if (day !== today) return () => { alive = false; };
    const id = window.setInterval(load, 5000);
    return () => { alive = false; window.clearInterval(id); };
  }, [day, win, today, initial]);

  // Live prices and change notices from the existing live SSE bus.
  useEffect(() => {
    if (!isToday || initial || typeof window === "undefined" || typeof EventSource === "undefined") return;
    const es = new EventSource("/api/live?symbol=ALL&view=signal&ms=1000");
    es.onopen = () => setStream("live");
    es.addEventListener("all", (e) => {
      try {
        const d = JSON.parse((e as MessageEvent).data) as { px: [string, string, number, number, number][] };
        setLive((cur) => {
          const next = { ...cur };
          for (const [sym, kind, strike, ltp, t] of d.px) next[sym + "|" + kind + "|" + Number(strike)] = { ltp, t };
          return next;
        });
        setStream("live");
      } catch { /* bad frame */ }
    });
    let t: number | null = null;
    es.addEventListener("mark", () => {
      if (t != null) return;
      t = window.setTimeout(() => { t = null; reloadRef.current(); }, 400);
    });
    es.onerror = () => setStream("down");
    return () => { es.close(); if (t != null) window.clearTimeout(t); };
  }, [isToday, initial]);

  useEffect(() => {
    if (!isToday || initialNow != null) return;
    const id = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isToday, initialNow]);

  const now = isToday ? Math.max(tick, data?.serverNow ?? 0) : (data ? Date.parse(data.day + "T15:30:00+05:30") : tick);

  const rows = useMemo(() => {
    const all = data?.rows ?? [];
    return filter === "all" ? all : all.filter((r) => r.group === filter);
  }, [data, filter]);
  const active = rows.filter((r) => r.status === "active").sort((a, b) => b.p3Ts - a.p3Ts);
  const finished = rows.filter((r) => r.status === "finished").sort((a, b) => (b.endTs ?? 0) - (a.endTs ?? 0));
  const sum = data?.summary[filter];

  const liveOf = (r: SignalRow): { ltp: number | null; t: number | null } => {
    const l = isToday ? live[r.symbol + "|" + r.kind + "|" + r.strike] : undefined;
    if (l && (r.ltpTs == null || l.t >= r.ltpTs)) return { ltp: l.ltp, t: l.t };
    return { ltp: r.ltp, t: r.ltpTs };
  };

  return (
    <div className="mx-auto max-w-2xl space-y-4" data-testid="signal-page">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h1 className="font-display text-3xl leading-none">Signal</h1>
          <p className="mt-1.5 text-xs text-muted">Every point 3 on every monitored strike, until its point 2. Paper only, view only.</p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <select aria-label="Select day" value={day} onChange={(e) => setDay(e.target.value)}
            className="h-9 rounded-lg bg-surface px-3 text-xs shadow-[var(--shadow-border)]">
            {(data?.days ?? [day]).map((x) => <option key={x} value={x}>{x === today ? x + " (Today)" : x}</option>)}
          </select>
          {isToday ? <span className={cn("text-[11px]", stream === "live" ? "text-up" : "text-muted")}>{initial ? "Saved data" : stream === "live" ? "● Live" : stream === "down" ? "Live stream reconnecting" : "Updating"}</span> : null}
        </div>
      </div>

      <div className="grid grid-cols-3 gap-1 rounded-xl bg-surface p-1">
        {([["all", "All"], ["NIFTY", "NIFTY"], ["stock", "Stocks"]] as const).map(([k, label]) => (
          <button key={k} type="button" onClick={() => setFilter(k)}
            className={cn("rounded-lg py-2 text-sm font-medium", filter === k ? "bg-accent text-accent-fg" : "text-muted")}>{label}</button>
        ))}
      </div>

      <div className="grid grid-cols-3 rounded-xl border border-border bg-surface py-3">
        <div className="px-2 text-center">
          <div className="text-2xl font-semibold tabular-nums">{sum?.signals ?? "–"}</div>
          <div className="mt-1 text-xs leading-tight text-muted">Signals{sum ? " · " + sum.entered + " with paper entry" : ""}</div>
        </div>
        <div className="border-l border-border px-2 text-center">
          <div className="text-2xl font-semibold tabular-nums">{sum?.hitPct != null ? sum.hitPct + "%" : "–"}</div>
          <div className="mt-1 text-xs leading-tight text-muted">Hit: point 2 exit above entry{sum ? " · " + sum.hits + " of " + sum.finished + " finished" : ""}</div>
        </div>
        <div className="border-l border-border px-2 text-center">
          <div className="text-2xl font-semibold tabular-nums">{sum?.avgP2Sec != null ? dur(sum.avgP2Sec) : "–"}</div>
          <div className="mt-1 text-xs leading-tight text-muted">Average time<br />point 3 → point 2</div>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted">Probability window: point 2 within</span>
        <div className="flex gap-1 rounded-full bg-surface p-1">
          {SIGNAL_WINDOWS.map((w) => (
            <button key={w} type="button" onClick={() => setWin(w)}
              className={cn("rounded-full px-3 py-1 text-xs font-medium", win === w ? "bg-accent text-accent-fg" : "text-muted")}>{w} min</button>
          ))}
        </div>
      </div>

      {error ? <p className="text-xs text-warn">{error}</p> : null}
      {data && !data.ready ? <p className="text-xs text-warn">Saved cycles are not available right now.</p> : null}

      <section>
        <div className="mb-2 flex items-center justify-between px-1">
          <h2 className="text-base font-semibold">Active ({active.length})</h2>
          <span className="text-xs text-muted">Waiting for point 2</span>
        </div>
        {active.length === 0 ? <p className="px-1 text-xs text-muted">{isToday ? "No point 3 is waiting for its point 2." : "No active signals on this day."}</p> : null}
        <div className="space-y-2.5">{active.map((r) => <ActiveCard key={r.id} r={r} now={now} live={liveOf(r)} win={win} />)}</div>
      </section>

      <section>
        <div className="mb-2 flex items-center justify-between px-1">
          <h2 className="text-base font-semibold">Finished ({finished.length})</h2>
          <span className="text-xs text-muted">Newest first</span>
        </div>
        <div className="space-y-2.5">{finished.map((r) => <FinishedCard key={r.id} r={r} />)}</div>
      </section>

      <div className="rounded-xl bg-surface p-3 text-xs leading-relaxed text-muted">
        <div className="mb-1 text-[13px] font-medium text-fg">How this page works</div>
        <p>The timer starts when point 3 is confirmed and stops when point 2 is confirmed (chart times of the widest gap are shown beside them). 2.1/3.1 and later widens stay in the same card.</p>
        <p className="mt-1.5"><b className="text-fg">Probability</b>: of past point 3 signals of the same group (NIFTY or stocks) that were still waiting for point 2 after the same time, the share whose point 2 came within the chosen window. Only outcomes already known are counted. Under 10 comparable signals: “not enough history”.</p>
        <p className="mt-1.5"><b className="text-fg">Hit</b>: point 2 exit price above entry (average entry after adds), before charges. Without a paper entry, the bottom leg’s price at point 2 is compared with its price at point 3. Stop, end-of-day square-off, or no point 2 by day end = Miss.</p>
      </div>
    </div>
  );
}

function Head({ r, timer, sub, running }: { r: SignalRow; timer: string; sub: string; running: boolean }) {
  return (
    <div className="flex items-start justify-between gap-2">
      <div>
        <div className="text-[17px] font-semibold leading-tight">
          {r.symbol} {r.strike}{" "}
          <span className={cn("rounded px-1.5 py-0.5 align-[2px] text-[13px]", r.kind === "CE" ? "bg-up/10 text-up" : "bg-down/10 text-down")}>{r.kind}</span>
        </div>
        <div className="mt-0.5 text-[11.5px] text-muted">
          {r.entered ? "Paper entry · " + r.lots + " lot" + (r.lots > 1 ? "s" : "") + (r.lot ? " · " + (r.lots * r.lot).toLocaleString("en-IN") + " qty" : "") : "No paper entry" + (r.skipped ? " · " + r.skipped : "")}
        </div>
      </div>
      <div className={cn("text-right", running ? "text-warn" : "text-muted")}>
        <div className="text-[23px] font-semibold leading-tight tabular-nums">{timer}</div>
        <div className="text-[11.5px]">{sub}</div>
      </div>
    </div>
  );
}

function Subs({ r }: { r: SignalRow }) {
  const items = r.subs.filter((s) => s.confTs != null);
  if (!items.length && !r.adds.length) return null;
  return (
    <div className="mt-2 border-t border-border pt-2 text-[11.5px] text-muted">
      {items.map((s) => (
        <div key={s.index} className="flex justify-between gap-2 tabular-nums">
          <span>{s.label3} wider gap · chart {clock(s.peakTs)} · confirmed {clock(s.confTs)}</span>
          <span>{s.added ? "added @ " + px(s.addPx) : "no add"}</span>
        </div>
      ))}
      {r.adds.filter((a) => !items.some((s) => s.added && Math.abs((s.confTs ?? 0) - a.ts) < 1500)).map((a) => (
        <div key={a.ts} className="flex justify-between gap-2 tabular-nums"><span>{a.label} add {clock(a.ts)}</span><span>@ {px(a.ltp)}</span></div>
      ))}
    </div>
  );
}

function ActiveCard({ r, now, live, win }: { r: SignalRow; now: number; live: { ltp: number | null; t: number | null }; win: SignalWindow }) {
  const elapsed = Math.floor(now / 1000) - Math.floor(r.p3Ts / 1000);
  const passed = elapsed >= win * 60;
  const p = r.prob;
  const pnl = live.ltp != null && r.avgEntry != null && r.lot > 0 ? (live.ltp - r.avgEntry) * r.lot * r.lots : r.livePnl;
  const stale = live.t != null && now - live.t > 30_000;
  return (
    <article className="rounded-xl border border-border-strong bg-surface p-3" data-testid="signal-active">
      <Head r={r} timer={dur(elapsed)} sub="● Timer running" running />
      <div className="mt-2.5 flex items-end justify-between gap-2">
        <div>
          <div className="text-[11.5px] text-muted"><span className="mr-1 inline-flex size-[17px] items-center justify-center rounded-full border border-border-strong text-[10.5px] text-fg">3</span> Point 3 confirmed</div>
          <div className="mt-0.5 text-base font-semibold tabular-nums">{clock(r.p3Ts)} <span className="text-xs font-normal text-muted">at</span> {px(r.p3Px)}</div>
        </div>
        <div className="text-right">
          <div className="text-[11.5px] text-muted">Chart point 3</div>
          <div className="mt-0.5 text-base tabular-nums">{clock(r.p3PeakTs)}</div>
        </div>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 rounded-lg bg-surface-2 px-3 py-2">
        <div>
          <div className="text-[11.5px] text-muted">Live LTP ({r.kind})</div>
          <div className="text-[22px] font-semibold leading-tight tabular-nums">{px(live.ltp)}</div>
          <div className="text-[11.5px] text-muted">Price at {clock(live.t)}{stale ? " · older price" : ""}</div>
        </div>
        <div>
          <div className="text-[11.5px] text-muted">{r.entered ? "Live P&L (before charges)" : "Move vs point 3 (per unit)"}</div>
          {r.entered ? (
            <div className={cn("text-[22px] font-semibold leading-tight tabular-nums", pnl == null ? "" : pnl >= 0 ? "text-up" : "text-down")}>{money(pnl)}</div>
          ) : (
            <div className={cn("text-[22px] font-semibold leading-tight tabular-nums", live.ltp == null || r.p3Px == null ? "" : live.ltp >= r.p3Px ? "text-up" : "text-down")}>
              {live.ltp != null && r.p3Px != null ? money(live.ltp - r.p3Px) : "–"}
            </div>
          )}
          <div className="text-[11.5px] text-muted">{r.entered && r.lots > 1 ? "Avg entry " + px(r.avgEntry) : ""}</div>
        </div>
      </div>
      <div className="mt-2.5">
        <div className="flex items-center justify-between gap-2 text-[13px] font-medium">
          <span>Probability: point 2 within {win} min</span>
          <b className="text-[21px] leading-none tabular-nums">{passed ? "0%" : p?.pct != null ? p.pct + "%" : "–"}</b>
        </div>
        <div className="my-1.5 h-[5px] overflow-hidden rounded-full bg-surface-2">
          <div className="h-full rounded-full bg-accent" style={{ width: (passed ? 0 : p?.pct ?? 0) + "%" }} />
        </div>
        <div className="text-[11.5px] text-muted">
          {passed
            ? "Window passed: point 2 did not come within " + win + " min. The timer keeps running until point 2."
            : p?.enough
              ? p.hits + " of " + p.n + " past " + (r.group === "NIFTY" ? "NIFTY" : "stock") + " point 3s still waiting after " + dur(elapsed) + " reached point 2 within " + win + " min."
              : "Not enough history (" + (p?.n ?? 0) + " comparable)."}
        </div>
      </div>
      <Subs r={r} />
    </article>
  );
}

function FinishedCard({ r }: { r: SignalRow }) {
  const end = r.endTs ?? r.p3Ts;
  const secs = Math.floor(end / 1000) - Math.floor(r.p3Ts / 1000);
  const hit = r.hit === true;
  const ref = r.avgEntry;
  const diff = r.p2Px != null && ref != null ? r.p2Px - ref : null;
  return (
    <article className="rounded-xl border border-border bg-surface p-3" data-testid="signal-finished">
      <Head r={r} timer={dur(secs)} sub={"Timer off · " + (END_LABEL[r.endKind ?? ""] ?? "")} running={false} />
      <table className="mt-2.5 w-full text-[13px] tabular-nums">
        <thead>
          <tr className="text-[11.5px] text-muted">
            <th className="pb-1 text-left font-normal"></th>
            <th className="pb-1 text-right font-normal">Chart point</th>
            <th className="pb-1 text-right font-normal">Confirmed</th>
            <th className="pb-1 text-right font-normal">{r.entered ? "Trade price" : r.kind + " price"}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className="py-0.5 text-left text-accent">③ Entry</td>
            <td className="py-0.5 text-right">{clock(r.p3PeakTs)}</td>
            <td className="py-0.5 text-right">{clock(r.p3Ts)}</td>
            <td className="py-0.5 text-right">{px(r.entered && r.lots > 1 ? r.avgEntry : r.p3Px)}{r.entered && r.lots > 1 ? " avg" : ""}</td>
          </tr>
          <tr>
            <td className="py-0.5 text-left text-accent">{r.endKind === "2" ? "② Exit" : "Exit"}</td>
            <td className="py-0.5 text-right">{r.endKind === "2" ? clock(r.p2PeakTs) : "–"}</td>
            <td className="py-0.5 text-right">{clock(r.endTs)}</td>
            <td className="py-0.5 text-right">{r.endKind === "2" ? px(r.p2Px) : "–"}</td>
          </tr>
        </tbody>
      </table>
      <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-surface-2 px-2.5 py-2">
        <div>
          <div className="text-[11.5px] text-muted">Validation</div>
          <div className={cn("text-[15px] font-semibold", hit ? "text-up" : "text-down")}>
            {hit ? "✓ Hit" : "✕ Miss"}{" "}
            <span className="text-xs font-normal">
              {r.endKind === "2" ? (hit ? "exit above entry" : "exit not above entry") + (diff != null ? " (" + money(diff) + ")" : "") : END_LABEL[r.endKind ?? ""] ?? ""}
            </span>
          </div>
        </div>
        {r.entered && r.pnlReal != null ? (
          <div className="text-right">
            <div className="text-[11.5px] text-muted">Paper P&L after charges</div>
            <div className={cn("text-[15px] font-semibold tabular-nums", r.pnlReal >= 0 ? "text-up" : "text-down")}>{money(r.pnlReal)}</div>
          </div>
        ) : null}
      </div>
      <Subs r={r} />
    </article>
  );
}
