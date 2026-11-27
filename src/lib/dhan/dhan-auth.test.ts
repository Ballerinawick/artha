import assert from "node:assert/strict";
import test from "node:test";
import { mintAccessToken, totpCode, totpDelay, type DhanEnv } from "./dhan-auth.server.ts";

function tokenWithExpiry(expiresAt: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000) })).toString("base64url");
  return `header.${payload}.signature`;
}

test("shares one generated token across concurrent and later callers", async () => {
  const env: DhanEnv = {
    clientId: "100000001",
    apiKey: "test-api-key",
    apiSecret: "test-api-secret",
    pin: "1234",
    totpSecret: "JBSWY3DPEHPK3PXP",
  };
  const token = tokenWithExpiry(Date.now() + 60 * 60 * 1000);
  const originalFetch = globalThis.fetch;
  let requests = 0;
  let requested = "";
  globalThis.fetch = async (input) => {
    requests += 1;
    requested = String(input);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Response(JSON.stringify({ accessToken: token }), { status: 200 });
  };

  try {
    const [first, second] = await Promise.all([mintAccessToken(env), mintAccessToken(env)]);
    const later = await mintAccessToken(env);

    assert.equal(first, token);
    assert.equal(second, token);
    assert.equal(later, token);
    assert.equal(requests, 1);
    assert.match(requested, /[?&]totp=\d{6}(?:&|$)/);
    assert.doesNotMatch(requested, /app_secret|apiKey/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("TOTP matches the RFC 6238 SHA-1 vectors (6 digits, 30 s step)", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // "12345678901234567890"
  assert.equal(totpCode(secret, 59_000), "287082");
  assert.equal(totpCode(secret, 1_111_111_109_000), "081804");
  assert.equal(totpCode(secret, 1_234_567_890_000), "005924");
  assert.equal(totpCode(secret, 2_000_000_000_000), "279037");
  assert.equal(totpCode(secret.toLowerCase() + "====", 59_000), "287082");
});

test("a TOTP code is never reused and never sent in the last 3 s of its window", () => {
  const start = 1_800_000_000_000 - (1_800_000_000_000 % 30_000); // a window boundary
  assert.equal(totpDelay(start + 5_000, 0), 0);
  assert.equal(totpDelay(start + 28_000, 0), 3_000); // 2 s left: wait into the next window
  const step = Math.floor((start + 5_000) / 30_000);
  assert.equal(totpDelay(start + 5_000, step), 26_000); // same code already used: next window
  assert.equal(totpDelay(start + 31_000, step), 0);
});
