// Writes src/generated/drift_validation.json: results/drift_validation.json cut down to the keys src/lib/reportFacts.ts reads, at
// the same key paths, so the page bundle does not carry the whole file (per-check history, feature tables). Runs before every
// build, test and dev start, so it follows the result file and cannot drift from it.
import {mkdirSync, readFileSync, writeFileSync} from "node:fs";

const src = JSON.parse(readFileSync(new URL("../../results/drift_validation.json", import.meta.url), "utf8"));
const out = {chosen_window: src.chosen_window};
for (const h of ["full_history", "demo_history"]) {
  out[h] = {windows: {}};
  for (const [w, x] of Object.entries(src[h].windows)) {
    const {status, score_psi} = x.final;
    out[h].windows[w] = {checks: x.checks, check_status: {ok: x.check_status.ok, warn: x.check_status.warn, alert: x.check_status.alert}, final: {status, score_psi}};
  }
}
out.full_history.windows["250000"].final.reference = src.full_history.windows["250000"].final.reference; // the one place the page prints it
mkdirSync(new URL("../src/generated/", import.meta.url), {recursive: true});
writeFileSync(new URL("../src/generated/drift_validation.json", import.meta.url), JSON.stringify(out));

// /app links its stylesheets from service/static/assets, outside this bundle: the one palette and the shared parts go there. CI fails
// when the copy differs.
const css = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
writeFileSync(new URL("../../service/static/assets/tokens.css", import.meta.url), css("tokens.css") + css("shared.css"));
