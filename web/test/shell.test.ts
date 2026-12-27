import {readFileSync} from "node:fs";
import {describe, it, expect} from "vitest";
import {lights} from "../src/lib/lights";
import {SECTIONS, GROUPS} from "../src/workspace/sections";

const states = (h: Parameters<typeof lights>[0]) => Object.fromEntries(Object.entries(lights(h)).map(([k, v]) => [k, v.state]));
const css = readFileSync(new URL("../src/tokens.css", import.meta.url), "utf8");

describe("status lights", () => {
  it("a demo server: ready, but the memory store, and the ephemeral key are degraded, and a drift alert is red", () => {
    const h = {ready: true, drift: "alert", durable: false, store: {kind: "memory", reachable: null}, signing: {key_id: "k", ephemeral: true}};
    expect(states(h)).toEqual({ready: "ok", store: "warn", signing: "warn", drift: "bad"});
    expect(states({...h, drift: "warn"}).drift).toBe("warn");
    expect(lights(h).store.text).toBe("store: memory, not durable");
  });
  it("a healthy bank server", () => {
    expect(states({ready: true, drift: "ok", durable: true, store: {kind: "redis", reachable: true}, signing: {key_id: "k", ephemeral: false}})).toEqual({ready: "ok", store: "ok", signing: "ok", drift: "ok"});
  });
  it("unavailable and not configured are different states", () => {
    expect(states({ready: false, drift: "unavailable", store: {kind: "redis", reachable: false}})).toEqual({ready: "bad", store: "bad", signing: "off", drift: "bad"});
    expect(states({})).toEqual({ready: "bad", store: "off", signing: "off", drift: "off"});
  });
});

describe("design tokens", () => {
  const lum = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  it("control borders reach 3:1 on the surface in both themes", () => {
    const [light, dark] = [...css.matchAll(/--line-control:(#\w{6})/g)].map((m) => m[1]);
    expect(ratio(light, "#ffffff")).toBeGreaterThanOrEqual(3);
    expect(ratio(dark, /--surface:(#\w{6})/.exec(css)![1])).toBeGreaterThanOrEqual(3);
  });
});

it("every section is in one nav group, in the order of the groups", () => {
  expect(SECTIONS).toHaveLength(11);
  expect(SECTIONS.map((s) => GROUPS.indexOf(s.group))).toEqual([0, 0, 1, 1, 1, 1, 1, 1, 2, 3, 3]);
});
