// Cytoscape.js (MIT) is the vendored file the server serves at /assets/vendor/, loaded at run time the way the old module imported
// it (a runtime URL, not bundled), so no npm graph library is added. Styles are set through its JS API only.
import {flow} from "./network";

type Cy = any;
const VENDOR = "/assets/vendor/cytoscape.esm.min.js";
let lib: Promise<(o: any) => Cy> | null = null;

export function loadCytoscape(): Promise<(o: any) => Cy> {
  // Cytoscape appends a <style> element unless one with this id exists; APP_CSP blocks inline styles, so app.css carries the
  // rule (.__________cytoscape_container) and this marker stops the injection.
  if (!document.getElementById("__________cytoscape_stylesheet")) {
    const m = document.createElement("meta");
    m.id = "__________cytoscape_stylesheet";
    document.head.append(m);
  }
  return (lib ??= import(/* @vite-ignore */ VENDOR).then((m) => m.default).catch((e) => { lib = null; throw e; }));
}

/** Places the accounts so that the money runs one way (lib/network.ts `flow`) and shows them all. `keep` leaves accounts already drawn where they are. Returns
 * true when it was drawn top to bottom, for a narrow box. */
export function arrange(cy: Cy, seed: string | undefined, {move = false, keep}: {move?: boolean; keep?: Map<string, {x: number; y: number}>} = {}) {
  const pays = cy.edges(".pay").map((e: any) => ({from: e.source().id(), to: e.target().id()}));
  const down = cy.width() < 600, at = flow(cy.nodes(".account").map((n: any) => n.id()), pays, seed, down);
  // a bank sits under the accounts it holds
  cy.nodes(".bank").forEach((b: any) => { const held = b.neighborhood(".account").map((n: any) => at.get(n.id())).filter(Boolean); if (held.length) at.set(b.id(), {x: held.reduce((s: number, p: any) => s + p.x, 0) / held.length + 30, y: Math.max(...held.map((p: any) => p.y)) + 80}); });
  for (const [id, p] of keep ?? []) if (at.has(id)) at.set(id, p);
  const calm = matchMedia("(prefers-reduced-motion:reduce)").matches;
  cy.nodes().layout({name: "preset", positions: (n: any) => at.get(n.id()) ?? {x: 0, y: 0}, fit: true, padding: down ? 24 : 48, animate: move && !calm, animationDuration: 260}).run();
  if (!move || calm) { if (cy.zoom() > 1.4) { cy.zoom(1.4); cy.center(); } }
  return down;
}

/** The graph's style, from the theme tokens (re-read when the theme changes). */
export function cyStyle(): any[] {
  const cs = getComputedStyle(document.documentElement), v = (n: string) => cs.getPropertyValue(n).trim();
  const c = {ink: v("--ink"), ink3: v("--ink-3"), surface: v("--surface"), rule: v("--rule"), accent: v("--accent"), soft: v("--accent-soft"),
    mute: v("--mute-soft"), focus: v("--focus"), mono: v("--mono"), allow: v("--ok"), verify: v("--info"), hold: v("--warn"), block: v("--bad")};
  const label = {"text-background-color": c.surface, "text-background-opacity": 0.85, "text-background-padding": 1};
  return [
    {selector: "node", style: {label: "data(label)", "font-family": c.mono, "font-size": 10, color: c.ink, "text-valign": "bottom", "text-margin-y": 4,
      "text-wrap": "wrap", ...label, "min-zoomed-font-size": 7}},
    {selector: "node.account", style: {width: 22, height: 22, "background-color": c.soft, "border-width": 1.5, "border-color": c.accent}},
    {selector: "node.seed", style: {width: 44, height: 44, "background-color": c.accent, "border-width": 6, "border-style": "double", "border-color": c.surface, "underlay-color": c.accent, "underlay-opacity": 0.18, "underlay-padding": 8, "underlay-shape": "ellipse", "font-size": 12, "font-weight": 600}},
    {selector: "node.flagged", style: {"border-color": c.hold, "border-width": 2.5}},
    {selector: "node.indicator", style: {"underlay-color": c.block, "underlay-opacity": 0.28, "underlay-padding": 7, "underlay-shape": "ellipse", "border-color": c.block, "border-width": 3}},
    {selector: "node.bank", style: {shape: "round-rectangle", width: 30, height: 18, "background-color": c.mute, "border-width": 1, "border-color": c.ink3, color: c.ink3}},
    {selector: "edge", style: {width: 1.5, "curve-style": "bezier", "control-point-step-size": 16, "target-arrow-shape": "triangle", "arrow-scale": 0.9,
      "line-color": c.ink3, "target-arrow-color": c.ink3, label: "data(label)", "font-family": c.mono, "font-size": 9.5, color: c.ink, "text-wrap": "wrap", ...label, "min-zoomed-font-size": 7}},
    ...["allow", "verify", "hold", "block"].map((b) => ({selector: `edge.b-${b}`, style: {"line-color": (c as any)[b], "target-arrow-color": (c as any)[b]}})),
    {selector: "edge.motif", style: {width: 3}},
    {selector: "edge.held", style: {width: 1, "line-style": "dashed", "line-color": c.rule, "target-arrow-shape": "none", "curve-style": "straight", label: ""}},
    {selector: "node:selected", style: {"border-color": c.focus, "border-width": 4}},
    {selector: "edge:selected", style: {"line-color": c.focus, "target-arrow-color": c.focus, width: 4}},
  ];
}
