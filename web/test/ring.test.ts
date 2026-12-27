import {describe, expect, it} from "vitest";
import fixture from "../../fixtures/mule_replay.json";
import {MAX_SIDE, dotAt, fixturePays, hubOf, ringOf, totalsAt, used, type Pay} from "../src/lib/ring";

const pays = fixturePays(fixture as never);
const paid = fixture.deposits_inr.reduce((a, b) => a + b, 0);

describe("money ring", () => {
  it("finds the account the money goes through and keeps every payment", () => {
    const hub = hubOf(pays), r = ringOf(pays)!;
    expect(hub).toMatch(/MULE01/);
    expect(r.strands).toHaveLength(pays.length);
    expect(r.nodes.filter((n) => n.side === "in")).toHaveLength(fixture.deposits_inr.length);
    expect(r.nodes.filter((n) => n.side === "out")).toHaveLength(1);
  });
  it("adds up to the fixture at the end, and to nothing before the start", () => {
    const r = ringOf(pays)!, end = totalsAt(r, r.end), before = totalsAt(r, r.start - r.lead - 1);
    expect(end.paid).toBeCloseTo(paid);
    expect(end.sent).toBeCloseTo(pays.filter((p) => p.from === hubOf(pays)).reduce((a, p) => a + p.amount, 0));
    expect(end.left).toBeCloseTo(end.paid - end.sent);
    expect([before.n, before.paid, before.sent]).toEqual([0, 0, 0]);
  });
  it("moves a payment along its line and stays inside the picture, wide and narrow", () => {
    for (const narrow of [false, true]) {
      const r = ringOf(pays, {narrow})!;
      for (const n of r.nodes) { expect(n.x).toBeGreaterThanOrEqual(0); expect(n.x).toBeLessThanOrEqual(r.w); expect(n.y).toBeGreaterThanOrEqual(0); expect(n.y).toBeLessThanOrEqual(r.h); }
      expect(dotAt(r.strands[0], r.strands[0].at + 1e6, r.lead)).toBeNull();
    }
  });
  it("draws at most MAX_SIDE accounts on a side and counts the rest", () => {
    const many: Pay[] = Array.from({length: MAX_SIDE + 5}, (_, i) => ({from: "p" + i, to: "h", amount: i + 1, at: i}));
    const r = ringOf(many)!;
    expect(r.nodes.length).toBe(MAX_SIDE);
    expect(r.hidden).toBe(5);
    expect(totalsAt(r, r.end).paid).toBe(many.reduce((a, p) => a + p.amount, 0)); // the totals keep every payment
  });
  it("centres on one of the named accounts, and makes room for a long name", () => {
    const p = (from: string, to: string, at: number): Pay => ({from, to, amount: 0.1, at});
    const pays = [p("a", "shop", 0), p("b", "shop", 1), p("a", "shop", 2), p("c", "shop", 3)];
    expect(hubOf(pays)).toBe("shop");
    expect(hubOf(pays, new Set(["a", "b"]))).toBe("a");
    const r = ringOf([p("a", "b", 0)], {hub: "a"})!;
    expect(used(r, () => "0123456:0123456789")[2]).toBeGreaterThan(used(r, () => "b")[2]);
  });
  it("draws nothing without a payment", () => expect(ringOf([])).toBeNull());
});
