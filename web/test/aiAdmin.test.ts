import {describe, it, expect, beforeEach} from "vitest";
import {calls, reply, reset} from "./setup";
import {setKey} from "../src/lib/api";
import {chainOf, configBody, getConfig, putConfig, saveError} from "../src/lib/aiAdmin";

beforeEach(reset);

describe("AI route editor", () => {
  it("turns text into chains and sends only profiles that have one", () => {
    expect(chainOf(" a:x , b:y,, ")).toEqual(["a:x", "b:y"]);
    expect(configBody(3, {reasoning: "a:x, b:y", fast: " ", verify: "c:z"})).toEqual({revision: 3, routes: {reasoning: ["a:x", "b:y"], verify: ["c:z"]}});
  });
  it("PUT carries the revision and a fresh nonce", async () => {
    setKey("sup");
    reply(200, {revision: 4, routes: {}, store: "memory", persisted: false, note: "n"});
    await putConfig(3, {fast: "a:x"});
    expect(calls[0][0]).toBe("/api/v2/ai/config");
    expect(calls[0][1]).toMatchObject({method: "PUT", body: JSON.stringify({revision: 3, routes: {fast: ["a:x"]}})});
    expect(calls[0][1].headers["X-Nonce"]).toBeTruthy();
  });
  it("explains the 409 revision conflict and the demo 403", async () => {
    reply(409, {detail: "revision 3 is not the one in force (5); read the configuration again"});
    const conflict = await putConfig(3, {fast: "a:x"}).catch((e) => saveError(e));
    expect(conflict).toMatch(/Revision conflict: revision 3 is not the one in force \(5\)/);
    reply(403, {detail: {code: "demo_route_refused", message: "x"}});
    expect(await putConfig(3, {}).catch((e) => saveError(e))).toMatch(/turned off on the public demo/);
    reply(403, {detail: "the AI configuration needs a supervisor key"});
    expect(await getConfig().catch((e) => saveError(e))).toMatch(/supervisor key/);
  });
});
