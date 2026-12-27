// Operations: the mapping of live responses, and every figure from the results files equal to its value in the file it names.
import {describe, it, expect} from "vitest";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {auditState, driftRows, latencyStats, modelHashes, quantile, restoreGap, exceptionState, troubles} from "../src/lib/ops";
import * as ops from "../src/lib/opsFacts";
import type {Fact} from "../src/lib/facts";
import {SECTIONS, sectionOf} from "../src/workspace/sections";
import {searchHash} from "../src/workspace/Workspace";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {Unscored} from "../src/workspace/Operations";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (src: string) => JSON.parse(readFileSync(ROOT + src, "utf8"));
function* walk(x: unknown): Generator<Fact<unknown>> {
  if (x && typeof x === "object" && "source" in x && "key" in x && "v" in x) yield x as Fact<unknown>;
  else if (Array.isArray(x)) for (const y of x) yield* walk(y);
  else if (x && typeof x === "object") for (const y of Object.values(x)) yield* walk(y);
}

describe("what needs a look", () => {
  const good = {ready: true, durable: true, drift: "ok", store: {kind: "redis", reachable: true}, signing: {alg: "Ed25519", key_id: "k", ephemeral: false}, audit: {stored: true, unsaved: 0}};
  const none = {failed: [], unscored: 0, checks: []};
  it("is empty only when every signal is good, and puts problems before warnings", () => {
    expect(troubles({health: good, ...none})).toEqual([]);
    const t = troubles({health: {...good, durable: false, drift: "alert", audit: {stored: true, unsaved: 2}}, failed: [{what: "f", why: "w", at: "pl-volume"}], unscored: 1, checks: [{ok: true, what: "x", why: "", at: "a"}, {ok: false, what: "restore", why: "", at: "ops-restore"}]});
    expect(t.map((x) => [x.state, x.at])).toEqual([["bad", "pl-drift"], ["bad", "pl-audit"], ["bad", "ops-restore"], ["warn", "pl-latency"], ["warn", "pl-volume"], ["warn", "pl-unscored"]]);
    expect(t.find((x) => x.at === "pl-unscored")!.what).toBe("1 payment without a decision");
    expect(troubles({health: null, ...none})).toEqual([]);
    // unknown is never "all well"
    expect(troubles({health: {...good, audit: undefined, drift: undefined}, warming: true, quiet: true, ...none}).map((x) => x.at)).toEqual(["pl-drift", "pl-drift", "pl-latency", "pl-audit"]);
    expect(troubles({health: good, ...none, unscored: 200})[0].what).toBe("At least 200 payments without a decision");
  });
});

describe("operations facts", () => {
  const list = [...walk([ops.restored, ops.rolledBack, ops.rehearsal, ops.loadTest, ops.livePath, ops.exceptions])];
  it("each figure is from a listed results file and equals the value there", () => {
    expect(list.length).toBeGreaterThan(40);
    for (const f of list) {
      expect(ops.OPS_SOURCES, f.source).toContain(f.source);
      const v = f.key.split(".").reduce((o: any, k) => o[k], read(f.source));
      expect(v, `${f.source} ${f.key}`).toEqual(f.v);
    }
  });
  it("every listed file is cited by at least one figure", () => {
    for (const s of ops.OPS_SOURCES) expect(list.some((f) => f.source === s), s).toBe(true);
  });
  it("the restore file records no audit gap", () => {
    const r = ops.restored;
    expect(restoreGap({appBefore: r.appBefore.v, appAfter: r.appAfter.v, evBefore: r.evBefore.v, evAfter: r.evAfter.v, packUnchanged: r.packUnchanged.v}).preserved).toBe(true);
  });
});

describe("live mapping", () => {
  it("quantile by rank; null when empty", () => {
    expect(quantile([], 0.5)).toBeNull();
    expect([quantile([4, 1, 3, 2], 0.5), quantile([4, 1, 3, 2], 0.95)]).toEqual([3, 4]);
  });
  it("latency uses numeric latency_ms only", () => {
    expect(latencyStats([{latency_ms: 2}, {latency_ms: "x"}, {}, {latency_ms: 1}])).toEqual({n: 4, p50: 2, p95: 2});
    expect(latencyStats([{latency_ms: 2}, {latency_ms: 0.1, unscored: "rail"}])).toEqual({n: 1, p50: 2, p95: 2}); // not scored: left out
    expect(latencyStats([])).toEqual({n: 0, p50: null, p95: null});
  });
  it("drift rows: score first, then inputs worst first, a missing psi last", () => {
    const rows = driftRows({score: {psi: 0.01, n: 5, status: "ok"}, features: {a: {psi: 0.2, status: "warn"}, b: {psi: null}, c: {psi: 0.5, status: "alert"}}});
    expect(rows.map((r) => r.name)).toEqual(["score", "c", "a", "b"]);
    expect(rows[2]).toEqual({name: "a", psi: 0.2, n: null, status: "warn"});
  });
  it("model hashes are sorted by file name", () => {
    expect(modelHashes({"service/models/b.json": "2", "service/models/a.json": "1"}).map((m) => m.name)).toEqual(["a.json", "b.json"]);
    expect(modelHashes(undefined)).toEqual([]);
  });
  it("restore gap: lost entries are counted; nothing lost and an unchanged pack is preserved", () => {
    expect(restoreGap({appBefore: 93, appAfter: 0, evBefore: 3, evAfter: 0, packUnchanged: false})).toEqual({preserved: false, lost: {app: 93, evidence: 3}});
    expect(restoreGap({appBefore: 5, appAfter: 7, evBefore: 3, evAfter: 3, packUnchanged: true}).preserved).toBe(true);
    expect(restoreGap({appBefore: 5, appAfter: 5, evBefore: 3, evAfter: 3, packUnchanged: false}).preserved).toBe(false);
  });
  it("exception expiry reads the date at the start of the cell", () => {
    const today = new Date("2026-12-06T10:00:00Z");
    expect(exceptionState("2027-03-01 (proposed)", today)).toEqual({days: 85, state: "ok"});
    expect(exceptionState("2026-12-20", today).state).toBe("soon");
    expect(exceptionState("2026-12-05", today)).toEqual({days: -1, state: "expired"});
    expect(exceptionState("soon", today)).toEqual({days: null, state: "unknown"});
  });
});

describe("payments not scored", () => {
  const html = (r: any) => renderToStaticMarkup(createElement(Unscored, {r}));
  it("lists each with a clear label and the reason, and says no decision was given", () => {
    const out = html({ok: true, v: {events: [{event_id: "U1", received_at: "t", risk: null, action: "shadow_review", unscored: 'the payment model was not trained on payment_format "UPI"',
      payment: {from_bank: "1", from_account: "A", to_bank: "2", to_account: "B", amount_paid: 5, payment_currency: "Rupee"}}]}});
    for (const s of ["U1", "not scored", "payment_format &quot;UPI&quot;", "5 Rupee", "gives no decision"]) expect(out).toContain(s);
    expect(out).not.toMatch(/p-(allow|ok|hold)/);
  });
  it("shows an empty list and a refused read", () => {
    expect(html({ok: true, v: {events: []}})).toContain("No payment is waiting without a decision");
    expect(html({ok: false, e: "needs a key"})).toContain("needs a key");
  });
});

describe("workspace shell", () => {
  it("has the eleven sections in menu order, each a React page", () => {
    expect(SECTIONS.map((s) => s.id)).toEqual(["dashboard", "alerts", "transactions", "scam", "behaviour", "network", "investigations", "assistant", "reports", "pilot", "ai-settings"]);
    expect(SECTIONS.every((s) => typeof s.page === "function")).toBe(true); // no legacy module is left
    expect(SECTIONS.filter((s) => "legacy" in s).length).toBe(0);
  });
  it("routes: old aliases and unknown ids open a section as the old shell did", () => {
    expect([sectionOf("cases").id, sectionOf("scams").id, sectionOf("operations").id, sectionOf("").id, sectionOf("nope").id])
      .toEqual(["investigations", "scam", "pilot", "dashboard", "dashboard"]);
  });
  it("top-bar search goes to the payments list, with the text encoded", () => {
    expect(searchHash("  ACC 1&2 ")).toBe("#/transactions?account=ACC+1%262");
  });
});

describe("shell parity with the old pilot page", () => {
  const src = (f: string) => readFileSync(fileURLToPath(new URL("../src/workspace/" + f, import.meta.url)), "utf8");
  it("keeps the drift note, key clearing and the day-dashboard source", () => {
    expect(src("Operations.tsx")).toContain("alerts from day one");
    expect(src("Operations.tsx")).toContain("PILOT_ONBOARDING.md#9-");
    expect(src("Workspace.tsx")).toContain("input.current.value = ''");
    expect(src("../components/SourcesPanel.tsx")).toContain("/api/v2/dashboard?bucket=day");
  });
});

it("the audit log's storage state: warns on unsaved entries, and a missing field is not reported, never 0", () => {
  expect(auditState({stored: true, unsaved: 2})).toEqual({kept: "durable store", unsaved: "2 unsaved entries", warn: true});
  expect(auditState({stored: false, unsaved: 0})).toEqual({kept: "this process only", unsaved: "0 unsaved entries", warn: false});
  expect(auditState(undefined)).toEqual({kept: "not reported", unsaved: "unsaved entries not reported", warn: false});
});
