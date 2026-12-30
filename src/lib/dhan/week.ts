import { istClock, istDateKey } from "../market/hours.ts";

/** The live Nifty expiry. An expired Tuesday is not used on Wednesday. A non-date list still returns a contract so the page can open. */
export function pickExpiry(list: string[], today = istDateKey()): string | null {
  const raw = list.map((item) => item.trim()).filter(Boolean);
  if (!raw.length) return null;
  const iso = raw.map((item) => item.slice(0, 10)).filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item));
  if (!iso.length) return raw[0]!.slice(0, 10);
  return iso.filter((item) => item >= today).sort()[0] ?? null;
}

/** A dated contract from before today cannot be traded. An empty or non-date label is left alone. */
export function contractIsLive(expiry: string, today = istDateKey()): boolean {
  const day = expiry.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return true;
  return day >= today;
}

/** Wednesday is day 1 of the Nifty week. Tuesday is expiry. A holiday does not move Tuesday. */
export function niftyWeekday(date = new Date()): string {
  const day = istClock(date).weekday;
  if (day === 3) return "Wednesday · day 1";
  if (day === 4) return "Thursday · day 2";
  if (day === 5) return "Friday · day 3";
  if (day === 1) return "Monday · day 4";
  if (day === 2) return "Tuesday · expiry";
  return "Weekend · closed";
}

const DEFAULT_HOLIDAYS = new Set(["2026-12-25"]);

/** Trading days (Mon–Fri, excluding NSE holidays) covering the whole current NIFTY expiry week plus the prior
 *  expiry week when today is early in a new week (e.g. Wed day 1), newest first. */
export function expiryWeekDays(today = istDateKey(), holidays: ReadonlySet<string> = DEFAULT_HOLIDAYS, count = 7): string[] {
  const out: string[] = [];
  const [y, m, d] = today.split("-").map(Number);
  if (!y || !m || !d) return [today];
  let cur = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 21 && out.length < count; i++) {
    const dt = new Date(cur);
    const wd = dt.getUTCDay();
    const iso = dt.toISOString().slice(0, 10);
    if (wd >= 1 && wd <= 5 && !holidays.has(iso)) out.push(iso);
    cur -= 86_400_000;
  }
  return out;
}
