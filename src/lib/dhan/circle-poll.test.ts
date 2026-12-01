import assert from "node:assert/strict";
import test from "node:test";
import { nextDelay, shortError, SingleFlight } from "./circle-poll.ts";

const NGINX_502 = `<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>nginx/1.24.0 (Ubuntu)</center>\r\n</body>\r\n</html>`;

test("an nginx 502 page becomes one short line, never raw HTML", () => {
  const msg = shortError(new Error(NGINX_502));
  assert.equal(msg, "Server not reachable (502), it may be restarting. Retrying…");
  assert.ok(!msg.includes("<"));
  assert.match(shortError(new Error("<html><body>oops</body></html>")), /^Couldn't refresh\. Retrying…$/);
  assert.match(shortError(new Error("Request failed with status 500")), /HTTP 500/);
  assert.match(shortError(new TypeError("Failed to fetch")), /No connection/);
  assert.equal(shortError(new Error("Bad day.")), "Couldn't refresh: Bad day.. Retrying…");
  assert.equal(shortError(undefined), "Couldn't refresh. Retrying…");
});

test("polling backs off while failing and returns to 5 s after a success", () => {
  assert.equal(nextDelay(0), 5000);
  assert.equal(nextDelay(1), 10_000);
  assert.equal(nextDelay(2), 15_000);
  assert.equal(nextDelay(50), 15_000);
});

test("a poll that arrives while one is in flight is skipped, not queued", async () => {
  const flight = new SingleFlight();
  let release: () => void = () => undefined;
  let calls = 0;
  const slow = () =>
    new Promise<number>((resolve) => {
      calls += 1;
      release = () => resolve(calls);
    });
  const first = flight.run(slow);
  assert.equal(flight.inFlight, true);
  const second = await flight.run(slow);
  assert.equal(second.ran, false);
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await first, { ran: true, value: 1 });
  assert.equal(flight.inFlight, false);
  // A failure frees the slot too.
  await assert.rejects(flight.run(() => Promise.reject(new Error("502"))));
  assert.equal(flight.inFlight, false);
});
