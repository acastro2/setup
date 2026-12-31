#!/usr/bin/env bun
/**
 * Tests for m365.ts at its two boundaries: the network and the token cache.
 *
 * Mirrors skills/project-management/m365/scripts/tests.py so stdout, stderr and exit code match unittest(verbosity=2).
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CliError,
  GRAPH,
  Graph,
  TokenCache,
  _runtime,
  _trim_event,
  _trim_message,
  access_token,
  http_json,
  main,
} from "./m365";

class AssertionError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "AssertionError";
  }
}

function assertEqual(actual: unknown, expected: unknown, msg?: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new AssertionError(msg ?? `${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
  }
}
function assertTrue(val: unknown, msg?: string): void {
  if (!val) throw new AssertionError(msg ?? `${String(val)} is not true`);
}
function assertFalse(val: unknown, msg?: string): void {
  if (val) throw new AssertionError(msg ?? `${String(val)} is not false`);
}
function assertNotIn(needle: string, haystack: string): void {
  if (haystack.includes(needle)) throw new AssertionError(`${JSON.stringify(needle)} unexpectedly found in ${JSON.stringify(haystack)}`);
}
async function assertRaisesCliError(fn: () => Promise<unknown> | unknown): Promise<CliError> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof CliError) return e;
    throw new AssertionError(`Expected CliError, got ${String(e)}`);
  }
  throw new AssertionError("CliError not raised");
}

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> | T {
  const dir = mkdtempSync(join(tmpdir(), "m365-test-"));
  const done = () => rmSync(dir, { recursive: true, force: true });
  try {
    const res = fn(dir);
    if (res instanceof Promise) return res.finally(done);
    done();
    return res;
  } catch (e) {
    done();
    throw e;
  }
}

class FakeCache {
  data: Record<string, any> | null;
  written: Record<string, any> | null = null;
  constructor(data: Record<string, any> | null) {
    this.data = data;
  }
  read() { return this.data; }
  write(tokens: Record<string, any>) { this.written = tokens; }
}

export const TESTS: [string, string, () => Promise<void> | void][] = [
  ["TestCacheFile", "test_clear_is_idempotent", () =>
    withTempDir((d) => {
      const cache = new TokenCache(join(d, "token.json"));
      cache.write({ access_token: "a", expires_in: 1 });
      assertTrue(cache.clear());
      assertFalse(cache.clear());
    })],

  ["TestCacheFile", "test_write_then_read_round_trips_and_is_owner_only", () =>
    withTempDir((d) => {
      const cache = new TokenCache(join(d, "token.json"));
      cache.write({ access_token: "a", refresh_token: "r", expires_in: 3600 });
      assertEqual(cache.read()?.refresh_token, "r");
      const mode = statSync(cache.path).mode & 0o777;
      assertEqual(mode, 0o600, `cache must be 0600, got 0o${mode.toString(8)}`);
    })],

  ["TestGraphSeam", "test_get_encodes_params_and_returns_body", async () => {
    const seen: Record<string, string> = {};
    const transport = (method: string, url: string, token: string): [number, Record<string, any>] => {
      seen.method = method; seen.url = url; seen.token = token;
      return [200, { value: [1, 2] }];
    };
    const g = new Graph(() => "tok", transport);
    const out = await g.get("/me/messages", { $top: 3, $search: '"a b"' });
    assertEqual(seen.method, "GET");
    assertEqual(seen.token, "tok");
    const params = new URL(seen.url!).searchParams;
    assertEqual(params.getAll("$top"), ["3"]);
    assertEqual(params.getAll("$search"), ['"a b"']);
    assertEqual(out.value, [1, 2]);
  }],

  ["TestGraphSeam", "test_graph_url_allowlist_denies_non_graph_and_allows_graph_nextlink", async () => {
    const badUrls = [
      "http://127.0.0.1:8080/probe",
      "http://graph.microsoft.com/v1.0/me",
      "https://evil.example/v1.0/me",
      "https://graph.microsoft.com.evil.example/v1.0/me",
      "https://graph.microsoft.com@evil.example/v1.0/me",
      "//evil.example/v1.0/me",
    ];
    const explode = (): never => { throw new AssertionError("must not call transport or token for disallowed URL"); };
    const g = new Graph(explode, explode);
    for (const bad of badUrls) {
      assertEqual((await assertRaisesCliError(() => g.get(bad))).code, "invalid_url");
      assertEqual((await assertRaisesCliError(() => g.post(bad, {}))).code, "invalid_url");
      assertEqual((await assertRaisesCliError(() => http_json("GET", bad, "tok"))).code, "invalid_url");
    }
    const seen: string[] = [];
    const gOk = new Graph(() => "tok", (_m, url) => { seen.push(url); return [200, { value: [] }]; });
    const nextLink = "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc";
    await gOk.get("/me/messages");
    await gOk.get(nextLink);
    assertEqual(seen, [`${GRAPH}/me/messages`, nextLink]);
  }],

  ["TestGraphSeam", "test_http_error_becomes_clierror_with_the_graph_code", async () => {
    const transport = (): [number, Record<string, any>] => [
      403, { error: { code: "ErrorAccessDenied", message: "Access is denied." } },
    ];
    const err = await assertRaisesCliError(() => new Graph(() => "tok", transport).get("/me/messages"));
    assertEqual(err.code, "ErrorAccessDenied");
  }],

  ["TestGraphSeam", "test_search_parses_the_nested_hits_envelope", async () => {
    const transport = (method: string): [number, Record<string, any>] => {
      assertEqual(method, "POST");
      return [200, { value: [{ hitsContainers: [{ hits: [{ hitId: "h1" }] }] }] }];
    };
    const hits = await new Graph(() => "tok", transport).search("chatMessage", "SOW", 5);
    assertEqual(hits, [{ hitId: "h1" }]);
  }],

  ["TestGraphSeam", "test_search_returns_empty_when_the_envelope_is_missing", async () => {
    const g = new Graph(() => "tok", () => [200, { value: [] }]);
    assertEqual(await g.search("chatMessage", "x", 5), []);
  }],

  ["TestOutputContract", "test_error_envelope_is_machine_readable_and_carries_no_token", async () => {
    const transport = (): [number, Record<string, any>] => [
      403, { error: { code: "ErrorAccessDenied", message: "Access is denied." } },
    ];
    const real = _runtime.Graph;
    const realWrite = process.stdout.write.bind(process.stdout);
    let captured = "";
    _runtime.Graph = class extends real {
      constructor() { super(() => "SECRET-TOKEN", transport); }
    };
    process.stdout.write = ((chunk: string | Uint8Array) => { captured += String(chunk); return true; }) as typeof process.stdout.write;
    let code = 0;
    try {
      code = await main(["--json", "mail", "search", "x"]);
    } finally {
      process.stdout.write = realWrite;
      _runtime.Graph = real;
    }
    const payload = JSON.parse(captured);
    assertEqual(code, 1);
    assertFalse(payload.ok);
    assertEqual(payload.error.code, "ErrorAccessDenied");
    assertNotIn("SECRET-TOKEN", captured);
  }],

  ["TestTokenSeam", "test_expired_token_refreshes_and_persists", async () => {
    const calls: Record<string, string>[] = [];
    const post = (_url: string, form: Record<string, string>) => {
      calls.push(form);
      return { access_token: "fresh", refresh_token: "r2", expires_in: 3600 };
    };
    const cache = new FakeCache({ access_token: "stale", refresh_token: "r1", expires_at: 500 });
    assertEqual(await access_token(cache, () => 9_999, post), "fresh");
    assertEqual(calls[0]!.grant_type, "refresh_token");
    assertEqual(cache.written?.refresh_token, "r2");
  }],

  ["TestTokenSeam", "test_failed_refresh_raises_rather_than_returning_empty", async () => {
    const cache = new FakeCache({ access_token: "stale", refresh_token: "r", expires_at: 0 });
    const err = await assertRaisesCliError(() => access_token(cache, () => 1, () => ({ error: "invalid_grant" })));
    assertEqual(err.code, "refresh_failed");
  }],

  ["TestTokenSeam", "test_missing_cache_raises_no_token", async () => {
    const err = await assertRaisesCliError(() => access_token(new FakeCache(null), () => 0, () => ({})));
    assertEqual(err.code, "no_token");
  }],

  ["TestTokenSeam", "test_valid_token_is_returned_without_any_network_call", async () => {
    const explode = (): never => { throw new AssertionError("must not call the token endpoint when the cache is valid"); };
    const cache = new FakeCache({ access_token: "cached", expires_at: 10_000 });
    assertEqual(await access_token(cache, () => 1_000, explode), "cached");
  }],

  ["TestTrimmers", "test_event_trim_flags_online_meetings", () => {
    const out = _trim_event({
      id: "1", subject: "S", start: { dateTime: "t" }, end: { dateTime: "u" }, onlineMeeting: { joinUrl: "x" },
    });
    assertTrue(out.online);
  }],

  ["TestTrimmers", "test_message_trim_keeps_only_the_fields_an_agent_needs", () => {
    const out = _trim_message({
      id: "1", subject: "S", from: { emailAddress: { address: "a@b.c" } },
      receivedDateTime: "2026-01-01T00:00:00Z", bodyPreview: "p".repeat(500), isRead: false,
      webLink: "u", body: { content: "should not appear" },
    });
    assertEqual(out.from, "a@b.c");
    assertEqual((out.preview as string).length, 300);
    assertTrue(out.unread);
    assertFalse("body" in out);
  }],
];

const isFail = (e: unknown): boolean => e instanceof Error && (e instanceof AssertionError || e.name === "AssertionError");

export async function runTests(tests = TESTS): Promise<number> {
  const start = performance.now();
  const failures: [string, string, unknown][] = [];
  for (const [cls, name, fn] of tests) {
    process.stderr.write(`${name} (__main__.${cls}.${name}) ... `);
    try {
      await fn();
      process.stderr.write("ok\n");
    } catch (e) {
      failures.push([cls, name, e]);
      process.stderr.write(isFail(e) ? "FAIL\n" : "ERROR\n");
    }
  }
  const elapsed = ((performance.now() - start) / 1000).toFixed(3);
  const failCount = failures.filter(([, , e]) => isFail(e)).length;
  const errCount = failures.length - failCount;
  if (failures.length > 0) {
    for (const [cls, name, e] of failures) {
      const kind = isFail(e) ? "FAIL" : "ERROR";
      process.stderr.write(`\n${"=".repeat(70)}\n${kind}: ${name} (__main__.${cls}.${name})\n${"-".repeat(70)}\n${String(e)}\n`);
    }
  }
  process.stderr.write(`\n${"-".repeat(70)}\nRan ${tests.length} test${tests.length === 1 ? "" : "s"} in ${elapsed}s\n\n`);
  if (failures.length === 0) {
    process.stderr.write("OK\n");
    return 0;
  }
  const parts: string[] = [];
  if (failCount) parts.push(`failures=${failCount}`);
  if (errCount) parts.push(`errors=${errCount}`);
  process.stderr.write(`FAILED (${parts.join(", ")})\n`);
  return 1;
}

if (import.meta.main) {
  process.exit(await runTests());
}
