import { useEffect, useMemo, useState } from "react";
import { loadV5Pnl, type V5Pnl } from "@/lib/dhan/v5-api";
import { v5Days, v5Total, v5Trades, type V5Trade } from "@/lib/dhan/v5-pnl";
import { nextDelay, shortError, SingleFlight } from "@/lib/dhan/circle-poll";
import { cn } from "@/lib/utils";

const IST_MS = 5.5 * 3600_000;
const pad = (n: number) => String(n).padStart(2, "0");
function clock(ts: number | null): string {
  if (ts == null) return "–";
  const d = new Date(ts + IST_MS);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
const px = (v: number | null) => (v == null ? "–" : v.toFixed(2));
/** ₹ in Indian digit grouping, whole rupees, signed. */
function inr(v: number | null, sign = true): string {
  if (v == null) return "–";
  const r = Math.round(v);
  const s = Math.abs(r).toLocaleString("en-IN");
  return `${r < 0 ? "−" : sign && r > 0 ? "+" : ""}₹${s}`;
}
const tone = (v: number | null) => (v == null || Math.round(v) === 0 ? "text-muted" : v > 0 ? "text-up" : "text-down");
function exitText(t: V5Trade): string {
  if (t.open) return "open";
  if (t.exitPoint === "flat") return "15:15 flat";
  if (t.exitPoint === "2") return "pt 2";
  return t.exitPoint ?? t.exitWhy ?? "exit";
}

/** Read-only: the paper P&L of the v5 system alone (buy the bottom leg at point 3, sell at the next cycle's point 2 or at the 15:15 flat). */
export function V5Panel() {
  const [data, setData] = useState<V5Pnl | null>(null);
  const [error, setError] = useState("");
  const [symbol, setSymbol] = useState("ALL");
  const [day, setDay] = useState("ALL");
  const [all, setAll] = useState(false);

  useEffect(() => {
    let stop = false;
    let timer = 0;
    let failures = 0;
    const flight = new SingleFlight();
    const tick = async () => {
      if (stop) return;
      try {
        const out = await flight.run(() => loadV5Pnl({ data: { days: 60 } }));
        if (stop || !out.ran) return;
        failures = 0;
        setError("");
        setData(out.value);
      } catch (err) {
        if (stop) return;
        failures += 1;
        setError(shortError(err));
      } finally {
        if (!stop) timer = window.setTimeout(() => void tick(), nextDelay(failures, 15_000, 30_000));
      }
    };
    void tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, []);

  const shown = useMemo(() => (data?.rows ?? []).filter((r) => (symbol === "ALL" || r.symbol === symbol) && (day === "ALL" || r.day === day)), [data, symbol, day]);
  const trades = useMemo(() => v5Trades(shown), [shown]);
  const days = useMemo(() => v5Days(trades), [trades]);
  const total = useMemo(() => v5Total(trades), [trades]);
  // The list is long after a few weeks: the latest 30 unless asked for all (totals and the per-day table always cover every trade in the filter).
  const listed = all ? trades : trades.slice(-30);
  const symbols = data?.symbols ?? [];
  const pill = (on: boolean) => cn("h-9 rounded-full px-4 text-sm", on ? "bg-accent text-accent-fg" : "text-muted shadow-[var(--shadow-border)] hover:text-fg");

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => setSymbol("ALL")} className={pill(symbol === "ALL")}>All</button>
        {symbols.map((s) => (
          <button key={s} type="button" onClick={() => setSymbol(s)} className={pill(symbol === s)}>{s === "NIFTY" ? "Nifty" : s}</button>
        ))}
        <select value={day} onChange={(e) => setDay(e.target.value)} className="h-9 rounded-full bg-surface px-3 text-sm shadow-[var(--shadow-border)]" aria-label="Day">
          <option value="ALL">All days</option>
          {(data?.days ?? []).map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
      </div>
      {error ? <p className="text-xs text-warn" role="status">{error}</p> : null}
      {!data ? <p className="text-sm text-muted">Loading…</p> : null}
      {data && !data.ready ? <p className="text-xs text-muted">The trade table is not there yet; it is created when the desk starts.</p> : null}

      {data ? (
        <>
          <section className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="Totals">
            <Card label="Net P&L" value={inr(total.net)} cls={tone(total.net)} />
            <Card label="Trades" value={`${total.trades}${total.open ? ` (+${total.open} open)` : ""}`} />
            <Card label="Wins" value={total.trades ? `${total.wins} · ${Math.round((100 * total.wins) / total.trades)}%` : "–"} />
            <Card label="Gross − charges" value={`${inr(total.gross, false)} − ${inr(total.charges, false)}`} />
          </section>

          <section>
            <h2 className="mb-2 text-sm text-muted">Per day</h2>
            {days.length ? (
              <div className="overflow-x-auto rounded-lg bg-surface shadow-[var(--shadow-border)]">
                <table className="w-full text-xs tabular-nums">
                  <thead className="text-left text-muted">
                    <tr className="border-b border-border">
                      <th className="p-2 font-normal">Day</th><th className="p-2 text-right font-normal">Trades</th><th className="p-2 text-right font-normal">Wins</th>
                      <th className="p-2 text-right font-normal">Net</th><th className="p-2 text-right font-normal">Cumulative</th>
                    </tr>
                  </thead>
                  <tbody>
                    {days.map((d) => (
                      <tr key={d.day} className="border-b border-border last:border-0">
                        <td className="p-2 whitespace-nowrap">{d.day}</td>
                        <td className="p-2 text-right">{d.trades}{d.open ? <span className="text-muted"> +{d.open}</span> : null}</td>
                        <td className="p-2 text-right">{d.wins}</td>
                        <td className={cn("p-2 text-right", tone(d.net))}>{inr(d.net)}</td>
                        <td className={cn("p-2 text-right", tone(d.cum))}>{inr(d.cum)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-xs text-muted">No v5 paper trades for this filter.</p>
            )}
          </section>

          {trades.length ? (
            <section>
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 className="text-sm text-muted">Trades (oldest first{listed.length < trades.length ? `, latest ${listed.length} of ${trades.length}` : ""})</h2>
                {trades.length > 30 ? <button type="button" onClick={() => setAll((v) => !v)} className="h-8 rounded-full px-3 text-xs text-muted shadow-[var(--shadow-border)] hover:text-fg">{all ? "Latest 30" : "Show all"}</button> : null}
              </div>
              <ul className="space-y-2 sm:hidden">
                {listed.map((t) => (
                  <li key={t.id} className="rounded-lg bg-surface p-3 text-xs shadow-[var(--shadow-border)]" data-v5-trade={t.id}>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-sm"><span className="text-muted">{t.day.slice(5)}</span> {t.symbol === "NIFTY" ? "Nifty" : t.symbol} {t.strike} <span className={t.kind === "CE" ? "text-up" : "text-down"}>{t.kind}</span></span>
                      <span className={cn("text-sm font-medium tabular-nums", tone(t.net))}>{t.open ? "open" : inr(t.net)}</span>
                    </div>
                    <div className="mt-1 grid grid-cols-2 gap-x-3 tabular-nums text-muted">
                      <span>in {clock(t.entryTs)} <span className="text-fg">@ {px(t.entryPx)}</span></span>
                      <span>{exitText(t)} {t.open ? "" : clock(t.exitTs)} <span className="text-fg">@ {px(t.exitPx)}</span></span>
                      <span>qty {t.qty}</span>
                      <span>gross <span className={tone(t.gross)}>{inr(t.gross)}</span> · chg {inr(t.charges, false)}</span>
                      <span className="col-span-2">cumulative <span className={tone(t.cum)}>{inr(t.cum)}</span></span>
                    </div>
                  </li>
                ))}
              </ul>
              <div className="hidden overflow-x-auto rounded-lg bg-surface shadow-[var(--shadow-border)] sm:block">
                <table className="w-full text-xs tabular-nums">
                  <thead className="text-left text-muted">
                    <tr className="border-b border-border">
                      {["Day", "Instrument", "Leg", "Strike", "Entry (3)", "Exit", "Qty", "Gross", "Charges", "Net", "Cumulative"].map((h) => <th key={h} className="p-2 font-normal whitespace-nowrap">{h}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {listed.map((t) => (
                      <tr key={t.id} className="border-b border-border last:border-0" data-v5-trade={t.id}>
                        <td className="p-2 whitespace-nowrap">{t.day}</td>
                        <td className="p-2">{t.symbol}</td>
                        <td className={cn("p-2", t.kind === "CE" ? "text-up" : "text-down")}>{t.kind}</td>
                        <td className="p-2">{t.strike}</td>
                        <td className="p-2 whitespace-nowrap">{clock(t.entryTs)} @ {px(t.entryPx)}</td>
                        <td className="p-2 whitespace-nowrap">{t.open ? "open" : `${exitText(t)} ${clock(t.exitTs)} @ ${px(t.exitPx)}`}</td>
                        <td className="p-2">{t.qty}</td>
                        <td className={cn("p-2", tone(t.gross))}>{inr(t.gross)}</td>
                        <td className="p-2 text-muted">{inr(t.charges, false)}</td>
                        <td className={cn("p-2 font-medium", tone(t.net))}>{inr(t.net)}</td>
                        <td className={cn("p-2", tone(t.cum))}>{inr(t.cum)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
          <p className="text-xs text-muted">
            Paper only. Fills: buy at the ask, sell at the bid (or LTP ± the typical half spread when no quote). Charges: Dhan ₹20 per order, STT 0.15 % on sells, NSE, SEBI, stamp duty and GST. Net = gross − charges.
          </p>
        </>
      ) : null}
    </div>
  );
}

function Card({ label, value, cls }: { label: string; value: string; cls?: string }) {
  return (
    <div className="rounded-lg bg-surface p-3 shadow-[var(--shadow-border)]">
      <p className="text-xs text-muted">{label}</p>
      <p className={cn("mt-0.5 text-lg tabular-nums", cls)}>{value}</p>
    </div>
  );
}
