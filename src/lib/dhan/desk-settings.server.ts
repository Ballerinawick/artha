/**
 * /settings storage (table desk_setting) and the cache the desk reads on every step.
 * Fails closed: if the table cannot be read for SETTINGS_STALE_MS, every switch counts as OFF.
 * The cache lives on globalThis: Nitro bundles server code twice (plugin + SSR chunk), and a save from
 * the page must reach the desk's copy at once.
 */
import { niftyQuery } from "@/lib/nifty-db.server";
import { clampLots, MAX_LOTS_CEILING, NO_SETTINGS, type DeskSetting, type DeskSettings } from "./order-gate";

const REFRESH_MS = 5_000;
export const SETTINGS_STALE_MS = 30_000;

type Cache = { map: DeskSettings; okAt: number; triedAt: number; loading: Promise<void> | null };
const ref = globalThis as typeof globalThis & { __arthaSettings?: Cache };
const cache = (ref.__arthaSettings ??= { map: NO_SETTINGS, okAt: 0, triedAt: 0, loading: null });

export async function readSettings(): Promise<DeskSettings> {
  const rows = await niftyQuery<{ symbol: string; live: boolean; lots: number }>("select symbol, live, lots from desk_setting");
  const map = new Map<string, DeskSetting>();
  for (const row of rows) map.set(String(row.symbol), { symbol: String(row.symbol), live: row.live === true, lots: clampLots(row.lots, MAX_LOTS_CEILING) });
  return map;
}

export function refreshSettings(): Promise<void> {
  cache.triedAt = Date.now();
  cache.loading ??= readSettings()
    .then((map) => {
      cache.map = map;
      cache.okAt = Date.now();
    })
    .catch((err) => {
      console.warn(`[desk] settings read failed (switches fail closed after ${SETTINGS_STALE_MS / 1000}s): ${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => {
      cache.loading = null;
    });
  return cache.loading;
}

/**
 * Keep the cache warm in the background (every 5 s, once per process). Without this the cache only
 * refreshed when an order was considered, so the first entry after a quiet spell saw a stale cache and
 * was refused (found in the ten1 e2e). Fail-closed is kept: a read that fails for 30 s still means OFF.
 */
export function startSettingsPoll(): void {
  const g = globalThis as typeof globalThis & { __arthaSettingsPoll?: ReturnType<typeof setInterval> };
  if (g.__arthaSettingsPoll) return;
  g.__arthaSettingsPoll = setInterval(() => void refreshSettings(), REFRESH_MS);
  g.__arthaSettingsPoll.unref?.();
}

/** True while the last good read of desk_setting is younger than SETTINGS_STALE_MS. */
export function settingsFresh(now = Date.now()): boolean {
  return now - cache.okAt <= SETTINGS_STALE_MS;
}

/** What the desk uses right now (sync). Kicks a refresh every 5 s; stale for 30 s -> all OFF. */
export function currentSettings(now = Date.now()): DeskSettings {
  if (now - cache.triedAt >= REFRESH_MS) void refreshSettings();
  if (now - cache.okAt > SETTINGS_STALE_MS) return NO_SETTINGS;
  return cache.map;
}

export async function saveSetting(symbol: string, live: boolean, lots: number): Promise<void> {
  await niftyQuery(
    `insert into desk_setting (symbol, live, lots, updated_at) values ($1, $2, $3, now())
     on conflict (symbol) do update set live = excluded.live, lots = excluded.lots, updated_at = now()`,
    [symbol, live, clampLots(lots, MAX_LOTS_CEILING)],
  );
  // A read already in flight may predate this write: let it finish, then read again.
  if (cache.loading) await cache.loading;
  await refreshSettings();
}
