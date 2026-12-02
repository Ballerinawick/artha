import { createServerFn } from "@tanstack/react-start";

export type SettingsRow = { symbol: string; live: boolean; lots: number; lot: number | null };
export type SettingsView = {
  rows: SettingsRow[];
  /** ARTHA_LIVE=1 on the server (without it nothing is ever sent, whatever the switches say). */
  envLive: boolean;
  maxLots: number;
  pinSet: boolean;
  noEntryBefore: string;
  flatAt: string;
  /** False when desk_setting could not be read (the desk then treats every switch as OFF). */
  readOk: boolean;
};

function hhmm(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

/** Read-only, no PIN. */
export const loadSettings = createServerFn({ method: "GET" }).handler(async (): Promise<SettingsView> => {
  const { stockList } = await import("./stock-desk");
  const { maxLots, settingFor } = await import("./order-gate");
  const { deskCut } = await import("./session-clock");
  const { pinConfigured } = await import("./settings-pin");
  const { readSettings } = await import("./desk-settings.server");
  const { deskSnapshot } = await import("./watcher.server");
  const symbols = ["NIFTY", ...stockList()];
  let readOk = true;
  let saved = new Map() as Awaited<ReturnType<typeof readSettings>>;
  try {
    saved = await readSettings();
  } catch {
    readOk = false;
  }
  const snap = deskSnapshot();
  const lotOf = (symbol: string): number | null => {
    if (symbol === "NIFTY") return snap.lots?.NIFTY ?? null;
    return snap.stocks?.[symbol]?.lot ?? null;
  };
  const cut = deskCut();
  return {
    rows: symbols.map((symbol) => {
      const row = settingFor(saved, symbol);
      return { symbol, live: row.live, lots: row.lots, lot: lotOf(symbol) };
    }),
    envLive: process.env.ARTHA_LIVE === "1",
    maxLots: maxLots(),
    pinSet: pinConfigured(),
    noEntryBefore: hhmm(cut.firstEntry ?? 9 * 60 + 15),
    flatAt: hhmm(cut.flat),
    readOk,
  };
});

type SaveInput = { symbol: string; live: boolean; lots: number; pin: string };

/** One instrument's switch and lots. PIN checked here, on the server (ARTHA_SETTINGS_PIN). */
export const saveSettings = createServerFn({ method: "POST" })
  .validator((input: SaveInput) => {
    const symbol = String(input?.symbol ?? "").toUpperCase();
    if (!/^[A-Z][A-Z0-9&-]{0,19}$/.test(symbol)) throw new Error("Bad symbol.");
    if (typeof input?.live !== "boolean") throw new Error("Bad switch.");
    const lots = Number(input?.lots);
    if (!Number.isInteger(lots) || lots < 1 || lots > 20) throw new Error("Lots must be a whole number 1–20.");
    return { symbol, live: input.live, lots, pin: typeof input?.pin === "string" ? input.pin.slice(0, 64) : "" };
  })
  .handler(async ({ data }): Promise<{ ok: true } | { ok: false; error: string }> => {
    const { stockList } = await import("./stock-desk");
    const { maxLots } = await import("./order-gate");
    const { pinConfigured, pinMatches, PinLimiter } = await import("./settings-pin");
    const ref = globalThis as typeof globalThis & { __arthaPinLimiter?: InstanceType<typeof PinLimiter> };
    const limiter = (ref.__arthaPinLimiter ??= new PinLimiter());
    const now = Date.now();
    if (!pinConfigured()) return { ok: false, error: "ARTHA_SETTINGS_PIN is not set on the server, so changes are disabled." };
    if (limiter.blocked(now)) return { ok: false, error: "Too many wrong PINs. Try again in a few minutes." };
    if (!pinMatches(data.pin)) {
      limiter.fail(now);
      return { ok: false, error: "Wrong PIN." };
    }
    if (!["NIFTY", ...stockList()].includes(data.symbol)) return { ok: false, error: `${data.symbol} is not traded by this desk.` };
    if (data.lots > maxLots()) return { ok: false, error: `Lots above ARTHA_MAX_LOTS (${maxLots()}).` };
    const { saveSetting } = await import("./desk-settings.server");
    await saveSetting(data.symbol, data.live, data.lots);
    console.log(`[settings] ${data.symbol} real orders ${data.live ? "ON" : "OFF"}, lots ${data.lots}`);
    return { ok: true };
  });
