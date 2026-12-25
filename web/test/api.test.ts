import {describe, it, expect, beforeEach} from "vitest";
import {calls, reply, replyError, reset} from "./setup";
import {api, ApiError, onError, pages, all, review, voidReasons, publishWarning, setKey, getKey, STALE_ALERT_VERSION, DEMO_ROUTE_REFUSED, type ErrorKind} from "../src/lib/api";

beforeEach(reset);

describe("api headers", () => {
  it("sends the key from sessionStorage and no nonce on GET", async () => {
    setKey("k-123456789012345");
    reply(200, {ok: true});
    expect(await api("/health")).toEqual({ok: true});
    const [url, init] = calls[0];
    expect(url).toBe("/api/health");
    expect(init.headers["X-Analyst-Key"]).toBe("k-123456789012345");
    expect(init.headers["X-Nonce"]).toBeUndefined();
    expect(getKey()).toBe("k-123456789012345");
  });
  it("sends no key when none is chosen", async () => {
    reply(200, {});
    await api("/health");
    expect(calls[0][1].headers["X-Analyst-Key"]).toBeUndefined();
  });
  it("sends a fresh X-Nonce on every non-GET", async () => {
    reply(200, {}); reply(200, {}); reply(200, {});
    await api("/v2/x", {method: "POST", body: {a: 1}});
    await api("/v2/x", {method: "POST"});
    await api("/v2/x", {method: "DELETE"});
    const n = calls.map(([, i]) => i.headers["X-Nonce"]);
    expect(new Set(n).size).toBe(3);
    expect(n.every((x) => typeof x === "string" && x.length >= 32)).toBe(true);
    expect(calls[0][1].headers["content-type"]).toBe("application/json");
    expect(calls[0][1].body).toBe('{"a":1}');
    expect(calls[1][1].headers["content-type"]).toBeUndefined();
  });
});

describe("ApiError", () => {
  const fail = async (status: number, body: unknown) => {
    reply(status, body);
    try { await api("/v2/x", {method: "POST"}); } catch (e) { return e as ApiError; }
    throw new Error("no error");
  };
  const kinds: Record<ErrorKind, string> = {network: "N", auth: "A", demoRefused: "D", role: "R", stale: "S", conflict: "C", invalid: "I", rateLimited: "L", other: "O"};
  const handled = (e: unknown) => onError(e, Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, () => v])));

  it("401 is auth", async () => {
    const e = await fail(401, {detail: "missing or unknown X-Analyst-Key"});
    expect(e).toBeInstanceOf(ApiError);
    expect([e.status, e.kind, handled(e), e.detail]).toEqual([401, "auth", "A", "missing or unknown X-Analyst-Key"]);
  });
  it("403 is a role refusal", async () => { const e = await fail(403, {detail: "role viewer may not review"}); expect([e.kind, handled(e), e.code]).toEqual(["role", "R", null]); });
  it("403 demo_route_refused is its own kind", async () => {
    const e = await fail(403, {detail: {code: DEMO_ROUTE_REFUSED, message: "runs only in demo mode"}});
    expect([e.kind, e.code, e.detail, handled(e)]).toEqual(["demoRefused", DEMO_ROUTE_REFUSED, "runs only in demo mode", "D"]);
  });
  it("409 stale_alert_version carries the version", async () => {
    const e = await fail(409, {detail: {code: STALE_ALERT_VERSION, version: 4, message: "the alert changed"}});
    expect([e.kind, e.version, handled(e)]).toEqual(["stale", 4, "S"]);
    expect(e.explain).toContain("version 4");
  });
  it("other 409 is a conflict", async () => { expect((await fail(409, {detail: "nonce replayed"})).kind).toBe("conflict"); });
  it("422 joins validation messages", async () => {
    const e = await fail(422, {detail: [{loc: ["body", "a"], msg: "Value error, bad a"}, {loc: ["body", "b"], msg: "bad b"}]});
    expect([e.kind, e.detail, handled(e)]).toEqual(["invalid", "bad a; bad b", "I"]);
  });
  it("429 is rate limited", async () => { const e = await fail(429, {detail: "rate limit"}); expect([e.kind, handled(e)]).toEqual(["rateLimited", "L"]); });
  it("a network failure is status 0", async () => {
    replyError(new TypeError("Failed to fetch"));
    const e = await api("/health").catch((x) => x);
    expect([e.status, e.kind, e.detail, handled(e)]).toEqual([0, "network", "Failed to fetch", "N"]);
  });
  it("onError falls back to other, then rethrows", async () => {
    const e = await fail(500, {detail: "boom"});
    expect(onError(e, {other: () => "O"})).toBe("O");
    expect(() => onError(e, {auth: () => 1})).toThrow(e);
    expect(() => onError(new Error("x"), {other: () => 1})).toThrow("x");
  });
});

describe("paging", () => {
  it("follows offset for alerts and keeps each alert once", async () => {
    reply(200, {alerts: [{alert_id: "a"}, {alert_id: "b"}], next: 2});
    reply(200, {alerts: [{alert_id: "b"}, {alert_id: "c"}], next: null});
    expect((await all("/v2/alerts?limit=2")).map((a) => a.alert_id)).toEqual(["a", "b", "c"]);
    expect(calls.map(([u]) => u)).toEqual(["/api/v2/alerts?limit=2", "/api/v2/alerts?limit=2&offset=2"]);
  });
  it("follows before for audit and returns oldest first", async () => {
    reply(200, {entries: [{seq: 3}, {seq: 4}], next: 3});
    reply(200, {entries: [{seq: 1}, {seq: 2}], next: null});
    expect((await all("/v2/audit")).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(calls[1][0]).toBe("/api/v2/audit?before=3");
  });
  it("pages() yields one array per page", async () => {
    reply(200, {alerts: [{alert_id: "a"}], next: 1});
    reply(200, {alerts: [], next: null});
    const got: number[] = [];
    for await (const p of pages("/v2/alerts")) got.push(p.length);
    expect(got).toEqual([1, 0]);
  });
  it("refuses a path that is not paged", async () => {
    await expect(all("/v2/cases")).rejects.toThrow("not a paged list");
  });
});

describe("review", () => {
  it("always sends expected_version", async () => {
    reply(200, {status: "blocked"});
    await review("A 1", "block", "ring", 0);
    const [url, init] = calls[0];
    expect(url).toBe("/api/v2/alerts/A%201/review");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({action: "block", note: "ring", expected_version: 0});
    expect(init.headers["X-Nonce"]).toBeTruthy();
  });
  it("refuses to send without a version", () => {
    expect(() => review("a", "block", "", undefined as unknown as number)).toThrow(TypeError);
    expect(() => review("a", "block", "", -1)).toThrow(TypeError);
    expect(calls.length).toBe(0);
  });
});

describe("helpers", () => {
  it("voidReasons maps the hash of every voided entry to its reason", () => {
    const m = voidReasons([{hash: "a", type: "alert_action"}, {hash: "v", type: "alert_action_void", voids: ["a", "b"], reason: "stale"}]);
    expect([...m]).toEqual([["a", "stale"], ["b", "stale"]]);
  });
  it("publishWarning only for an unsaved published record", () => {
    expect(publishWarning({warning: "published_record_not_saved"})).toMatch(/Do not decide again/);
    expect(publishWarning({})).toBeNull();
    expect(publishWarning(null)).toBeNull();
  });
});
