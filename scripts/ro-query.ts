// READ-ONLY ad-hoc SELECT through Neon's HTTPS endpoint (Neon-Batch-Read-Only). Never prints the URL.
import { readFileSync } from "node:fs";
const text = readFileSync(process.env.ARTHA_ENV_FILE ?? "/workspace/artha-env/artha.env", "utf8");
const dbUrl = text.split("\n").find((l) => l.startsWith("DATABASE_URL="))!.slice(13).trim().replace(/^['"]|['"]$/g, "");
export async function ro(query: string, params: unknown[] = []): Promise<string[][]> {
  if (!/^\s*(select|with)\b/i.test(query)) throw new Error("read-only");
  const host = new URL(dbUrl).hostname;
  for (let tries = 0; ; tries++) {
    try {
      const res = await fetch("https://" + host + "/sql", { method: "POST", headers: { "Neon-Connection-String": dbUrl, "Neon-Raw-Text-Output": "true", "Neon-Array-Mode": "true", "Neon-Batch-Read-Only": "true", "Content-Type": "application/json" }, body: JSON.stringify({ queries: [{ query, params }] }) });
      const t = await res.text();
      if (!res.ok) throw new Error("neon " + res.status + ": " + t.replaceAll(dbUrl, "<url>").slice(0, 300));
      return JSON.parse(t).results[0].rows;
    } catch (e) { if (tries >= 3) throw e; await new Promise((r) => setTimeout(r, 2000)); }
  }
}
if (process.argv[1]?.endsWith("ro-query.ts")) { const rows = await ro(process.argv[2]!); for (const r of rows) console.log(r.join(" | ")); }
