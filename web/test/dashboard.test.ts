// Executive dashboard (section A): the data mapping, the demo replay against a queued server, and demo controls only in demo.
import {describe, it, expect, beforeEach} from "vitest";
import {createElement as h} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {reply, reset, calls} from "./setup";
import {EMPTY_REPLAY, addBatch, afterReset, cascade, entries, lureLine, muleSummary, resetReplay, ring, seriesOf, flaggedIn, scoredIn, share, spark, stream} from "../src/lib/dashboard";
import {DashboardView, DemoControls} from "../src/workspace/Dashboard";
import {SECTIONS, sectionOf} from "../src/workspace/sections";
import {funnel} from "../src/lib/facts";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

beforeEach(reset);
const M = (value: number) => ({value, source: "s"});
const dash = {
  generated_at: "t", data: {kind: "none", demo_payments_replayed: 0, note: ""}, window: {},
  payments: {scored: M(5), seen: M(9), stored: M(3), flagged: M(2), by_band: {value: {allow: 1, hold: 2}, source: "s"}, by_decision: {value: {Approve: 1}, source: "s"}},
  alerts: {open: M(1), unassigned: M(1), total: M(2), by_priority: {value: {}, source: "s"}, by_status: {value: {}, source: "s"}},
  investigations: {total: M(1), sla_breached: M(0), by_status: {value: {closed: 1}, source: "s"}, by_priority: {value: {}, source: "s"}},
  entities: {flagged_payees: M(1), ring_cases: M(0), campaigns: M(0)}, typologies: {value: [], source: "s"}, reason_codes: {value: [], source: "s"},
  activity: {source: "s", series: [{t: "2022-09-08 16:00", total: 2, verify: 1, hold: 1}, {t: "2022-09-08 17:00", total: 4, block: 1}]},
  detection: {demo_stream_truth: null, confirmed_fraud: null, confirmed_fraud_note: "n", source: "s"}, health: {ready: true, version: "1", ruleset: "r"},
};
const err = {ok: false as const, e: "x"};
const view = (isDemo: boolean, over: any = {}) => renderToStaticMarkup(h(DashboardView, {data: {dash: {...dash, ...over}, drift: err, mc: err, alerts: err, stats: {ok: true, v: {decisions: {Approve: 3, "Hold for analyst": 1}, open_cases: 2}}, lure: {ok: true, v: {messages: 4}}}, bucket: "hour", setBucket: () => {}, isDemo, onData: () => {}}));

describe("dashboard mapping", () => {
  it("builds the cascade, sparkline and lure line from the responses", () => {
    expect(cascade({decisions: {Approve: 3, "Hold for analyst": 1}, open_cases: 2}).map((r) => r.count)).toEqual([4, 1, 0, 1, 0, 2]);
    expect(spark([1])).toBeNull();
    expect(spark([0, 5, 10])!.points.split(" ")).toHaveLength(3);
    expect(seriesOf(dash.activity.series as any, flaggedIn)).toEqual([2, 1]);
    const mixed = {t: "t", total: 5, allow: 1, hold: 1, shadow_review: 3};
    expect([flaggedIn(mixed), scoredIn(mixed)]).toEqual([1, 2]); // not scored is neither flagged nor scored
    expect(lureLine({messages: 4, suppressed_caution: 1, suppressed_daily_cap: 2})).toMatchObject({messages: 4, held: 3});
    expect(entries({a: 1, b: 3})[0].name).toBe("b");
    expect(share(5, 0)).toBe(0);
    expect(muleSummary({mule: {bank: "1", account: "M"}, collector: {bank: "2", account: "C"}, deposits_inr: [1, 2], forward_share: 0.5, note: "n"})).toMatchObject({victims: 2, total: 3, mule: "1:M"});
    expect(ring([{from: "a", to: "b"}]).lines).toHaveLength(1);
  });
  it("the reference row is read from results/full_eval_HI.json", () => {
    const f = JSON.parse(readFileSync(fileURLToPath(new URL("../../results/full_eval_HI.json", import.meta.url)), "utf8"));
    expect(funnel.l1PassRate.v).toBe(f.l1_pass_rate);
  });
  it("the dashboard is a React page", () => {
    const a = SECTIONS.find((s) => s.id === "dashboard")!;
    expect([a.page !== undefined, sectionOf("").id]).toEqual([true, "dashboard"]);
  });
});

describe("demo controls", () => {
  it("render only when the session is a demo", () => {
    expect(view(true)).toContain("data-demo-controls");
    expect(view(true)).toContain("Load account history");
    expect(view(false)).not.toContain("data-demo-controls");
    expect(view(false)).not.toContain("demo/reset");
    expect(view(false)).toContain('data-kpi="scam"');
  });
  it("also draw the KPI sparklines and the cascade as SVG with a text alternative and no style attribute", () => {
    const html = view(false);
    expect(html).toContain('class="spark"');
    expect(html).toMatch(/aria-label="Scoring cascade: Scored 4/);
    expect(html).not.toContain("style=");
  });
});

describe("figures and notices", () => {
  const kpi = (html: string, id: string) => new RegExp(`data-kpi="${id}".*?</article>`).exec(html)![0];
  it("shows live events and replayed payments apart, and a figure the server left out as not available", () => {
    const html = view(false, {payments: {...dash.payments, live_events: M(7), demo_replayed: M(0), by_band: {source: "s"}}, investigations: {...dash.investigations, by_status: {source: "s"}}});
    expect(kpi(html, "live")).toContain('<p class="v">7</p>');
    expect(kpi(html, "replayed")).toContain('<p class="v">0</p>');
    for (const id of ["high", "inv-open", "inv-closed"]) expect(kpi(html, id)).toContain("not available");
    for (const id of ["live", "replayed"]) expect(kpi(view(false), id)).toContain("not available");
  });
  it("a demo server always shows the demonstration notice, also when the stored data reads as live", () => {
    const live = {data: {kind: "live", note: ""}};
    expect(view(true, live)).toContain("This is a demonstration server");
    expect(view(false, live)).not.toContain("Demonstration data");
    expect(view(false, {data: {kind: "mixed", note: ""}})).toContain("Live events and replayed");
  });
});

describe("demo replay", () => {
  const batch = (done: boolean, position: number) => ({scored: 10, position, total: 20, done, exits: {L1: 8, L2: 2}, bands: {safe: 8, med: 1, high: 1}, truth: {tp: 1, fp: 0, fn: 1, pos: 2},
    latency_p50_ms: 0.3, open_cases: 1, sim_time: "2022/09/08 16:13", feed: [], cases: []});
  it("reset posts, then stream scores batches until done, summing the totals", async () => {
    reply(200, {history_ingested: 5, source: "x", seconds: 1, remaining: 20});
    expect(afterReset(await resetReplay())).toMatchObject({total: 20, scored: 0});
    reply(200, batch(false, 10)); reply(200, batch(true, 20));
    let t = EMPTY_REPLAY;
    const done = await stream((r) => { t = addBatch(t, r); }, () => false, 10);
    expect(done).toBe(true);
    expect(t).toMatchObject({scored: 20, l1: 16, l2: 4, med: 2, high: 2, position: 20, done: true});
    expect(calls.map(([u, i]) => `${i.method} ${u}`)).toEqual(["POST /api/v2/demo/reset", "POST /api/v2/demo/next?n=10", "POST /api/v2/demo/next?n=10"]);
  });
  it("pause stops the stream between batches", async () => {
    reply(200, batch(false, 10));
    let stop = false;
    expect(await stream(() => { stop = true; }, () => stop, 10)).toBe(false);
    expect(calls).toHaveLength(1);
  });
  it("surfaces 403 demo_route_refused as the server's refusal", async () => {
    reply(403, {detail: {code: "demo_route_refused", message: "the demo reset runs only in demo mode"}});
    await expect(resetReplay()).rejects.toMatchObject({status: 403, code: "demo_route_refused", kind: "demoRefused", explain: expect.stringMatching(/only on the public demo.*demo mode/)});
  });
  it("DemoControls is the component the gate mounts", () => { expect(typeof DemoControls).toBe("function"); });
});
