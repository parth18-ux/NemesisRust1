import {describe, it, expect, beforeEach} from "vitest";
import {reply, reset, calls} from "./setup";
import {session, loadSession} from "../src/lib/session";
import {setKey} from "../src/lib/api";

beforeEach(reset);

describe("session", () => {
  it("is a demo when the server lists demo analysts; no key, so no whoami", async () => {
    reply(200, {ready: true});
    reply(200, [{key: "x", analyst: "a1", role: "analyst"}]);
    const s = await loadSession();
    expect([s.isDemo, s.health, s.whoami]).toEqual([true, {ready: true}, null]);
    expect(calls.map(([u]) => u)).toEqual(["/api/health", "/api/v2/demo/analysts"]);
    expect(session.get()).toEqual(s);
  });
  it("is not a demo when the list is empty, and asks whoami with a key", async () => {
    setKey("key-0123456789abcdef");
    reply(200, {ready: false}); reply(200, []); reply(200, {analyst: "a1", role: "supervisor"});
    const s = await loadSession();
    expect([s.isDemo, s.whoami]).toEqual([false, {analyst: "a1", role: "supervisor"}]);
  });
  it("records why health failed, and a failed list is not a demo", async () => {
    reply(503, {detail: "starting"}); reply(500, {detail: "x"});
    const s = await loadSession();
    expect([s.health, s.isDemo]).toEqual([null, false]);
    expect(s.healthError).toMatch(/503/);
  });
});
