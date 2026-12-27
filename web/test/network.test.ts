import {describe, it, expect, beforeEach} from "vitest";
import {calls, reply, reset} from "./setup";
import {NO_FILTERS, elements, flow, flowLine, graphPath, hashOf, merge, pairLabels, pickStart, queryOf, related, relTypes, ringElements, ringNode, stats, visible, type Ring} from "../src/lib/network";

beforeEach(reset);

const acct = (bank: string, account: string, o: any = {}) => ({id: `account:${bank}:${account}`, type: "account", bank, account, depth: 0, seed: false, alerts: [], indicators: [], ...o});
const pay = (id: string, from: string, to: string, amount: number, o: any = {}) =>
  ({id, type: "payment", from: `account:${from}`, to: `account:${to}`, amount, currency: "Rupee", timestamp: "2026-01-02 10:00", band: "allow", risk: 0.1, typologies: [], evidence: {}, ...o});
// V1 -> MULE -> COLL, plus MULE -> V2 (a small refund)
const graph = (extra: any = {}) => ({
  nodes: [acct("01", "V1", {depth: 1}), acct("02", "MULE", {seed: true}), acct("03", "COLL", {depth: 1, indicators: [{kind: "ring_case", name: "R-1"}]}), acct("01", "V2", {depth: 1}),
    {id: "bank:02", type: "bank", bank: "02"}],
  edges: [pay("P1", "01:V1", "02:MULE", 900, {band: "hold", risk: 0.8, typologies: ["fan_in"]}), pay("P2", "02:MULE", "03:COLL", 800, {band: "block", risk: 0.95, typologies: ["pass_through"]}),
    pay("P3", "02:MULE", "01:V2", 5), {id: "held:account:02:MULE", type: "held_at", from: "account:02:MULE", to: "bank:02"}],
  ...extra,
});
const L = () => merge(null, graph());

describe("query and paths", () => {
  it("reads and writes the route, keeping depth within 1 to 3", () => {
    const q = queryOf(new URLSearchParams("account=A&bank=02&depth=9&from=2026-01-01 00:00"));
    expect(q).toEqual({account: "A", bank: "02", depth: 3, from: "2026-01-01 00:00", to: ""});
    expect(queryOf(new URLSearchParams("account=A&depth=0")).depth).toBe(1);
    expect(hashOf({...q, depth: 1, from: ""})).toBe("#/network?account=A&bank=02");
    expect(graphPath(q, "B", "03", 1)).toBe("/v2/graph?account=B&depth=1&bank=03&from=2026-01-01+00%3A00");
  });
});

describe("merge", () => {
  it("unions alerts and indicators of an account seen twice and keeps the nearest depth", () => {
    const a = merge(null, graph({nodes: [acct("02", "MULE", {seed: true, alerts: ["A1"], indicators: [{kind: "motif", name: "fan_in", payments: 1}]})], edges: []}));
    const b = merge(a, {nodes: [acct("02", "MULE", {depth: 1, alerts: ["A2"], indicators: [{kind: "motif", name: "fan_in", payments: 3}, {kind: "ring_case", name: "R-1"}]})], edges: [pay("P9", "02:MULE", "03:COLL", 1)]}, 2);
    const n = b.nodes.get("account:02:MULE")!;
    expect([n.alerts, n.indicators.length, n.indicators[0].payments, n.depth, n.seed]).toEqual([["A1", "A2"], 2, 3, 0, true]);
    expect(b.edges.has("P9")).toBe(true);
    expect(a.nodes.get("account:02:MULE")!.alerts).toEqual(["A1"]); // the earlier state is not changed
  });
  it("marks an expansion's own seed as a plain account, hops deeper", () => {
    const b = merge(L(), {nodes: [acct("09", "X", {seed: true}), acct("09", "Y", {depth: 1})], edges: []}, 2);
    expect([b.nodes.get("account:09:X")!.seed, b.nodes.get("account:09:X")!.depth, b.nodes.get("account:09:Y")!.depth]).toEqual([false, 2, 3]);
  });
});

describe("filters", () => {
  const ids = (f: Partial<typeof NO_FILTERS>) => visible(L(), {...NO_FILTERS, ...f}).pays.map((e) => e.id);
  it("keeps every payment with no filter", () => expect(ids({})).toEqual(["P1", "P2", "P3"]));
  it("filters by minimum amount and by minimum model risk", () => {
    expect(ids({min: 800})).toEqual(["P1", "P2"]);
    expect(ids({risk: 0.9})).toEqual(["P2"]);
  });
  it("filters by relationship type: flagged, any motif, one typology", () => {
    expect(ids({rel: "flagged"})).toEqual(["P1", "P2"]);
    expect(ids({rel: "motif"})).toEqual(["P1", "P2"]);
    expect(ids({rel: "t:fan_in"})).toEqual(["P1"]);
    expect(relTypes(L().edges.values())).toEqual(["fan_in", "pass_through"]);
  });
  it("follows money out of and into the seed", () => {
    expect(ids({dir: "out"})).toEqual(["P2", "P3"]);
    expect(ids({dir: "in"})).toEqual(["P1"]);
  });
  it("always keeps the seed account and drops accounts no payment reaches", () => {
    const v = visible(L(), {...NO_FILTERS, risk: 0.99});
    expect(v.pays).toEqual([]);
    expect(v.accts.map((n) => n.account)).toEqual(["MULE"]);
    expect(visible(L(), {...NO_FILTERS, risk: 0.9}).accts.map((n) => n.account).sort()).toEqual(["COLL", "MULE"]);
  });
});

describe("stats and related accounts", () => {
  it("totals money in and out, flagged payments and counterparties of an account", () => {
    const s = stats(L(), "account:02:MULE");
    expect([s.in.n, s.in.amt.Rupee, s.out.n, s.out.amt.Rupee, s.flagged, s.cps.size, s.first]).toEqual([1, 900, 2, 805, 2, 3, "2026-01-02 10:00"]);
  });
  it("an unscored payment is neither flagged nor an allowed band", () => {
    const l = L(), id = "account:02:MULE", e = {...[...l.edges.values()][0], band: "shadow_review", risk: null};
    const only = {...l, edges: new Map([[e.id, e]])};
    expect(stats(only, id).flagged).toBe(0);
    expect(related(only, id, [e]).map((x) => x.band)).toEqual(["shadow_review"]);
    expect(visible(only, {...NO_FILTERS, rel: "flagged"}).pays).toEqual([]);
  });
  it("lists counterparties riskiest first with the worst band, motifs and ring indicator", () => {
    const l = L(), r = related(l, "account:02:MULE", visible(l, NO_FILTERS).pays);
    expect(r.map((x) => [x.account, x.score, x.band])).toEqual([["COLL", 0.95, "block"], ["V1", 0.8, "hold"], ["V2", 0.1, "allow"]]);
    expect(r[0]).toMatchObject({relation: "paid by it 1×", amount: 800, indicator: "pass through, ring R-1"});
    expect(related(l, "account:02:MULE", [])).toEqual([]);
  });
});

describe("drawing elements", () => {
  it("labels one edge per account pair with the count and total", () => {
    const l = pairLabels([pay("A", "1:a", "1:b", 10), pay("B", "1:a", "1:b", 5), pay("C", "1:b", "1:a", 7)], (v) => String(v));
    expect([l.get("A"), l.get("B"), l.get("C")]).toEqual(["2 payments\n15", "", "7\n01-02 10:00"]);
  });
  it("builds account, bank, held-at and payment elements with their classes", () => {
    const l = L(), {els, banks} = elements(l, visible(l, NO_FILTERS), String);
    expect(banks).toBe(3);
    const cls = (id: string) => els.find((e) => e.data.id === id)?.classes;
    expect([cls("account:02:MULE"), cls("account:03:COLL"), cls("P2"), cls("held:account:02:MULE"), cls("bank:02")]).toEqual(
      ["account seed flagged", "account flagged indicator", "pay b-block motif", "held", "bank"]);
    expect(els.filter((e) => e.group === "edges").length).toBe(7);
  });
});

describe("mule rings", () => {
  const ring: Ring = {case_id: "R-1", alerts: 2, accounts: 3, total_amount: 1700, formats: ["ACH"],
    edges: [{from: "0100_V1", to: "0200_MULE", amount: 900}, {from: "0200_MULE", to: "0300_COLL", amount: 800}]};
  it("maps a ring's links onto graph ids", () => {
    expect(ringNode("0200_MULE")).toBe("account:0200:MULE");
    expect(ringNode("0200_MULE_01")).toBe("account:0200:MULE_01"); // only the first underscore separates bank from account
    const {els, accounts} = ringElements(ring, String);
    expect(accounts).toBe(3);
    expect(els.filter((e) => e.group === "edges").map((e) => [e.data.source, e.data.target, e.data.label])).toEqual([
      ["account:0100:V1", "account:0200:MULE", "900"], ["account:0200:MULE", "account:0300:COLL", "800"]]);
  });
});

describe("pickStart", () => {
  it("starts from the payee of the newest flagged payment, else of the newest payment", async () => {
    reply(200, {transactions: [{band: "allow", to_account: "A", to_bank: "1"}, {band: "hold", to_account: "B", to_bank: "2"}]});
    expect(await pickStart()).toMatchObject({account: "B", bank: "2", why: "the payee of the newest flagged payment"});
    reply(200, {transactions: [{band: "allow", to_account: "A", to_bank: "1"}]});
    expect(await pickStart()).toMatchObject({account: "A", why: "the payee of the newest payment"});
    reply(200, {transactions: []});
    expect(await pickStart()).toBeNull();
    expect(calls[0][0]).toBe("/api/v2/transactions?limit=200");
  });
});

describe("the flow of money", () => {
  it("says in one sentence what the account did, with a share only when it makes sense", () => {
    expect(flowLine(L(), "account:02:MULE")).toBe("MULE took in 900 Rupee from 1 account and sent 89% of it on to 2 accounts");
    expect(flowLine(L(), "account:03:COLL")).toBe("COLL took in 800 Rupee from 1 account and sent nothing on");
    expect(flowLine(L(), "account:01:V1")).toBe("V1 sent 900 Rupee to 1 account and took nothing in");
    const more = merge(L(), graph({edges: [pay("P8", "02:MULE", "03:COLL", 5000)]}));
    expect(flowLine(more, "account:02:MULE")).toContain("and sent 5,805 Rupee on to 2 accounts"); // more out than in: no share
  });
  it("puts payers before the account and payees after it, across or down, and never two accounts on one spot", () => {
    const payers = Array.from({length: 30}, (_, i) => "p" + i), ids = [...payers, "hub", "c", "far", "alone"];
    const links = [...payers.map((p) => ({from: p, to: "hub"})), {from: "hub", to: "c"}, {from: "c", to: "far"}, {from: "hub", to: "hub"}];
    for (const down of [false, true]) {
      const at = flow(ids, links, "hub", down), along = (i: string) => (down ? at.get(i)!.y : at.get(i)!.x);
      expect(payers.every((p) => along(p) < along("hub"))).toBe(true);
      expect(along("hub") < along("c") && along("c") < along("far")).toBe(true);
      expect(new Set([...at.values()].map((p) => `${Math.round(p.x)},${Math.round(p.y)}`)).size).toBe(ids.length);
    }
  });
});
