// Browser smoke test of the whole website: the app shell (W2), the dashboard and alert views (W3), the network view (W4), the
// transaction and investigation views (W5), the assistant and report views (W6), the scam and behavioural views (W7) and the W8 audit
// (review actions, server-side alert search, demo labels, every route's console, CSP, accessibility and layout), against a running
// rusetect-server in demo mode (see the Website section of README.md; `npm ci` here installs the pinned Playwright):
//   RUSETECT_DEMO=1 RUSETECT_RATE_LIMIT=100000 rusetect-server --port 8011
//   BASE=http://localhost:8011 VIEWPORT=desktop node tests/e2e/smoke.js      (VIEWPORT: desktop 1440, tablet 834, phone 390)
// (the report and screenshot steps send more than the default 240 requests per 10 s from one client, so raise the limit)
// Uses Playwright (Apache-2.0) and Chromium. SHOTS=1 also writes screenshots of every view at desktop, tablet and phone width to
// work/screenshots/ (ignored by git).
const {chromium} = require("playwright");
const path = require("path");

const BASE = process.env.BASE || "http://localhost:8011";
const SHOTS = process.env.SHOTS === "1";
const VIEWPORTS = {desktop: [1440, 900], tablet: [834, 1112], phone: [390, 844]};
const VIEWPORT = process.env.VIEWPORT || "desktop";
const SIZES = [[1440, 900, "desktop"], [834, 1112, "tablet"], [390, 844, "phone"]];
const OUT = path.join(__dirname, "..", "..", "work", "screenshots");
const results = [];

async function check(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return; // ONLY=<text>: run just the checks whose name has it
  const t0 = Date.now();
  try { await fn(); results.push(["PASS", name, `${Date.now() - t0} ms`]); } catch (e) { results.push(["FAIL", name, `${e.message.split("\n")[0]} ${where(e)}`]); }
}
// where a check stopped: the line of this file, the page's address and the last requests that got no answer
let at = () => "";
const refused = [];
const where = (e) => `[line ${/smoke\.js:(\d+)/.exec(e.stack)?.[1] ?? "?"}, ${at()}${refused.length ? `, no answer: ${refused.slice(-3).join(", ")}` : ""}]`;
function assert(c, msg) { if (!c) throw new Error(msg); }

(async () => {
  const started = Date.now();
  if (!VIEWPORTS[VIEWPORT]) throw new Error("VIEWPORT must be one of " + Object.keys(VIEWPORTS));
  const browser = await chromium.launch();
  const [vw, vh] = VIEWPORTS[VIEWPORT];
  const ctx = await browser.newContext({viewport: {width: vw, height: vh}, deviceScaleFactor: 2});
  // CSP violations are recorded in the page (the browser also logs them to the console as errors)
  await ctx.addInitScript(() => { window.__csp = []; document.addEventListener("securitypolicyviolation", (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`)); });
  const page = await ctx.newPage();
  at = () => page.url();
  const outside = new Set(); // requests to another server, /docs (Swagger UI) aside
  page.on("request", (r) => { const u = new URL(r.url()); if (/^https?:$/.test(u.protocol) && u.origin !== new URL(BASE).origin && !page.url().endsWith("/docs")) outside.add(u.origin); });
  page.on("requestfailed", (r) => refused.push(`${r.url()} ${r.failure()?.errorText}`));
  // the selects of a list are folded behind its Filters button: open it first, as a person does
  for (const act of ["selectOption", "fill"]) {
    const plain = page[act].bind(page);
    page[act] = async (sel, ...a) => {
      const id = /^#/.test(sel) && !/>>/.test(sel) && await page.evaluate((q) => document.querySelector(q)?.closest(".fbar-panel[hidden]")?.id, sel);
      if (id) await page.click(`[data-filters][aria-controls="${id}"]`);
      return plain(sel, ...a);
    };
  }
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(e.message));
  // narrow layouts hide the section menu behind the menu button
  const openMenu = async () => { if (await page.locator("#menu").isVisible()) { if ((await page.getAttribute("#menu", "aria-expanded")) !== "true") await page.click("#menu"); } };

  // UI-1: the landing page is the React app built from web/ (service/static/assets/ui), under the app CSP
  await check("landing: renders under the app CSP with health chips, the model card and no console error or violation", async () => {
    const r = await page.goto(BASE + "/");
    const csp = r.headers()["content-security-policy"] || "";
    assert(/script-src 'self';/.test(csp) && !/style-src-attr/.test(csp), "CSP: " + csp);
    await page.waitForSelector('[data-chip="ready"]', {timeout: 15000});
    for (const c of ["ready", "store", "signing", "drift", "version", "commit", "models"]) assert(await page.locator(`[data-chip="${c}"]`).count() === 1, `${c} chip`);
    assert(/ready/.test(await page.textContent('[data-chip="ready"]')), "ready chip text");
    assert(await page.locator('[data-chip="demo"]').count() === 1, "demo chip on a demo server");
    await page.waitForSelector("[data-model-card] .spec", {timeout: 15000});
    assert(await page.locator("script:not([src])").count() === 0 && await page.locator("style").count() === 0, "inline script or style");
    assert(await page.locator("[style]").count() === 0, "style attributes");
    await page.waitForTimeout(300);
    const v = await page.evaluate(() => window.__csp);
    assert(v.length === 0, "CSP violations: " + v.join(", "));
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
  });

  await check("landing: a number is shown with its source file, and the citation resolves in the sources panel", async () => {
    const big = (await page.textContent('[data-fact="cleared"] b')).trim();
    assert(/^\d+(\.\d)?%$/.test(big), `headline number ${big}`);
    const src = page.locator(".funnel-card .src a").first();
    const text = await src.textContent();
    assert(/^\[\d+\] results\/full_eval_HI\.json$/.test(text.trim()), `caption ${text}`);
    const target = (await src.getAttribute("href")).slice(1);
    assert(await page.locator(`.sources li#${target} code`).textContent() === "results/full_eval_HI.json", "sources panel entry");
    assert(await page.locator('svg.bars g').count() >= 10, "scoreboard bars");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(overflow <= 0, `page scrolls sideways by ${overflow}px`);
  });

  await check("landing: skip link is the first Tab stop and moves focus to the content", async () => {
    await page.goto(BASE + "/?kb=1");
    await page.waitForSelector('[data-chip="ready"]', {timeout: 15000});
    await page.keyboard.press("Tab");
    assert(await page.evaluate(() => document.activeElement.classList.contains("skip")), "first Tab stop is the skip link");
    assert(await page.evaluate(() => document.activeElement.getBoundingClientRect().top >= 0), "skip link visible on focus");
    await page.keyboard.press("Enter");
    assert(await page.evaluate(() => document.activeElement.id === "main"), "skip link moves focus to the content");
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
  });

  // UI-02: /report is the React app too; every figure is a build-time fact with its source file
  await check("report: renders under the app CSP with no console error, sections and tables", async () => {
    errors.length = 0;
    const r = await page.goto(BASE + "/report");
    assert(/script-src 'self';/.test(r.headers()["content-security-policy"] || ""), "app CSP");
    await page.waitForSelector("#models table tbody tr", {timeout: 15000});
    for (const id of ["models", "evaluations", "holdout", "drift", "load", "bench", "audit", "rehearsals"]) assert(await page.locator(`section#${id}`).count() === 1, `section ${id}`);
    assert(/Benchmark report/.test(await page.title()), "title " + await page.title());
    assert(await page.locator('nav a[aria-current="page"]').textContent() === "Benchmark report", "nav marks the report");
    assert(await page.locator("[style]").count() === 0 && await page.locator("script:not([src])").count() === 0, "inline style or script");
    await page.waitForTimeout(300);
    assert((await page.evaluate(() => window.__csp)).length === 0, "CSP violations");
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
  });

  await check("report: a number is shown with its source file, and the citation resolves in the sources panel", async () => {
    const cell = (await page.locator("#models tbody tr").first().locator("td.n").first().textContent()).trim();
    assert(/^0\.\d{3}$/.test(cell), `first model PR-AUC ${cell}`);
    const src = page.locator("#models .src a").first();
    assert(/^\[\d+\] results\/model_comparison_tabular\.json$/.test((await src.textContent()).trim()), "caption " + await src.textContent());
    const target = (await src.getAttribute("href")).slice(1);
    assert(await page.locator(`.sources li#${target} code`).textContent() === "results/model_comparison_tabular.json", "sources panel entry");
    assert(await page.locator("#rehearsals .card").count() === 3, "three rehearsal cards");
    const bars = await page.locator(".rep-bars g").evaluateAll((l) => l.map((g) => [g.querySelector("text").textContent, g.querySelector(".n").textContent, g.querySelector("rect").getBoundingClientRect().width]));
    const rows = await page.locator("#models tbody tr").evaluateAll((l) => l.map((x) => [x.cells[0].textContent, x.cells[1].textContent]));
    assert(bars.length === rows.length && bars.every((b, i) => b[0].replace(" *", "") === rows[i][0] && b[1] === rows[i][1] && (!i || b[2] <= bars[i - 1][2])), "the picture shows the table's figures: " + JSON.stringify(bars[0]));
    const cut = await page.locator(".rep-bars svg").evaluate((s) => [...s.querySelectorAll("text")].filter((t) => { const b = t.getBBox(), v = s.viewBox.baseVal; return b.x < 0 || b.x + b.width > v.width; }).map((t) => t.textContent));
    assert(!cut.length, "chart labels cut off: " + cut.join(", "));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(overflow <= 0, `page scrolls sideways by ${overflow}px`);
  });

  await check("dashboard renders from the API with no console error", async () => {
    await page.goto(BASE + "/app#/dashboard");
    await page.waitForSelector(".kpi", {timeout: 15000});
    const kpis = await page.locator(".kpi").count();
    assert(kpis >= 9, `${kpis} KPI cards`);
    // a sparkline needs two activity buckets, which a fresh server has not stored yet
    if (await page.locator("#row1 g.col").count() >= 2) assert(await page.locator(".kpi svg.spark").count() >= 3, "KPI sparklines");
    assert(/Scoring cascade: Scored \d/.test(await page.getAttribute("#dash-cascade svg", "aria-label")), "cascade funnel with a text alternative");
    assert(await page.locator("#dash-queue").count() === 1 && await page.locator('#main a[href="#/alerts"]').count() >= 1, "alert queue links to section F");
    assert(await page.locator("#main [style]").count() === 0, "style attributes in the dashboard");
    assert(await page.locator("#main >> text=Model and API health").count() === 1, "health card");
    assert(await page.locator("#main >> text=Detection performance").count() === 1, "detection card");
    assert(await page.locator(".kpi .v.na").count() >= 1, "confirmed fraud shown as not available");
    await page.waitForTimeout(300);
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
  });

  await check("dashboard: demo controls render only when the server is in demo mode", async () => {
    await page.goto(BASE + "/app#/dashboard");
    await page.waitForSelector("[data-demo-controls]", {timeout: 15000});
    for (const id of ["dm-reset", "dm-run", "dm-pause", "dm-mule"]) assert(await page.locator("#" + id).count() === 1, id);
    await page.route("**/api/v2/demo/analysts", (r) => r.fulfill({status: 200, contentType: "application/json", body: "[]"}));
    try {
      await page.reload();
      await page.waitForSelector(".kpi", {timeout: 15000});
      await page.waitForSelector("#who-key[type=password]");
      assert(await page.locator("[data-demo-controls]").count() === 0, "controls shown on a non-demo server");
    } finally { await page.unroute("**/api/v2/demo/analysts"); }
    await page.reload(); // back to the real demo session for the checks that follow
    await page.waitForSelector("[data-demo-controls]", {timeout: 15000});
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
  });

  await check("every section link routes; unbuilt sections say so", async () => {
    const links = await page.locator('#nav a[href^="#/"]').evaluateAll((as) => as.map((a) => [a.getAttribute("href"), a.textContent.trim()]));
    assert(links.length === 11, `${links.length} section links`);
    for (const [href] of links) {
      await openMenu();
      await page.click(`#nav a[href="${href}"]`);
      await page.waitForFunction((h) => location.hash === h && document.querySelector('#nav a[aria-current="page"]')?.getAttribute("href") === h, href);
      await page.waitForSelector("#main > *:not([role=status])", {timeout: 10000});
      const built = ["#/dashboard", "#/transactions", "#/scam", "#/behaviour", "#/network", "#/alerts", "#/investigations", "#/assistant", "#/reports", "#/pilot", "#/ai-settings"].includes(href);
      if (!built) assert(await page.locator("#main >> text=coming in a later stage").count() === 1, `${href} has no later-stage note`);
    }
    for (const href of ["/", "/console", "/investigate", "/report", "/docs"]) {
      const r = await page.request.get(BASE + href);
      assert(r.status() === 200, `${href} returned ${r.status()}`);
    }
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
  });

  await check("pilot health: drift PSI, alert volume per day and latency come from the API", async () => {
    // a demo server may have no webhook decision yet, so the latency card can show its empty state
    await page.goto(BASE + "/app#/pilot");
    await page.waitForSelector("#pl-drift, #pl-latency", {timeout: 15000});
    assert(await page.locator("#pl-drift tbody tr").count() >= 1, "PSI rows");
    assert(await page.locator("#pl-drift >> text=score").count() >= 1, "score PSI row");
    assert(await page.locator("#pl-volume").count() === 1, "volume card");
    assert(await page.locator("#pl-latency >> text=Server latency p50").count() === 1, "latency card");
    assert(await page.locator("#main >> text=not yet measured").count() === 1, "accuracy caveat");
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 0, `page scrolls sideways by ${over}px`);
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
  });

  // UI-03: the /app shell is React; the nine older sections are mounted by an adapter and keep the DOM ids they use
  await check("shell: nav sections in their groups and order, deep link, health chips, sources panel, DOM ids and no style attribute", async () => {
    await page.goto(BASE + "/app#/alerts");
    await page.waitForSelector('[data-chip="ready"]', {timeout: 15000});
    const groups = await page.$$eval("#nav [role=group]", (gs) => gs.map((g) => `${document.getElementById(g.getAttribute("aria-labelledby")).textContent}: ${[...g.querySelectorAll("a")].map((a) => a.getAttribute("href").slice(2)).join(" ")}`));
    assert(groups.join(" | ") === "Monitor: dashboard alerts | Investigate: transactions scam behaviour network investigations assistant | Report: reports | System: pilot ai-settings", "nav " + groups.join(" | "));
    assert(await page.locator('#nav a[href^="#/"]').count() === 11 && (await page.locator('#nav a[href^="#/"]').allTextContents()).every((t) => t.trim().length > 3), "eleven named sections");
    assert(await page.locator('#nav a[href="#/alerts"][aria-current="page"]').count() === 1, "deep link opens its section");
    assert((await page.textContent("#title")).includes("Alert management"), "title");
    for (const c of ["ready", "store", "version", "commit", "models"]) assert(await page.locator(`#chips [data-chip="${c}"]`).count() === 1, `${c} chip`);
    assert(/^store: \w+/.test((await page.textContent('[data-chip="store"]')).trim()), "store kind");
    assert(/^v\d/.test((await page.textContent('[data-chip="version"]')).trim()), "version");
    await page.click('[data-chip="models"] summary');
    assert(await page.locator('[data-chip="models"] li code').count() >= 1 && /^[0-9a-f]{12}$/.test(await page.textContent('[data-chip="models"] li code')), "short sha256");
    assert(await page.locator('[data-chip="models"] button.copy').count() >= 1, "copy button");
    assert(await page.locator("input[type=search][aria-label]").count() === 1, "top-bar search");
    assert(await page.locator(".sources-panel").count() === 1, "sources panel");
    for (const id of ["main", "scrim", "toast", "nav"]) assert(await page.locator("#" + id).count() === 1, `#${id}`);
    await page.fill("input[type=search]", "ACC9");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => location.hash === "#/transactions?account=ACC9");
    assert(await page.locator("[style]").count() === 0 && await page.locator("script:not([src])").count() === 0, "inline style or script");
  });

  await check("shell: the DEMO DATA pill shows on a demo server and not on any other", async () => {
    await page.goto(BASE + "/app#/dashboard");
    await page.waitForSelector('[data-chip="ready"]', {timeout: 15000});
    await page.waitForSelector('[data-pill="demo"]');
    assert(/demo data/i.test(await page.textContent('[data-pill="demo"]')), "pill text");
    await page.route("**/api/v2/demo/analysts", (r) => r.fulfill({status: 200, contentType: "application/json", body: "[]"}));
    try {
      await page.reload(); // a hash-only goto would keep the page, and its session, as they are
      await page.waitForSelector('[data-chip="ready"]', {timeout: 15000});
      await page.waitForSelector("#who-key[type=password]");
      assert(await page.locator('[data-pill="demo"]').count() === 0, "no pill when the server lists no demo analysts");
    } finally {
      await page.unroute("**/api/v2/demo/analysts");
      await page.reload(); // the page's session still says "no demo analysts": later steps need the real one
      await page.waitForSelector('[data-pill="demo"]');
    }
  });

  await check("operations: figures come from the results files, each captioned and cited in the sources panel", async () => {
    const R = (f) => require("../../results/" + f);
    const load = R("load_test.json"), restore = R("standalone_restore.json"), reh = R("pilot_rehearsal.json"), roll = R("model_rollback_rehearsal.json");
    const exc = R("audit_exceptions.json");
    await page.goto(BASE + "/app#/pilot");
    await page.waitForSelector("#ops-load");
    assert((await page.textContent("#title")).includes("Operations"), "title");
    const t = (id) => page.textContent("#" + id);
    const nf = (n) => n.toLocaleString("en-US");
    assert((await t("ops-load")).includes(`${load.latency_ms.p95.toFixed(1)}`) && (await t("ops-load")).includes(nf(load.requests)), "load test figures");
    assert((await t("ops-rehearsal")).includes(nf(reh.first_pass.sent)) && (await t("ops-rehearsal")).includes(reh.latency_ms.server_p95.toFixed(2)), "rehearsal figures");
    assert((await t("ops-rollback")).includes(roll.steps[0].cascade_config_sha256.slice(0, 12)), "rollback hash");
    assert((await t("ops-restore")).includes(nf(restore.fixture_payments)), "restore figures");
    assert((await t("ops-audit")).includes(exc.accepted[0].advisory), "audit exceptions");
    for (const id of ["ops-load", "ops-rehearsal", "ops-rollback", "ops-restore", "ops-live-path", "ops-audit"]) {
      const a = page.locator(`#${id} .src a`).first();
      assert(/^\[\d+\] results\/[\w.]+\.json$/.test((await a.textContent()).trim()), `${id} caption`);
      const target = (await a.getAttribute("href")).slice(1);
      const file = (await a.textContent()).trim().replace(/^\[\d+\] /, "");
      assert((await page.locator(`.sources-panel li#${target} code`).textContent()) === file, `${id} citation resolves`);
    }
    for (const id of ["pl-drift", "pl-latency", "pl-volume", "pl-unscored", "ops-health"]) assert(await page.locator("#" + id).count() === 1, id + " live card");
    assert(await page.locator("#ops-health tbody tr").count() >= 1, "models_sha256 rows");
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 0, `page scrolls sideways by ${over}px`);
  });

  await check("operations: one status line first, then what needs a look, each leading to its details", async () => {
    const h = await (await page.request.get(BASE + "/api/health")).json();
    await page.goto(BASE + "/app?now=1#/pilot");
    await page.waitForSelector("#ops-now .answer-v");
    const line = () => page.textContent("#ops-now .answer-v"), at = () => page.locator("[data-trouble]").evaluateAll((l) => l.map((x) => x.dataset.trouble));
    assert(h.ready && !h.durable && (await line()) === "Running, with things to check" && (await at()).includes("pl-latency"), "memory store named: " + await at());
    await page.locator('[data-trouble="ops-health"] button').click();
    assert(await page.evaluate(() => document.activeElement.id) === "ops-health", "Details moves to the part");
    const good = {...h, ready: true, durable: true, drift: "ok", store: {kind: "redis", reachable: true}, signing: {...h.signing, ephemeral: false}, audit: {stored: true, unsaved: 0}};
    let body = good;
    const mock = (rt) => (body ? rt.fulfill({json: body}) : rt.fulfill({status: 500, json: {detail: "health down"}}));
    const fed = async (rt) => { const res = await rt.fetch(), j = await res.json(); await rt.fulfill({response: res, json: rt.request().url().includes("drift") ? {...j, warming_up: false} : {...j, events: [{event_id: "e", latency_ms: 1, received_at: "2026-01-01T00:00:00Z"}]}}); };
    await page.route("**/api/health", mock);
    await page.route(/\/api\/v2\/(live|drift)$/, fed);
    try {
      const again = async (want) => { await page.click("[data-refresh] button"); await page.waitForFunction((w) => document.querySelector("#ops-now .answer-v")?.textContent === w, want); };
      await again("Running as planned");
      assert((await at()).length === 0, "nothing to check");
      await page.unroute(/\/api\/v2\/(live|drift)$/, fed);
      body = {...good, audit: {stored: true, unsaved: 2}}; await again("Running, with things to check");
      await page.locator('[data-trouble="pl-audit"] button').click();
      assert(await page.evaluate(() => document.activeElement.id) === "pl-audit", "Details moves to the audit log");
      body = {...good, ready: false}; await again("Not ready");
      body = null; await again("Status not available");
      assert((await page.textContent("#ops-now")).includes("health could not be read"), "the failure is named");
    } finally { await page.unroute("**/api/health", mock); await page.unroute(/\/api\/v2\/(live|drift)$/, fed); }
    errors.splice(0, errors.length, ...errors.filter((e) => !/status of 500/.test(e))); // the answer made to fail above
  });

  await check("operations: the restore's audit counts are shown, with an alert when entries were lost", async () => {
    const restore = require("../../results/standalone_restore.json");
    await page.goto(BASE + "/app#/pilot");
    await page.waitForSelector("#ops-restore .checks");
    const text = (await page.textContent("#ops-restore")).replace(/\s+/g, " ");
    for (const [what, k] of [["Application", "app"], ["Evidence", "evidence"]])
      assert(text.includes(`${what} audit entries, before then after${restore[k + "_audit_entries_before"]} then ${restore[k + "_audit_entries_after"]}`), what + " entries: " + text);
    const kept = restore.regenerated_pack_hash_unchanged && restore.app_audit_entries_after >= restore.app_audit_entries_before && restore.evidence_audit_entries_after >= restore.evidence_audit_entries_before;
    assert(await page.locator("#restore-gap[role=alert]").count() === (kept ? 0 : 1), "the alert shows exactly when the restore lost audit entries");
  });

  await check("operations: the audit log's storage state, a warning while entries are unsaved, and Refresh", async () => {
    const h = (await (await page.request.get(BASE + "/api/health")).json()).audit;
    await page.goto(BASE + "/app#/pilot");
    await page.waitForSelector("#pl-audit");
    const t = await page.textContent("#pl-audit");
    assert(t.includes(h.stored ? "durable store" : "this process only") && t.includes(`${h.unsaved} unsaved`), t);
    assert(await page.locator("#pl-audit-warn").count() === 0, "no warning while nothing is unsaved");
    let audit = {stored: true, unsaved: 3};
    const mock = async (route) => { const r = await route.fetch(); await route.fulfill({response: r, json: {...(await r.json()), audit}}); };
    await page.route("**/api/health", mock);
    try {
      await page.click("[data-refresh] button");
      await page.waitForSelector("#pl-audit-warn[role=alert] >> text=3 unsaved entries");
      audit = undefined;
      await page.click("[data-refresh] button");
      await page.waitForSelector("#pl-audit >> text=unsaved entries not reported");
      assert(await page.locator("#pl-audit-warn").count() === 0 && !/\d/.test(await page.textContent("#pl-audit")), "a missing field is not a 0");
    } finally { await page.unroute("**/api/health", mock); }
    assert(/Last updated \d\d:\d\d:\d\d UTC/.test(await page.textContent("[data-refresh]")), "last updated");
  });

  // ---- network intelligence (W4). The Cytoscape instance is read from its container (_cyreg) to find where an
  // edge is drawn, so the test clicks the real canvas.
  const cyEval = (fn, arg) => page.evaluate(([f, a]) => new Function("cy", "a", "return (" + f + ")(cy, a)")(document.querySelector("#nw-graph")._cyreg.cy, a), [fn.toString(), arg]);
  const counts = () => page.textContent("#nw-counts");

  await check("network: empty state is labelled and loads the demonstration network", async () => {
    await page.goto(BASE + "/app#/network");
    await page.waitForSelector("#main section.card");
    await page.waitForSelector("#nw-graph, #nw-seed, #main .empty, #nw-msg"); // the start account is picked from the API first
    assert(await page.locator("text=A connection is not evidence of wrongdoing.").count() === 1, "disclaimer caption");
    if (await page.locator("#nw-seed").count()) {
      assert(await page.locator("text=No stored payment yet").count() === 1, "empty state text");
      await page.click("#nw-seed");
    }
    await page.waitForFunction(() => document.querySelector("#nw-graph")?._cyreg?.cy?.edges(".pay").length > 0, null, {timeout: 60000});
    const [nodes, pays] = await cyEval((cy) => [cy.nodes(".account").length, cy.edges(".pay").length]);
    assert(nodes >= 2 && pays >= 9, `${nodes} accounts, ${pays} payments`);
    assert(/account=MULE01/.test(page.url()), "deep link written: " + page.url());
    const na = await page.textContent(".na");
    assert(/Not available in this data/.test(na) && /devices/.test(na) && /customers and merchants/.test(na), na);
    assert(await page.locator(".banner.demo").count() === 1, "demo banner");
  });

  await check("network: search focuses a node and opens its details", async () => {
    await page.fill("#nw-search", "COLL01");
    await page.press("#nw-search", "Enter");
    await page.waitForFunction(() => document.querySelector("#nw-panel h3")?.textContent.includes("COLL01"));
    const sel = await cyEval((cy) => cy.$("node:selected").map((n) => n.id()));
    assert(sel.length === 1 && sel[0] === "account:0300:COLL01", "selected: " + sel);
    const p = await page.textContent("#nw-panel");
    assert(/Money in/.test(p) && /MULE01/.test(p) && /pass through/.test(p), "panel: " + p.slice(0, 200));
    assert(await page.locator('#nw-panel a[href^="#/alerts/"]').count() > 0, "alert links");
  });

  await check("network: clicking an edge shows its evidence, linked to the transaction", async () => {
    await page.locator("#nw-graph").scrollIntoViewIfNeeded();
    await page.waitForTimeout(400); // let the previous test's centring animation finish
    const box = await page.locator("#nw-graph").boundingBox();
    const pt = await cyEval((cy) => { const e = cy.edges(".pay").filter((x) => x.source().id() !== x.target().id())[0]; cy.fit(e.connectedNodes(), 60); return e.renderedMidpoint(); });
    await page.mouse.click(box.x + pt.x, box.y + pt.y);
    await page.waitForSelector("#nw-ev-txn a", {timeout: 5000});
    const href = await page.getAttribute("#nw-ev-txn a", "href");
    assert(/^#\/transactions\/./.test(href), "in-app link: " + href);
    const r = await page.request.get(BASE + "/api/v2/transactions/" + href.slice(15));
    assert(r.status() === 200, `${href} returned ${r.status()}`);
  });

  await check("network: minimum amount and direction filters change the counts", async () => {
    const before = await counts();
    await page.fill("#nw-min", "15000");
    await page.dispatchEvent("#nw-min", "change");
    const after = await counts();
    assert(after !== before, `${before} -> ${after}`);
    const pays = await cyEval((cy) => cy.edges(".pay").map((e) => e.id()));
    assert(pays.length > 0 && pays.length < 9, `${pays.length} payments at 15000 or more`);
    await page.fill("#nw-min", "0");
    await page.dispatchEvent("#nw-min", "change");
    { const a = await counts(); assert(a === before, `reset: ${before} -> ${a}`); }
    await page.selectOption("#nw-dir", "out");
    assert(await counts() !== before, "direction did not change the counts");
    await page.selectOption("#nw-dir", "all");
  });

  await check("network: expand, depth and deep link", async () => {
    await page.goto(BASE + "/app#/network?account=COLL01&bank=0300");
    await page.waitForFunction(() => document.querySelector("#nw-graph")?._cyreg?.cy?.nodes(".account").length > 0);
    const n1 = await cyEval((cy) => cy.nodes(".account").length);
    await page.click('#nw-panel button[data-node="account:0200:MULE01"]');
    await page.click('#nw-panel [data-expand="account:0200:MULE01"]');
    await page.waitForFunction((n) => document.querySelector("#nw-graph")._cyreg.cy.nodes(".account").length > n, n1, {timeout: 10000});
    await page.click('[data-hops="2"]');
    await page.waitForFunction(() => /depth=2/.test(location.hash));
    assert(await page.getAttribute('[data-hops="2"]', "aria-pressed") === "true", "hops button pressed");
  });

  await check("network: risk and relationship filters, reset, and the text alternative", async () => {
    await page.goto(BASE + "/app#/network?account=COLL01&bank=0300");
    // the previous step left depth 2 on screen: wait for this route's own render (1 hop) before reading the counts
    await page.waitForSelector('[data-hops="1"][aria-pressed="true"]');
    await page.waitForFunction(() => document.querySelector("#nw-graph")?._cyreg?.cy?.edges(".pay").length > 0 && /payments/.test(document.querySelector("#nw-counts")?.textContent));
    const before = await counts();
    await page.fill("#nw-risk", "1");
    assert(await counts() !== before, "minimum risk did not change the counts");
    await page.click("#nw-reset");
    { const a = await counts(); assert(a === before, `reset: ${before} -> ${a}`); }
    const opts = await page.locator("#nw-rel option").evaluateAll((o) => o.map((x) => x.value));
    assert(opts.includes("flagged") && opts.some((v) => v.startsWith("t:")), "relationship types: " + opts);
    await page.selectOption("#nw-rel", "flagged");
    assert(await counts() !== before || (await cyEval((cy) => cy.edges(".pay.b-allow").length)) === 0, "flagged filter");
    await page.selectOption("#nw-rel", "");
    // the same nodes and edges as tables, for people who cannot use the canvas
    await page.click(".nw-list summary");
    const n = await cyEval((cy) => [cy.nodes(".account").length, cy.edges(".pay").length]);
    assert(await page.locator("#nw-nodes tbody tr").count() === n[0], "nodes table rows");
    assert(await page.locator("#nw-table tbody tr").count() === n[1], "payments table rows");
    assert(/same accounts and payments/.test(await page.getAttribute("#nw-graph", "aria-label")), "graph text alternative");
  });

  await check("network: selecting an account opens its details and the related accounts table follows", async () => {
    await page.goto(BASE + "/app#/network?account=COLL01&bank=0300");
    await page.waitForSelector("#nw-related tbody [data-node]");
    const first = await page.locator("#nw-related tbody [data-node]").first().getAttribute("data-node");
    await page.locator("#nw-related tbody [data-node]").first().click();
    await page.waitForFunction((id) => document.querySelector("#nw-panel h3")?.textContent.includes(id.split(":")[2]), first);
    assert((await cyEval((cy) => cy.$("node:selected").map((n) => n.id())))[0] === first, "node selected in the graph");
    assert(/of .* ·/.test(await page.textContent("#nw-rel-h")), "heading names the account");
    assert(await page.locator("#nw-related progress").count() > 0, "score bars");
  });

  await check("network: mule ring view lists ring cases and draws one", async () => {
    await page.goto(BASE + "/app#/network?account=COLL01&bank=0300");
    await page.waitForSelector("#nw-m-ring");
    await page.click("#nw-m-ring");
    await page.waitForFunction(() => document.querySelector("#nw-rings button") || /linked no ring case|could not/.test(document.querySelector("#nw-filters")?.textContent));
    if (await page.locator("#nw-rings button").count()) {
      await page.waitForFunction(() => document.querySelector("#nw-graph")._cyreg.cy.edges(".pay").length > 0);
      assert(/Linked by the engine/.test(await page.textContent("#nw-panel")), "ring panel");
    } else {
      assert(/no ring case/.test(await page.textContent("#nw-filters")), "empty ring list is stated");
    }
    await page.click("#nw-m-net");
    await page.waitForFunction(() => document.querySelector("#nw-graph")._cyreg.cy.nodes(".seed").length > 0);
  });

  await check("network: View in network from the alert drawer", async () => {
    await page.goto(BASE + "/app#/alerts");
    await page.waitForSelector("#al-table tbody [data-open]");
    await page.locator("#al-table [data-open]").first().click();
    await page.click("#al-drawer >> text=View in network >> nth=1");
    await page.waitForFunction(() => location.hash.startsWith("#/network?account=") && document.querySelector("#nw-graph")?._cyreg?.cy?.nodes().length > 0);
    assert(await page.locator("#al-drawer").count() === 0, "drawer closed");
  });

  await check("no console error in the network view", async () => {
    assert(errors.length === 0, errors.join(" | "));
  });

  await check("alerts: demonstration alerts load in demo mode", async () => {
    await page.goto(BASE + "/app#/alerts");
    await page.waitForSelector("#al-table table");
    if (await page.locator("#al-seedbox:not([hidden])").count()) {
      await page.click("#al-seed");
    }
    await page.waitForSelector("#al-table tbody [data-open]", {timeout: 60000});
    assert(await page.locator(".banner.demo >> text=Demonstration data").count() === 1, "demo banner");
  });

  // the alert list is searched, filtered, sorted and paged by the server: wait for the response each change asks for
  const alertsReq = (fn, re = /\/api\/v2\/alerts\?/) => Promise.all([page.waitForResponse((r) => re.test(r.url())), fn()]);
  await check("alerts: server-side search, band, status, state, priority and assignee filters", async () => {
    const [r] = await alertsReq(() => page.fill("#al-q", "COLL01"), /\/api\/v2\/alerts\?.*q=COLL01/);
    assert(r.status() === 200, "search status " + r.status());
    await page.waitForFunction(() => [...document.querySelectorAll("#al-table tbody tr td:nth-child(6)")].every((t) => t.textContent.includes("COLL01")));
    const ents = await page.locator("#al-table tbody tr td:nth-child(6)").allTextContents();
    assert(ents.length > 0, "no search hit");
    assert(/filtered from/.test(await page.textContent("#al-pager")), "pager shows the unfiltered count");
    await alertsReq(() => page.fill("#al-q", "no-such-alert-zz"));
    await page.waitForSelector("#al-table >> text=No alert matches these filters.");
    await alertsReq(() => page.fill("#al-q", ""));
    await alertsReq(() => page.selectOption("#al-band", "verify"));
    // the response can land before the rows render, and the old rows stay until it does
    await page.waitForFunction(() => { const p = [...document.querySelectorAll("#al-table tbody tr td:nth-child(3) .pill")]; return p.length > 0 && p.every((e) => e.textContent === "verify"); }).catch(() => {});
    const bands = await page.locator("#al-table tbody tr td:nth-child(3) .pill").allTextContents();
    assert(bands.length > 0 && bands.every((t) => t === "verify"), "band filter: " + bands.join(","));
    await alertsReq(() => page.selectOption("#al-band", ""));
    for (const [sel, v] of [["#al-status", "open"], ["#al-state", "new"], ["#al-prio", "none"], ["#al-assignee", "unassigned"]]) {
      const [x] = await alertsReq(() => page.selectOption(sel, v));
      assert(x.status() === 200 && (await page.locator("#al-table tbody tr[data-id]").count()) > 0, `${sel}=${v}`);
      await alertsReq(() => page.selectOption(sel, ""));
    }
    const api = await (await page.request.get(BASE + "/api/v2/alerts?q=COLL01&limit=1")).json();
    assert(api.alerts.length === 1 && api.total >= 1 && typeof api.all === "number", "paged API form");
    const first = await (await page.request.get(BASE + "/api/v2/alerts")).json();
    assert(Array.isArray(first.alerts) && first.limit === 200 && first.offset === 0 && "next" in first, "no parameter: the newest page and next");
  });

  await check("alerts: sort by every column, risk both ways, server-side", async () => {
    // the response arrives before the page redraws: wait for the header state, then for the rows in that order
    const sorted = (k, dir) => page.waitForFunction(([k, dir]) => document.querySelector(`th:has([data-sort="${k}"])`)?.getAttribute("aria-sort") === dir, [k, dir]);
    const ordered = (desc) => page.waitForFunction((d) => { const s = [...document.querySelectorAll("#al-table tbody tr td:nth-child(3) .num")].map((x) => Number(x.textContent));
      return s.length > 0 && s.every((v, i) => i === 0 || (d ? s[i - 1] >= v : s[i - 1] <= v)); }, desc, {timeout: 5000})
      .catch(async () => { throw new Error(`${desc ? "descending" : "ascending"}: ${await page.locator("#al-table tbody tr td:nth-child(3) .num").allTextContents()}`); });
    await alertsReq(() => page.click('[data-sort="score"]'), /sort=score&order=desc/);
    await sorted("score", "descending");
    await ordered(true);
    await alertsReq(() => page.click('[data-sort="score"]'), /sort=score&order=asc/);
    await sorted("score", "ascending");
    await ordered(false);
    for (const k of ["id", "source", "typology", "entity", "txn", "assignee", "status", "prio", "time"]) {
      const [r] = await alertsReq(() => page.click(`[data-sort="${k}"]`), new RegExp(`sort=${k === "prio" ? "priority" : k}&`));
      assert(r.status() === 200, "sort " + k);
      await page.waitForFunction((k) => document.querySelector(`th:has([data-sort="${k}"])`)?.getAttribute("aria-sort") !== "none", k);
    }
    assert(await page.locator("#al-table tbody tr[data-id]").count() > 0, "rows after sorting");
  });

  await check("alerts: demo rows are labelled per alert, and the banner counts them", async () => {
    const rows = await page.locator("#al-table tbody tr[data-id]").count();
    assert(rows > 0 && await page.locator("#al-table tbody tr[data-id] .p-demo").count() === rows, "every demo row has its Demo label");
    assert(/marked Demo/.test(await page.textContent("#al-demo")) && await page.locator("#al-demo").isVisible(), "banner");
    const all = (await (await page.request.get(BASE + "/api/v2/alerts")).json()).alerts;
    assert(all.every((a) => a.demo === true), "/assess alerts on a demo instance carry demo: true");
    // the signed webhook's alerts are a bank's events; tests/intel.rs checks they carry demo: false
    await alertsReq(() => page.click("#al-refresh"));
    await page.check("#al-all");
    assert(/Create investigation \(\d+\)/.test(await page.textContent("#al-case")), "select all on the page");
    await page.uncheck("#al-all");
    assert(/^\d+ of \d+ loaded/.test((await page.textContent("#al-pager")).trim()), "pager: " + await page.textContent("#al-pager"));
  });

  await check("alerts: the drawer's URL is the alert's deep link, and the link opens it", async () => {
    const id = await page.locator("#al-table [data-open]").first().textContent();
    await page.locator("#al-table [data-open]").first().click();
    await page.waitForSelector("#al-drawer");
    assert(await page.evaluate(() => location.hash) === "#/alerts/" + id, "hash " + await page.evaluate(() => location.hash));
    await page.keyboard.press("Escape");
    assert(await page.evaluate(() => location.hash) === "#/alerts", "hash after close");
    await page.goto(BASE + "/app?deep=1#/alerts/" + id);
    await page.waitForSelector(`#al-drawer h2:has-text("${id}")`);
    await page.keyboard.press("Escape");
  });

  await check("alerts: drawer opens with details and closes on Escape", async () => {
    await page.locator("#al-table [data-open]").first().click();
    await page.waitForSelector("#al-drawer[role=dialog]");
    assert(await page.locator("#al-drawer >> text=Model reasons").count() === 1, "reasons section");
    await page.keyboard.press("Escape");
    assert(await page.locator("#al-drawer").count() === 0, "drawer closed");
  });

  await check("alerts: triage without a key is refused with a clear 401 message", async () => {
    await page.selectOption("#who-key", "");
    await page.waitForSelector("#al-table tbody [data-open]");
    await page.locator("#al-table [data-open]").first().click();
    await page.selectOption("#al-triage [name=priority]", "low");
    await page.click("#al-triage [type=submit]");
    await page.waitForSelector("#al-tmsg .msg.err");
    const t = await page.textContent("#al-tmsg");
    assert(t.includes("Sign-in needed"), t);
    await page.keyboard.press("Escape");
  });

  await check("alerts: a viewer gets a clear 403 message", async () => {
    const opt = await page.locator("#who-key option", {hasText: "(viewer)"}).getAttribute("value");
    await page.selectOption("#who-key", opt);
    await page.waitForSelector("#al-table tbody [data-open]");
    await page.locator("#al-table [data-open]").first().click();
    await page.selectOption("#al-triage [name=priority]", "low");
    await page.click("#al-triage [type=submit]");
    await page.waitForSelector("#al-tmsg .msg.err");
    const t = await page.textContent("#al-tmsg");
    assert(t.includes("Not allowed for this role"), t);
    await page.keyboard.press("Escape");
  });

  let triaged;
  await check("alerts: an analyst triages (assign, status, priority, comment) with a nonce", async () => {
    const opt = await page.locator("#who-key option", {hasText: "(analyst)"}).first();
    const [key, label] = [await opt.getAttribute("value"), await opt.textContent()];
    const me = label.split(" ")[0];
    await page.selectOption("#who-key", key);
    await page.waitForSelector("#al-table tbody [data-open]");
    const first = page.locator("#al-table [data-open]").first();
    triaged = await first.textContent();
    await first.click();
    await page.selectOption("#al-triage [name=assignee]", me);
    await page.selectOption("#al-triage [name=state]", "in_progress");
    await page.selectOption("#al-triage [name=priority]", "critical");
    await page.fill("#al-triage [name=comment]", "Smoke test: <b>escaped</b> comment");
    await page.click("#al-triage [type=submit]");
    await page.waitForSelector("#al-tmsg .msg.ok", {timeout: 10000});
    assert(await page.locator("#al-drawer .log b", {hasText: "escaped"}).count() === 0, "comment HTML was not escaped");
    const a = (await (await page.request.get(BASE + "/api/v2/alerts?q=" + triaged)).json()).alerts.find((x) => x.alert_id === triaged);
    assert(a.workflow.priority === "critical" && a.workflow.assignee === me && a.workflow.state === "in_progress", JSON.stringify(a.workflow));
    await page.keyboard.press("Escape");
    const row = page.locator(`#al-table tr[data-id="${triaged}"]`);
    assert((await row.textContent()).includes("critical"), "table row not updated");
  });

  await check("alerts: review decisions in the drawer: two analysts for a block, the same analyst cannot approve twice", async () => {
    const pick = async (role, n = 0) => { const o = page.locator("#who-key option", {hasText: `(${role})`}).nth(n);
      await page.selectOption("#who-key", await o.getAttribute("value")); await page.waitForSelector("#al-table tbody [data-open]"); return (await o.textContent()).split(" ")[0]; };
    const all = (await (await page.request.get(BASE + "/api/v2/alerts?status=open")).json()).alerts;
    const [blockId, holdId] = [all.at(-1).alert_id, all.at(-2).alert_id];
    const open = async (id) => { await page.goto(BASE + "/app#/alerts/" + id); await page.waitForSelector(`#al-drawer h2:has-text("${id}")`); };
    await pick("viewer");
    await open(blockId);
    assert(await page.locator("[data-review][disabled]").count() === 4 && /cannot decide alerts/.test(await page.textContent("#al-rwhy")), "viewer: decisions disabled with the reason");
    const a = await pick("analyst", 0);
    await open(blockId);
    await page.fill("#al-review [name=note]", "Smoke: first approval");
    await page.click('[data-review="approve_block"]');
    await page.waitForSelector("#al-rmsg .msg.ok", {timeout: 10000});
    assert(/block pending second approval/.test(await page.textContent("#al-rmsg")), await page.textContent("#al-rmsg"));
    assert(await page.locator('[data-review="approve_block"][disabled]').count() === 1, "approve disabled for the first approver");
    assert((await page.textContent("#al-drawer")).includes(a) && /different analyst/.test(await page.textContent("#al-rwhy")), "four-eyes rule shown");
    const b = await pick("analyst", 1);
    assert(b !== a, "two analysts");
    await open(blockId);
    await page.click('[data-review="approve_block"]');
    await page.waitForSelector("#al-rmsg .msg.ok", {timeout: 10000});
    assert(/Status is now blocked/.test(await page.textContent("#al-rmsg")), await page.textContent("#al-rmsg"));
    assert(await page.locator("[data-review][disabled]").count() === 4 && /final/.test(await page.textContent("#al-rwhy")), "a blocked alert is final");
    await open(holdId);
    await page.click('[data-review="hold"]');
    await page.waitForSelector("#al-rmsg .msg.ok", {timeout: 10000});
    await page.click('[data-review="verify"]');
    await page.waitForSelector("#al-rmsg >> text=customer verification", {timeout: 10000});
    const audit = await (await page.request.get(BASE + "/api/v2/audit")).json();
    const acts = audit.entries.filter((e) => e.type === "analyst_action" && (e.alert_id === blockId || e.alert_id === holdId)).map((e) => e.action);
    assert(audit.chain_valid && ["approve_block", "hold", "verify"].every((x) => acts.includes(x)), "ledger: " + acts);
    // the server refuses a replayed nonce and the same analyst twice, whatever the page shows
    const r = await page.request.post(BASE + `/api/v2/alerts/${holdId}/review`, {headers: {"X-Analyst-Key": await page.inputValue("#who-key"), "X-Nonce": "smoke-fixed-nonce", "content-type": "application/json"}, data: {action: "approve_block"}});
    const r2 = await page.request.post(BASE + `/api/v2/alerts/${holdId}/review`, {headers: {"X-Analyst-Key": await page.inputValue("#who-key"), "X-Nonce": "smoke-fixed-nonce", "content-type": "application/json"}, data: {action: "approve_block"}});
    assert(r.status() === 200 && r2.status() === 409, `nonce replay: ${r.status()} ${r2.status()}`);
    // P-02: the drawer still holds the version before that approval, so its decision is stale: 409, nothing recorded,
    // and the drawer reloads the alert with a message
    const holds = async () => (await (await page.request.get(BASE + "/api/v2/audit?limit=1000")).json()).entries.filter((e) => e.type === "analyst_action" && e.alert_id === holdId && e.action === "hold").length;
    const before = await holds(), n0 = errors.length;
    await page.click('[data-review="hold"]');
    await page.waitForSelector("#al-rmsg >> text=Another analyst decided this alert", {timeout: 10000});
    // the browser logs the expected 409 as a failed resource; drop that line only
    assert(errors.slice(n0).every((e) => /409/.test(e)), errors.slice(n0).join(" | "));
    errors.length = n0;
    assert(/block pending second approval/.test(await page.textContent("#al-rmsg")), await page.textContent("#al-rmsg"));
    assert(await holds() === before, "a stale decision left no ledger entry");
    await page.keyboard.press("Escape");
  });

  await check("alerts: Load more takes the next page by offset and keeps the rows already shown", async () => {
    // a page of 3 instead of 25, so the demo desk has a next page
    const small = (r) => r.continue({url: r.request().url().replace("limit=25", "limit=3")});
    await page.route(/\/api\/v2\/alerts\?/, small);
    try {
      await page.goto(BASE + "/app?more=1#/alerts");
      await page.waitForFunction(() => document.querySelectorAll("#al-table tbody tr[data-id]").length === 3);
      assert(/^3 of \d+ loaded/.test((await page.textContent("#al-pager")).trim()), await page.textContent("#al-pager"));
      const first = await page.locator("#al-table tbody tr[data-id]").evaluateAll((t) => t.map((r) => r.dataset.id));
      const [r] = await Promise.all([page.waitForResponse((x) => /\/api\/v2\/alerts\?.*offset=3/.test(x.url())), page.click("#al-more")]);
      assert(r.status() === 200, "next page status " + r.status());
      await page.waitForFunction(() => document.querySelectorAll("#al-table tbody tr[data-id]").length === 6);
      const all = await page.locator("#al-table tbody tr[data-id]").evaluateAll((t) => t.map((r) => r.dataset.id));
      assert(first.every((id, i) => all[i] === id) && new Set(all).size === 6, "rows kept, none repeated: " + all);
      const n0 = errors.length, off = (r) => r.fulfill({status: 503, json: {detail: "store offline"}}), third = /\/api\/v2\/alerts\?.*offset=6/;
      await page.route(third, off);
      for (let i = 0; i < 2; i++) {
        const [bad] = await Promise.all([page.waitForResponse((x) => third.test(x.url())), page.click("#al-more")]);
        assert(bad.status() === 503, "each click asks for the failed page");
        await page.waitForSelector("#al-more:not([disabled])");
        assert(/page=2$/.test(await page.evaluate(() => location.hash)) && await page.locator("#al-table tbody tr[data-id]").count() === 6, "the page stays when nothing loaded: " + await page.evaluate(() => location.hash));
      }
      await page.unroute(third, off);
      errors.length = n0;
      await page.click("#al-more");
      await page.waitForFunction(() => document.querySelectorAll("#al-table tbody tr[data-id]").length > 6 && /page=3$/.test(location.hash));
    } finally { await page.unroute(/\/api\/v2\/alerts\?/, small); }
  });

  await check("alerts: a stale decision from a second browser context is refused (409) and names who decided", async () => {
    const analysts = (await (await page.request.get(BASE + "/api/v2/demo/analysts")).json()).filter((k) => k.role === "analyst");
    assert(analysts.length >= 2, "need two analysts");
    const id = (await (await page.request.get(BASE + "/api/v2/alerts?status=open")).json()).alerts.at(-1).alert_id;
    const ctxB = await browser.newContext({viewport: {width: vw, height: vh}});
    try {
      const pageB = await ctxB.newPage();
      const openAs = async (p, k) => { await p.goto(BASE + "/app#/alerts"); await p.waitForSelector(`#who-key option[value="${k.key}"]`, {state: "attached"}); await p.selectOption("#who-key", k.key);
        await p.waitForSelector("#al-table tbody [data-open]"); await p.goto(BASE + "/app#/alerts/" + id); await p.waitForSelector(`#al-drawer h2:has-text("${id}")`); };
      await openAs(page, analysts[0]);
      await openAs(pageB, analysts[1]);
      await pageB.click('[data-review="hold"]');
      await pageB.waitForSelector("#al-rmsg .msg.ok", {timeout: 10000});
      const n0 = errors.length;
      await page.click('[data-review="hold"]');
      await page.waitForSelector("#al-rmsg >> text=Another analyst decided this alert", {timeout: 10000});
      assert((await page.textContent("#al-rmsg")).includes(analysts[1].analyst), "names the analyst who decided: " + await page.textContent("#al-rmsg"));
      assert(await page.locator("#al-rmsg[aria-live=polite]").count() === 1, "live region");
      assert(errors.slice(n0).every((e) => /409/.test(e)), errors.slice(n0).join(" | "));
      errors.length = n0;
      await page.keyboard.press("Escape");
    } finally { await ctxB.close(); }
  });

  await check("alerts: the published_record_not_saved warning is shown after a decision", async () => {
    const id = (await (await page.request.get(BASE + "/api/v2/alerts?status=open")).json()).alerts.at(-1).alert_id;
    // the real review runs; the answer gets the warning a failed consortium save would add
    const warn = async (route) => { const r = await route.fetch(); await route.fulfill({response: r, json: {...(await r.json()), warning: "published_record_not_saved"}}); };
    await page.route(/\/api\/v2\/alerts\/[^/]+\/review/, warn);
    try {
      await page.goto(BASE + "/app#/alerts/" + id);
      await page.waitForSelector(`#al-drawer h2:has-text("${id}")`);
      await page.click('[data-review="hold"]');
      await page.waitForSelector("#al-warn", {timeout: 10000});
      assert(/Do not decide again/.test(await page.textContent("#al-warn")), await page.textContent("#al-warn"));
      await page.keyboard.press("Escape");
    } finally { await page.unroute(/\/api\/v2\/alerts\/[^/]+\/review/, warn); }
  });

  await check("alerts: create an investigation from selected alerts", async () => {
    const free = await page.locator("#al-table tbody tr").evaluateAll((trs) => trs.filter((t) => !t.querySelector(".pill.plain.small")).map((t) => t.dataset.id));
    assert(free.length >= 2, "need two alerts outside an investigation");
    for (const id of free.slice(0, 2)) await page.check(`[data-pick="${id}"]`);
    await page.click("#al-case");
    await page.waitForSelector("dialog[open]");
    await page.click("dialog [type=submit]");
    await page.waitForFunction(() => /Investigation INV-\d+ opened/.test(document.querySelector("#toast").textContent), null, {timeout: 10000});
    await page.waitForFunction(() => /^#\/investigations\/INV-\d+$/.test(location.hash) && document.querySelector(".ws"), null, {timeout: 10000});
    const t = await page.textContent(".ws");
    assert(t.includes(free[0]) && t.includes(free[1]), "the new case lists both alerts");
  });

  const anyAlert = async (q = "") => (await (await page.request.get(BASE + "/api/v2/alerts?limit=200" + q)).json()).alerts;
  await check("alerts: filters and sort are in the address: a shared link opens them, Back returns to them, every status is accepted", async () => {
    await page.goto(BASE + "/app?shared=1#/alerts?band=verify&sort=score&order=asc");
    await page.waitForSelector("#al-table tbody [data-open]");
    assert(await page.inputValue("#al-band") === "verify" && await page.getAttribute('th:has([data-sort="score"])', "aria-sort") === "ascending", "the link's filter and sort");
    const bands = await page.locator("#al-table tbody tr td:nth-child(3) .pill").allTextContents();
    assert(bands.length > 0 && bands.every((t) => t === "verify"), "rows follow the link: " + bands);
    await alertsReq(() => page.fill("#al-q", "MULE01"), /q=MULE01/);
    await page.waitForFunction(() => /q=MULE01/.test(location.hash) && /band=verify/.test(location.hash));
    const hash = await page.evaluate(() => location.hash);
    await page.locator('#al-table a[href^="#/transactions/"]').first().click();
    await page.waitForSelector(".risk-box");
    await page.goBack();
    await page.waitForSelector("#al-table tbody [data-open]");
    assert(await page.evaluate(() => location.hash) === hash && await page.inputValue("#al-q") === "MULE01" && await page.inputValue("#al-band") === "verify", "Back keeps the queue");
    await page.locator("#al-table [data-open]").first().click();
    await page.waitForSelector("#al-drawer");
    await page.keyboard.press("Escape");
    assert(await page.evaluate(() => location.hash) === hash, "the drawer keeps the filters in the address");
    await page.click("#al-clear");
    await page.waitForFunction(() => location.hash === "#/alerts" && document.querySelector("#al-q").value === "");
    for (const st of ["cooling_off", "stopped_by_customer", "customer_reverified", "duress_hold"]) {
      const [r] = await alertsReq(() => page.selectOption("#al-status", st), new RegExp("status=" + st));
      assert(r.status() === 200, st);
    }
    await page.click("#al-clear");
    const [live] = await alertsReq(() => page.selectOption("#al-demo-f", "false"), /demo=false/);
    assert((await live.json()).total === 0, "no live alert on a demo server");
    await page.waitForSelector("#al-table >> text=No alert matches these filters.");
    await page.click("#al-clear");
    await page.waitForSelector("#al-table tbody [data-open]");
  });

  await check("alerts: a status filter with no hit is not an empty desk, and an unknown status in the address is named", async () => {
    await page.goto(BASE + "/app?st=1#/alerts?status=duress_hold");
    await page.waitForSelector("#al-table >> text=No alert matches these filters.");
    assert(await page.locator("#al-seedbox").count() === 0, "no offer to load alerts into a desk that has some");
    await page.goto(BASE + "/app?st=2#/alerts?status=nonsense");
    await page.waitForSelector('#al-table >> text="nonsense" is not a decision status');
    assert(await page.inputValue("#al-status") === "nonsense", "the filter shows it");
  });

  await check("alerts: the SLA due column marks an overdue alert", async () => {
    const past = async (route) => { const r = await route.fetch(), j = await r.json(); j.alerts[0].status = "open"; j.alerts[0].workflow = {sla_due: "2020-01-01T00:00:00Z"}; j.alerts[1].workflow = {}; await route.fulfill({response: r, json: j}); };
    await page.route(/\/api\/v2\/alerts\?/, past);
    try {
      await page.goto(BASE + "/app?sla=1#/alerts");
      await page.waitForSelector("#al-table tbody [data-open]");
      const cell = (n) => page.locator("#al-table tbody tr").nth(n).locator("td:last-child").textContent();
      assert(/2020-01-01.*overdue/.test(await cell(0)) && /not set/.test(await cell(1)), `${await cell(0)} | ${await cell(1)}`);
    } finally { await page.unroute(/\/api\/v2\/alerts\?/, past); }
  });

  await check("alerts: an alert already in an investigation links to it and is left out of a new one; assignee and SLA are set at creation", async () => {
    const analyst = (await (await page.request.get(BASE + "/api/v2/demo/analysts")).json()).find((k) => k.role === "analyst");
    await page.goto(BASE + "/app?incase=1#/alerts");
    await page.waitForSelector(`#who-key option[value="${analyst.key}"]`, {state: "attached"});
    await page.selectOption("#who-key", analyst.key);
    await page.waitForSelector("#al-table tbody [data-open]");
    const all = await anyAlert("&sort=time&order=desc"), taken = all.find((a) => a.case_id), free = all.slice(0, 25).find((a) => !a.case_id);
    assert(taken && free, "need one alert in a case and one outside");
    await page.goto(BASE + "/app#/alerts/" + taken.alert_id);
    await page.waitForSelector("#al-inv");
    assert(await page.textContent("#al-inv") === taken.case_id && await page.locator("#al-open-inv").count() === 0, "the drawer links to the alert's case");
    await page.keyboard.press("Escape");
    await alertsReq(() => page.fill("#al-q", taken.alert_id), new RegExp("q=" + taken.alert_id));
    await page.check(`[data-pick="${taken.alert_id}"]`);
    await alertsReq(() => page.fill("#al-q", free.alert_id), new RegExp("q=" + free.alert_id));
    await page.check(`[data-pick="${free.alert_id}"]`);
    await page.click("#al-clear");
    await page.waitForSelector(`[data-pick="${taken.alert_id}"]`);
    await page.click("#al-case");
    await page.waitForSelector("#al-ctaken");
    assert((await page.textContent("#al-ctaken")).includes(taken.case_id), await page.textContent("#al-ctaken"));
    assert(await page.getAttribute("dialog [name=summary]", "maxlength") === "1000", "summary limit");
    await page.fill("dialog [name=sla_hours]", "99999");
    await page.click("dialog [type=submit]");
    await page.waitForSelector("#al-cmsg >> text=at most 2160");
    await page.fill("dialog [name=sla_hours]", "5");
    await page.selectOption("dialog [name=assignee]", analyst.analyst);
    const [r] = await Promise.all([page.waitForResponse((x) => x.url().endsWith("/api/v2/investigations") && x.request().method() === "POST"), page.click("dialog [type=submit]")]);
    const inv = await r.json(), hours = (Date.parse(inv.sla_due) - Date.now()) / 3600000;
    assert(r.status() === 200 && inv.assignee === analyst.analyst && hours > 4.9 && hours < 5.1 && inv.alert_ids.join() === free.alert_id, JSON.stringify(inv).slice(0, 300));
    await page.waitForSelector(".ws");
  });

  await check("alerts: a stale alert that cannot be read again keeps decisions off until Reload works, then says what changed", async () => {
    const [a, b] = (await (await page.request.get(BASE + "/api/v2/demo/analysts")).json()).filter((k) => k.role === "analyst");
    const id = (await anyAlert("&status=open")).at(-1).alert_id;
    await page.goto(BASE + "/app?stale=1#/alerts/" + id);
    await page.waitForSelector(`#who-key option[value="${a.key}"]`, {state: "attached"});
    await page.waitForSelector(`#al-drawer h2:has-text("${id}")`);
    // the tab may already hold either key: change to the other analyst, then to this one
    for (const k of [b, a]) {
      await page.evaluate(() => { document.querySelector("#main").dataset.old = "1"; });
      await page.selectOption("#who-key", k.key);
      const on = await (await page.waitForFunction((as) => document.querySelector("#al-triage span.small")?.textContent.startsWith(as) && (document.querySelector("#main").dataset.old ? "old" : "new"), "as " + k.analyst)).jsonValue();
      if (k === a) assert(on === "new", "the new analyst's name shows only on the section loaded for them");
      await page.waitForSelector("#main:not([data-old]) #al-triage span.small");
    }
    const other = await page.request.post(BASE + `/api/v2/alerts/${id}/review`, {headers: {"X-Analyst-Key": b.key, "X-Nonce": "smoke-stale-" + Date.now()}, data: {action: "hold"}});
    assert(other.ok(), "the other analyst's decision: " + other.status());
    const off = (r) => r.abort(), n0 = errors.length;
    await page.route(/\/api\/v2\/alerts\?/, off);
    try {
      await page.fill("#al-review [name=note]", "half a thought");
      await page.click('[data-review="release"]');
      await page.waitForSelector("#al-reload", {timeout: 10000});
      assert(await page.locator("[data-review][disabled]").count() === 4, "decisions off until the alert is read again");
      assert(/Another analyst changed this alert.*409 stale_alert_version/.test(await page.textContent("#al-rmsg")), await page.textContent("#al-rmsg"));
      await page.click("#al-reload");
      await page.waitForSelector("#al-rmsg >> text=could not be read");
      assert(await page.locator("[data-review][disabled]").count() === 4, "still off");
    } finally { await page.unroute(/\/api\/v2\/alerts\?/, off); }
    await page.click("#al-reload");
    await page.waitForSelector("#al-rmsg >> text=status was open and is now held, version 0 is now 1");
    assert((await page.textContent("#al-rmsg")).includes(b.analyst) && await page.locator("[data-review]:not([disabled])").count() === 4, "decisions back on: " + await page.textContent("#al-rmsg"));
    assert(await page.inputValue("#al-review [name=note]") === "half a thought", "the typed note survives the reload");
    await page.click('[data-review="hold"]');
    await page.waitForSelector("#al-rmsg >> text=Recorded: hold");
    assert(await page.inputValue("#al-review [name=note]") === "", "a recorded decision clears the note");
    assert(errors.slice(n0).every((e) => /409|ERR_FAILED/.test(e)), errors.slice(n0).join(" | "));
    errors.length = n0;
    await page.keyboard.press("Escape");
  });

  await check("alerts and investigations: a viewer's case buttons are off with the reason in view", async () => {
    const viewer = await page.locator("#who-key option", {hasText: "(viewer)"}).getAttribute("value");
    const was = await page.inputValue("#who-key"), free = (await anyAlert()).find((a) => !a.case_id).alert_id;
    await page.goto(BASE + "/app#/alerts");
    await page.selectOption("#who-key", viewer);
    await page.waitForSelector("#al-casewhy");
    assert(await page.locator("#al-case[disabled]").count() === 1 && /Your role \(viewer\) cannot/.test(await page.textContent("#al-casewhy")), "create is off");
    await page.goto(BASE + "/app#/alerts/" + free);
    await page.waitForSelector("#al-open-inv[disabled]");
    assert(/Your role \(viewer\) cannot triage/.test(await page.textContent("#al-triage")), "triage says why");
    await page.keyboard.press("Escape");
    await page.goto(BASE + "/app#/investigations");
    await page.waitForSelector("#iv-new[disabled]");
    assert(/Your role \(viewer\) cannot open investigations/.test(await page.textContent("#main")), "the reason is on the page");
    await page.selectOption("#who-key", was);
    await page.waitForSelector("#iv-new:not([disabled])");
  });

  await check("dashboard: the newest alerts are listed, live and replayed payments are apart, the demo notice shows and Refresh reads again", async () => {
    await page.goto(BASE + "/app#/dashboard");
    await page.waitForSelector("#dash-queue tbody a[href^='#/alerts/']", {timeout: 15000});
    const want = (await (await page.request.get(BASE + "/api/v2/alerts?sort=time&order=desc&limit=8")).json()).alerts.map((a) => a.alert_id);
    const got = await page.locator("#dash-queue tbody tr td:first-child a").allTextContents();
    assert(got.join() === want.join(), `${got} is not ${want}`);
    assert((await page.textContent("#dash-queue .src")).includes("/v2/alerts?sort=time&order=desc&limit=8"), "source caption");
    const d = (await (await page.request.get(BASE + "/api/v2/dashboard")).json()).payments;
    const kpi = async (id) => (await page.textContent(`[data-kpi="${id}"] .v`)).replace(/,/g, "");
    assert(await kpi("live") === String(d.live_events.value) && await kpi("replayed") === String(d.demo_replayed.value), `${await kpi("live")} live, ${await kpi("replayed")} replayed`);
    assert(/demonstration server/.test(await page.textContent("#dash-demo-note")), "notice, whatever the stored data's kind");
    assert(/Last updated \d\d:\d\d:\d\d UTC/.test(await page.textContent("[data-refresh]")), "last updated");
    await Promise.all([page.waitForResponse((r) => /\/api\/v2\/dashboard\?/.test(r.url())), page.click("[data-refresh] button")]);
    await page.waitForSelector("[data-refresh] >> text=Last updated");
    await page.locator("#dash-queue tbody a").first().click();
    await page.waitForSelector(`#al-drawer h2:has-text("${want[0]}")`);
    await page.keyboard.press("Escape");
  });

  await check("no console error during the alert flows", async () => {
    // the 401, 403 and 409 responses above are expected; the browser logs failed requests as errors, so ignore those only
    const real = errors.filter((e) => !/status of (401|403|409)/.test(e));
    assert(real.length === 0, real.join(" | "));
  });

  // ---- transaction intelligence and investigations (W5)
  // the page remounts once the new key's session has loaded: come back only then, or a form is filled on a page about to be replaced
  const who = async (role, n = 0) => {
    const opt = page.locator("#who-key option", {hasText: `(${role})`}).nth(n);
    const [key, label] = [await opt.getAttribute("value"), await opt.textContent()];
    await page.evaluate(() => { document.querySelector("#main").dataset.old = "1"; });
    await page.selectOption("#who-key", key);
    await page.waitForSelector("#main:not([data-old])");
    return {key, name: label.split(" ")[0]};
  };
  const rowsText = () => page.locator("#tx-table tbody tr").allTextContents();

  await check("transactions: search, filters and paging over the stored payments", async () => {
    await page.goto(BASE + "/app#/transactions");
    await page.waitForSelector("#tx-table tbody tr a");
    const all = (await rowsText()).length;
    await page.fill("#tx-form [name=account]", "COLL01");
    await page.click("#tx-form [type=submit]");
    const settled = (re) => page.waitForFunction((src) => { const rs = [...document.querySelectorAll("#tx-table tbody tr")];
      return rs.length > 0 && rs.every((r) => new RegExp(src).test(r.textContent)); }, re.source);
    await settled(/COLL01/);
    let rows = await rowsText();
    assert(rows.length > 0 && rows.every((t) => t.includes("COLL01")), "account filter: " + rows.length);
    await page.selectOption("#tx-form [name=typology]", "pass_through");
    await page.selectOption("#tx-form [name=band]", "verify");
    await page.fill("#tx-form [name=min_amount]", "15000");
    await page.click("#tx-form [type=submit]");
    await page.waitForFunction(() => /min_amount=15000/.test(location.hash) && /typology=pass_through/.test(location.hash));
    // the table is empty while the filtered page loads, and every() is true on an empty list, so require rows
    await page.waitForFunction(() => { const tds = [...document.querySelectorAll("#tx-table tbody td:nth-child(5)")];
      return tds.length > 0 && tds.every((td) => Number(td.textContent.replace(/[^\d.]/g, "")) >= 15000); });
    const amts = (await page.locator("#tx-table tbody td:nth-child(5)").allTextContents()).map((t) => Number(t.replace(/[^\d.]/g, "")));
    rows = await rowsText();
    assert(amts.length > 0 && amts.length < all && amts.every((a) => a >= 15000), "amount filter: " + amts);
    assert(rows.every((t) => /pass through/.test(t) && /verify/.test(t)), "typology and band filters");
    await page.fill("#tx-form [name=from]", "2030-01-01T00:00");
    await page.click("#tx-form [type=submit]");
    await page.waitForSelector("#tx-table >> text=No stored payment matches these filters.");
    assert(await page.textContent("#tx-pager") .then((t) => t.includes("0 payments")), "empty pager");
    await page.click("#tx-clear");
    await page.waitForFunction(() => location.hash === "#/transactions");
    await page.waitForSelector("#tx-table tbody tr a");
    assert(await page.locator("#tx-prev[disabled]").count() === 1, "first page: Previous disabled");
  });

  await check("transactions: detail shows risk, reason codes, model, related accounts, history, timeline and links", async () => {
    await page.goto(BASE + "/app#/transactions?account=COLL01");
    await page.waitForSelector("#tx-table tbody tr a");
    await page.locator("#tx-table tbody td:nth-child(2) a").first().click();
    await page.waitForSelector(".risk-box");
    const t = await page.textContent("#main");
    for (const s of ["Risk score", "Model thresholds", "Why it scored this way", "pass-through chain", "What scored it", "ctx-", "Related accounts",
      "Beneficiary history", "Timeline", "alert opened"]) assert(t.includes(s), "missing: " + s);
    assert(await page.locator('#main a[href^="#/alerts/"]').count() > 0, "alert link");
    assert(await page.locator('#main a[href^="#/network?account="]').count() >= 2, "network links");
    assert(await page.locator("#main [data-ev-verify]").count() === 1, "evidence");
    for (const s2 of ["Cascade stages", "Not stored with a payment decision", "device or"]) assert(t.includes(s2), "missing: " + s2);
    await page.click('#main .kv a[href^="#/network?account="] >> nth=1');
    await page.waitForFunction(() => location.hash.startsWith("#/network?account=COLL01") && document.querySelector("#nw-graph")?._cyreg?.cy?.nodes().length > 0);
  });

  // clicks a column header; resolves to the server's answer once its rows are in the table
  const txSort = async (key, order) => {
    const [r] = await Promise.all([page.waitForResponse((x) => new RegExp(`/api/v2/transactions\\?.*sort=${key}&order=${order}`).test(x.url())), page.click(`#tx-table [data-sort=${key}]`)]);
    const j = await r.json();
    await page.waitForFunction((ids) => [...document.querySelectorAll("#tx-table [data-txn]")].map((a) => a.dataset.txn).join() === ids, j.transactions.map((t) => t.id).join());
    return j;
  };
  await check("transactions: the table comes first, the filters stay folded, and each one in use is a chip that can be removed", async () => {
    await page.goto(BASE + "/app#/transactions");
    await page.waitForSelector("#tx-table tbody tr a");
    const at = (q) => page.locator(q).first().evaluate((e) => e.getBoundingClientRect().top);
    assert(await page.locator("#tx-form .fbar-panel").isHidden() && await at("#tx-table") < await at("#tx-score-form"), "filters folded, table before the scoring form");
    const total = await page.textContent("#tx-count b");
    await page.selectOption("#tx-form [name=band]", "verify");
    await page.click("#tx-form [type=submit]");
    await page.waitForSelector("#tx-form .fchip");
    assert(/Band: verify/.test(await page.textContent("#tx-form .fbar-on")) && await page.textContent("#tx-form [data-filters] .cnt") === "1", "the filter in use is named and counted");
    await page.waitForFunction(() => /match/.test(document.querySelector("#tx-count").textContent));
    await page.click("#tx-form .fchip");
    await page.waitForFunction((n) => location.hash === "#/transactions" && document.querySelector("#tx-count b").textContent === n, total);
  });

  await check("transactions: a payment reads verdict, score on its thresholds, reasons, then a ring drawn from the stored payments", async () => {
    const id = (await (await page.request.get(BASE + "/api/v2/transactions?account=MULE01&limit=1")).json()).transactions[0].id;
    await page.goto(BASE + "/app#/transactions/" + id);
    await page.waitForSelector("#main .money-map .ring .ring-l.on");
    assert(await page.locator("#main").evaluate((m) => { const e = [".answer-v", ".scale", "#td-x", ".money-map"].map((q) => m.querySelector(q)); return e.every((x, i) => x && (!i || e[i - 1].compareDocumentPosition(x) & 4)); }), "the order of the page");
    const lines = await page.locator(".money-map .ring .ring-l").count(), rows = await page.locator(".money-map table tbody tr").count();
    assert(lines > 0 && lines === rows, `one line for each payment in the table: ${lines} and ${rows}`);
    assert(!/Left in the account/.test(await page.textContent(".money-map")), "stored payments are not called a balance");
    // a busy account: the list holds the newest payments only and a third account is in most of them
    const other = (i, to) => ({id: "x" + i, timestamp: "2022-09-10 10:0" + i, from_bank: "0200", from_account: to ? "MULE01" : "COLL01", to_bank: "9", to_account: "SHOP", amount: 100, currency: "Rupee"});
    await page.route("**/api/v2/transactions?account=*", (rt) => rt.fulfill({json: {total: 5000, transactions: [0, 1, 2, 3, 4, 5].map((i) => other(i, i % 2))}}));
    await page.reload();
    await page.waitForSelector(".money-map .ring");
    const seen = await page.textContent(".money-map");
    assert(/Stored payments around 0(200:MULE01|300:COLL01)/.test(seen) && /the newest 6 of 5,000 payments of 0200:MULE01/.test(seen), "a requested account is the centre and the cut is named: " + seen.slice(-300));
    const t = (await (await page.request.get(BASE + "/api/v2/transactions/" + id)).json()).transaction;
    assert((await page.textContent(".money-map table")).includes(t.amount.toLocaleString("en-US")), "the opened payment is in its own picture");
    await page.unroute("**/api/v2/transactions?account=*");
  });

  await check("network: the page says what the money did in one sentence, and the banks are drawn only when asked for", async () => {
    await page.goto(BASE + "/app#/network?account=MULE01");
    await page.waitForFunction(() => document.querySelector("#nw-graph")?._cyreg?.cy?.nodes().length > 0 && /In the stored payments, MULE01/.test(document.querySelector("#nw-h").textContent));
    const banks = () => page.evaluate(() => document.querySelector("#nw-graph")._cyreg.cy.nodes(".bank").length);
    const box = page.locator("#nw-banks"), before = await box.isChecked();
    if (!await box.isVisible()) await page.click("[data-filters]");
    assert((await banks() > 0) === before, "the picture follows the box");
    await box.click();
    await page.waitForFunction((b) => (document.querySelector("#nw-graph")._cyreg.cy.nodes(".bank").length > 0) !== b, before);
  });

  await check("transactions: column sort is the server's, sets aria-sort and keeps the focus; Back returns focus to the payment's row", async () => {
    await page.goto(BASE + "/app#/transactions");
    await page.waitForSelector("#tx-table tbody tr a");
    assert(await page.getAttribute('#tx-table th:has(button[data-sort=time])', "aria-sort") === "descending", "time sorted newest first by default");
    await txSort("amount", "desc");
    assert(await page.getAttribute('#tx-table th:has(button[data-sort=amount])', "aria-sort") === "descending", "amount descending");
    assert(await page.getAttribute('#tx-table th:has(button[data-sort=time])', "aria-sort") === "none", "time no longer sorted");
    assert(await page.evaluate(() => document.activeElement?.dataset?.sort) === "amount", "the clicked header keeps the focus");
    assert(/currencies are not converted/.test(await page.textContent("#tx-sort-note")), "says what sorting by amount means");
    const amts = (await page.locator("#tx-table tbody td:nth-child(5)").allTextContents()).map((x) => Number(x.replace(/[^\d.]/g, "")));
    assert(amts.length > 1 && amts.every((a, i) => i === 0 || amts[i - 1] >= a), "amounts descending: " + amts);
    const top = (await (await page.request.get(BASE + "/api/v2/transactions?limit=200")).json()).transactions.map((t) => t.amount);
    assert(amts[0] === Math.max(...top), "the largest stored amount is first, not only the largest of a page");
    await txSort("amount", "asc");
    assert(await page.getAttribute('#tx-table th:has(button[data-sort=amount])', "aria-sort") === "ascending", "second click flips");
    const id = await page.locator("#tx-table tbody td:nth-child(2) a").nth(1).getAttribute("data-txn");
    await page.click(`#tx-table a[data-txn="${id}"]`);
    await page.waitForSelector("#td-h:focus");
    await page.goBack();
    await page.waitForFunction((x) => document.activeElement?.dataset?.txn === x, id, {timeout: 5000});
  });

  await check("transactions: format, currency, sort and page are the server's, and a reload and Back restore them from the address", async () => {
    const total = async (q) => (await (await page.request.get(BASE + "/api/v2/transactions?limit=1&" + q)).json()).total;
    await page.goto(BASE + "/app#/transactions");
    await page.waitForSelector("#tx-table tbody tr a");
    const t = (await (await page.request.get(BASE + "/api/v2/transactions?limit=1")).json()).transactions[0];
    assert(await page.locator(`#tx-format option[value="${t.format}"]`).count() === 1 && await page.locator(`#tx-currency option[value="${t.currency}"]`).count() === 1, "real values are suggested");
    await txSort("risk", "desc");
    await page.fill("#tx-form [name=format]", t.format);
    await page.fill("#tx-form [name=currency]", t.currency);
    const [r] = await Promise.all([page.waitForResponse((x) => /\/api\/v2\/transactions\?/.test(x.url())), page.click("#tx-form [type=submit]")]);
    const q = new URL(r.url()).searchParams, got = await r.json();
    assert(q.get("format") === t.format && q.get("currency") === t.currency && q.get("sort") === "risk" && q.get("offset") === "0", r.url());
    assert(got.total > 0 && got.total === await total(`format=${encodeURIComponent(t.format)}&currency=${encodeURIComponent(t.currency)}`) && got.transactions.every((x) => x.format === t.format && x.currency === t.currency), "the server filtered");
    // pages of 2, so that a second page exists whatever is stored
    const small = async (route) => { const u = new URL(route.request().url()); u.searchParams.set("limit", "2"); await route.continue({url: u.href}); };
    await page.route(/\/api\/v2\/transactions\?/, small);
    try {
      await page.reload();
      await page.waitForFunction(() => document.querySelectorAll("#tx-table [data-txn]").length === 2);
      await page.click("#tx-next");
      await page.waitForFunction(() => /offset=2/.test(location.hash) && /^3 to/.test(document.querySelector("#tx-pager").textContent));
      const state = () => page.evaluate(() => [location.hash, ...["format", "currency"].map((n) => document.querySelector(`#tx-form [name=${n}]`).value), document.querySelector("#tx-table th:has([data-sort=risk])").ariaSort,
        ...[...document.querySelectorAll("#tx-table [data-txn]")].map((a) => a.dataset.txn)].join("|"));
      const back = () => page.waitForFunction(() => /^3 to/.test(document.querySelector("#tx-pager")?.textContent ?? ""));
      const was = await state();
      assert(was.includes("|descending|") && was.includes(t.format), was);
      await page.reload();
      await back();
      assert(await state() === was, `after a reload: ${await state()} was ${was}`);
      await page.locator("#tx-table [data-txn]").first().click();
      await page.waitForSelector(".risk-box");
      await page.goBack();
      await back();
      assert(await state() === was, `after Back: ${await state()} was ${was}`);
      await page.selectOption("#tx-form [name=band]", "allow");
      await page.click("#tx-form [type=submit]");
      await page.waitForFunction(() => /band=allow/.test(location.hash));
      assert(!/offset/.test(await page.evaluate(() => location.hash)) && /sort=risk/.test(await page.evaluate(() => location.hash)), "a new filter starts at the first page and keeps the sort");
    } finally { await page.unroute(/\/api\/v2\/transactions\?/, small); }
  });

  await check("transactions: a page past the end says so and links to the last one; the pager waits for the answer; assessed rows are Demo here", async () => {
    await page.goto(BASE + "/app?past=1#/transactions?offset=5000");
    await page.waitForSelector("#tx-table >> text=There is no such page");
    assert(!(await page.isVisible("#tx-pager")), "no nonsense counts");
    await page.click("#tx-last");
    await page.waitForSelector("#tx-table [data-txn]");
    assert(await page.locator("#tx-next[disabled]").count() === 1, "the last page");
    let release;
    const held = new Promise((r) => { release = r; }), slow = async (route) => { await held; await route.continue(); };
    await page.route(/\/api\/v2\/transactions\?/, slow);
    try {
      await page.click("#tx-table [data-sort=risk]");
      await page.waitForSelector("#tx-table[aria-busy=true]");
      assert(await page.locator("#tx-pager button:not([disabled])").count() === 0, "the pager is off while a page loads");
      release();
      await page.waitForSelector("#tx-table[aria-busy=false]");
    } finally { release(); await page.unroute(/\/api\/v2\/transactions\?/, slow); }
    await page.goto(BASE + "/app?past=2#/transactions?source=assess");
    await page.waitForSelector("#tx-table [data-txn]");
    await page.waitForFunction(() => [...document.querySelectorAll("#tx-table tbody tr")].every((r) => r.querySelector(".p-demo")));
  });

  await check("transactions: an answer to an earlier search that arrives late is dropped", async () => {
    await page.goto(BASE + "/app?late=1#/transactions");
    await page.waitForSelector("#tx-table tbody tr a");
    let release;
    const held = new Promise((r) => { release = r; }), slow = async (route) => { await held; await route.continue(); };
    await page.route(/\/api\/v2\/transactions\?.*sort=risk/, slow);
    try {
      await page.click("#tx-table [data-sort=risk]");
      await page.waitForFunction(() => /sort=risk/.test(location.hash));
      const j = await txSort("amount", "desc");
      const late = page.waitForResponse((x) => /sort=risk/.test(x.url()));
      release();
      await late;
      await page.waitForTimeout(200);
      const ids = await page.locator("#tx-table [data-txn]").evaluateAll((a) => a.map((x) => x.dataset.txn));
      assert(ids.join() === j.transactions.map((x) => x.id).join() && await page.getAttribute("#tx-table", "aria-busy") === "false", "the later search stays");
    } finally { release(); await page.unroute(/\/api\/v2\/transactions\?.*sort=risk/, slow); }
  });

  await check("transactions: scoring a payment shows the cascade stages and features; Assess answers with the context layer", async () => {
    await page.goto(BASE + "/app#/transactions");
    await page.waitForSelector("#tx-score-form");
    const fill = async (acct) => { for (const [n, v] of [["from_account", "SMK" + acct], ["to_account", "SMKP" + acct], ["amount_paid", "42"]]) await page.fill(`#tx-score-form [name=${n}]`, v); };
    await page.click("#tx-score");
    await page.waitForSelector("#tx-score-err >> text=Payer account is needed.");
    await fill("1");
    const [r] = await Promise.all([page.waitForResponse((x) => /\/api\/v2\/payment$/.test(x.url())), page.click("#tx-score")]);
    assert(r.status() === 200, "score status " + r.status());
    await page.waitForSelector("#tx-score-out .stages");
    let t = await page.textContent("#tx-score-out");
    for (const x of ["Scored", "L1 gatekeeper", "L2 XGBoost", "Served risk", "Features at scoring time (31)"]) assert(t.includes(x), "score missing: " + x);
    await fill("2");
    const [r2] = await Promise.all([page.waitForResponse((x) => /\/api\/v2\/assess$/.test(x.url())), page.click("#tx-assess")]);
    assert(r2.status() === 200, "assess status " + r2.status());
    await page.waitForSelector("#tx-score-out >> text=Assessed");
    t = await page.textContent("#tx-score-out");
    assert(t.includes("context band") && t.includes("does not return the feature values"), "assess output: " + t.slice(0, 200));
    await page.fill("#tx-score-form [name=amount_paid]", "-3");
    await page.click("#tx-score");
    await page.waitForSelector("#tx-score-err >> text=above 0");
    assert(await page.locator("#main [style]").count() === 0, "style attributes");
  });

  await check("transactions: Assess sends the optional message, consent and session signals, and refuses a message without consent", async () => {
    await page.goto(BASE + "/app#/transactions");
    await page.waitForSelector("#tx-score-form");
    assert(/no money moves/.test(await page.textContent("#main")), "says it moves no money");
    for (const [n, v] of [["from_account", "SMK3"], ["to_account", "SMKP3"], ["amount_paid", "95000"]]) await page.fill(`#tx-score-form [name=${n}]`, v);
    assert(!(await page.isVisible("#tx-more [name=message]")), "signals are folded");
    await page.click("#tx-more summary");
    await page.fill("#tx-more [name=message]", "Your account is blocked. Share your screen and send the OTP now.");
    await page.click("#tx-assess");
    await page.waitForSelector("#tx-score-err >> text=consent");
    for (const n of ["consent", "remote_access_app", "screen_share"]) await page.check(`#tx-more [name=${n}]`);
    await page.fill("#tx-more [name=call_minutes]", "12");
    const [q] = await Promise.all([page.waitForRequest((x) => /\/api\/v2\/assess$/.test(x.url())), page.click("#tx-assess")]);
    const b = q.postDataJSON();
    assert(b.consent === true && /blocked/.test(b.message) && JSON.stringify(b.session) === '{"remote_access_app":true,"screen_share":true,"call_minutes":12}', JSON.stringify(b));
    assert((await q.response()).status() === 200, "assess status");
    await page.waitForSelector("#tx-ctx >> text=session:");
  });

  await check("transactions: a live event's received time, model decision, context band and identity check are shown; others say not available", async () => {
    const id = (await (await page.request.get(BASE + "/api/v2/transactions?source=assess&limit=1")).json()).transactions[0].id;
    await page.goto(BASE + "/app#/transactions/" + id);
    await page.waitForSelector(".risk-box");
    const facts = async () => Object.fromEntries(await page.locator(".txd dl.kv").first().evaluate((dl) => [...dl.querySelectorAll("dt")].map((d) => [d.textContent, d.nextElementSibling.textContent])));
    for (const k of ["Received", "Payment model decision", "Context band", "Account-takeover check"]) assert((await facts())[k] === "not available", k);
    // a demo server refuses the signed webhook, so the live fields are added to a stored answer
    const mock = async (route) => { const r = await route.fetch(), j = await r.json(); Object.assign(j.transaction, {received_at: "2026-01-01T00:00:00Z", payment_decision: "Approve", context_band: "high", account_takeover: {decision: "challenge", decision_id: "d1", risk_score: 0.5, raised: true}}); await route.fulfill({response: r, json: j}); };
    await page.route("**/api/v2/transactions/" + id, mock);
    try {
      await page.reload();
      await page.waitForSelector(".risk-box");
      const f = await facts();
      assert(f["Received"] === "2026-01-01T00:00:00Z" && f["Payment model decision"] === "Approve" && f["Context band"] === "high" && /challenge.*0\.500.*raised/.test(f["Account-takeover check"]), JSON.stringify(f));
    } finally { await page.unroute("**/api/v2/transactions/" + id, mock); }
  });

  await check("transactions: the batch upload is refused in demo mode and the page shows the server's refusal", async () => {
    await page.goto(BASE + "/app#/transactions");
    await page.waitForSelector("#tx-batch");
    assert((await page.textContent("#tx-batch-demo")).includes("demo_mode_ingress_refused"), "demo note");
    await page.click("#tx-batch [type=submit]");
    await page.waitForSelector("#tx-batch-out >> text=Choose a CSV file first.");
    const head = "timestamp,from_bank,from_account,to_bank,to_account,amount_paid,payment_currency,payment_format";
    await page.setInputFiles("#tx-batch [name=csv]", {name: "bad.csv", mimeType: "text/csv", buffer: Buffer.from(head + "\n")});
    await page.click("#tx-batch [type=submit]");
    await page.waitForSelector("#tx-batch-out >> text=no payment");
    await page.setInputFiles("#tx-batch [name=csv]", {name: "p.csv", mimeType: "text/csv", buffer: Buffer.from(head + "\n2026-12-07 10:00,011,A1,0300,B1,10,US Dollar,Wire\n")});
    const n0 = errors.length;
    const [r] = await Promise.all([page.waitForResponse((x) => /\/api\/v2\/payments\/batch$/.test(x.url())), page.click("#tx-batch [type=submit]")]);
    assert(r.status() === 403, "batch status " + r.status());
    await page.waitForSelector("#tx-batch-out .msg.err");
    assert(/demo mode/.test(await page.textContent("#tx-batch-out")), "refusal text: " + await page.textContent("#tx-batch-out"));
    assert(/does not take in real payment data.*403 demo_mode_ingress_refused/.test(await page.textContent("#tx-batch-out")) && !/role/.test(await page.textContent("#tx-batch-out .msg.err")), "a rule of the server, not the role: " + await page.textContent("#tx-batch-out"));
    errors.length = n0;
  });

  await check("transactions: links in the alert and network views open in the app, not as raw JSON", async () => {
    const pages = ctx.pages().length;
    await page.goto(BASE + "/app#/alerts");
    await page.waitForSelector('#al-table a[href^="#/transactions/"]');
    assert(await page.locator('#main a[href^="/api/"]').count() === 0, "raw /api links in alerts");
    await page.locator('#al-table a[href^="#/transactions/"]').first().click();
    await page.waitForSelector(".risk-box");
    await page.goto(BASE + "/app#/network?account=MULE01&bank=0200");
    await page.waitForFunction(() => document.querySelector("#nw-graph")?._cyreg?.cy?.edges(".pay").length > 0);
    await page.click(".nw-list summary");
    await page.locator("#nw-table [data-edge]").first().click();
    await page.waitForSelector("#nw-ev-txn a");
    assert(await page.locator('#main a[href^="/api/"]').count() === 0, "raw /api links in network");
    await page.click("#nw-ev-txn a");
    await page.waitForSelector(".risk-box");
    assert(ctx.pages().length === pages, "a new tab was opened");
  });

  await check("transactions: parallel payments get one aggregated edge label", async () => {
    await page.goto(BASE + "/app#/network?account=MULE01&bank=0200");
    await page.waitForFunction(() => document.querySelector("#nw-graph")?._cyreg?.cy?.edges(".pay").length > 0);
    const labels = await cyEval((cy) => cy.edges(".pay").filter((e) => e.target().id() === "account:0300:COLL01").map((e) => e.data("label")));
    assert(labels.length > 1 && labels.filter(Boolean).length === 1 && /^\d+ payments/.test(labels.find(Boolean)), JSON.stringify(labels));
  });

  let caseId;
  const ws = async (id) => { await page.goto(BASE + "/app#/investigations/" + id); await page.waitForSelector(".ws"); };
  await check("investigations: Open investigation from the alert drawer goes to the new case", async () => {
    await who("analyst");
    await page.goto(BASE + "/app#/alerts");
    await page.waitForSelector("#al-table tbody [data-open]");
    const free = await page.locator("#al-table tbody tr").evaluateAll((trs) => trs.filter((t) => !t.querySelector(".pill.plain.small")).map((t) => t.dataset.id));
    assert(free.length >= 1, "need an alert outside an investigation");
    await page.click(`[data-open="${free[0]}"]`);
    await page.click("#al-open-inv");
    await page.waitForSelector("dialog[open]");
    await page.fill("dialog [name=title]", "Smoke test <i>case</i>");
    await page.click("dialog [type=submit]");
    await page.waitForFunction(() => /^#\/investigations\/INV-\d+$/.test(location.hash) && document.querySelector(".ws"), null, {timeout: 10000});
    caseId = (await page.evaluate(() => location.hash)).split("/").pop();
    assert(await page.locator(".ws h2 i").count() === 0 && (await page.textContent("#ws-h")).includes("<i>case</i>"), "title escaped");
  });

  await check("investigations: the workspace renders every panel", async () => {
    await ws(caseId);
    for (const h of ["Alerts and their payments", "Network excerpt", "Timeline", "Audit history", "Actions", "Analyst comments", "Evidence and attachments"]) {
      assert(await page.locator(".ws h2", {hasText: h}).count() === 1, "panel: " + h);
    }
    assert(await page.locator('#ws-accounts a[href^="#/network?"]').count() >= 2, "network excerpt lists the case's accounts");
    const t = await page.textContent(".ws");
    for (const s of ["due in", "case: opened", "payment", "ledger chain valid", "four-eyes"]) assert(t.includes(s), "missing: " + s);
    assert(await page.locator('.ws a[href^="#/transactions/"]').count() > 0, "transaction links");
    // every ledger entry of the case's alerts is listed, not only the first one per alert
    const ids = new Set((await (await page.request.get(BASE + "/api/v2/investigations/" + caseId)).json()).alerts.map((a) => a.alert_id));
    const t1 = await page.request.post(BASE + `/api/v2/alerts/${[...ids][0]}/triage`, {headers: {"X-Analyst-Key": (await who("analyst")).key, "X-Nonce": "smoke-" + Date.now(), "content-type": "application/json"},
      data: {comment: "Smoke: second ledger entry for this alert"}});
    assert(t1.ok(), "triage: " + t1.status());
    await page.reload(); // the same address again would not reload the page
    await page.waitForSelector(".ws");
    let entries = [], p = await (await page.request.get(BASE + "/api/v2/audit")).json();
    for (entries = p.entries; p.next != null; entries = p.entries.concat(entries)) p = await (await page.request.get(BASE + "/api/v2/audit?before=" + p.next)).json();
    const want = entries.filter((e) => e.case_id === caseId || ids.has(e.alert_id)).map((e) => `${e.seq}-${e.hash.slice(0, 8)}`);
    assert(entries.filter((e) => ids.has(e.alert_id)).length > ids.size, "need an alert with more than one ledger entry");
    await page.waitForFunction((n) => document.querySelectorAll('.ws tr[data-focus^="ledger-"]').length === n, want.length, {timeout: 10000}); // the ledger renders after the case
    const shown = await page.locator('.ws tr[data-focus^="ledger-"]').evaluateAll((trs) => trs.map((t) => t.dataset.focus.slice(7)));
    assert(JSON.stringify(shown) === JSON.stringify(want), `audit history shows ${shown.length} of ${want.length} entries`);
  });

  await check("investigations: the two steps of a closure are in the head of the case, and the timeline comes before the evidence", async () => {
    await ws(caseId);
    const steps = await page.locator(".answer .close-box .stages li").allTextContents();
    assert(steps.length === 2 && /One person asks/.test(steps[0]) && /A different person decides/.test(steps[1]), "steps " + steps.join(" | "));
    assert(await page.evaluate(() => !!(document.querySelector("#ws-t").compareDocumentPosition(document.querySelector("#ws-e")) & 4)), "the timeline comes first");
    const days = await page.locator(".tl.spine .tl-day h3").allTextContents();
    assert(days.length > 0 && days.every((d) => /^\d{4}-\d\d-\d\d$/.test(d)) && new Set(days).size === days.length, "each day once: " + days.join(", "));
  });

  await check("investigations: an analyst adds a comment (escaped) and takes the case", async () => {
    const me = await who("analyst");
    await ws(caseId);
    await page.fill('[data-act="comment"] textarea', "Payee looks like a <b>collector</b>");
    await page.click('[data-act="comment"] [type=submit]');
    await page.waitForFunction(() => document.querySelector("#ws-comments")?.textContent.includes("<b>collector</b>"), null, {timeout: 10000});
    assert(await page.locator("#ws-comments b", {hasText: "collector"}).count() === 0, "comment HTML not escaped");
    await page.selectOption('[data-act="assign"] select', me.name);
    await page.click('[data-act="assign"] [type=submit]');
    await page.waitForFunction((n) => document.querySelector(".ws-kv dd")?.textContent.includes(n), me.name, {timeout: 10000});
    const other = await page.locator('[data-act="assign"] option', {hasText: "(analyst)"}).evaluateAll((os, n) => os.map((o) => o.value).find((v) => v !== n), me.name);
    await page.selectOption('[data-act="assign"] select', other);
    await page.click('[data-act="assign"] [type=submit]');
    await page.waitForSelector("#ws-msg .msg.err");
    assert((await page.textContent("#ws-msg")).includes("Not allowed for this role"), await page.textContent("#ws-msg"));
    assert(await page.locator(".tl", {hasText: "case: comment"}).count() === 1, "comment in the timeline");
  });

  await check("investigations: four-eyes close (A requests, approve blocked for A, allowed for B) and supervisor reopen", async () => {
    const a = await who("analyst", 0);
    await ws(caseId);
    await page.fill('[data-act="request_close"] textarea', "Reviewed: forwarding pattern documented");
    await page.click('[data-act="request_close"] [type=submit]');
    await page.waitForSelector('[data-do="approve_close"]', {timeout: 10000});
    assert(await page.locator('[data-do="approve_close"][disabled]').count() === 1, "approve not disabled for the requester");
    assert((await page.textContent("#ws-4eyes")).includes("cannot decide it"), "rule shown");
    const r = await page.request.post(BASE + `/api/v2/investigations/${caseId}/actions`, {headers: {"X-Analyst-Key": a.key, "X-Nonce": "smoke-" + Date.now(), "content-type": "application/json"},
      data: {action: "approve_close"}});
    assert(r.status() === 400 && /four-eyes/.test(await r.text()), "server allowed the requester: " + r.status());
    const b = await who("analyst", 1);
    assert(b.name !== a.name, "two analysts");
    await page.waitForSelector('[data-do="approve_close"]:not([disabled])');
    await page.click('[data-do="approve_close"]');
    await page.waitForSelector('[data-do="reopen"]', {timeout: 10000});
    assert((await page.textContent(".close-box")).includes(`approved by ${b.name}`), "approved by B");
    assert(await page.locator('[data-do="reopen"][disabled]').count() === 1, "reopen disabled for an analyst");
    await who("supervisor");
    await page.waitForSelector('[data-do="reopen"]:not([disabled])');
    await page.click('[data-do="reopen"]');
    await page.waitForSelector('[data-act="request_close"]', {timeout: 10000});
    const audit = await page.locator(".ws table").last().textContent();
    for (const s of ["request close", "approve close", "reopen"]) assert(audit.includes(s), "audit: " + s);
  });

  await check("investigations: maker-checker close, B rejects A's request, then B approves a second request", async () => {
    const a = await who("analyst", 0);
    await ws(caseId);
    await page.fill('[data-act="request_close"] textarea', "Second request");
    await page.click('[data-act="request_close"] [type=submit]');
    await page.waitForSelector('[data-do="reject_close"]', {timeout: 10000});
    assert(await page.locator('[data-do="reject_close"][disabled]').count() === 1, "reject not disabled for the requester");
    const b = await who("analyst", 1);
    assert(b.name !== a.name, "two analysts");
    await page.waitForSelector('[data-do="reject_close"]:not([disabled])');
    assert(await page.locator("#ws-4eyes").count() === 0, "rule warning shown to the checker");
    await page.click('[data-do="reject_close"]');
    await page.waitForSelector('[data-act="request_close"]', {timeout: 10000});
    assert((await page.locator(".ws table").last().textContent()).includes("reject close"), "audit: reject close");
    assert((await page.textContent(".close-box")).includes(`rejected by ${b.name}`), "the refused request stays on show: " + await page.textContent(".close-box"));
  });

  await check("assistant: Ask Copilot is offered because /api/v2/ai/status exists, and says AI is not configured on this server", async () => {
    const st = await page.request.get(BASE + "/api/v2/ai/status");
    assert(st.status() === 200 && (await st.json()).configured === false, `status ${st.status()}: the demo server must have no AI keys`);
    await page.goto(BASE + "/app#/assistant/" + caseId);
    await page.waitForSelector("#as-pick");
    await page.waitForSelector("#as-copilot");
    assert((await page.textContent("#as-copilot-note")).includes("AI not configured"), "not-configured note");
    assert(await page.locator("#as-copilot-open").isEnabled(), "button enabled");
  });

  // UI-13: the copilot panel and the AI settings page; the demo server has no AI keys, so a real answer cannot stream here
  const benign = (list) => list.filter((e) => !/status of (401|403|400|404|409|422|503)/.test(e));
  await check("copilot: opens from the top bar, section H and the shortcut; says AI is not configured; a question gets the 503 message", async () => {
    errors.length = 0;
    await page.goto(BASE + "/app#/alerts");
    await page.waitForSelector("#ask-copilot");
    assert(await page.locator("#copilot").count() === 0, "panel closed at first");
    await page.click("#ask-copilot");
    await page.waitForSelector("#copilot");
    assert(await page.evaluate(() => document.activeElement.id === "cp-input"), "focus moves to the question box");
    await page.waitForSelector("#cp-off");
    assert((await page.textContent("#cp-off")).includes("AI is not configured. An administrator must add provider keys."), "status banner");
    await page.fill("#cp-input", "Why was this flagged?");
    await page.click("#cp-send");
    await page.waitForSelector('.cp-err[data-kind="not_configured"]');
    assert((await page.textContent(".cp-err")).includes("An administrator must add provider keys"), "503 message");
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 0, `page scrolls sideways by ${over}px`);
    await page.click("#cp-close");
    assert(await page.locator("#copilot").count() === 0, "closed");
    await page.keyboard.press("Control+Shift+K");
    await page.waitForSelector("#copilot");
    await page.keyboard.press("Escape");
    assert(await page.locator("#copilot").count() === 0, "Escape closes it");
    await page.goto(BASE + "/app#/assistant/" + caseId);
    await page.click("#as-copilot-open");
    await page.waitForSelector("#copilot");
    assert(await page.locator("#main [style], #copilot [style]").count() === 0, "style attributes");
    await page.click("#cp-close");
    assert(benign(errors).length === 0, benign(errors).join(" | "));
    errors.length = 0; // the refused and intercepted answers above are logged by the browser as failed loads
  });

  await check("copilot: a streamed answer shows typed statements, numbered citations, what I looked at, provider and model", async () => {
    errors.length = 0;
    const sse = (e, d) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`;
    const body = [
      sse("meta", {run_id: "r1", conversation_id: "conv-1", provider: "anthropic", model: "claude-opus-5-5", model_version: "v", task: "copilot"}),
      sse("tool_call", {id: "t1", name: "api_get", args: {path: "/v2/alerts/A00001/evidence"}}),
      sse("tool_result", {id: "t1", ok: true, summary: "GET /v2/alerts/A00001/evidence: HTTP 200, 90 bytes", refs: ["A00001", "ev-9"]}),
      sse("delta", {text: "Held for two reasons."}),
      sse("statement", {id: "s1", type: "observed_fact", text: "Sent to a new payee.", sources: ["ev-9"]}),
      sse("statement", {id: "s2", type: "model_output", text: "Scored 0.91 <img src=x onerror=alert(1)>.", sources: ["A00001", "ev-9"]}),
      sse("statement", {id: "s3", type: "recommendation", text: "Call the customer.", sources: ["A00001"]}),
      sse("usage", {input_tokens: 10, output_tokens: 5, tool_calls: 1}),
      sse("done", {ledger_seq: 1, output_sha256: "x", conversation_id: "conv-1", statements: 3, statements_dropped: 0}),
    ].join("");
    const bodies = [];
    await page.route("**/api/v2/ai/copilot", (rt) => { bodies.push(rt.request().postDataJSON()); rt.fulfill({status: 200, contentType: "text/event-stream", body}); });
    await page.goto(BASE + "/app#/assistant/" + caseId);
    await page.click("#ask-copilot");
    await page.click("#cp-new"); // the earlier check's question is still in the conversation
    assert(await page.locator(".cp-turn").count() === 0, "New clears the conversation");
    await page.fill("#cp-input", "Why?");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".cp-statements li");
    assert(await page.locator(".cp-statements li").count() === 3, "three statements");
    assert((await page.locator(".cp-statements .nb").allTextContents()).join("|") === "Fact|Model output|Recommendation", "statement types");
    const cites = await page.locator(".cp-cites a").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
    assert(cites.join(" ") === "#/transactions/ev-9 #/alerts/A00001", "citation links: " + cites);
    assert(await page.locator(".cp-statements li:nth-child(2) .cp-ref").count() === 2, "second statement cites two sources");
    assert((await page.textContent(".cp-looked summary")).includes("What I looked at (1)"), "tool list");
    assert((await page.textContent("#cp-model")).includes("anthropic · claude-opus-5-5"), "provider and model");
    assert(await page.locator(".cp-statements img").count() === 0, "model text rendered as markup");
    assert((await page.textContent(".cp-statements")).includes("<img src=x"), "model text shown as text");
    assert(bodies[0].context.page === "assistant" && bodies[0].context.selection.id === caseId && bodies[0].context.selection.kind === "case", "context " + JSON.stringify(bodies[0]));
    await page.fill("#cp-input", "And the payee?");
    await page.click("#cp-send");
    await page.waitForFunction(() => document.querySelectorAll(".cp-turn").length === 2 && document.querySelectorAll(".cp-turn[data-status=done]").length === 2);
    assert(bodies[1].conversation_id === "conv-1", "follow-up keeps the conversation");
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 0, `page scrolls sideways by ${over}px`);
    await page.unroute("**/api/v2/ai/copilot");
    await page.click("#cp-close");
    assert(benign(errors).length === 0, benign(errors).join(" | "));
    errors.length = 0; // the refused and intercepted answers above are logged by the browser as failed loads
  });

  // UI-14: agent investigation runs. The demo server has no AI keys, so the run API is mocked with page.route; the not-configured
  // state is checked against the real server.
  await check("agent run: the case view offers it with the case pre-filled, and the read-only note is always shown", async () => {
    await page.goto(BASE + "/app#/investigations/" + caseId);
    await page.waitForSelector("#ws-agent");
    await page.click("#ws-agent");
    await page.waitForSelector("#ar-objective");
    assert(page.url().includes("view=agent") && page.url().includes("case=" + encodeURIComponent(caseId)), "url " + page.url());
    assert((await page.textContent("#ar-h")).includes("Agent investigation"), "heading");
    assert((await page.textContent("label[for=ar-objective]")).includes(caseId), "case pre-filled");
    assert((await page.textContent("#ar-note")).trim() === "The agent can only read. It cannot approve, block or release payments, or close cases. Approving a proposal gives you the exact request to perform yourself.", "note");
    await page.goto(BASE + "/app#/assistant");
    await page.waitForSelector("#as-agent");
    await page.click("#as-agent");
    await page.waitForSelector("#ar-objective");
  });

  await check("agent run: without AI keys the page says not configured, and starting a run shows the 503 message", async () => {
    errors.length = 0;
    await page.goto(BASE + "/app#/assistant?view=agent&case=" + encodeURIComponent(caseId));
    await page.waitForSelector("#ar-off");
    assert((await page.textContent("#ar-off")).includes("AI is not configured"), "banner");
    await who("analyst");
    await page.waitForSelector("#ar-objective");
    await page.fill("#ar-objective", "Look into this case");
    await page.click("#ar-start");
    await page.waitForSelector('#ar-err[data-kind="not_configured"]');
    assert((await page.textContent("#ar-err")).includes("An administrator must add provider keys"), "503 message");
    assert(await page.locator("#main [style]").count() === 0, "style attributes");
    assert(benign(errors).length === 0, benign(errors).join(" | "));
    errors.length = 0;
  });

  await check("agent run (mocked API): plan, steps, a checkpoint, same_analyst, approve returns the request, perform, cited summary", async () => {
    errors.length = 0;
    const base = {run_id: "run-1", objective: "Look into this case", case_id: caseId, created_by: "demo", created_at: "t", updated_at: "t",
      plan: [{intent: "Load the alert", tool: "api_get"}, {intent: "Expand the network", tool: "api_get"}, {intent: "Propose a case", tool: "propose_action"}, {intent: "Summarise", tool: "finish"}],
      limits: {max_steps: 20, max_tool_calls: 40, run_tokens: 200000, steps_per_advance: 5, advance_seconds: 60},
      usage: {input_tokens: 1200, output_tokens: 300, model_calls: 2, tool_calls: 2}, provenance: {plan: {ledger_seq: 7, output_sha256: "x"}}, error: null, checkpoints: [], summary: {statements: []}};
    const s1 = {n: 1, tool: "api_get", args: {path: "/v2/alerts/A00001"}, ok: true, refs: ["A00001"]};
    const s2 = {n: 2, tool: "api_get", args: {path: "/v2/graph"}, ok: true, refs: ["GET /v2/graph"]};
    const request = {method: "POST", path: "/api/v2/investigations", body: {title: "APP fraud <b>x</b>", alert_ids: ["A00001"]}};
    const cp = (status) => ({id: "c1", kind: "open_case", detail: "Open a case for the ring", status, request, decided_by: status === "pending" ? null : "other",
      ...(marked ? {performed_at: "2026-12-08T07:00:00Z", performed_by: "demo"} : {})});
    let marked = false;
    let phase = "planned", approveFails = true, advances = 0;
    const log = [];
    const view = () => ({
      planned: {...base, status: "planned", steps: []},
      running1: {...base, status: "running", steps: [s1]},
      waiting: {...base, status: "awaiting_approval", steps: [s1, s2], checkpoints: [cp("pending")]},
      approved: {...base, status: "running", steps: [s1, s2], checkpoints: [cp("approved")]},
      done: {...base, status: "completed", steps: [s1, s2], checkpoints: [cp("approved")], summary: {statements: [
        {id: "s1", type: "observed_fact", text: "The alert was held.", sources: ["A00001"]},
        {id: "s2", type: "interpretation", text: "A ring <img src=x onerror=alert(1)> fits.", sources: ["GET /v2/graph", "A00001"]},
        {id: "s3", type: "recommendation", text: "Open a case.", sources: ["GET /v2/graph"]}]}},
    }[phase]);
    const json = (rt, status, body) => rt.fulfill({status, contentType: "application/json", body: JSON.stringify(body)});
    await page.route("**/api/v2/ai/status", (rt) => json(rt, 200, {configured: true, providers: ["anthropic"], routes: {investigation: ["anthropic:claude-opus-5-5"]}, errors: [], profiles: {}, registry: []}));
    await page.route(/\/api\/v2\/ai\/runs(\/.*)?$/, (rt) => {
      const req = rt.request(), p = new URL(req.url()).pathname.replace("/api/v2/ai/runs", "");
      log.push(`${req.method()} ${p || "/"}`);
      if (req.method() === "POST" && p === "") { log.push(JSON.stringify(req.postDataJSON())); return json(rt, 200, view()); }
      if (req.method() === "GET") return json(rt, 200, view());
      if (p.endsWith("/advance")) { advances++; phase = advances === 1 ? "running1" : advances === 2 ? "waiting" : "done"; return json(rt, 200, view()); }
      if (p.endsWith("/approve")) {
        if (approveFails) { approveFails = false; return json(rt, 409, {detail: {code: "same_analyst", message: "maker-checker"}}); }
        phase = "approved"; return json(rt, 200, {run_id: "run-1", status: "running", checkpoint: cp("approved"), executed: false, request, note: "n"});
      }
      if (p.endsWith("/performed")) { marked = true; log.push("performed"); return json(rt, 200, {run_id: "run-1", status: "running", checkpoint: cp("approved"), executed: false}); }
      return json(rt, 404, {detail: "unmocked " + p});
    });
    let performed = null;
    await page.route("**/api/v2/investigations", (rt) => { if (rt.request().method() !== "POST") return rt.fallback(); performed = {body: rt.request().postDataJSON(), nonce: rt.request().headers()["x-nonce"]}; json(rt, 200, {case_id: "INV-NEW"}); });
    await page.goto(BASE + "/app#/assistant?view=agent&case=" + encodeURIComponent(caseId));
    await who("analyst");
    await page.waitForSelector("#ar-objective");
    await page.fill("#ar-objective", "Look into this case");
    await page.click("#ar-start");
    // create: the plan shows, with the case id sent
    await page.waitForSelector(".ar-step");
    assert(log.includes(JSON.stringify({objective: "Look into this case", case_id: caseId})), "create body " + log.join(" | "));
    assert(page.url().includes("run=run-1"), "run id in the url");
    assert(await page.locator(".ar-step").count() === 4, "four plan lines");
    // auto-advance: a step completes, then a checkpoint appears and the loop stops
    await page.waitForSelector('[data-checkpoint="c1"][data-status="pending"]', {timeout: 15000});
    assert(await page.locator('.ar-step[data-state="done"]').count() === 2, "two steps done");
    assert((await page.textContent(".ar-step code")).trim() === "GET /api/v2/alerts/A00001", "tool shown");
    assert((await page.locator(".ar-step .ar-refs a").first().getAttribute("href")) === "#/alerts/A00001", "ref links to the alert");
    assert((await page.textContent("#ar-status")).includes("Awaiting approval"), "status pill");
    assert((await page.textContent('[data-checkpoint="c1"]')).includes("POST /api/v2/investigations"), "proposed request shown");
    assert(await page.locator('[data-checkpoint="c1"] pre b').count() === 0 && (await page.textContent('[data-checkpoint="c1"] pre')).includes("<b>x</b>"), "request text rendered as markup");
    assert((await page.textContent("#ar-live")).includes("Waiting for a checkpoint decision"), "live region says why it stopped");
    assert((await page.textContent("#ar-model")).includes("anthropic:claude-opus-5-5"), "model");
    assert((await page.locator("#ar-model").locator("xpath=preceding-sibling::dt[1]").textContent()) === "Configured route", "configured route label without provenance");
    const before = advances;
    await page.waitForTimeout(600);
    assert(advances === before, "no advance while awaiting approval");
    // same analyst
    await page.click('button[aria-label="Approve checkpoint c1"]');
    await page.waitForSelector('#ar-err[data-kind="same_analyst"]');
    assert((await page.textContent("#ar-err")).includes("A different analyst must approve"), "same_analyst message");
    // approve returns the request; nothing is sent until the analyst performs it
    await page.click('button[aria-label="Approve checkpoint c1"]');
    await page.waitForSelector('button[aria-label="Perform this action for checkpoint c1"]');
    assert(performed === null, "approve did not send the request");
    await page.click('button[aria-label="Perform this action for checkpoint c1"]');
    // a confirm step first: still nothing sent, and the button is gone so it cannot be pressed twice
    await page.waitForSelector('button[aria-label="Send the request for checkpoint c1"]');
    assert(performed === null && await page.locator('button[aria-label="Perform this action for checkpoint c1"]').count() === 0, "confirm before sending");
    await page.click('button[aria-label="Send the request for checkpoint c1"]');
    await page.waitForSelector('[data-checkpoint="c1"] .msg.ok');
    await page.waitForSelector('[data-checkpoint="c1"] [data-performed="true"]');
    assert((await page.textContent('[data-checkpoint="c1"]')).includes("Performed by demo at 2026-12-08T07:00:00Z"), "performed by and at");
    assert(log.includes("performed") && await page.locator('[data-checkpoint="c1"] button[aria-label^="Perform"], [data-checkpoint="c1"] button[aria-label^="Send"]').count() === 0, "recorded, button hidden");
    assert(performed && performed.nonce && performed.body.alert_ids[0] === "A00001", "performed with a nonce: " + JSON.stringify(performed));
    // the loop resumes after the decision and the run completes with a cited summary
    await page.waitForSelector(".cp-statements li", {timeout: 15000});
    assert((await page.locator(".cp-statements .nb").allTextContents()).join("|") === "Fact|Interpretation|Recommendation", "statement types");
    assert(await page.locator(".cp-statements img").count() === 0, "model text rendered as markup");
    const cites = await page.locator(".cp-cites a").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
    assert(cites.join(" ") === "#/alerts/A00001", "citations " + cites);
    assert((await page.textContent("#ar-status")).includes("Completed"), "completed");
    assert(await page.locator("#ar-advance").isDisabled() && await page.locator("#ar-cancel").isDisabled(), "controls off when finished");
    assert(await page.locator("#main [style]").count() === 0, "style attributes");
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 0, `page scrolls sideways by ${over}px`);
    await page.unroute(/\/api\/v2\/ai\/runs(\/.*)?$/);
    await page.unroute("**/api/v2/ai/status");
    await page.unroute("**/api/v2/investigations");
    assert(benign(errors).length === 0, benign(errors).join(" | "));
    errors.length = 0;
  });

  await check("ai settings: section L shows not configured, no key field, and the revision conflict and demo refusal come through", async () => {
    errors.length = 0;
    await page.goto(BASE + "/app#/ai-settings");
    await page.waitForSelector("#ai-state");
    assert((await page.textContent("#ai-state")).includes("AI is not configured."), "not configured");
    assert((await page.textContent("#ai-state")).includes("environment variables"), "keys are env variables");
    assert((await page.textContent("#ai-state .answer-v")) === "Not configured" && (await page.textContent("#ai-state")).includes("Needs AI, so off now"), "the state is the page's answer");
    assert(await page.locator('#main input[type=password], #main input[name*=key i]').count() === 0, "no key input");
    assert((await page.locator('tr[data-provider="anthropic"]').textContent()).includes("not configured"), "provider row");
    assert(await page.locator("#main table").count() >= 2 && (await page.locator("#ai-cap-h").count()) === 1, "capability matrix");
    await page.waitForSelector("#ai-cfg-err");
    assert((await page.textContent("#ai-cfg-err")).includes("supervisor key"), "asks for a supervisor key");
    // the editor with a canned supervisor config: a stale write is a 409, the public demo refuses with 403
    const cfg = {revision: 3, routes: {reasoning: ["anthropic:claude-opus-5-5"]}, store: "memory", persisted: false, note: "no Redis store"};
    let put = 0;
    await page.route("**/api/v2/ai/config", (rt) => {
      if (rt.request().method() === "GET") return rt.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(cfg)});
      put++;
      return put === 1 ? rt.fulfill({status: 409, contentType: "application/json", body: '{"detail":"revision 3 is not the one in force (4); read the configuration again"}'})
        : rt.fulfill({status: 403, contentType: "application/json", body: '{"detail":{"code":"demo_route_refused","message":"refused"}}'});
    });
    await page.evaluate(() => sessionStorage.setItem("rt-analyst-key", "canned-supervisor-key"));
    await page.reload();
    await page.waitForSelector("#ai-cfg");
    assert((await page.textContent("#ai-rev")) === "3", "revision shown");
    await page.click('#ai-cfg button[type=submit]');
    await page.waitForSelector("#ai-save-msg");
    assert((await page.textContent("#ai-save-msg")).includes("Revision conflict"), "409 text");
    await page.click('#ai-cfg button[type=submit]');
    await page.waitForFunction(() => /turned off on the public demo/.test(document.getElementById("ai-save-msg")?.textContent || ""));
    await page.unroute("**/api/v2/ai/config");
    await page.evaluate(() => sessionStorage.removeItem("rt-analyst-key"));
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 0, `page scrolls sideways by ${over}px`);
    assert(await page.locator("#main [style]").count() === 0, "style attributes");
    assert(benign(errors).length === 0, benign(errors).join(" | "));
    errors.length = 0; // the refused and intercepted answers above are logged by the browser as failed loads
  });

  await check("investigations: evidence Verify shows the server's real result", async () => {
    await ws(caseId);
    await page.locator("[data-ev-verify]").first().click();
    await page.waitForSelector(".ev-out .msg");
    assert((await page.textContent(".ev-out")).includes("Verified"), await page.textContent(".ev-out"));
    const alertId = await page.locator("[data-ev]").first().getAttribute("data-ev");
    const pack = await (await page.request.get(BASE + `/api/v2/alerts/${alertId}/evidence`)).json();
    const bad = await (await page.request.post(BASE + "/api/v2/verify", {data: {signed_fields: {pack_hash: "0".repeat(64), alert_id: alertId}, signature: pack.signature.signature}})).json();
    assert(bad.valid === false, "tampered hash verified");
    // a failed check must not read as verified
    await page.route("**/api/v2/verify", (rt) => rt.fulfill({status: 200, contentType: "application/json", body: '{"valid":false}'}));
    await page.locator("[data-ev-verify]").first().click();
    await page.waitForSelector(".ev-out .msg.err");
    assert(/Not verified/.test(await page.textContent(".ev-out")) && !/\bVerified\b/.test(await page.textContent(".ev-out")), "false result shown as verified");
    await page.unroute("**/api/v2/verify");
  });

  // the demo server has no upload storage: the page says so when it opens, with no console error, and offers no upload
  await check("evidence files: a server without upload storage says so on load and disables the upload", async () => {
    await who("analyst");
    errors.length = 0;
    await ws(caseId);
    await page.reload();
    await page.waitForSelector("#ef-msg .banner");
    assert(/not configured on this server.*RUSETECT_UPLOAD_DIR/.test(await page.textContent("#ef-msg")), await page.textContent("#ef-msg"));
    assert(await page.locator("#ef-form input").isDisabled() && await page.locator("#ef-form button").isDisabled(), "the form is disabled");
    assert(await page.locator("[data-ef]").count() === 0, "no file listed");
    await page.waitForLoadState("networkidle");
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
  });

  await check("evidence files (mocked API): upload, list, extraction with a found and an unverified quote, escaped text, download, viewer and supervisor", async () => {
    errors.length = 0;
    const sha = "a1".repeat(32), csv = "date,amount\n2026-01-01,10\n", sent = [];
    let stored = false, ai = true, meta = {sha256: sha, size: csv.length, media_type: "text/csv", case_id: caseId, uploaded_by: "demo", uploaded_at: "2026-12-14T09:00:00Z", expires_at: "2027-03-14T09:00:00Z", backend: "filesystem", label: "extracted_unverified"};
    const json = (rt, status, body) => rt.fulfill({status, contentType: "application/json", body: JSON.stringify(body)});
    await page.route(/\/api\/v2\/(evidence\/uploads|ai\/evidence)/, async (rt) => {
      const q = rt.request(), u = new URL(q.url()), h = q.headers();
      sent.push({m: q.method(), p: u.pathname + u.search, type: h["content-type"], nonce: h["x-nonce"], key: h["x-analyst-key"], body: q.postData()});
      if (q.method() === "GET" && u.pathname.endsWith("/uploads")) return json(rt, 200, {configured: true, limit_bytes: 4 << 20, ai_extraction: ai, files: stored ? [meta] : [], more: false, unreadable: 0});
      if (u.pathname.endsWith("/extract")) {
        const extraction = {statements: [{id: "s1", type: "fact", text: "Paid <img src=x onerror=alert(1)> 10.", citations: [{page: null, line: 2, quote: "2026-01-01,10", verification: "verified"}]},
          {id: "s2", type: "interpretation", text: "It may be a test payment.", citations: [{page: null, line: 9, quote: "test <b>payment</b>", verification: "location_unverified"}]}],
          limitations: ["1 statement was dropped"], provider: "mock", model: "mock-1"};
        meta = {...meta, extraction};
        return json(rt, 200, extraction);
      }
      if (q.method() === "POST") { stored = true; return json(rt, 201, meta); }
      if (q.method() === "DELETE") { stored = false; return json(rt, 200, {deleted: sha}); }
      if (u.pathname.endsWith("/content")) return rt.fulfill({status: 200, contentType: "text/csv", body: csv});
      return json(rt, 404, {});
    });
    const a = await who("analyst");
    await ws(caseId);
    await page.waitForSelector("#ef-form button:not([disabled])");
    assert(/at most 4 MB/.test(await page.textContent("#ef-form")), "the server's own limit is shown");
    await page.setInputFiles("#ef-form [name=file]", {name: "statement.csv", mimeType: "application/vnd.ms-excel", buffer: Buffer.from(csv)});
    await page.click("#ef-form [type=submit]");
    await page.waitForSelector(`[data-ef="${sha}"] [data-ef-ask]:not([disabled])`);
    const up = sent.find((x) => x.m === "POST");
    assert(up.m === "POST" && up.p === `/api/v2/evidence/uploads?case_id=${caseId}` && up.type === "text/csv" && up.nonce && up.key === a.key && up.body === csv, "upload sent: " + JSON.stringify(up));
    const row = page.locator("[data-ef]");
    assert(/CSV.*Uploaded by demo.*expires 2027-03-14/s.test(await row.textContent()), await row.textContent());
    assert(await page.locator("[data-ef-del]").isDisabled(), "delete is off for an analyst");
    // a statement and a quote are text, whatever they hold; only the found quote says so
    await page.click("[data-ef-ask]");
    await page.fill("[data-ef] textarea", "What was paid?");
    await page.click("[data-ef] form [type=submit]");
    await page.waitForSelector("[data-extraction]");
    const x = await page.textContent("[data-extraction]");
    for (const s of ["AI-extracted, unverified", "not added to the case record", "report drafts can use it", "Claimed fact", "What was paid?", "<img src=x", "test <b>payment</b>", "1 statement was dropped", "mock mock-1"]) assert(x.includes(s), "missing: " + s);
    assert(await page.locator("[data-extraction] img, [data-extraction] q b").count() === 0, "markup rendered");
    assert(/Quote found at the cited line/.test(await page.textContent('[data-verification="verified"]')) && /Quote not verified/.test(await page.textContent('[data-verification="location_unverified"]')), "quote states");
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("[data-ef-dl]")]);
    assert(dl.suggestedFilename() === `evidence-${sha.slice(0, 16)}.csv` && require("fs").readFileSync(await dl.path(), "utf8") === csv, "downloaded " + dl.suggestedFilename());
    assert(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 0, "page scrolls sideways");
    await who("viewer");
    await page.waitForSelector("[data-ef]");
    await page.waitForFunction(() => document.querySelector("#ef-form button").disabled);
    for (const s of ["#ef-form input", "[data-ef-dl]", "[data-ef-ask]", "[data-ef-del]"]) assert(await page.locator(s).isDisabled(), "viewer: " + s);
    assert(/need an analyst or supervisor key/.test(await page.textContent("#ef-role")), "the reason is shown");
    await who("supervisor");
    await page.waitForSelector("[data-extraction]"); // the last extraction comes back with the metadata
    assert(await page.locator("[data-ef-ask]").isEnabled() && await page.locator("#ef-ai-off").count() === 0, "extraction is on");
    // no sign-off for AI: the reason once, extraction disabled, the saved one still shown
    ai = false;
    await page.reload();
    await page.waitForSelector("#ef-ai-off");
    assert(/legal and privacy approval.*RUSETECT_AI_EVIDENCE_UPLOADS=1/.test(await page.textContent("#ef-ai-off")), await page.textContent("#ef-ai-off"));
    assert(await page.locator("[data-ef-ask]").isDisabled() && await page.locator("[data-ef-dl]").isEnabled(), "only the extraction is disabled");
    assert(!(await page.textContent("[data-extraction]")).includes("report drafts can use it"), "reports do not use it");
    assert(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 0, "page scrolls sideways");
    await page.click("[data-ef-del]");
    assert(await page.evaluate(() => document.activeElement.getAttribute("role") === "group"), "focus moves to the confirmation");
    await page.click("[data-ef] [role=group] button >> text=Back");
    assert(await page.evaluate(() => document.activeElement.hasAttribute("data-ef-del")), "and back to Delete");
    await page.click("[data-ef-del]");
    await page.click("[data-ef-del-yes]");
    await page.waitForFunction(() => !document.querySelector("[data-ef]"));
    assert(sent.find((x) => x.m === "DELETE")?.nonce, "delete sent with a nonce");
    assert(await page.locator(".ws [style]").count() === 0 && (await page.evaluate(() => window.__csp)).length === 0, "style attribute or CSP violation");
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
    await page.unroute(/\/api\/v2\/(evidence\/uploads|ai\/evidence)/);
    await who("analyst");
  });

  // AI report drafts. The demo server has no AI provider: the card says so with no console error, and drafts nothing
  await check("AI reports: a server without AI says so and disables drafting", async () => {
    await who("analyst");
    errors.length = 0;
    await ws(caseId);
    await page.reload();
    await page.waitForSelector("#air-off");
    assert(/AI is not configured on this server.*administrator/.test(await page.textContent("#air-off")), await page.textContent("#air-off"));
    assert(await page.locator("#air-form button").isDisabled() && await page.locator("#air-form select").isDisabled(), "the form is disabled");
    await page.waitForSelector("#air-none");
    assert(/Evidence files and their extractions are not sent.*pasted/s.test(await page.textContent("#air-sent")), await page.textContent("#air-sent"));
    await page.waitForLoadState("networkidle");
    assert(errors.length === 0, "console errors: " + errors.join(" | "));
  });

  // the reports routes as the server answers them, held in `st.r`; everything else goes to the server
  const aiRoutes = /\/api\/v2\/ai\/(reports|status)/;
  const mockReports = async (st) => {
    const json = (rt, status, body) => rt.fulfill({status, contentType: "application/json", body: JSON.stringify(body)});
    const step = (r, action, by) => { r.updated_at = `2026-12-25T10:00:0${++st.rev}.000001Z`; r.review.push({action, by, at: "2026-12-25T10:05:00Z"}); };
    st.rev = 0; st.sent = [];
    await page.route(aiRoutes, async (rt) => {
      const q = rt.request(), u = new URL(q.url()), h = q.headers(), body = q.postData() ? JSON.parse(q.postData()) : null, r = st.r;
      const by = st.names[h["x-analyst-key"]], m = q.method(), end = u.pathname.split("/").pop();
      if (end === "status") return json(rt, 200, {configured: true, providers: ["mock"], routes: {reasoning: ["mock:mock-1"]}, errors: [], profiles: {}, registry: []});
      st.sent.push({m, p: u.pathname + u.search, body, nonce: h["x-nonce"], by});
      if (end === "reports") {
        if (m === "GET") return json(rt, 200, {reports: st.stored ? [{report_id: r.report_id, kind: r.kind, status: r.status, created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at, approved_by: r.approved_by}] : [], more: false, ai_uploads: st.uploads});
        if (st.fail) { st.stored = true; return json(rt, ...st.fail); }
        st.stored = true;
        return json(rt, 200, r);
      }
      if (end === "export") return rt.fulfill({status: 200, contentType: "text/markdown", body: "# AI report"});
      if (m === "GET") return end === r.report_id ? json(rt, 200, r) : json(rt, 404, {detail: "unknown report"});
      if (["approve", "reject"].includes(end) && !body?.expected_updated_at) return json(rt, 422, {detail: "body"});
      if (body?.expected_updated_at && body.expected_updated_at !== r.updated_at) return json(rt, 409, {detail: {code: "stale_report", updated_at: r.updated_at, message: "changed"}});
      if (m === "PUT") {
        for (const e of body.edits) { const x = r.sections[0].statements.find((x) => x.id === e.id); x.text = e.text; x.edited_by_human = true; x.edits.push({by, at: "2026-12-25T10:04:00Z"}); }
        r.editors = [...new Set([...r.editors, by])].sort(); r.updated_at = `2026-12-25T10:00:0${++st.rev}.000001Z`;
        return json(rt, 200, r);
      }
      step(r, end, by);
      if (end === "request_approval") r.status = "pending_approval";
      if (end === "reject") r.status = "draft";
      if (end === "approve") Object.assign(r, {status: "approved", banner: null, approved_by: by, approved_at: "2026-12-25T10:06:00Z"});
      return json(rt, 200, r);
    });
  };
  const readSha = "b2".repeat(32), linkedSha = "c3".repeat(32);
  const aiReport = (author) => ({report_id: "rep1", case_id: caseId, kind: "case_summary", status: "draft", generated_by: "llm", banner: "AI-generated draft \u2014 not approved", created_by: author, created_at: "2026-12-25T10:00:00Z",
    updated_at: "2026-12-25T10:00:00.000001Z", editors: [], approved_by: null, approved_at: null, review: [], ledger: [{seq: 3, action: "create", by: author, at: "t"}], statements_dropped: 2,
    sections: [{title: "What <b>happened</b>", statements: [
      {id: "s1", type: "fact", text: "Paid <img src=x onerror=alert(1)> 10.", sources: ["A00001", "GET /v2/alerts/A00001/evidence", `GET /v2/investigations/${caseId}`], edited_by_human: false, edits: []},
      {id: "s2", type: "recommendation", text: "Call the payer.", sources: [`GET /v2/investigations/${caseId}`], edited_by_human: false, edits: []}]}],
    contradictions: [{id: "c1", text: "The two amounts differ.", sources: ["A00001"]}], missing_information: [{id: "m1", text: "KYC record", model_stated: true}, {id: "m2", text: "not read: GET /v2/graph"}],
    provenance: {provider: "mock", model: "mock-1", model_version: "mock-1", config_rev: 0, fallback_from: null, generated_at: "2026-12-25T10:00:00Z", ruleset: "ctx", evidence_packs: [{alert_id: "A00001", pack_hash: "d".repeat(64)}],
      case_ledger_seqs: [1], models_sha256: {xgb: "e".repeat(64)}, sources_read: ["A00001"], uploads: [linkedSha], uploads_read: [], usage: {input_tokens: 10, output_tokens: 5, reads: 2}, ai_output: {ledger_seq: 2, output_sha256: "f".repeat(64)}}});
  const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

  await check("AI reports (mocked API): draft from the case page, a stored draft after a timeout, unread files, edit within the byte limit, a stale save refused with the text kept, the author cannot approve", async () => {
    const a = await who("analyst"), b = await who("supervisor");
    await who("analyst");
    errors.length = 0;
    const st = {r: aiReport(a.name), names: {[a.key]: a.name, [b.key]: b.name}, uploads: false, fail: [504, "Gateway Timeout"]};
    await mockReports(st);
    try {
      await ws(caseId);
      await page.reload();
      await page.waitForSelector("#air-none");
      await page.fill('[data-act="comment"] textarea', "Half a comment");
      await page.waitForFunction(() => document.querySelector("#air-sent").textContent.includes("mock:mock-1"));
      const sentText = await page.textContent("#air-sent");
      assert(/title, summary and comments.*alerts.*payments.*other cases with their comments/s.test(sentText) && /Evidence files and their extractions are not sent/.test(sentText), sentText);
      // no answer in time, but the server stored the draft: the list is read again
      await page.click("#air-form [type=submit]");
      await page.waitForSelector('[data-ai-report="rep1"]');
      assert(/may still have finished.*in the list/.test(await page.textContent("#air-msg")), await page.textContent("#air-msg"));
      st.fail = null; st.uploads = true;
      await page.selectOption("#air-form [name=kind]", "timeline");
      await page.click("#air-form [type=submit]");
      // the page stays, with what was typed on it; a link opens the report
      await page.waitForSelector("#air-made");
      assert((await page.evaluate(() => location.hash)).startsWith("#/investigations/") && await page.inputValue('[data-act="comment"] textarea') === "Half a comment", "the comment being written is kept");
      await page.click("#air-made");
      await page.waitForSelector("#air-report");
      const post = st.sent.filter((x) => x.m === "POST").at(-1);
      assert(JSON.stringify(post.body) === JSON.stringify({case_id: caseId, kind: "timeline"}) && post.nonce, "draft sent: " + JSON.stringify(post));
      assert((await page.evaluate(() => location.hash)) === `#/reports/${caseId}?ai=rep1`, "the report opens");
      const t = await page.textContent("#air-report");
      for (const s of ["AI-generated draft \u2014 not approved", "What <b>happened</b>", "<img src=x", "The two amounts differ", "KYC record (stated by the AI, unverified)", "(recorded by the server)", "2 items were left out because they failed the server's checks (source, type or length)", "mock mock-1"]) assert(t.includes(s), "missing: " + s);
      assert(await page.locator("#air-report img, #air-report h3 b").count() === 0, "markup rendered");
      const src = page.locator('[data-st="s1"] .ar-refs a');
      assert(JSON.stringify(await src.evaluateAll((x) => x.map((y) => y.getAttribute("href")))) === JSON.stringify(["#/alerts/A00001", `#/investigations/${caseId}`]), "sources as links, each once");
      // a file only linked to the case is never shown as read
      await page.click("#air-prov summary");
      const f = await page.textContent("#air-files");
      assert(/The AI read no evidence file/.test(f) && /Linked to the case, not read by the AI/.test(f) && f.includes(linkedSha) && !f.includes("Read by the AI"), f);
      // edit: focus, the byte limit, no approval request while text is unsaved
      await page.click('[data-st="s2"] [data-ai-edit]');
      assert(await page.evaluate(() => document.activeElement.id) === "air-s2", "focus in the text box");
      assert(await page.locator("#air-request").isDisabled(), "no approval request with unsaved text");
      assert(/cannot approve or reject this report/.test(await page.textContent("#air-save")), "the warning");
      await page.fill("#air-s2", "\u20b9".repeat(667));
      assert(await page.locator("#air-save-yes").isDisabled() && /2001 of 2000 bytes: too long/.test(await page.textContent("#air-s2-n")), "byte limit");
      await page.fill("#air-s2", "Call the payer today.");
      await page.click('[data-st="s1"] [data-ai-edit]');
      await page.fill("#air-s1", "Paid 10.");
      // a link asks before unsaved text is lost
      let asked = "";
      page.once("dialog", (d) => { asked = d.message(); d.dismiss(); });
      await page.click("#air-report .rp-bar a");
      assert(/not saved/.test(asked) && await page.inputValue("#air-s1") === "Paid 10.", "leaving asks first: " + asked);
      // someone else saves first: refused, the page shows their text, and mine is still in the box
      st.r.sections[0].statements[1].text = "Visit the payer."; st.r.updated_at = "2026-12-25T10:00:09.000001Z";
      await page.click("#air-save-yes");
      await page.waitForSelector("#air-msg [role=alert]");
      assert(/changed after you opened it.*nothing was changed/.test(await page.textContent("#air-msg")), await page.textContent("#air-msg"));
      assert(/Visit the payer/.test(await page.textContent('[data-st="s2"] .cp-st-text')) && await page.inputValue("#air-s2") === "Call the payer today.", "their text shown, mine kept");
      await page.click("#air-save-yes");
      await page.waitForSelector("#air-msg .ok");
      const put = st.sent.filter((x) => x.m === "PUT").at(-1);
      assert(put.body.edits.length === 2 && put.body.expected_updated_at === "2026-12-25T10:00:09.000001Z" && put.nonce, "saved together: " + JSON.stringify(put));
      assert(/Edited by a person: /.test(await page.textContent('[data-st="s2"]')) && (await page.textContent('[data-st="s2"]')).includes(a.name), "edited mark");
      await page.click('[data-st="s2"] [data-ai-edit]');
      await page.click("#air-cancel");
      assert(await page.locator("#air-save").count() === 0, "cancel closes the edit");
      await page.click("#air-request");
      await page.waitForSelector('#air-report [data-ai-status="pending_approval"]');
      assert(await page.locator("#air-approve").isDisabled() && await page.locator("#air-reject").isDisabled() && /You drafted this report, so you cannot approve/.test(await page.textContent("#air-why")), "the author cannot decide");
      assert(await page.locator("[data-ai-edit]").count() === 0, "no edit while it waits");
      assert(await sideways() <= 0, "page scrolls sideways");
      assert(await page.locator("#air-report [style]").count() === 0 && (await page.evaluate(() => window.__csp)).length === 0, "style attribute or CSP violation");
      const real = errors.filter((e) => !/status of (409|504)/.test(e)); // the refusals above
      assert(real.length === 0, "console errors: " + real.join(" | "));
    } finally { errors.length = 0; await page.unroute(aiRoutes); }
  });

  await check("AI reports (mocked API): a second person approves the text shown and the banner goes, print, export, a wrong case and an unknown report, a viewer asks for nothing", async () => {
    const a = await who("analyst"), v = await who("viewer"), b = await who("supervisor");
    errors.length = 0;
    const r = {...aiReport(a.name), status: "pending_approval", review: [{action: "request_approval", by: a.name, at: "2026-12-25T10:01:00Z"}]};
    r.provenance = {...r.provenance, uploads: [linkedSha, readSha], uploads_read: [readSha]};
    const st = {r, names: {[a.key]: a.name, [b.key]: b.name, [v.key]: v.name}, uploads: true, stored: true};
    await mockReports(st);
    try {
      await ws(caseId);
      await page.reload();
      await page.waitForSelector("#air-waiting");
      assert(/1 waiting for approval/.test(await page.textContent("#air-waiting")) && /can also read the details and saved AI extractions of evidence files, also those of other cases/.test(await page.textContent("#air-sent")), "waiting, and what is sent with uploads on");
      assert(await sideways() <= 0, "the case page scrolls sideways");
      await page.click('[data-ai-report="rep1"] a');
      await page.waitForSelector("#air-approve:not([disabled])");
      await page.emulateMedia({media: "print"});
      assert(await page.locator("#air-banner").isVisible() && !(await page.locator("#air-approve").isVisible()) && !(await page.locator("#air-print").isVisible()) && await page.locator("#air-files").isVisible(), "print: the banner and the provenance, no controls");
      await page.emulateMedia({media: "screen"});
      await page.click("#air-prov summary");
      const f = await page.textContent("#air-files");
      assert(f.indexOf("Read by the AI") < f.indexOf(readSha) && f.indexOf(readSha) < f.indexOf("not read by the AI") && f.indexOf("not read by the AI") < f.indexOf(linkedSha), f);
      // approve asks again; a report changed meanwhile is refused and shown afresh
      await page.click("#air-approve");
      assert(await page.evaluate(() => document.activeElement.getAttribute("role") === "group"), "focus moves to the confirmation");
      assert(/You approve the text shown on this page.*Nothing is filed or sent/s.test(await page.textContent(".air-confirm")), await page.textContent(".air-confirm"));
      await page.click(".air-confirm button >> text=Back");
      await page.waitForFunction(() => document.activeElement.id === "air-approve");
      r.sections[0].statements[1].text = "Changed under you."; r.updated_at = "2026-12-25T10:00:08.000001Z";
      await page.click("#air-approve");
      await page.click("#air-approve-yes");
      await page.waitForSelector("#air-msg [role=alert]");
      assert(/changed after you opened it/.test(await page.textContent("#air-msg")) && (await page.textContent("#air-report")).includes("Changed under you."), "stale approval refused, the new text shown");
      assert(await page.locator("#air-banner").count() === 1 && r.status === "pending_approval", "still not approved");
      await page.click("#air-approve");
      await page.click("#air-approve-yes");
      await page.waitForSelector('#air-report [data-ai-status="approved"]');
      assert(st.sent.at(-1).body.expected_updated_at === "2026-12-25T10:00:08.000001Z", "the version approved is named");
      assert(await page.locator("#air-banner").count() === 0 && !(await page.textContent("#air-report")).includes("not approved"), "the banner is gone");
      assert((await page.textContent("#air-history")).includes(`${b.name} approved`) && /nothing was filed or sent/i.test(await page.textContent("#air-why")), "history and what approval means");
      const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#air-md")]);
      assert(dl.suggestedFilename() === "ai-report-rep1.md" && require("fs").readFileSync(await dl.path(), "utf8") === "# AI report" && st.sent.at(-1).p.endsWith("/rep1/export?format=md") && st.sent.at(-1).by === b.name, "export with the key");
      await page.goto(BASE + "/app#/reports/INV-99999?ai=rep1");
      await page.waitForSelector("#air-err");
      assert((await page.textContent("#air-err")).includes(`belongs to case ${caseId}, not to case INV-99999`), await page.textContent("#air-err"));
      await page.goto(BASE + `/app#/reports/${caseId}?ai=nope`);
      await page.waitForFunction(() => /not found.*expired/.test(document.querySelector("#air-err")?.textContent || ""));
      // a viewer sees one sentence and no request leaves the page
      await who("viewer");
      await page.waitForSelector("#air-role");
      const n = st.sent.length;
      await ws(caseId);
      await page.waitForSelector("#air #air-role");
      assert(/for analysts and supervisors/.test(await page.textContent("#air-role")) && await page.locator("#air-form").count() === 0, "viewer");
      await page.waitForLoadState("networkidle");
      assert(st.sent.length === n, "a viewer's page asked for reports: " + JSON.stringify(st.sent.slice(n)));
      const real = errors.filter((e) => !/status of (409|404)/.test(e));
      assert(real.length === 0, "console errors: " + real.join(" | "));
    } finally { errors.length = 0; await page.emulateMedia({media: "screen"}); await page.unroute(aiRoutes); await who("analyst"); }
  });

  await check("header: the menu, search, Ask Copilot, the demo pill and the side's site links never overlap from 900 to 1920 px", async () => {
    const bad = [];
    await page.goto(BASE + "/app#/dashboard");
    await page.waitForSelector('[data-pill="demo"]');
    for (const docked of [false, true]) {
      if (docked) { await page.click("#ask-copilot"); await page.waitForSelector("#copilot"); }
      for (const w of [900, 1024, 1180, 1280, 1366, 1440, 1536, 1600, 1920]) {
        await page.setViewportSize({width: w, height: vh});
        const hit = await page.evaluate(() => {
          const all = [...document.querySelectorAll(".top > *:not(.top-end), .top-end > *, #nav a, .side .links a")].map((e) => [e.textContent.trim() || e.className, e.getBoundingClientRect(), e]);
          const b = all.filter(([, r]) => r.width > 0); // the side is behind the menu button on a narrow window
          const side = document.querySelector(".side").getBoundingClientRect(), site = b.filter(([, , e]) => e.closest(".links"));
          if (site.length !== (innerWidth > 1100 ? 4 : 0)) return [`${site.length} site links shown`];
          if (site.some(([, r]) => r.left < side.left || r.right > side.right || r.bottom > side.bottom)) return ["a site link leaves the side"];
          for (const id of ["who-key", "ask-copilot", "theme"]) { const r = document.getElementById(id).getBoundingClientRect(); if (!r.width || r.left < 0 || r.right > innerWidth) return [`#${id} is not visible`]; }
          const out = b.flatMap(([n, x], i) => b.slice(i + 1).filter(([, y]) => x.left < y.right && y.left < x.right && x.top < y.bottom && y.top < x.bottom).map(([m]) => `${n} on ${m}`));
          return document.documentElement.scrollWidth > document.documentElement.clientWidth ? [...out, "scrolls sideways"] : out;
        });
        if (hit.length) bad.push(`${w}${docked ? " docked" : ""}: ${hit.join(", ")}`);
      }
    }
    await page.click("#cp-close");
    await page.setViewportSize({width: vw, height: vh});
    assert(bad.length === 0, bad.join(" | "));
  });

  await check("investigations: list tabs, SLA and progress", async () => {
    await page.goto(BASE + "/app#/investigations");
    await page.waitForSelector(".tabs");
    assert(await page.locator(`tr[data-case="${caseId}"]`).count() === 1, "open tab lists the reopened case");
    assert((await page.textContent(`tr[data-case="${caseId}"]`)).match(/due in|at risk|overdue/), "SLA state");
    assert(await page.locator(`tr[data-case="${caseId}"] .prog`).count() === 1, "progress");
    await page.click('.tabs a[href$="tab=closed"]');
    await page.waitForFunction(() => /tab=closed/.test(location.hash) && document.querySelector('.tabs a[aria-selected="true"]')?.textContent.startsWith("Closed"));
    assert(await page.locator(`tr[data-case="${caseId}"]`).count() === 0, "closed tab");
    await page.click('.tabs a[href$="tab=all"]');
    await page.waitForSelector(`tr[data-case="${caseId}"]`);
  });

  await check("investigations: search the loaded cases by id or title, and Mine asks the server for the analyst's own", async () => {
    const me = await who("analyst");
    await page.goto(BASE + "/app#/investigations?tab=all");
    await page.waitForSelector(`tr[data-case="${caseId}"]`);
    const all = await page.locator("tr[data-case]").count();
    assert(/cover the \d+ loaded\s+of \d+ investigations/.test(await page.textContent("#iv-scope")), "says what is searched: " + await page.textContent("#iv-scope"));
    await page.fill("#iv-q", caseId.toLowerCase());
    await page.waitForFunction(() => document.querySelectorAll("tr[data-case]").length === 1);
    assert(all > 1 && await page.locator(`tr[data-case="${caseId}"]`).count() === 1, "found by id among " + all);
    await page.fill("#iv-q", "no such case");
    await page.waitForSelector("#main >> text=No loaded investigation matches this search");
    await page.fill("#iv-q", "");
    const [r] = await Promise.all([page.waitForResponse((x) => /\/api\/v2\/investigations\?.*assignee=/.test(x.url())), page.selectOption("#iv-who", "mine")]);
    const mine = (await r.json()).investigations;
    assert(mine.length > 0 && mine.every((c) => c.assignee === me.name), "the server's assignee filter");
    await page.waitForFunction((n) => /mine=1/.test(location.hash) && document.querySelectorAll("tr[data-case]").length === n, mine.length);
    await page.click('.tabs a[href$="tab=open"]');
    await page.waitForFunction(() => /mine=1&tab=open/.test(location.hash));
    await page.selectOption("#iv-who", "");
    await page.waitForFunction(() => !/mine/.test(location.hash));
  });

  await check("investigations: a citation that names a ledger entry by its number goes to that row", async () => {
    await ws(caseId);
    const keys = await page.locator('.ws tr[data-focus^="ledger-"]').evaluateAll((t) => t.map((r) => r.dataset.focus));
    const seq = keys[0].split("-")[1];
    await page.evaluate((h) => { location.hash = h; }, `#/investigations/${caseId}?focus=ledger-${seq}`);
    await page.waitForSelector(`[data-focus="${keys[0]}"].hl`, {timeout: 5000});
    assert(await page.locator(".hl").count() === 1, "one row is marked");
  });

  // ---- W6: AI-assisted investigation (H) and reports (I)
  const genDraft = async () => {
    await page.click("[data-nr-gen]");
    await page.waitForSelector(".nr-out .nr-st", {timeout: 15000});
  };
  await check("assistant: the workspace draft is typed, sourced and bannered as requiring review", async () => {
    await who("analyst");
    await ws(caseId);
    assert((await page.textContent(".nr-banner")).includes("Draft — requires analyst review. AI-assisted interpretations are not conclusions."), "banner");
    assert((await page.textContent("#nr-template")).includes("not AI") && (await page.textContent(".nr-banner")).includes("no AI"), "template label");
    await genDraft();
    assert((await page.textContent(".nr-out .src")).includes("template v1 (Template-generated, not AI)"), "generated_by shown as template");
    const items = await page.locator(".nr-out .nr-st[data-st]").evaluateAll((ls) => ls.map((l) => [l.className, l.querySelectorAll(".src-link").length, l.querySelector(".nb").textContent]));
    assert(items.length >= 10 && items.every(([, n]) => n >= 1), `${items.length} statements, an unsourced one: ${JSON.stringify(items.find(([, n]) => n < 1))}`);
    const kinds = new Set(items.map(([c]) => c.split(" ").find((x) => x.startsWith("nr-") && x !== "nr-st")));
    for (const k of ["nr-observed_fact", "nr-model_output", "nr-rule_finding", "nr-interpretation", "nr-analyst_conclusion"]) assert(kinds.has(k), "type missing: " + k);
    // the earlier escaped comment is an analyst conclusion and is still escaped here
    assert(await page.locator(".nr-analyst_conclusion b", {hasText: "collector"}).count() === 0, "conclusion not escaped");
    const styles = await page.locator(".nr-legend .nb").evaluateAll((bs) => bs.map((b) => getComputedStyle(b).borderStyle + getComputedStyle(b).color));
    assert(new Set(styles).size === 5, "badge styles not distinct: " + styles.join(","));
    assert((await page.textContent(".nr-out .src")).includes("optional LLM rephrasing: not enabled"), "LLM hook shown as not enabled");
  });

  await check("assistant: sources jump to the transaction, and to the ledger row in place", async () => {
    const ledger = page.locator('.nr-out a.src-link[data-focus-to^="ledger-"]').first();
    const to = await ledger.getAttribute("data-focus-to");
    const before = await page.evaluate(() => location.hash);
    await ledger.click();
    await page.waitForSelector(`[data-focus="${to}"].hl`, {timeout: 5000});
    assert(await page.evaluate(() => location.hash) === before, "an in-page source re-routed");
    const tx = page.locator('.nr-out a.src-link[href^="#/transactions/"]').first();
    const href = await tx.getAttribute("href");
    await tx.click();
    await page.waitForFunction((h) => location.hash === h && document.querySelector(".risk-box"), href, {timeout: 10000});
  });

  let acceptedSeq;
  await check("assistant: a viewer cannot accept; an analyst accepts an edited draft into a comment, in the audit", async () => {
    await who("viewer");
    await ws(caseId);
    await genDraft();
    await page.click("[data-nr-accept]");
    await page.waitForSelector(".nr-msg .msg.err");
    assert((await page.textContent(".nr-msg")).includes("Not allowed for this role"), await page.textContent(".nr-msg"));
    await who("analyst");
    await ws(caseId);
    await genDraft();
    const ta = page.locator(".nr-accept textarea");
    assert((await ta.inputValue()).startsWith("Narrative draft accepted after review (template v1"), "prefilled");
    await ta.fill("Accepted after review: pass-through via MULE01 <script>x</script>");
    await page.click("[data-nr-accept]");
    await page.waitForFunction(() => /focus=ledger-\d+/.test(location.hash) && document.querySelector(".ws"), null, {timeout: 10000});
    acceptedSeq = Number((await page.evaluate(() => location.hash)).match(/ledger-(\d+)/)[1]);
    await page.waitForSelector(`tr[data-focus^="ledger-${acceptedSeq}-"]`);
    assert((await page.textContent(`tr[data-focus^="ledger-${acceptedSeq}-"]`)).includes("comment"), "audit row is the comment");
    assert((await page.textContent("#ws-comments")).includes("<script>x</script>"), "comment shown escaped");
    const audit = await (await page.request.get(BASE + `/api/v2/audit?before=${acceptedSeq + 1}&limit=1`)).json();
    const e = audit.entries.find((x) => x.seq === acceptedSeq);
    assert(e && e.case_id === caseId && e.action === "comment" && e.detail.comment_hash, "ledger entry: " + JSON.stringify(e));
    await genDraft();
    assert((await page.textContent(".nr-out")).includes("Accepted after review: pass-through via MULE01"), "the accepted text is now an analyst conclusion");
  });

  await check("assistant: #/assistant picks a case and generates its draft", async () => {
    await page.goto(BASE + "/app#/assistant/" + caseId);
    await page.waitForSelector("#as-pick");
    assert(await page.locator("#as-pick").inputValue() === caseId, "picker");
    await genDraft();
    assert(await page.locator(".nr-out .nr-st").count() >= 10, "statements");
  });
  await check("assistant: the page opens on the draft as a text with its records beside it, and without a case it says what to do", async () => {
    await page.goto(BASE + `/app?as=1#/assistant/${caseId}`);
    await page.waitForSelector(".nr-out .nr-st[data-st]"); // no button pressed
    const at = await page.evaluate(() => [...document.querySelectorAll(".nr-out .nr-st[data-st]")].map((l) => { const t = l.querySelector(".nr-text").getBoundingClientRect(), m = l.querySelector(".nr-m").getBoundingClientRect();
      return [document.querySelector(".nr-page").clientWidth >= 640 ? m.left >= t.right : m.top >= t.bottom - 1, l.querySelectorAll(".nr-m .src-link").length]; }));
    assert(at.length >= 10 && at.every(([ok, n]) => ok && n > 0), JSON.stringify(at));
    await page.route(/\/api\/v2\/investigations\?/, (rt) => rt.fulfill({status: 200, contentType: "application/json", body: '{"investigations":[],"total":0}'}));
    try {
      await page.goto(BASE + "/app?as=2#/assistant");
      await page.waitForSelector(".as-none");
      assert(await page.locator('.as-none a[href="#/alerts"]').count() === 1 && await page.locator("#as-pick, [data-nr-gen]").count() === 0, "empty page");
    } finally { await page.unroute(/\/api\/v2\/investigations\?/); }
  });

  const report = async () => { await page.goto(BASE + `/app?r=${Date.now()}#/reports/` + caseId); await page.waitForSelector("#rp-verify", {timeout: 20000}); };
  await check("investigations and reports: an entry an alert_action_void names is labelled voided", async () => {
    // a lost compare-and-set needs two Redis instances, so the void entry is added to the served case here
    let lost;
    const caseRe = new RegExp(`/api/v2/investigations/${caseId}$`);
    await page.route(caseRe, async (r) => {
      const res = await r.fetch(), j = await res.json(), ids = new Set(j.alerts.map((a) => a.alert_id));
      lost = j.audit_entries.filter((e) => ids.has(e.alert_id)).at(-1);
      j.audit_entries.push({seq: Math.max(...j.audit_entries.map((e) => e.seq)) + 1, type: "alert_action_void", alert_id: lost.alert_id, voided_seqs: [lost.seq], voids: [lost.hash], reason: "stale_alert_version", hash: "0".repeat(64)});
      await r.fulfill({response: res, json: j});
    });
    // the case timeline reads the ledger entries each transaction detail returns
    const txRe = /\/api\/v2\/transactions\/[^/?]+$/;
    let tlVoided = 0;
    await page.route(txRe, async (r) => {
      const res = await r.fetch(), j = await res.json(), last = (j.timeline || []).at(-1);
      if (last) { tlVoided++; j.timeline.push({seq: last.seq + 100000, at: last.at, type: "alert_action_void", alert_id: last.alert_id, voided_seqs: [last.seq], voids: [last.hash], reason: "stale_alert_version", hash: "0".repeat(64)}); }
      await r.fulfill({response: res, json: j});
    });
    try {
      await ws(caseId);
      assert((await page.textContent(`.ws tr[data-focus^="ledger-${lost.seq}-"]`)).includes("voided (stale_alert_version)"), "workspace row not labelled");
      assert(tlVoided > 0, "no ledger entry in any transaction timeline");
      assert((await page.locator(".ws .tl li", {hasText: "voided (stale_alert_version)"}).count()) === tlVoided, "case timeline rows not labelled");
      await report();
      assert((await page.locator(".rp tr", {hasText: "voided (stale_alert_version)"}).count()) === 1, "report row not labelled");
    } finally { await page.unroute(caseRe); await page.unroute(txRe); }
  });
  let reportVerified;
  await check("reports: the report renders every section and its verification is the server's real result", async () => {
    await page.goto(BASE + "/app#/reports");
    await page.waitForSelector(`a[href="#/reports/${caseId}"]`);
    await report();
    const t = await page.textContent(".rp");
    for (const s of ["1. Case details", "2. Timestamps", "3. Transaction references", "4. Entity relationships", "5. Model outputs and detection signals",
      "6. Evidence provenance", "7. Analyst notes", "8. Narrative draft", "9. Audit history", "10. Verification", "Accepted after review"]) assert(t.includes(s), "missing: " + s);
    const audit = await (await page.request.get(BASE + "/api/v2/audit")).json();
    assert(await page.getAttribute("[data-chain]", "data-chain") === String(audit.chain_valid), "chain state differs from the server");
    assert((await page.textContent("[data-chain]")).startsWith(audit.chain_valid ? "Chain valid" : "Not verified"), "chain text");
    const packs = await page.locator("[data-pack]").evaluateAll((ls) => ls.map((l) => [l.dataset.pack, l.dataset.valid, l.textContent]));
    for (const [id, valid, text] of packs) {
      const pack = await (await page.request.get(BASE + `/api/v2/alerts/${id}/evidence`)).json();
      const r = await (await page.request.post(BASE + "/api/v2/verify", {data: {signed_fields: {pack_hash: pack.pack_hash, alert_id: id}, signature: pack.signature.signature}})).json();
      assert(String(r.valid) === valid && text.trim().startsWith(r.valid ? "Verified" : "Not verified"), `${id}: page ${valid}, server ${r.valid}`);
    }
    reportVerified = {chain: audit.chain_valid, packs: packs.length};
    assert(await page.locator(`.rp tr:has-text("${acceptedSeq}")`).count() >= 1, "accepted comment in the audit history");
    assert(await page.locator('.rp [data-ev-dl="str"]').count() === packs.length, "STR draft link per alert");
  });

  await check("reports: the signature state is the first thing read, on the list and on the document", async () => {
    const top = await page.evaluate(() => { const y = (s) => document.querySelector(s).getBoundingClientRect().top; return [y("#rp-verdict"), y("#rp1")]; });
    assert(top[0] < top[1], "the state stands above the sections " + top);
    const v = await page.textContent("#rp-verdict"), ok = await page.locator('[data-pack][data-valid="true"]').count();
    assert(v.startsWith(reportVerified.chain && ok === reportVerified.packs ? "Signatures verified" : "Not fully verified") && v.includes(`${ok} of ${reportVerified.packs} evidence pack`), v);
    for (const [valid, words] of [[true, "The chain holds"], [null, "Check not finished"], [false, "The chain is broken"], ["wiped", "The chain is broken"]]) {
      await page.route("**/api/v2/audit", async (rt) => { const res = await rt.fetch(), j = await res.json(); await rt.fulfill({response: res, json: valid === "wiped" ? {...j, chain_valid: false, total: 0, entries: []} : {...j, chain_valid: valid}}); });
      try {
        await page.goto(BASE + `/app?chain=${valid}#/reports`);
        await page.waitForSelector("#rp-state .answer-v");
        assert((await page.textContent("#rp-state .answer-v")) === words, `${valid}: ` + await page.textContent("#rp-state"));
      } finally { await page.unroute("**/api/v2/audit"); }
    }
  });

  await check("reports: a failed verify or audit call shows Not verified with the reason", async () => {
    await page.route("**/api/v2/verify", (rt) => rt.fulfill({status: 200, contentType: "application/json", body: '{"valid":false}'}));
    await page.route("**/api/v2/audit?limit=1", (rt) => rt.fulfill({status: 503, contentType: "application/json", body: '{"detail":"audit store down"}'}));
    try {
    await report();
    assert(await page.getAttribute("[data-chain]", "data-chain") === "false" && (await page.textContent("[data-chain]")).includes("audit store down"), "chain failure hidden");
    assert(await page.locator('[data-pack][data-valid="true"]').count() === 0 && (await page.textContent("#rp-verify")).includes("valid: false"), "pack failure hidden");
    assert(!/\bVerified\b|Chain valid/.test(await page.textContent("#rp-verify")), "failure shown as verified");
    assert((await page.textContent("#rp-verdict")).startsWith("Not fully verified"), "headline");
    } finally {
      await page.unroute("**/api/v2/verify");
      await page.unroute("**/api/v2/audit?limit=1");
    }
  });

  await check("reports: Download JSON and the STR draft download", async () => {
    await report();
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#rp-json")]);
    const data = JSON.parse(require("fs").readFileSync(await dl.path(), "utf8"));
    assert(data.case_id === caseId && data.narrative.generated_by === "template v1" && data.verification.packs.length === reportVerified.packs, "report JSON");
    assert(data.verification.ledger_chain.ok === reportVerified.chain, "JSON verification differs");
    const [str] = await Promise.all([page.waitForEvent("download"), page.locator('.rp [data-ev-dl="str"]').first().click()]);
    const s = JSON.parse(require("fs").readFileSync(await str.path(), "utf8"));
    assert(/DRAFT/.test(s.status), "STR draft");
  });

  await check("reports: the overview shows the STR drafts, the signing key and the audit trail with the server's chain state", async () => {
    await page.goto(BASE + "/app#/reports");
    await page.waitForSelector("[data-str-row]");
    const key = await (await page.request.get(BASE + "/api/v2/keys/public")).json();
    const keyCard = page.locator('section[aria-labelledby="rp-key"]');
    await keyCard.locator(".kv").waitFor();
    const kt = await keyCard.textContent();
    assert(kt.includes(key.key_id) && kt.includes(key.public_key_b64) && kt.includes(key.alg), "signing key: " + kt);
    const alerts = (await (await page.request.get(BASE + "/api/v2/alerts?limit=200")).json()).alerts;
    assert(await page.locator("[data-str-row]").count() === alerts.length, "one STR row per alert");
    const audit = await (await page.request.get(BASE + "/api/v2/audit")).json();
    const card = page.locator('section[aria-labelledby="rp-aud"]');
    await card.locator("tbody tr").first().waitFor();
    const at = await card.textContent();
    assert(at.includes(audit.chain_valid ? "chain valid" : "chain NOT valid"), "chain pill");
    assert(at.includes("the hash of every entry and its link to the entry before it"), "chain wording");
  });

  await check("reports: Verify an evidence pack shows the server's answer, and valid: false is Not verified", async () => {
    await page.goto(BASE + "/app#/reports");
    await page.waitForSelector("#rp-ver-out [data-ev-verify]");
    await page.click("#rp-ver-out [data-ev-verify]");
    await page.waitForSelector("#rp-ver-out .msg");
    assert((await page.textContent("#rp-ver-out .msg")).startsWith("Verified"), "valid pack");
    await page.route("**/api/v2/verify", (rt) => rt.fulfill({status: 200, contentType: "application/json", body: '{"valid":false}'}));
    try {
      await page.click("#rp-ver-out [data-ev-verify]");
      await page.waitForSelector("#rp-ver-out .msg.err");
      const t = await page.textContent("#rp-ver-out .ev-out");
      assert(t.includes("Not verified") && !/\bVerified\b/.test(t), "valid: false shown as: " + t);
    } finally { await page.unroute("**/api/v2/verify"); }
  });

  await check("reports: an STR draft opens from the list with its sections, stays a draft and downloads", async () => {
    await page.goto(BASE + "/app#/reports");
    await page.waitForSelector("[data-str-row]");
    const id = await page.locator("[data-str-row]").first().getAttribute("data-str-row");
    await page.locator("[data-str-row] a").first().click();
    await page.waitForSelector(`[data-str="${id}"] #str-status`);
    const draft = await (await page.request.get(BASE + `/api/v2/alerts/${id}/str`)).json();
    assert((await page.textContent("#str-status")) === draft.status && /DRAFT/.test(draft.status), "status");
    const t = await page.textContent(".rp");
    for (const h of ["A. Reporting entity", "B. Transactions", "C. Linked accounts and alerts", "D. Grounds of suspicion", "E. Action taken", "F. Attachments"]) assert(t.includes(h), "missing: " + h);
    assert(t.includes(draft.summary) && t.includes("Not filed"), "summary or not-filed notice");
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#str-json")]);
    assert(JSON.parse(require("fs").readFileSync(await dl.path(), "utf8")).summary === draft.summary, "STR JSON");
  });

  await check("reports: the print view hides the app chrome and prints with no console error", async () => {
    const n0 = errors.filter((e) => !/status of (401|403|400|503)/.test(e)).length;
    await report();
    await page.waitForFunction(() => document.querySelector("#rp-graph")?._cyreg?.cy?.nodes().length > 0, null, {timeout: 10000});
    const t0 = await page.evaluate(() => { const r = document.documentElement, t = r.dataset.theme; r.dataset.theme = "dark"; return t; });
    await page.emulateMedia({media: "print"});
    const ink = await page.evaluate(() => { const c = getComputedStyle(document.documentElement); return ["--surface", "--ink", "color-scheme"].map((k) => c.getPropertyValue(k).trim()).join(" "); });
    assert(/^#fff(fff)? #111(111)? light$/.test(ink), "the dark theme prints in the light palette: " + ink);
    const hidden = await page.evaluate(() => [".side", ".top", ".rp-bar", ".rp .no-print"].map((s) => getComputedStyle(document.querySelector(s)).display));
    assert(hidden.every((d) => d === "none"), "visible in print: " + hidden);
    assert(await page.locator("#rp-verify").isVisible(), "verification printed");
    const pdf = await page.pdf({format: "A4", printBackground: true});
    assert(pdf.length > 20000, `pdf ${pdf.length} bytes`);
    await page.emulateMedia({media: "screen"});
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, t0);
    const real = errors.filter((e) => !/status of (401|403|400|503)/.test(e));
    assert(real.length === n0, real.slice(n0).join(" | "));
  });

  await check("no console error in the transaction, investigation, assistant and report views", async () => {
    // the refused actions above (403, 400) are expected; the browser logs failed requests as errors, so ignore those only
    const real = errors.filter((e) => !/status of (401|403|400|503)/.test(e));
    assert(real.length === 0, real.join(" | "));
  });


  // ---- W7: scam intelligence (C) and behavioural intelligence (D)
  const scamCheck = async (text, extra = {}) => {
    await page.fill("#sc-input", text);
    for (const [k, v] of Object.entries(extra)) await page.fill(`#sc-form [name=${k}]`, v);
    const [resp] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/v2/message")), page.click("#sc-go")]);
    await page.waitForSelector(".sc-res");
    return resp.json();
  };
  let scamModel;
  await check("scam: a scam message scores high and the highlighted phrases are the model's own", async () => {
    await page.goto(BASE + "/app#/scam");
    await page.waitForSelector("#sc-form");
    scamModel = (await (await page.request.get(BASE + "/api/v2/messages?limit=1")).json()).model;
    await page.click('[data-sample="scam"]');
    const r = await scamCheck(await page.inputValue("#sc-input"), {bank: "0101", account: "W7V01"});
    assert(r.band === "high" && r.risk >= scamModel.thresholds.high, `band ${r.band} risk ${r.risk}`);
    assert(await page.getAttribute(".sc-res", "data-result") === "high" && (await page.textContent("#sc-risk")) === r.risk.toFixed(4), "shown band or risk differs");
    const marks = (await page.locator("#sc-text mark.kp").allTextContents()).map((m) => m.toLowerCase().replace(/\s+/g, " "));
    const kps = r.key_phrases.map((k) => k.toLowerCase());
    assert(marks.length >= 1 && marks.every((m) => kps.includes(m)), `marks ${marks} not in ${kps}`);
    assert((await page.locator("[data-kp]").count()) === r.key_phrases.length, "phrase chips");
    const t = await page.textContent(".sc-res");
    for (const x of [r.workflow.label, ...r.tactics.map((y) => y.label), ...r.hard_signals.map((y) => y.label), scamModel.meta.trained_on, "no version string", "0101:W7V01"]) assert(t.includes(x), "missing: " + x);
  });
  await check("scam: the message and its verdict are read together, and the scale marks the server's risk", async () => {
    const r = await page.evaluate(() => { const b = (s) => { const x = document.querySelector(s).getBoundingClientRect(); return [x.left, x.top, x.right, x.bottom]; };
      return {msg: b(".sc-desk > :first-child"), v: b(".sc-verdict"), wide: innerWidth > 900, risk: Number(document.querySelector("#sc-risk").textContent), scale: document.querySelector(".sc-verdict svg.scale")?.getAttribute("aria-label") || ""}; });
    assert(r.wide ? r.v[0] >= r.msg[2] && r.v[1] < r.msg[3] : r.v[1] >= r.msg[3], "layout " + JSON.stringify(r));
    assert(Number.isFinite(r.risk) && r.scale.includes(String(r.risk)), "scale: " + JSON.stringify(r));
  });
  await check("scam: the two demo payments after a scored message show the decision and decision_before_lure", async () => {
    for (const [btn, to] of [["#sc-pay-new", null], ["#sc-pay-upi", "upi"]]) {
      if (await page.locator(btn).isDisabled()) { assert(btn === "#sc-pay-upi", "new-payee button disabled"); continue; }
      const [resp] = await Promise.all([page.waitForResponse((x) => x.url().endsWith("/api/v2/payment") && x.request().method() === "POST"), page.click(btn)]);
      const r = await resp.json();
      assert(resp.status() === 200 && (to === null || resp.request().postDataJSON().to_bank === to), `payment ${resp.status()}`);
      await page.waitForSelector("#sc-pay-out");
      assert((await page.textContent("[data-pay-decision]")) === r.decision, "shown decision differs");
      assert(r.decision_before_lure ? (await page.textContent("[data-pay-before]")) === r.decision_before_lure : (await page.locator("[data-pay-before]").count()) === 0, "decision_before_lure");
    }
  });
  await check("scam: a benign message scores low with nothing highlighted", async () => {
    await page.click('[data-sample="benign"]');
    await page.fill("#sc-form [name=account]", "");
    const r = await scamCheck(await page.inputValue("#sc-input"));
    assert(r.band === "safe" && r.risk < scamModel.thresholds.caution, `band ${r.band} risk ${r.risk}`);
    assert(await page.locator("#sc-text mark").count() === 0 && await page.getAttribute(".sc-res", "data-result") === "safe", "benign highlighted");
  });
  await check("scam: empty, oversized, half-linked and malformed input give a clear error", async () => {
    await page.fill("#sc-input", "   ");
    await page.click("#sc-go");
    assert((await page.textContent("#sc-out .msg.err")).includes("the text is empty"), "empty");
    await page.evaluate(() => { document.querySelector("#sc-input").value = "x".repeat(5001); });
    await page.click("#sc-go");
    await page.waitForSelector("#sc-out .msg.err >> text=not valid");
    assert((await page.textContent("#sc-out .msg.err")).includes("at most 5000"), await page.textContent("#sc-out"));
    await page.fill("#sc-input", "hello");
    await page.fill("#sc-form [name=account]", "X1");
    await page.fill("#sc-form [name=bank]", "");
    await page.click("#sc-go");
    assert((await page.textContent("#sc-out .msg.err")).includes("payer's bank"), "account without bank");
    await page.fill("#sc-form [name=account]", "");
    const bad = await page.request.post(BASE + "/api/v2/message", {headers: {"content-type": "application/json"}, data: Buffer.from("{bad")});
    assert(bad.status() === 422 && (await bad.json()).detail[0].type === "json_invalid", "malformed JSON");
  });
  await check("scam: the history lists the messages redacted and filters by band", async () => {
    await page.goto(BASE + "/app#/scam");
    await page.waitForSelector("#sc-htable");
    const t = await page.textContent("#sc-htable");
    assert(t.includes("[UPI]") && !t.includes("kyc.help@okaxis"), "not redacted");
    await page.selectOption("#sc-hf [name=band]", "high");
    await page.click("#sc-hf button");
    await page.waitForFunction(() => [...document.querySelectorAll("#sc-htable [data-band]")].every((b) => b.dataset.band === "high"));
    assert(await page.locator("#sc-htable tbody tr").count() >= 1, "no high row");
  });
  await check("scam: the page loads one page of alerts, Load more takes the next, and the model card has its source", async () => {
    const urls = [];
    const on = (r) => { if (r.url().includes("/api/v2/alerts?")) urls.push(r.url()); };
    page.on("request", on);
    try {
      await page.goto(BASE + "/app#/scam");
      await page.reload(); // a hash-only goto from the same section would keep the page, and its requests, as they are
      await page.waitForSelector("#sc-links .sect >> text=Scam campaigns");
      await page.waitForSelector("#sc-card table");
      assert(urls.length === 1 && !/offset=/.test(urls[0]) && /limit=50/.test(urls[0]), "first page only: " + urls.join(" "));
      assert((await page.textContent("#sc-card")).includes("results/message_model_eval.json"), "model card source caption");
      if (await page.locator("#sc-more").count()) {
        await page.click("#sc-more");
        await page.waitForFunction(() => document.querySelector("#sc-links")?.textContent.includes("Looked at"));
        assert(urls.length === 2 && /offset=/.test(urls[1]), "Load more asks for the next page: " + urls.join(" "));
      }
    } finally { page.off("request", on); }
  });
  await check("scam: server text is shown as text, not as markup", async () => {
    await page.goto(BASE + "/app#/scam");
    await page.waitForSelector("#sc-form");
    const [resp] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/v2/message")),
      (async () => { await page.fill("#sc-input", "<img src=x onerror=window.__xss=1> pay now"); await page.click("#sc-go"); })()]);
    assert(resp.ok(), "scored");
    await page.waitForSelector(".sc-res");
    assert(await page.locator("#sc-text img, #sc-htable img").count() === 0 && !(await page.evaluate(() => window.__xss)), "markup was rendered");
    assert((await page.textContent("#sc-text")).includes("<img src=x"), "text shown literally");
  });
  await check("screening: a listed name is a hit and an unrelated one is not, from the sanctions endpoint", async () => {
    await page.goto(BASE + "/app#/scam/screening");
    await page.waitForSelector("#sn");
    const list = require("fs").readFileSync(path.join(__dirname, "..", "..", "service", "models", "sanctions_sdn.csv"), "utf8").split("\n")[1] || "";
    const listed = list.split(",")[1]; // the first listed name
    const screen = async (name) => {
      await page.fill("#sn input[name=name]", name);
      const [r] = await Promise.all([page.waitForResponse((x) => x.url().endsWith("/v2/sanctions/screen")), page.click("#sn button[type=submit]")]);
      await page.waitForSelector("#sn-out");
      return r.json();
    };
    const hit = await screen(listed);
    assert(await page.getAttribute("#sn-out", "data-hit") === String(hit.hit) && hit.matches.length >= 1, "shown hit differs");
    assert((await page.textContent("#sn-out")).includes(hit.matches[0].list_id), "list id shown");
    const miss = await screen("Zzqx Wvut");
    assert(miss.hit === false && await page.getAttribute("#sn-out", "data-hit") === "false", "unrelated name flagged");
    await page.fill("#sn input[name=name]", "");
    await page.click("#sn button[type=submit]");
    assert(await page.evaluate(() => document.querySelector("#sn input[name=name]").validity.valueMissing), "empty name accepted");
    assert((await page.textContent("#sn-eval")).includes("research/out/sanctions_eval_v2.json"), "evaluation source caption");
  });
  await check("screening: the payee check gives a verdict and the evaluation card cites its file", async () => {
    await page.goto(BASE + "/app#/scam/screening");
    await page.waitForSelector("#py");
    const ask = async (entered, holder) => {
      await page.fill("#py input[name=entered_name]", entered);
      await page.fill("#py input[name=account_name]", holder);
      const [r] = await Promise.all([page.waitForResponse((x) => x.url().endsWith("/v2/payee/check")), page.click("#py button[type=submit]")]);
      await page.waitForSelector("#py-out");
      return r.json();
    };
    const same = await ask("Priya Sharma", "Priya Sharma");
    assert(same.verdict === "match" && await page.getAttribute("#py-out", "data-verdict") === "match", JSON.stringify(same));
    const other = await ask("Priya Sharma", "Rahul Verma Traders");
    assert(other.verdict === "no_match" && (await page.textContent("#py-out")).includes(other.score.toFixed(4)), JSON.stringify(other));
    assert((await page.textContent("#py-eval")).includes("research/out/payee_check_eval_v2.json"), "evaluation source caption");
  });
  await check("screening: consortium check and publish; a viewer is refused, an analyst publishes and the ledger shows the entry", async () => {
    await page.goto(BASE + "/app#/scam/screening");
    await page.waitForSelector("#cs-ledger, #cs .empty");
    const settle = async (role) => { await who(role); await page.waitForTimeout(500); await page.waitForSelector("#cs-ledger, #cs .empty"); }; // a new key remounts the section
    const id = "0101:SMK" + Date.now();
    await page.fill('form[aria-label="Check an identifier"] input[name=identifier]', id);
    await page.click('form[aria-label="Check an identifier"] button');
    await page.waitForSelector("#cs-out[data-flagged=false]");
    const pub = async () => { await page.fill('form[aria-label="Publish a flag"] input[name=identifier]', id);
      await page.fill('form[aria-label="Publish a flag"] input[name=reason]', "smoke");
      await page.click('form[aria-label="Publish a flag"] button'); };
    await settle("viewer");
    await pub();
    await page.waitForSelector("#cs .msg.err");
    assert((await page.textContent("#cs .msg.err")).includes("Not allowed for this role"), await page.textContent("#cs .msg.err"));
    await settle("analyst");
    await pub();
    await page.waitForSelector("#cs-pub");
    await page.fill('form[aria-label="Check an identifier"] input[name=identifier]', id);
    await page.click('form[aria-label="Check an identifier"] button');
    await page.waitForSelector("#cs-out[data-flagged=true]");
    assert(await page.locator("#cs-ledger tbody tr").count() >= 1 && (await page.textContent("#cs")).includes("chain valid"), "ledger");
    assert(!(await page.textContent("#cs-ledger")).includes(id), "raw identifier in the ledger");
  });
  await check("behaviour: typed keystroke capture and the synthetic demo return the server's real result", async () => {
    await page.goto(BASE + "/app#/behaviour");
    await page.waitForSelector("#bh-type");
    assert(await page.locator("text=consent-based demonstration").count() >= 5, "consent labels");
    const phrase = "the quick brown fox jumps over the lazy dog then reads the paper";
    // wait for the click handler to finish, not for the response: it sets the status after parsing the body, then clears
    // the box and the captured keys, so typing earlier would lose keys and reading earlier would see the old status
    for (let i = 1; i <= 3; i++) {
      await page.locator("#bh-type").pressSequentially(phrase, {delay: 25});
      await page.click("#bh-enrol");
      await page.waitForFunction((n) => document.querySelector("#bh-tstat").textContent.includes(`${n} enrolment session(s)`) &&
        document.querySelector("#bh-type").value === "", i);
    }
    await page.locator("#bh-type").pressSequentially(phrase, {delay: 25});
    // hold times: pressSequentially holds a key for the whole delay, so every letter has one, next to the pairs
    const [sent, resp] = await Promise.all([page.waitForRequest((r) => r.url().endsWith("/behaviour/check")), page.waitForResponse((r) => r.url().endsWith("/behaviour/check")), page.click("#bh-check")]);
    const names = Object.keys(sent.postDataJSON().digraphs);
    assert(names.some((k) => k.length === 1) && names.some((k) => k.length === 2), "pairs and hold times: " + names);
    const r = await resp.json();
    await page.waitForSelector("[data-typing]");
    assert(r.ready === true && typeof r.score === "number", JSON.stringify(r));
    assert((await page.textContent("#bh-tout")).includes(r.score.toFixed(3)), "shown score differs");
    await page.click("#bh-synth");
    await page.waitForFunction(() => document.querySelectorAll("[data-typing]").length === 2, null, {timeout: 15000});
    const kinds = await page.locator("[data-typing]").evaluateAll((l) => l.map((x) => x.dataset.typing));
    assert(kinds[0] === "match" && kinds[1] === "anomaly", "synthetic owner/impostor: " + kinds);
  });
  await check("behaviour: the typing rhythm is drawn from the samples against the enrolled range, live while typing", async () => {
    const art = page.locator(".bh-art svg");
    const said = await art.getAttribute("aria-label"), pairs = Number(said.match(/over (\d+) letter pairs/)[1]);
    assert(said.includes("3 enrolled sample(s)") && pairs > 20 && await art.locator(".band").count() === pairs, said);
    assert(await art.locator(".line").count() === 2 && await art.locator(".line.l-anomaly").count() === 1, "an owner line and an impostor line");
    const [own, imp] = [...said.matchAll(/(\d+) of \d+ pairs inside/g)].map((m) => Number(m[1]));
    assert(own > imp, `owner ${own} inside, impostor ${imp}`);
    assert(await page.locator(".bh-art [style]").count() === 0, "style attributes");
    await page.click("#bh-reset");
    assert(await art.locator(".line, .band").count() === 0 && (await art.textContent()).includes("Your rhythm is drawn here"), "a new profile is empty");
    await page.locator("#bh-type").pressSequentially("the quick", {delay: 40});
    assert(await art.locator(".line").count() === 1 && await art.locator(".line circle").count() >= 4, "the line grows while typing");
    await page.click("#bh-reset");
  });
  await check("behaviour: account-takeover check, identity and duress show the endpoints' outcomes", async () => {
    await page.click('[data-preset="swap"]');
    const [resp] = await Promise.all([page.waitForResponse((x) => x.url().endsWith("/v2/authenticate")), page.click("#bh-pf button[type=submit]")]);
    const r = await resp.json();
    await page.waitForSelector("[data-takeover]");
    assert(r.decision !== "allow" && r.challenge_type !== "sms_otp" && await page.getAttribute("[data-takeover]", "data-takeover") === r.decision, JSON.stringify(r).slice(0, 200));
    assert((await page.textContent("#bh-pout")).includes(r.model_version), "model version");
    if (r.decision === "challenge") {
      await page.click('[data-ch][data-pass="0"]');
      await page.waitForSelector('[data-takeover="block"]');
    }
    await page.click("#bh-if button");
    await page.waitForSelector('[data-identity="deny_otp_reverify"]');
    // the PINs are password fields, are cleared once sent and are never shown back
    assert(await page.locator("#bh-df input[type=password]").count() === 3, "PIN fields are password fields");
    await page.fill("#bh-df [name=normal]", "2580");
    await page.fill("#bh-df [name=duress]", "0852");
    await page.click("#bh-dreg");
    await page.waitForSelector("#bh-dout .msg.ok");
    assert(!/2580|0852/.test(await page.innerText("#bh-dout")), "registered PINs shown back");
    assert(await page.inputValue("#bh-df [name=duress]") === "", "duress PIN field not cleared");
    await page.fill("#bh-df [name=pin]", "0852");
    await page.click("#bh-df button[type=submit]");
    await page.waitForSelector('[data-duress="duress"]');
    const shown = await page.innerText("#bh-dout");
    assert(shown.includes("Payment successful") && !/held|duress|coerc|alerted/i.test(shown), "a duress match must look like success on screen: " + shown);
    await page.click("#bh-dout summary");
    assert(/held/.test(await page.innerText("#bh-dout")), "operator record");
    await page.fill("#bh-df [name=pin]", "2580");
    await page.click("#bh-df button[type=submit]");
    await page.waitForSelector('[data-duress="ok"]');
    assert(await page.textContent("#bh-dout [data-customer-sees]") === "Payment successful", "normal PIN outcome");
  });
  await check("behaviour: onboarding scores a sample application and the model figures carry their sources", async () => {
    await page.goto(BASE + "/app#/behaviour");
    await page.waitForSelector("#bh-of");
    for (const k of ["mule", "genuine"]) {
      await page.click(`[data-sample="${k}"]`);
      const [resp] = await Promise.all([page.waitForResponse((x) => x.url().endsWith("/v2/onboard")), page.click("#bh-of button[type=submit]")]);
      const r = await resp.json();
      await page.waitForSelector("[data-onboard]");
      assert(typeof r.risk === "number" && (await page.textContent("#bh-oout")).includes(r.risk.toFixed(3)), "shown risk differs: " + JSON.stringify(r));
      assert(await page.getAttribute("[data-onboard]", "data-onboard") === (r.flag ? "flag" : "open"), "flag");
    }
    assert(await page.locator("#bh-typing-fig tbody tr").count() === 2 && await page.locator("#bh-sim-fig tbody tr").count() >= 3, "figure tables");
    assert(await page.locator("#bh-figs .src a[href^='#src-']").count() >= 2, "figure captions cite a source");
    const panel = await page.textContent(".sources-panel");
    assert(/research\/out\/typing_holds_eval\.json/.test(panel) && /research\/out\/pramaan_eval\.json/.test(panel), "sources panel lists the result files");
  });
  await check("behaviour: unavailable signals are labelled and no console error", async () => {
    const mouse = await page.textContent('#bh-na [data-na="mouse"]');
    assert(/not available/.test(mouse) && /module exists, not served/.test(mouse) && /balabit_eval\.json/.test(mouse), mouse);
    assert(await page.locator("#bh-na li").count() === 3, "unavailable list");
    await page.waitForSelector("#bh-sess table, #bh-sess .empty");
    const real = errors.filter((e) => !/status of (401|403|400|422|503)/.test(e));
    assert(real.length === 0, real.join(" | "));
  });

  // ---- W8: whole-site audit. Every route at this viewport: no console error, no CSP violation, no horizontal page scroll,
  // every form control labelled, every button and link named, text contrast at least WCAG AA (an axe-like check written here:
  // axe-core is MPL-2.0, which this project does not vendor).
  const audit = () => page.evaluate(() => {
    const out = {unlabelled: [], unnamed: [], contrast: [], overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth};
    const visible = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
    const named = (e) => (e.getAttribute("aria-label") || e.getAttribute("title") || e.textContent || "").trim() ||
      (e.getAttribute("aria-labelledby") || "").split(" ").map((id) => document.getElementById(id)?.textContent || "").join("").trim();
    const tag = (e) => e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + (e.name ? `[name=${e.name}]` : "") + (e.className && typeof e.className === "string" ? "." + e.className.split(" ")[0] : "");
    for (const e of document.querySelectorAll("input:not([type=hidden]), select, textarea")) {
      if (!visible(e) || e.closest(".__________cytoscape_container")) continue;
      const lab = e.getAttribute("aria-label") || e.getAttribute("aria-labelledby") || e.closest("label") || (e.id && document.querySelector(`label[for="${e.id}"]`)) || e.getAttribute("title");
      if (!lab) out.unlabelled.push(tag(e));
    }
    for (const e of document.querySelectorAll("button, a[href], [role=button]")) if (visible(e) && !named(e)) out.unnamed.push(tag(e));
    for (const e of document.querySelectorAll("img")) if (!e.hasAttribute("alt")) out.unnamed.push(tag(e));
    // contrast of every visible text run against the first opaque background behind it
    const rgb = (c) => (c.match(/[\d.]+/g) || []).map(Number);
    const lum = ([r, g, b]) => [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
    const bgOf = (e) => { for (let x = e; x; x = x.parentElement) { const c = rgb(getComputedStyle(x).backgroundColor); if (c.length >= 3 && (c[3] ?? 1) > 0.5) return c; } return [255, 255, 255]; };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const e = n.parentElement;
      if (!n.textContent.trim() || seen.has(e) || !visible(e) || e.closest("[disabled], [aria-disabled=true], .__________cytoscape_container, noscript, script, style, option")) continue;
      seen.add(e);
      let op = 1; for (let x = e; x; x = x.parentElement) op *= +getComputedStyle(x).opacity;
      if (op < 1) continue; // faded (disabled) controls are exempt
      const cs = getComputedStyle(e), fg = rgb(cs.color);
      if ((fg[3] ?? 1) < 1) continue;
      const [l1, l2] = [lum(fg), lum(bgOf(e))].sort((a, b) => b - a);
      const ratio = (l1 + 0.05) / (l2 + 0.05), size = parseFloat(cs.fontSize), bold = +cs.fontWeight >= 700;
      const need = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
      if (ratio < need) out.contrast.push(`${tag(e)} "${n.textContent.trim().slice(0, 24)}" ${ratio.toFixed(2)} < ${need}`);
    }
    out.csp = window.__csp;
    return out;
  });
  const auditRoutes = () => ["dashboard", "transactions", `transactions/${triaged}`, "scam", "scam/screening", "behaviour", "network?account=MULE01&bank=0200", "alerts", `alerts/${triaged}`,
    "investigations", `investigations/${caseId}`, `assistant/${caseId}`, "reports", `reports/${caseId}`, "pilot"];
  for (const theme of ["light", "dark"]) {
    await check(`audit (${theme} theme): every route is console-error-free, CSP-clean, labelled, named, AA contrast and fits the width`, async () => {
      await page.emulateMedia({colorScheme: theme});
      const bad = [];
      for (const r of auditRoutes()) {
        const n0 = errors.length;
        await page.goto(BASE + `/app?audit=${theme}#/` + r);
        await page.waitForSelector("#main > *:not([role=status])", {timeout: 15000});
        await page.waitForLoadState("networkidle");
        const a = await audit();
        const errs = errors.slice(n0);
        if (errs.length) bad.push(`${r}: console ${errs.join(" | ")}`);
        if (a.csp.length) bad.push(`${r}: CSP ${a.csp.join(", ")}`);
        if (a.overflow > 0) bad.push(`${r}: page scrolls sideways by ${a.overflow}px`);
        if (a.unlabelled.length) bad.push(`${r}: unlabelled ${a.unlabelled.join(", ")}`);
        if (a.unnamed.length) bad.push(`${r}: unnamed ${a.unnamed.join(", ")}`);
        if (a.contrast.length) bad.push(`${r}: contrast ${a.contrast.slice(0, 4).join("; ")}`);
      }
      await page.emulateMedia({colorScheme: null});
      assert(bad.length === 0, bad.join(" || "));
    });
  }

  await check("fonts: all three families come from this server, and no page asked another server for anything", async () => {
    for (const path of ["/", "/app#/alerts", "/report"]) {
      await page.goto(BASE + path);
      const missing = await page.evaluate(async () => {
        await Promise.all(["Instrument Serif", "Geist", "Geist Mono"].map((f) => document.fonts.load(`400 16px "${f}"`, "Rs \u20b9 12")));
        const loaded = [...document.fonts].filter((x) => x.status === "loaded").map((x) => x.family.replace(/["']/g, ""));
        return ["Instrument Serif", "Geist", "Geist Mono"].filter((f) => !loaded.includes(f));
      });
      assert(!missing.length, `${path}: not loaded: ${missing.join(", ")}`);
    }
    assert(!outside.size, "asked " + [...outside].join(", "));
  });

  await check("audit: the CSP header is set on the app and every page route still answers", async () => {
    const r = await page.request.get(BASE + "/app");
    const csp = r.headers()["content-security-policy"] || "";
    assert(/script-src 'self'/.test(csp) && !/unsafe-inline'[^;]*script|script-src[^;]*unsafe/.test(csp), "CSP: " + csp);
    for (const href of ["/", "/console", "/investigate", "/report", "/docs", "/openapi.json", "/favicon.svg"]) assert((await page.request.get(BASE + href)).ok(), href);
  });

  // The retired Live Console and Investigator pages answer 302 to the workspace section that replaced each.
  await check("retired pages: /console and /investigate redirect (302) to the workspace and land under the app CSP with no console error", async () => {
    const bad = [];
    for (const [href, to, hash] of [["/console", "/app#/dashboard", "#/dashboard"], ["/investigate", "/app#/alerts", "#/alerts"]]) {
      const r = await page.request.get(BASE + href, {maxRedirects: 0});
      if (r.status() !== 302 || r.headers()["location"] !== to) bad.push(`${href}: ${r.status()} ${r.headers()["location"]}`);
      errors.length = 0;
      await page.goto(BASE + href);
      await page.waitForFunction((h) => location.pathname === "/app" && location.hash === h, hash, {timeout: 10000}).catch(() => bad.push(`${href}: did not land on ${to}`));
      await page.waitForSelector("#main > *:not([role=status])", {timeout: 10000});
      await page.waitForTimeout(300);
      const v = await page.evaluate(() => window.__csp || []);
      if (v.length) bad.push(`${href}: CSP violation ${v.join(", ")}`);
      if (errors.length) bad.push(`${href}: console ${errors.join(" | ")}`);
    }
    errors.length = 0;
    assert(bad.length === 0, bad.join(" || "));
  });

  await check("audit: keyboard: skip link first, visible focus on every stop, the alert takes and returns focus, dialog closes on Escape", async () => {
    await page.goto(BASE + "/app?kb=1#/alerts");
    await page.waitForSelector("#al-table tbody [data-open]");
    await page.keyboard.press("Tab");
    assert(await page.evaluate(() => document.activeElement.classList.contains("skip")), "first Tab stop is the skip link");
    assert(await page.evaluate(() => document.activeElement.getBoundingClientRect().left >= 0), "skip link visible on focus");
    await page.keyboard.press("Enter");
    assert(await page.evaluate(() => document.activeElement.id === "main" || location.hash.startsWith("#main") || document.activeElement.closest("#main")), "skip link moves focus to the content");
    await page.goto(BASE + "/app?kb=2#/alerts");
    await page.waitForSelector("#al-table tbody [data-open]");
    const noRing = [];
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      const f = await page.evaluate(() => { const e = document.activeElement, cs = getComputedStyle(e);
        return {t: e.tagName + (e.id ? "#" + e.id : ""), ring: (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== "none"}; });
      if (!f.ring && f.t !== "BODY") noRing.push(f.t);
    }
    assert(noRing.length === 0, "no visible focus: " + [...new Set(noRing)].join(", "));
    await page.locator("#al-table [data-open]").first().focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#al-drawer");
    assert(await page.evaluate(() => document.activeElement.id === "al-close"), "focus moves into the drawer");
    if (await page.locator('#al-drawer[aria-modal="true"]').count()) { // over the list: Tab stays inside
      for (let i = 0; i < 60; i++) await page.keyboard.press("Tab");
      assert(await page.evaluate(() => !!document.activeElement.closest("#al-drawer")), "focus stays in the drawer");
    } else { // beside the list: both can be reached, and nothing covers the list
      assert(await page.locator("#scrim").isHidden(), "no scrim beside the list");
      await page.keyboard.press("Shift+Tab");
      assert(await page.evaluate(() => !!document.activeElement.closest(".desk-list")), "the list is one step back");
      await page.keyboard.press("Tab");
      assert(await page.evaluate(() => !!document.activeElement.closest("#al-drawer")), "and the alert one step on");
    }
    await page.keyboard.press("Escape");
    assert(await page.locator("#al-drawer").count() === 0 && await page.evaluate(() => !!document.activeElement.closest("#al-table")), "Escape closes and returns focus");
    await page.check("[data-pick]");
    await page.click("#al-case");
    await page.waitForSelector("dialog[open]");
    await page.keyboard.press("Escape");
    assert(await page.locator("dialog[open]").count() === 0, "dialog closes on Escape");
  });

  await check("audit: malformed input on every form gives a clear message, never raw JSON", async () => {
    const said = async (sel, re) => { await page.waitForFunction(([s, src]) => new RegExp(src).test(document.querySelector(s)?.textContent || ""), [sel, re.source], {timeout: 8000})
      .catch(async () => { throw new Error(`${sel}: ${(await page.textContent(sel).catch(() => "missing")).trim().slice(0, 160)}`); });
      assert(!/\[\{"type"/.test(await page.textContent(sel)), `${sel} shows raw JSON`); };
    await who("analyst");
    // transactions: min above max is refused by the server and said so
    await page.goto(BASE + "/app#/transactions");
    await page.waitForSelector("#tx-form");
    await page.fill("#tx-form [name=min_amount]", "500");
    await page.fill("#tx-form [name=max_amount]", "100");
    await page.click("#tx-form [type=submit]");
    await said("#main", /min_amount is above max_amount/);
    await page.click("#tx-clear");
    // network: an unknown account, and markup typed as an account, are shown as text
    await page.goto(BASE + "/app#/network?account=MULE01&bank=0200");
    await page.waitForSelector("#nw-search");
    await page.fill("#nw-search", "<img src=x onerror=alert(1)>");
    await page.press("#nw-search", "Enter");
    await said("#nw-msg", /No stored payment names account|Request failed/);
    assert(await page.locator("#nw-msg img").count() === 0, "markup rendered");
    // alert triage: SLA hours that are not a positive number; a case with a blank title
    await page.goto(BASE + "/app#/alerts");
    await page.waitForSelector("#al-table tbody [data-open]");
    await page.locator("#al-table [data-open]").first().click();
    for (const v of ["abc", "-5", "99999"]) {
      await page.fill("#al-triage [name=sla_hours]", v);
      await page.click("#al-triage [type=submit]");
      await said("#al-tmsg", /SLA hours must be a number above 0/);
    }
    await page.fill("#al-triage [name=sla_hours]", "");
    await page.click("#al-triage [type=submit]");
    await said("#al-tmsg", /Nothing changed/);
    await page.keyboard.press("Escape");
    await page.check("[data-pick]");
    await page.click("#al-case");
    await page.fill("dialog [name=title]", "   ");
    await page.click("dialog [type=submit]");
    await said("#al-cmsg", /A title is needed/);
    await page.keyboard.press("Escape");
    // review: a malformed body and an unknown action are refused by the server
    const key = await page.inputValue("#who-key");
    const bad = await page.request.post(BASE + `/api/v2/alerts/${triaged}/review`, {headers: {"X-Analyst-Key": key, "X-Nonce": "smoke-" + Date.now(), "content-type": "application/json"}, data: Buffer.from("{bad")});
    const unk = await page.request.post(BASE + `/api/v2/alerts/${triaged}/review`, {headers: {"X-Analyst-Key": key, "X-Nonce": "smoke2-" + Date.now(), "content-type": "application/json"}, data: {action: "delete"}});
    assert(bad.status() === 422 && [400, 403].includes(unk.status()), `review: ${bad.status()} ${unk.status()}`);
    for (const q of ["sort=nope", "limit=x", "demo=maybe"]) assert((await page.request.get(BASE + "/api/v2/alerts?" + q)).status() === 422, q);
    // investigation: a blank comment
    await ws(caseId);
    await page.fill('[data-act="comment"] textarea', "   ");
    await page.click('[data-act="comment"] [type=submit]');
    await said("#ws-msg", /\S/);
    // behaviour: a negative amount, a short PIN, a check before enrolment
    await page.goto(BASE + "/app#/behaviour");
    await page.waitForSelector("#bh-pf");
    await page.fill("#bh-pf [name=amount]", "-1");
    await page.click("#bh-pf button[type=submit]");
    await said("#bh-pout", /Amount must be a number of 0 or more/);
    await page.fill("#bh-df [name=normal]", "12");
    await page.fill("#bh-df [name=duress]", "0852");
    await page.click("#bh-dreg");
    await said("#bh-dout", /PINs are 4 to 6 digits/);
    await page.click("#bh-reset");
    await page.click("#bh-check");
    await said("#bh-tout", /Type the sentence first/);
    await page.click("[data-sample=genuine]");
    await page.fill("#bh-of [name=age]", "4.5");
    await page.click("#bh-of button[type=submit]");
    await said("#bh-oout", /Customer age must be a whole number/);
  });

  await check("audit: every remaining control is exercised once (dashboard buckets, theme, filters, zoom, tabs, presets, pickers)", async () => {
    await page.goto(BASE + "/app#/dashboard");
    await page.waitForSelector("[data-bucket]");
    for (const b of ["day", "hour"]) {
      await page.click(`[data-bucket="${b}"]`);
      await page.waitForSelector(`[data-bucket="${b}"][aria-pressed="true"]`);
      assert(await page.locator("#main svg rect, #main svg path").count() > 0, "chart drawn for " + b);
    }
    await page.locator('#main a[href^="#/alerts/"]').first().click();
    await page.waitForSelector("#al-drawer");
    await page.keyboard.press("Escape");
    const t0 = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    await page.click("#theme");
    assert(await page.evaluate(() => document.documentElement.getAttribute("data-theme")) !== t0, "theme toggles");
    await page.click("#theme");
    await page.goto(BASE + "/app#/transactions");
    await page.waitForSelector("#tx-form");
    await page.selectOption("#tx-form [name=source]", "assess");
    await page.fill("#tx-form [name=max_amount]", "1000000");
    await page.fill("#tx-form [name=to]", "2030-01-01T00:00");
    await page.click("#tx-form [type=submit]");
    await page.waitForFunction(() => /source=assess/.test(location.hash));
    if (await page.locator("#tx-next:not([disabled])").count()) { await page.click("#tx-next"); await page.waitForSelector("#tx-prev:not([disabled])"); await page.click("#tx-prev"); }
    await page.goto(BASE + "/app#/scam");
    await page.waitForSelector("#sc-hf");
    await page.selectOption("#sc-form [name=channel]", {index: 1});
    await page.fill("#sc-hf [name=q]", "UPI");
    await Promise.all([page.waitForResponse((r) => /\/api\/v2\/messages\?.*q=UPI/.test(r.url())), page.click("#sc-hf button")]);
    await page.waitForSelector("#sc-hist, #sc-htable, #main .empty");
    await page.goto(BASE + "/app#/behaviour");
    await page.waitForSelector("#bh-pf");
    for (const p of ["owner", "coached"]) {
      await page.click(`[data-preset="${p}"]`);
      const [r] = await Promise.all([page.waitForResponse((x) => x.url().endsWith("/v2/authenticate")), page.click("#bh-pf button[type=submit]")]);
      assert(r.ok(), "account-takeover check " + p);
    }
    await page.click("#bh-if button");
    await page.waitForSelector("[data-identity]");
    await page.goto(BASE + "/app#/network?account=MULE01&bank=0200");
    await page.waitForFunction(() => document.querySelector("#nw-graph")?._cyreg?.cy?.nodes().length > 0);
    const z = () => page.evaluate(() => document.querySelector("#nw-graph")._cyreg.cy.zoom());
    const z0 = await z();
    await page.click("#nw-in");
    assert(await z() > z0, "zoom in");
    await page.click("#nw-out");
    await page.click("#nw-fit");
    await page.fill("#nw-from", "2022-09-01T00:00");
    await page.dispatchEvent("#nw-from", "change");
    await page.waitForFunction(() => /from=/.test(location.hash));
    await page.fill("#nw-to", "2022-09-30T00:00");
    await page.dispatchEvent("#nw-to", "change");
    await page.waitForFunction(() => /to=/.test(location.hash));
    await page.click("#nw-form button >> nth=0");
    await page.goto(BASE + "/app#/investigations");
    await page.waitForSelector(".tabs");
    for (const tab of ["pending", "critical", "sla", "open"]) {
      await page.click(`.tabs a[href$="tab=${tab}"]`);
      await page.waitForFunction((t) => location.hash.endsWith("tab=" + t) && document.querySelector('.tabs a[aria-selected="true"]'), tab);
    }
    await page.goto(BASE + "/app#/assistant/" + caseId);
    await page.waitForSelector("#as-pick");
    const other = await page.locator("#as-pick option").evaluateAll((os, c) => os.map((o) => o.value).find((v) => v !== c), caseId);
    if (other) { await page.selectOption("#as-pick", other); await page.waitForFunction((c) => location.hash === "#/assistant/" + c, other); }
    const real = errors.filter((e) => !/status of (401|403|400|404|409|422|503)/.test(e));
    assert(real.length === 0, real.join(" | "));
  });

  if (SHOTS) {
    await page.selectOption("#who-key", "");
    for (const [w, h, tag] of SIZES) {
      const c = await browser.newContext({viewport: {width: w, height: h}, deviceScaleFactor: 2, reducedMotion: "reduce"});
      const p = await c.newPage();
      await p.goto(BASE + "/app#/dashboard");
      await p.waitForSelector(".kpi");
      await p.waitForTimeout(400);
      await p.screenshot({path: path.join(OUT, `w3-dashboard-${tag}.png`), fullPage: true});
      await p.goto(BASE + "/app#/alerts");
      await p.waitForSelector("#al-table tbody [data-open]");
      await p.screenshot({path: path.join(OUT, `w3-alerts-${tag}.png`), fullPage: true});
      await p.locator("#al-table [data-open]").first().click();
      await p.waitForSelector("#al-drawer");
      await p.screenshot({path: path.join(OUT, `w3-alert-drawer-${tag}.png`)});
      await p.goto(BASE + "/app#/network?account=MULE01&bank=0200&depth=2");
      await p.waitForFunction(() => document.querySelector("#nw-graph")?._cyreg?.cy?.edges().length > 0);
      await p.waitForTimeout(400);
      await p.screenshot({path: path.join(OUT, `w4-network-${tag}.png`), fullPage: true});
      await p.goto(BASE + "/app#/investigations?tab=all");
      await p.waitForSelector(".tabs");
      await p.screenshot({path: path.join(OUT, `w5-investigations-${tag}.png`), fullPage: true});
      await p.goto(BASE + "/app#/investigations/" + caseId);
      await p.waitForSelector("#ws-accounts a");
      await p.locator("[data-ev-verify]").first().click();
      await p.waitForSelector(".ev-out .msg");
      await p.waitForTimeout(300);
      await p.screenshot({path: path.join(OUT, `w5-case-${tag}.png`), fullPage: true});
      await p.click("[data-nr-gen]");
      await p.waitForSelector(".nr-out .nr-st");
      await p.locator("#ws-ai").scrollIntoViewIfNeeded();
      await p.screenshot({path: path.join(OUT, `w6-case-draft-${tag}.png`)});
      await p.goto(BASE + "/app#/assistant/" + caseId);
      await p.waitForSelector("[data-nr-gen]");
      await p.click("[data-nr-gen]");
      await p.waitForSelector(".nr-out .nr-st");
      await p.screenshot({path: path.join(OUT, `w6-assistant-${tag}.png`), fullPage: true});
      await p.goto(BASE + "/app#/reports");
      await p.waitForSelector(`a[href="#/reports/${caseId}"]`);
      await p.screenshot({path: path.join(OUT, `w6-reports-${tag}.png`), fullPage: true});
      await p.goto(BASE + "/app#/reports/" + caseId);
      await p.waitForSelector("#rp-verify", {timeout: 20000});
      await p.waitForFunction(() => document.querySelector("#rp-graph")?._cyreg?.cy?.nodes().length > 0, null, {timeout: 10000});
      await p.waitForTimeout(300);
      await p.screenshot({path: path.join(OUT, `w6-report-${tag}.png`), fullPage: true});
      await p.emulateMedia({media: "print"});
      await p.screenshot({path: path.join(OUT, `w6-report-print-${tag}.png`), fullPage: true});
      await p.emulateMedia({media: "screen"});
      await p.goto(BASE + "/app#/scam");
      await p.waitForSelector("#sc-htable");
      await p.click('[data-sample="scam"]');
      await p.click("#sc-go");
      await p.waitForSelector(".sc-res");
      await p.screenshot({path: path.join(OUT, `w7-scam-${tag}.png`), fullPage: true});
      await p.goto(BASE + "/app#/behaviour");
      await p.waitForSelector("#bh-sess table, #bh-sess .empty");
      await p.click("#bh-synth");
      await p.waitForFunction(() => document.querySelectorAll("[data-typing]").length === 2);
      await p.click('[data-preset="swap"]');
      await p.click("#bh-pf button[type=submit]");
      await p.waitForSelector("[data-takeover]");
      await p.screenshot({path: path.join(OUT, `w7-behaviour-${tag}.png`), fullPage: true});
      await c.close();
    }
  }

  // ---- the workspace shell and design system
  await check("shell: the menu button opens the sections and closes on Escape, on the page behind it and on a choice", async () => {
    await page.goto(BASE + "/app?menu=1#/alerts");
    await page.waitForSelector("#al-table table");
    const menu = page.locator("#menu"), open = () => menu.getAttribute("aria-expanded"), nav = page.locator("#nav");
    if (vw > 1100) { assert(!(await menu.isVisible()) && await nav.isVisible(), "a wide window shows the sections without a menu button"); return; }
    assert(await menu.isVisible() && await open() === "false" && !(await nav.isVisible()), "closed at first");
    assert(await page.locator("#" + await menu.getAttribute("aria-controls")).count() === 1, "aria-controls names the side");
    await menu.click();
    assert(await open() === "true" && await nav.isVisible(), "opens");
    assert(await page.evaluate(() => document.activeElement.getAttribute("aria-current") === "page"), "the focus moves to the current section");
    await page.keyboard.press("Escape");
    assert(await open() === "false" && !(await nav.isVisible()) && await page.evaluate(() => document.activeElement.id === "menu"), "Escape closes it and gives the focus back");
    await menu.click();
    await page.mouse.click(vw - 10, vh - 10);
    assert(await open() === "false" && !(await nav.isVisible()), "a click beside it closes it");
    await menu.click();
    await page.click('#nav a[href="#/reports"]');
    await page.waitForFunction(() => location.hash === "#/reports" && document.activeElement.id === "main");
    const closed = async (how) => assert(await open() === "false" && !(await page.locator(".nav-scrim").count()) && !(await page.locator(".main[inert]").count()), how + " closes it and frees the page");
    await closed("choosing a section");
    assert(!(await nav.isVisible()), "the sections are hidden again");
    await menu.click();
    await page.click('#nav a[href="#/reports"]');
    await page.waitForFunction(() => document.activeElement.id === "main");
    await closed("choosing the same section");
    await menu.click();
    await page.goBack();
    await page.waitForFunction(() => location.hash === "#/alerts" && document.activeElement.id === "main");
    await closed("the Back button");
    await menu.click();
    await page.setViewportSize({width: 1200, height: vh});
    await page.waitForFunction(() => !document.querySelector(".main[inert]"));
    await closed("a wide window");
    await page.setViewportSize({width: vw, height: vh});
  });

  await check("shell: a server that is not a demo shows in full whose key is set, or that it is not recognised", async () => {
    const bad = [], me = {analyst: "analyst.asha", role: "analyst"};
    await page.route("**/api/v2/demo/analysts", (r) => r.fulfill({json: []}));
    try {
      await page.goto(BASE + "/app?who=1#/reports");
      for (const [answer, text] of [[{json: me}, "analyst.asha (analyst)"], [{status: 401, json: {detail: "unknown key"}}, "key not recognised"]]) {
        await page.route("**/api/v2/whoami", (r) => r.fulfill(answer));
        await page.waitForSelector("#who-key[type=password]");
        await page.fill("#who-key", "a-bank-key");
        await page.locator("#who button").first().click();
        await page.waitForFunction((t) => document.querySelector("#who-me").textContent === t, text);
        for (const w of new Set([vw, 390, 640, 768, 1024, 1180])) {
          await page.setViewportSize({width: w, height: vh});
          bad.push(...await page.evaluate(([t, w]) => {
            const e = document.querySelector("#who-me"), out = [], b = [...document.querySelectorAll(".top > *:not(.top-end):not(.who), .top-end > *:not(.who), .who > *:not(label)")].map((x) => [x.id || x.className || x.textContent, x.getBoundingClientRect()]).filter(([, r]) => r.width);
            if (e.scrollWidth > e.clientWidth || e.clientWidth < 80 || e.title !== t) out.push(`"${t}" is cut to ${e.clientWidth} of ${e.scrollWidth}`);
            if (document.querySelector("#who-key").clientWidth < 60) out.push("key box too narrow");
            for (const [n, r] of b) if (r.left < 0 || r.right > innerWidth) out.push(n + " leaves the page");
            b.forEach(([n, x], i) => b.slice(i + 1).forEach(([m, y]) => { if (x.left < y.right && y.left < x.right && x.top < y.bottom && y.top < x.bottom) out.push(`${n} on ${m}`); }));
            if (document.documentElement.scrollWidth > document.documentElement.clientWidth) out.push("scrolls sideways");
            return out.map((x) => `${w}: ${x}`);
          }, [text, w]));
        }
        await page.setViewportSize({width: vw, height: vh});
        await page.unroute("**/api/v2/whoami");
      }
    } finally {
      await page.unroute("**/api/v2/whoami"); await page.unroute("**/api/v2/demo/analysts");
      await page.setViewportSize({width: vw, height: vh});
      await page.evaluate(() => sessionStorage.clear());
      await page.reload();
      await page.waitForSelector('[data-pill="demo"]');
    }
    assert(bad.length === 0, bad.join(" | "));
  });

  await check("shell: Sources shows its count, opens and closes the panel, is remembered, and a citation opens it", async () => {
    await page.goto(BASE + "/app?src=1#/pilot");
    await page.waitForSelector("#ops-restore a[href^='#src-']");
    const panel = page.locator(".sources-panel"), btn = page.locator("#sources-toggle");
    assert(!(await panel.isVisible()) && await btn.getAttribute("aria-expanded") === "false", "closed below 1600 px");
    assert(+(await btn.locator(".cnt").textContent()) === await panel.locator("li").count(), "the count is the number of entries");
    const cite = page.locator("#ops-restore a[href^='#src-']").first(), target = await cite.getAttribute("href");
    await cite.click();
    assert(await panel.isVisible() && await page.locator(`.sources-panel li${target} code`).isVisible(), "a citation opens the panel at its entry");
    await page.waitForFunction((t) => "#" + document.activeElement.id === t, target);
    assert(await page.evaluate(() => location.hash) === "#/pilot", "the address keeps the page");
    await page.reload();
    await page.waitForSelector("#ops-restore");
    assert(!(await panel.isVisible()), "a followed citation is not saved as a choice");
    await btn.click();
    assert(await panel.isVisible() && await btn.getAttribute("aria-expanded") === "true", "the button opens it");
    await page.reload();
    await page.waitForSelector("#ops-restore");
    assert(await panel.isVisible(), "open is remembered");
    await btn.click();
    await page.reload();
    await page.waitForSelector("#ops-restore");
    assert(!(await panel.isVisible()), "closed is remembered");
    await page.evaluate(() => localStorage.removeItem("rt-sources"));
    await page.setViewportSize({width: 1700, height: vh});
    await page.reload();
    await page.waitForSelector("#ops-restore");
    const col = await panel.boundingBox(), main = await page.locator("#main").boundingBox();
    assert(col && col.x >= main.x + main.width, "a column beside the content from 1600 px");
    await page.click("#ask-copilot");
    await page.waitForSelector("#copilot");
    const under = await panel.boundingBox();
    assert(!under || under.y > main.y + 100, "no sources column beside the docked Copilot");
    await page.click("#cp-close");
    await page.setViewportSize({width: vw, height: vh});
  });

  await check("shell: the status lights show four states, each with its text", async () => {
    const health = await (await page.request.get(BASE + "/api/health")).json();
    const cases = [
      [{ready: true, durable: true, store: {kind: "redis", reachable: true}, drift: "ok", signing: {key_id: "k1", ephemeral: false}}, {ready: "ok", store: "ok", drift: "ok", signing: "ok"}],
      [{ready: true, durable: false, store: {kind: "memory", reachable: null}, drift: "alert", signing: {key_id: "k1", ephemeral: true}}, {ready: "ok", store: "warn", drift: "bad", signing: "warn"}],
      [{ready: false, durable: true, store: {kind: "redis", reachable: false}, drift: null, signing: null}, {ready: "bad", store: "bad", drift: "off", signing: "off"}]];
    try {
      const looks = {};
      for (const [change, want] of cases) {
        await page.route("**/api/health", (r) => r.fulfill({json: {...health, ...change}}));
        await page.goto(BASE + `/app?lights=${cases.findIndex((c) => c[0] === change)}#/ai-settings`);
        await page.waitForSelector('#chips [data-chip="ready"]');
        for (const [id, state] of Object.entries(want)) {
          const chip = page.locator(`#chips [data-chip="${id}"]`);
          assert(await chip.getAttribute("data-light") === state, `${id} is ${await chip.getAttribute("data-light")}, not ${state}`);
          assert((await chip.textContent()).trim().length > 3, `${id} has text`);
          if (id !== "signing") looks[state] = await chip.locator(".dot").evaluate((e) => { const c = getComputedStyle(e); return `${c.backgroundColor} ${c.borderStyle}`; });
        }
        await page.unroute("**/api/health");
      }
      assert(new Set(Object.values(looks)).size === 4 && /solid/.test(looks.off), "four different lights, a hollow ring for not configured: " + JSON.stringify(looks));
    } finally { await page.unroute("**/api/health"); }
  });

  await check("alerts: the drawer keeps the four decisions and the two-person rule in view without scrolling", async () => {
    await page.goto(BASE + "/app?foot=1#/alerts");
    await page.waitForSelector("#al-table tbody [data-open]");
    await page.locator("#al-table [data-open]").first().click();
    await page.waitForSelector("#al-drawer [data-review]");
    await page.waitForTimeout(250); // the drawer slides in
    const seen = async () => page.evaluate(() => [...document.querySelectorAll("#al-drawer [data-review], #al-drawer .drawer-f, #al-drawer .drawer-h")].map((e) => { const r = e.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + 4); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && !!top && (e === top || e.contains(top)); }));
    const before = await seen();
    assert(before.length === 6 && before.every(Boolean), "decisions, footer and header in view: " + before);
    assert(/A block needs two different analysts/.test(await page.textContent(".drawer-f")), "the two-person rule");
    await page.locator(".drawer-b").evaluate((e) => { e.scrollTop = e.scrollHeight; });
    assert((await seen()).every(Boolean), "still in view after scrolling the details");
    await page.keyboard.press("Escape");
  });

  await check("alerts: a triage desk: the list stays beside the alert on a desktop, the alert opens over it on a phone", async () => {
    await page.goto(BASE + "/app?desk=1#/alerts");
    await page.waitForSelector("#al-table tbody [data-open]");
    assert(await page.locator("#al-band").isHidden(), "the filters are folded, so the list comes first");
    const top = await page.evaluate(() => document.querySelector("#al-table tbody tr").getBoundingClientRect().top);
    assert(top < vh * 0.6, `the first alert is on the first screen (${top})`);
    await page.selectOption("#al-band", "verify");
    await page.waitForSelector(".fchip");
    assert(/1/.test(await page.textContent("[data-filters] .cnt")) && /Band: verify/.test(await page.textContent(".fchip")), "the filter in use is named");
    await page.click(".fchip");
    await page.waitForFunction(() => !document.querySelector(".fchip"));
    await page.locator("#al-table [data-open]").first().click();
    await page.waitForSelector("#al-drawer .al-lead");
    assert(/\w{4,}.*\.$/.test((await page.textContent(".al-lead")).trim()), "the reason in plain words");
    const wide = VIEWPORT === "desktop";
    assert(await page.locator("#al-drawer.beside").count() === (wide ? 1 : 0), "beside the list only where there is room");
    if (wide) {
      const ids = await page.locator("#al-table [data-open]").allTextContents();
      if (ids.length > 1) { // another alert, with the list still there; what was typed on the first one is kept
        await page.selectOption("#who-key", {index: 1});
        await page.goto(BASE + "/app?desk=2#/alerts/" + ids[0]);
        await page.waitForSelector("#al-review [name=note]:enabled");
        await page.fill("#al-review [name=note]", "half a note");
        await page.locator("#al-table [data-open]", {hasText: ids[1]}).click(); await page.waitForSelector(`#al-drawer h2:has-text("${ids[1]}")`);
        await page.locator("#al-table [data-open]", {hasText: ids[0]}).click(); await page.waitForSelector(`#al-drawer h2:has-text("${ids[0]}")`);
        assert(await page.inputValue("#al-review [name=note]") === "half a note", "the note is kept");
        await page.focus("#al-q"); await page.keyboard.press("Escape");
        assert(await page.locator("#al-drawer").count() === 1, "Escape in the search is not meant for the alert");
        await page.fill("#al-review [name=note]", ""); await page.focus("#al-close");
      }
    }
    await page.keyboard.press("Escape");
    assert(await page.locator("#al-drawer").count() === 0, "closed");
  });

  await check("dashboard: opens with what needs a person now, most urgent first, each with its reason and due time", async () => {
    await page.goto(BASE + "/app?now=1#/dashboard");
    await page.waitForSelector("#dash-now .urgent li");
    const open = (await (await page.request.get(BASE + "/api/v2/dashboard")).json()).alerts.open.value;
    assert((await page.textContent("#dash-now .answer-v b")).replace(/,/g, "") === String(open), "the open alerts of the server");
    const li = page.locator("#dash-now .urgent li");
    assert(await li.count() === Math.min(5, open), "up to five alerts");
    for (const t of await li.allTextContents()) assert(/A\d{5}/.test(t) && /due/.test(t), t);
    const size = await page.evaluate(() => { const px = (e) => parseFloat(getComputedStyle(e).fontSize); return {now: px(document.querySelector("#dash-now .answer-v b")), rest: Math.max(...[...document.querySelectorAll(".kpi .v,#main h2")].map(px))}; });
    assert(size.now > size.rest * 1.5, "the answer is the largest thing on the page: " + JSON.stringify(size));
    const id = (await li.first().locator("b").first().textContent()).trim();
    await li.first().locator("a").click();
    await page.waitForSelector(`#al-drawer h2:has-text("${id}")`);
    await page.keyboard.press("Escape");
  });

  await check("menu: the rail folds and is remembered on a desktop; a phone has a bar for the main sections", async () => {
    await page.goto(BASE + "/app?rail=1#/dashboard");
    await page.waitForSelector("#dash-now");
    assert(await page.locator("#nav a svg").count() === 11, "an icon for every section");
    if (VIEWPORT === "desktop") {
      const w = () => page.evaluate(() => document.querySelector(".side").getBoundingClientRect().width);
      assert(await w() > 200, "wide first");
      await page.click("#rail");
      assert(await w() < 80, "a narrow rail");
      await page.reload(); await page.waitForSelector("#dash-now");
      assert(await w() < 80 && await page.locator('#nav a[href="#/alerts"]').evaluate((e) => /Alerts/.test(e.textContent)), "remembered, and the names stay for a screen reader");
      await page.click("#rail");
      assert(await w() > 200, "wide again");
    }
    const bar = page.locator(".tabbar");
    assert(await bar.isVisible() === (VIEWPORT === "phone"), "the bar is for phones");
    if (VIEWPORT === "phone") {
      await bar.locator('a[href="#/alerts"]').click();
      await page.waitForSelector("#al-table");
      assert(await bar.locator('a[aria-current="page"]').getAttribute("href") === "#/alerts", "marks the section");
    }
  });

  await check("landing: a link to a part of the page closes the phone menu and goes there", async () => {
    await page.goto(BASE + "/");
    await page.waitForSelector("#layers");
    if (await page.locator("#menu").isVisible()) await page.click("#menu");
    await page.click('.side .links a[href="/#layers"]');
    await page.waitForFunction(() => { const y = document.querySelector("#layers")?.getBoundingClientRect().top; return y > -40 && y < innerHeight / 2; });
    assert(await page.locator(".nav-scrim").count() === 0 && await page.locator(".work[inert]").count() === 0, "the menu is closed and the page can be used");
  });

  await check("landing: the money ring comes from the fictional fixture, can be played and read as a table", async () => {
    await page.goto(BASE + "/?ring=1");
    await page.waitForSelector(".ring-box svg.ring");
    const fx = require(path.join(__dirname, "..", "..", "fixtures", "mule_replay.json"));
    const paid = fx.deposits_inr.reduce((a, b) => a + b, 0).toLocaleString("en-IN");
    await page.locator('.ring-ctl input[type=range]').evaluate((e) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(e, e.max); e.dispatchEvent(new Event("input", {bubbles: true})); });
    assert((await page.textContent(".ring-tot")).includes(paid), `paid in ${paid}: ${await page.textContent(".ring-tot")}`);
    assert(/fictional/i.test(await page.textContent(".hero")), "labelled as fictional");
    assert(await page.locator(".ring-box, .hero").locator("table tbody tr").count() === fx.deposits_inr.length * 2, "every payment in the table");
    await page.click("[data-ring-play]");
    assert(await page.getAttribute("[data-ring-play]", "aria-label") === "Pause", "plays");
    await page.click("[data-ring-play]");
  });

  await check("states: a failed request says what is missing, shows no stale count, and Retry loads it", async () => {
    await page.goto(BASE + "/app?err=1#/alerts");
    await page.waitForSelector("#al-table tbody [data-open]");
    assert(await page.locator("#al-pager").isVisible(), "the count shows beside loaded alerts");
    try {
      await page.route(/\/api\/v2\/alerts\?/, (r) => r.fulfill({status: 503, json: {detail: "store offline"}}));
      await page.click("#al-refresh");
      await page.waitForSelector("#main .banner.err [data-retry]");
      const text = await page.textContent("#main .banner.err");
      assert(/The alerts could not be loaded/.test(text) && /store offline/.test(text), text);
      assert(!(await page.locator("#al-pager").isVisible()), "no count of alerts that are not shown");
    } finally { await page.unroute(/\/api\/v2\/alerts\?/); }
    await page.click("#main [data-retry]");
    await page.waitForSelector("#al-table tbody [data-open]");
    assert(await page.locator("#main .banner.err").count() === 0, "the error goes");
  });

  await check("states: Retry on one part of a case reloads that part and keeps the comment being typed", async () => {
    const files = /\/api\/v2\/evidence\/uploads\?/, reports = /\/api\/v2\/ai\/reports\?/;
    const [a] = await (await page.request.get(BASE + "/api/v2/demo/analysts")).json();
    await page.goto(BASE + "/app?retry=1#/investigations/" + caseId);
    await page.waitForSelector('[data-pill="demo"]');
    await page.selectOption("#who-key", a.key);
    try {
      for (const re of [files, reports]) await page.route(re, (r) => r.fulfill({status: 500, json: {detail: "store offline"}}));
      await page.reload();
      await page.waitForSelector("#air [data-retry]");
      await page.waitForSelector("#ef [data-retry]");
      await page.fill('[data-act="comment"] textarea', "half a thought");
    } finally { for (const re of [files, reports]) await page.unroute(re); }
    for (const part of ["#air", "#ef"]) {
      await page.click(part + " [data-retry]");
      await page.waitForFunction((p) => !document.querySelector(p + " [data-retry]"), part);
    }
    assert(await page.inputValue('[data-act="comment"] textarea') === "half a thought", "the typed comment is still there");
    await page.selectOption("#who-key", "");
  });

  await check("states: a page that cannot be drawn shows an error with Retry, and the rest of the workspace still works", async () => {
    try {
      await page.route("**/api/v2/dashboard*", (r) => r.fulfill({json: {}}));
      await page.goto(BASE + "/app?boom=1#/dashboard");
      await page.waitForSelector("#main .banner.err [data-retry]");
      assert(/could not be drawn/.test(await page.textContent("#main .banner.err")), "plain words");
      assert(await page.locator("#title").isVisible() && await page.locator("#who-key").isVisible(), "the shell stays");
    } finally { await page.unroute("**/api/v2/dashboard*"); }
    await openMenu();
    await page.click('#nav a[href="#/reports"]');
    await page.waitForSelector("#rp-str");
    await openMenu();
    await page.click('#nav a[href="#/dashboard"]');
    await page.waitForSelector("#main .kpi");
    errors.length = 0; // the thrown error is logged, as expected
  });

  await check("dashboard: Load account history asks first, and Cancel or Escape deletes nothing", async () => {
    await page.goto(BASE + "/app#/dashboard");
    await page.waitForSelector("#dm-reset");
    const total = async () => (await (await page.request.get(BASE + "/api/v2/alerts?limit=1")).json()).total;
    const n = await total(), calls = [];
    const watch = (r) => { if (/\/demo\/reset/.test(r.url())) calls.push(r.url()); };
    page.on("request", watch);
    for (const close of [() => page.click("#confirm-no"), () => page.keyboard.press("Escape")]) {
      await page.click("#dm-reset");
      await page.waitForSelector("dialog[open]");
      assert(/deletes every alert,\s+investigation/.test(await page.textContent("dialog[open]")), "says what is deleted");
      await close();
      await page.waitForFunction(() => !document.querySelector("dialog[open]"));
    }
    await page.waitForTimeout(200);
    page.off("request", watch);
    assert(n > 0 && calls.length === 0 && await total() === n, `alerts ${n} then ${await total()}, ${calls.length} resets`);
  });

  await check("theme: one saved choice for the workspace, the landing page and the report", async () => {
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    await page.goto(BASE + "/app?theme=1#/alerts");
    await page.waitForSelector("#al-table table");
    await page.click("#theme");
    const chosen = await page.evaluate(() => localStorage.getItem("rt-theme"));
    assert(["dark", "light"].includes(chosen) && await theme() === chosen, "saved " + chosen);
    for (const p of ["/", "/report"]) { await page.goto(BASE + p); await page.waitForSelector("#main"); assert(await theme() === chosen, `${p} is ${await theme()}`); }
    await page.goto(BASE + "/app?theme=2#/alerts");
    await page.evaluate(() => { localStorage.removeItem("rt-theme"); localStorage.setItem("rt-ui-theme", "light"); });
    await page.reload();
    assert(await theme() === "light", "a choice saved by the old landing page still counts");
    await page.evaluate(() => { localStorage.removeItem("rt-theme"); localStorage.removeItem("rt-ui-theme"); });
  });

  // last, because loading the replay's account history resets the review desk (its alerts and their cases)
  let demoTxn;
  await check("transactions: a replayed payment shows its SHAP feature contributions", async () => {
    for (const [u, n] of [["/api/v2/demo/reset", 1], ["/api/v2/demo/next", 3]]) for (let i = 0; i < n; i++) assert((await page.request.post(BASE + u, {data: {}})).ok(), u);
    await page.goto(BASE + "/app#/transactions?source=demo_stream");
    await page.waitForSelector("#tx-table tbody tr a");
    assert(await page.locator("#tx-table .p-demo").count() > 0, "demo rows labelled");
    demoTxn = await page.locator("#tx-table tbody td:nth-child(2) a").first().getAttribute("href");
    await page.click(`#tx-table a[href="${demoTxn}"]`);
    await page.waitForSelector(".risk-box");
    assert(await page.locator(".shap-list progress.shap").count() > 0, "SHAP rows");
    assert(await page.locator(".banner.demo").count() === 1, "demo banner");
    // 503 only from the report check's simulated audit outage, 422 from the refused malformed inputs, 404 from the unknown account
    // the audit searches for, 409 from the replayed nonce
    const real = errors.filter((e) => !/status of (401|403|400|404|409|422|503)/.test(e));
    assert(real.length === 0, real.join(" | "));
  });

  await check("dashboard: demo replay loads history, streams, pauses and shows the cascade, truth and mule fixture", async () => {
    await page.goto(BASE + "/app#/dashboard");
    await page.waitForSelector("#dm-reset");
    assert(await page.isDisabled("#dm-run"), "stream waits for the history");
    await page.click("#dm-reset");
    await page.click("dialog[open] #confirm-yes");
    await page.waitForFunction(() => /History loaded/.test(document.querySelector("#dm-status")?.textContent || ""), null, {timeout: 120000});
    await page.click("#dm-run");
    await page.waitForFunction(() => document.querySelector("#dm-funnel li b")?.textContent !== "0", null, {timeout: 120000});
    if (await page.isEnabled("#dm-pause")) await page.click("#dm-pause");
    await page.waitForFunction(() => /paused|finished/.test(document.querySelector("#dm-status")?.textContent || ""), null, {timeout: 120000});
    assert(/\/ \d/.test(await page.textContent("#dm-truth li:nth-child(3) b")), "ground-truth line");
    await page.click("#dm-mule");
    await page.waitForSelector("#dm-mule-out");
    assert(/victims pay/.test(await page.textContent("#dm-mule-out")), "mule fixture summary");
    assert(await page.locator("#dm-err").count() === 0, "replay error");
    assert(await page.locator("#main [style]").count() === 0, "style attributes");
    const real = errors.filter((e) => !/status of (401|403|400|404|409|422|503)/.test(e));
    assert(real.length === 0, real.join(" | "));
  });

  if (SHOTS && demoTxn) {
    for (const [w, h, tag] of SIZES) {
      const c = await browser.newContext({viewport: {width: w, height: h}, deviceScaleFactor: 2, reducedMotion: "reduce"});
      const p = await c.newPage();
      await p.goto(BASE + "/app#/transactions");
      await p.waitForSelector("#tx-table tbody tr a");
      await p.screenshot({path: path.join(OUT, `w5-transactions-${tag}.png`), fullPage: true});
      await p.locator("#tx-table tbody tr a").first().click(); // the replay above started again, so demoTxn may be gone
      await p.waitForSelector(".risk-box");
      await p.screenshot({path: path.join(OUT, `w5-transaction-detail-${tag}.png`), fullPage: true});
      await c.close();
    }
  }

  await browser.close();
  for (const r of results) console.log(r.join("  "));
  const failed = results.filter((r) => r[0] === "FAIL").length;
  console.log(`${results.length - failed} passed, ${failed} failed at ${VIEWPORT} (${vw}x${vh}) in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  process.exit(failed ? 1 : 0);
})();
