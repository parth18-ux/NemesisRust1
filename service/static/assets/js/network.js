// Network excerpt for the case workspace and report (investigations.js, reports.js): the accounts one payment away from each seed
// account, one aggregated edge per account pair. The Network intelligence section itself is React (web/src/workspace/Network.tsx).
// Drawn with Cytoscape.js (MIT), vendored under /assets/vendor/.
import cytoscape from "../vendor/cytoscape.esm.min.js";
import {api} from "./api.js";
import {money} from "./util.js";

const isPay = (e) => e.type === "payment";

function colours() {
  const cs = getComputedStyle(document.documentElement), v = (n) => cs.getPropertyValue(n).trim();
  return {ink: v("--ink"), ink3: v("--ink-3"), surface: v("--surface"), rule: v("--rule"), accent: v("--accent"), soft: v("--accent-soft"),
    mute: v("--mute-soft"), focus: v("--focus"), allow: v("--ok"), verify: v("--info"), hold: v("--warn"), block: v("--bad"), mono: v("--mono")};
}

function style() {
  const c = colours();
  return [
    {selector: "node", style: {label: "data(label)", "font-family": c.mono, "font-size": 10, color: c.ink, "text-valign": "bottom", "text-margin-y": 4,
      "text-wrap": "wrap", "text-background-color": c.surface, "text-background-opacity": 0.8, "text-background-padding": 1, "min-zoomed-font-size": 6}},
    {selector: "node.account", style: {width: 22, height: 22, "background-color": c.soft, "border-width": 1.5, "border-color": c.accent}},
    {selector: "node.seed", style: {width: 32, height: 32, "background-color": c.accent}},
    {selector: "node.flagged", style: {"border-color": c.hold, "border-width": 2.5}},
    {selector: "node.indicator", style: {"underlay-color": c.block, "underlay-opacity": 0.28, "underlay-padding": 7, "underlay-shape": "ellipse", "border-color": c.block, "border-width": 3}},
    {selector: "node.bank", style: {shape: "round-rectangle", width: 30, height: 18, "background-color": c.mute, "border-width": 1, "border-color": c.ink3, color: c.ink3}},
    {selector: "edge", style: {width: 1.5, "curve-style": "bezier", "control-point-step-size": 24, "target-arrow-shape": "triangle", "arrow-scale": 0.9,
      "line-color": c.ink3, "target-arrow-color": c.ink3, label: "data(label)", "font-family": c.mono, "font-size": 8, color: c.ink, "text-wrap": "wrap",
"text-background-color": c.surface, "text-background-opacity": 0.85, "text-background-padding": 1, "min-zoomed-font-size": 7}},
    ...["allow", "verify", "hold", "block"].map((b) => ({selector: `edge.b-${b}`, style: {"line-color": c[b], "target-arrow-color": c[b]}})),
    {selector: "edge.motif", style: {width: 3}},
    {selector: "edge.held", style: {width: 1, "line-style": "dashed", "line-color": c.rule, "target-arrow-shape": "none", "curve-style": "straight", label: ""}},
    {selector: "node:selected", style: {"border-color": c.focus, "border-width": 4}},
    {selector: "edge:selected", style: {"line-color": c.focus, "target-arrow-color": c.focus, width: 4}},
  ];
}

/** Cytoscape adds a <style> element unless one with this id exists; the CSP blocks inline styles, so app.css carries
 *  the rule (.__________cytoscape_container) and this marker stops the injection. */
function noInjectedStyle() {
  if (document.getElementById("__________cytoscape_stylesheet")) return;
  const m = document.createElement("meta");
  m.id = "__________cytoscape_stylesheet";
  document.head.append(m);
}


const BAND_RANK = ["allow", "verify", "hold", "block"];
export async function miniNetwork(box, seeds) {
  const nodes = new Map(), pays = new Map();
  const got = await Promise.allSettled(seeds.slice(0, 12).map((x) => api("/v2/graph?" + new URLSearchParams({account: x.account, bank: x.bank ?? "", depth: "1"}))));
  for (const r of got) {
    if (r.status !== "fulfilled") continue;
    for (const n of r.value.nodes) if (n.type === "account" && !nodes.has(n.id)) nodes.set(n.id, n);
    for (const e of r.value.edges) if (isPay(e)) pays.set(e.id, e);
  }
  const seedIds = new Set(seeds.map((x) => `account:${x.bank}:${x.account}`));
  const pairs = new Map();
  for (const e of pays.values()) {
    const k = e.from + ">" + e.to, p = pairs.get(k) || {from: e.from, to: e.to, n: 0, amt: 0, band: "allow", motif: false};
    p.n++;
    p.amt += e.amount || 0;
    if (BAND_RANK.indexOf(e.band) > BAND_RANK.indexOf(p.band)) p.band = e.band;
    p.motif ||= !!e.typologies?.length;
    pairs.set(k, p);
  }
  const els = [...nodes.values()].map((n) => ({group: "nodes", data: {id: n.id, label: n.account, account: n.account, bank: n.bank},
    classes: ["account", seedIds.has(n.id) && "seed", n.flagged_payments && "flagged", n.indicators?.length && "indicator"].filter(Boolean).join(" ")}));
  for (const [k, p] of pairs) {
    els.push({group: "edges", data: {id: "pair:" + k, source: p.from, target: p.to, label: p.n > 1 ? `${p.n}× ${money(p.amt)}` : money(p.amt)},
      classes: ["pay", `b-${p.band}`, p.motif && "motif"].filter(Boolean).join(" ")});
  }
  noInjectedStyle();
  const c = cytoscape({container: box, style: style(), elements: els, minZoom: 0.2, maxZoom: 3, boxSelectionEnabled: false});
  c.layout({name: "cose", animate: false, padding: 24, nodeRepulsion: () => 3e6}).run();
  if (c.zoom() > 1.3) { c.zoom(1.3); c.center(); }
  c.on("tap", "node", (e) => { location.hash = "#/network?" + new URLSearchParams({account: e.target.data("account"), bank: e.target.data("bank")}); });
  return {accounts: nodes.size, payments: pays.size, failed: got.filter((r) => r.status !== "fulfilled").length};
}
