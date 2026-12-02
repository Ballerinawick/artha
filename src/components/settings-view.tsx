import { useCallback, useEffect, useState } from "react";
import { loadSettings, saveSettings, type SettingsRow, type SettingsView } from "@/lib/dhan/settings-api";
import { cn } from "@/lib/utils";

type Draft = { live: boolean; lots: number };

/** Per-instrument real-order switch and lots. Reading needs no PIN; every change is checked on the server. */
export function SettingsPanel() {
  const [view, setView] = useState<SettingsView | null>(null);
  const [error, setError] = useState("");
  const [pin, setPin] = useState("");
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Record<string, { ok: boolean; text: string }>>({});

  const refresh = useCallback(async () => {
    try {
      const next = await loadSettings();
      setView(next);
      setDrafts(Object.fromEntries(next.rows.map((row) => [row.symbol, { live: row.live, lots: row.lots }])));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Settings could not be read.");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function save(row: SettingsRow) {
    const draft = drafts[row.symbol];
    if (!draft) return;
    setBusy(row.symbol);
    try {
      const res = await saveSettings({ data: { symbol: row.symbol, live: draft.live, lots: draft.lots, pin } });
      setMsg((m) => ({ ...m, [row.symbol]: res.ok ? { ok: true, text: "Saved" } : { ok: false, text: res.error } }));
      if (res.ok) await refresh();
    } catch (err) {
      setMsg((m) => ({ ...m, [row.symbol]: { ok: false, text: err instanceof Error ? err.message : "Save failed." } }));
    } finally {
      setBusy(null);
    }
  }

  if (error) return <p className="text-sm text-down">{error}</p>;
  if (!view) return <p className="text-sm text-muted">Loading…</p>;

  const onCount = view.rows.filter((row) => row.live).length;
  return (
    <div className="max-w-3xl space-y-4">
      <div className="space-y-1 rounded-xl border border-border bg-surface p-3 text-sm" data-testid="settings-status">
        <p>
          Server switch ARTHA_LIVE:{" "}
          <b className={view.envLive ? "text-up" : "text-muted"}>{view.envLive ? "ON (1)" : "OFF"}</b>
          {view.envLive ? "" : " (nothing is sent to Dhan, whatever the switches below say)"}
        </p>
        <p>
          A real buy goes out only if ARTHA_LIVE is 1 <i>and</i> that instrument is ON here <i>and</i> it is {view.noEntryBefore}–{view.flatAt} IST. Everything is squared off at {view.flatAt}. Exits of a lot the desk
          bought always go out (with ARTHA_LIVE 1), even if you switch it OFF.
        </p>
        <p className="text-muted">
          ON now: {onCount ? view.rows.filter((r) => r.live).map((r) => r.symbol).join(", ") : "none"} · lot cap ARTHA_MAX_LOTS = {view.maxLots}
          {view.readOk ? "" : " · the settings table could not be read: the desk treats every switch as OFF"}
        </p>
      </div>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted">PIN to save changes</span>
        <input
          type="password"
          inputMode="numeric"
          autoComplete="off"
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          className="h-11 w-36 rounded-lg border border-border bg-surface-2 px-3"
          placeholder={view.pinSet ? "PIN" : "not set on server"}
          disabled={!view.pinSet}
          data-testid="settings-pin"
        />
        {!view.pinSet && <span className="text-warn">ARTHA_SETTINGS_PIN is not set on the server, so changes are disabled.</span>}
      </label>
      <div className="overflow-hidden rounded-xl border border-border">
        <table className="w-full text-sm">
          <thead className="bg-surface text-left text-muted">
            <tr>
              <th className="px-2 py-2 font-normal sm:px-3">Instrument</th>
              <th className="px-2 py-2 font-normal sm:px-3">Real</th>
              <th className="px-2 py-2 font-normal sm:px-3">Lots</th>
              <th className="px-2 py-2 font-normal sm:px-3" />
            </tr>
          </thead>
          <tbody>
            {view.rows.map((row) => {
              const draft = drafts[row.symbol] ?? { live: row.live, lots: row.lots };
              const dirty = draft.live !== row.live || draft.lots !== row.lots;
              const note = msg[row.symbol];
              return (
                <tr key={row.symbol} className="border-t border-border" data-testid={`row-${row.symbol}`}>
                  <td className="px-2 py-2 sm:px-3">
                    <div className="font-medium">{row.symbol}</div>
                    <div className="text-xs text-muted">{row.lot ? `lot ${row.lot} · qty ${draft.lots * row.lot}` : "lot: when the desk runs"}</div>
                  </td>
                  <td className="px-2 py-2 sm:px-3">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={draft.live}
                      aria-label={`${row.symbol} real orders`}
                      onClick={() => setDrafts((d) => ({ ...d, [row.symbol]: { ...draft, live: !draft.live } }))}
                      className={cn(
                        "inline-flex h-11 min-w-16 items-center justify-center rounded-full px-3 text-sm font-medium sm:min-w-20",
                        draft.live ? "bg-up text-bg" : "bg-surface-2 text-muted",
                      )}
                    >
                      {draft.live ? "ON" : "OFF"}
                    </button>
                  </td>
                  <td className="px-2 py-2 sm:px-3">
                    <input
                      type="number"
                      min={1}
                      max={view.maxLots}
                      step={1}
                      value={draft.lots}
                      aria-label={`${row.symbol} lots`}
                      onChange={(e) => {
                        const n = Math.max(1, Math.min(view.maxLots, Math.floor(Number(e.target.value) || 1)));
                        setDrafts((d) => ({ ...d, [row.symbol]: { ...draft, lots: n } }));
                      }}
                      className="h-11 w-14 rounded-lg border border-border bg-surface-2 px-2 sm:w-16"
                    />
                  </td>
                  <td className="px-2 py-2 text-right sm:px-3">
                    <button
                      type="button"
                      disabled={!dirty || !view.pinSet || busy === row.symbol}
                      onClick={() => void save(row)}
                      className="inline-flex h-11 items-center rounded-full bg-accent px-3 text-sm text-accent-fg disabled:opacity-40 sm:px-4"
                    >
                      {busy === row.symbol ? "…" : "Save"}
                    </button>
                    {note && <div className={cn("mt-1 text-xs", note.ok ? "text-up" : "text-down")}>{note.text}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
