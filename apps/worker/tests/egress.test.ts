import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEFAULT_EGRESS_POLICY,
  hostAllowed,
  parseEgressPolicy,
} from "../../../packages/domain/src/egress.ts";
import { createBrowserManager } from "../src/browser.ts";
import { startEgressProxy } from "../src/proxy.ts";

test("hostAllowed: exact and wildcard suffix, default mode allows all", () => {
  const policy = parseEgressPolicy({
    mode: "allowlist_only",
    allowlist: ["example.com", "*.cdn.net"],
  });
  assert.equal(hostAllowed(policy, "example.com"), true);
  assert.equal(hostAllowed(policy, "EXAMPLE.com"), true);
  assert.equal(hostAllowed(policy, "assets.cdn.net"), true);
  assert.equal(hostAllowed(policy, "cdn.net"), true);
  assert.equal(hostAllowed(policy, "notexample.com"), false);
  assert.equal(hostAllowed(policy, "evil.example.com.evil.io"), false);
  // default mode = worker blocklist only
  assert.equal(hostAllowed(DEFAULT_EGRESS_POLICY, "anything.dev"), true);
});

test("proxy: allowlisted host forwarded, non-listed host 403, blocklist still wins", async () => {
  const policy = parseEgressPolicy({
    mode: "allowlist_only",
    allowlist: ["example.com", "private.example.com"],
  });
  const requests: string[] = [];
  // A real upstream the fake sender forwards allowlisted traffic to (same
  // pattern as tests/fixtures.ts).
  const upstream = createServer((_req, response) => {
    response.writeHead(200);
    response.end("ok");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  assert(address && typeof address !== "string");
  const proxy = await startEgressProxy(
    (options, onResponse) => {
      requests.push(`${options.hostname}:${options.port}`);
      return request({ ...options, hostname: "127.0.0.1", port: address.port }, onResponse);
    },
    () => policy,
  );
  const via = (target: string) =>
    new Promise<number>((resolve, reject) => {
      const proxyAddress = new URL(proxy.url);
      const outgoing = request(
        { hostname: proxyAddress.hostname, port: proxyAddress.port, path: target },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    });
  try {
    assert.equal(await via("http://example.com/some/path"), 200);
    // The proxy forwards to the validated IP on port 80 (hostname resolved upstream).
    assert.equal(requests.length, 1);
    assert.ok(requests[0].endsWith(":80"));
    assert.equal(await via("http://notlisted.dev/x"), 403);
    // Non-80/443 ports are refused by the blocklist gate even when allowlisted.
    assert.equal(await via("http://private.example.com:8080/"), 403);
  } finally {
    await proxy.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("manager: a malformed policy fails session creation before any launch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "worker-egress-"));
  try {
    const manager = await createBrowserManager({ dataDir: directory });
    await assert.rejects(
      manager.create("018c2b41-8f2e-7b9a-a1b2-c3d4e5f60711", "http://example.com/", {
        mode: "allowlist_only",
        allowlist: ["bad entry:443"],
      }),
      /Use hostnames/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
