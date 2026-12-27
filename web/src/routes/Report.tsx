// Benchmark report (/report). Every figure is a fact from src/lib/reportFacts.ts, read from a committed result file at build time;
// each section ends with the files it came from.
import {Fragment, type ReactNode} from "react";
import * as r from "../lib/reportFacts";
import {collect, fmt, type Fact} from "../lib/facts";
import {useMedia} from "../components/Ring";
import {Src} from "../components/Src";

type Kind = "int" | "pct" | "pct2" | "d1" | "d2" | "d3" | "str";
const FORMAT: Record<Kind, (v: any) => string> = {int: fmt.int, pct: fmt.pct, pct2: (v) => fmt.pct(v, 2), d1: (v) => fmt.dec(v, 1), d2: (v) => fmt.dec(v, 2), d3: fmt.dec, str: String};
const show = (f: Fact<any>, k: Kind = "int") => FORMAT[k](f.v);
const N = ({f, k}: {f: Fact<any>; k?: Kind}) => <td className="n">{show(f, k)}</td>;
const Table = ({head, children, label}: {head: string[]; children: ReactNode; label: string}) => (
  <div className="mt"><table aria-label={label}><thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead><tbody>{children}</tbody></table></div>
);
const Section = ({id, eyebrow, title, facts, children}: {id: string; eyebrow: string; title: string; facts: unknown; children: ReactNode}) => (
  <section id={id} className="rep-s">
    <div className="head"><span className="eyebrow">{eyebrow}</span><h2>{title}</h2><p className="note"><Src facts={collect(facts)} list={r.SOURCES} /></p></div>
    <div className="rep-b">{children}</div>
  </section>
);
/** A label and its value, one row of a card. */
const KV = ({k, f, kind, children}: {k: string; f?: Fact<any>; kind?: Kind; children?: ReactNode}) => <li><span>{k}</span><b className="num">{children ?? show(f!, kind)}</b></li>;
const Ok = ({ok}: {ok: boolean}) => <span className={`badge ${ok ? "low" : "high"}`}>{ok ? "yes" : "no"}</span>;

function Evaluation({e, id}: {e: typeof r.evalHI; id: string}) {
  return (
    <div className="card" id={id}>
      <h3>{e.dataset.v}</h3>
      <ul className="kv rows">
        <KV k="Payments in the file" f={e.payments} /><KV k="Scored (last of the time order)" f={e.scored} /><KV k="Laundering among them" f={e.laundering} />
        <KV k="PR-AUC of the live score" f={e.prAuc} kind="d3" /><KV k="ROC-AUC" f={e.rocAuc} kind="d3" />
        <KV k="Approved by L1" f={e.l1Pass} kind="pct" /><KV k="Laundering sent on by L1" f={e.l1Kept} kind="pct" /><KV k="Ruleset" f={e.ruleset} kind="str" />
      </ul>
      <Table label={`${e.dataset.v}: alert levels`} head={["Level", "Band", "Flagged", "Share of payments", "Laundering caught", "Recall", "Precision"]}>
        {e.levels.map((l) => (
          <tr key={l.label + l.band}><td>{l.label}</td><td>{l.band.replace(/_/g, " ")}</td><N f={l.flagged} /><N f={l.rate} k="pct2" /><N f={l.caught} /><N f={l.recall} k="pct" /><N f={l.precision} k="pct" /></tr>
        ))}
      </Table>
      <Table label={`${e.dataset.v}: rings caught at block level`} head={["Typology", "Rings in scored period", "Caught", "Rate"]}>
        {e.typologies.map((t) => <tr key={t.name}><td>{t.name}</td><N f={t.rings} /><N f={t.caught} /><N f={t.rate} k="pct" /></tr>)}
        <tr><td><b>All</b></td><N f={e.rings} /><N f={e.ringsCaught} /><N f={e.ringRate} k="pct" /></tr>
      </Table>
      <ul className="kv rows">
        <KV k="L4 cases from blocks" f={e.cases} /><KV k="Cases from holds, by shared accounts" f={e.casesHolds} /><KV k="Cases from holds, owner linked" f={e.casesMerged} />
        <KV k="Mule signature flagged" f={e.muleFlagged} /><KV k="Mule signature precision" f={e.mulePrecision} kind="d3" />
      </ul>
      <p className="note">{e.protocol.v}</p>
      <Src facts={collect(e)} list={r.SOURCES} />
    </div>
  );
}

/** Every model on the same split as a bar, its length the PR-AUC of the test period: the report's one picture. The table below has the figures. */
function ModelBars() {
  const phone = useMedia("(max-width:700px)"), list = r.models, top = list[0].ap.v, row = 22, L = phone ? 170 : 200, W = phone ? 360 : 720, end = phone ? 44 : 64, H = list.length * row, est = list.filter((m) => m.evaluation.v !== "full test set");
  return (
    <figure className="hero-r rep-bars">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`PR-AUC of ${list.length} models on the test period, best first: ${list.map((m) => `${m.name} ${fmt.dec(m.ap.v)}`).join(", ")}`}>
        {list.map((m, i) => <g key={m.name} className={i ? "" : "best"}><text x={L - 12} y={i * row + 15} textAnchor="end">{m.name}{est.includes(m) && " *"}</text>
          <rect x={L} y={i * row + 4} width={Math.max(1, (m.ap.v / top) * (W - L - end))} height={row - 9} rx={2} /><text className="n" x={L + (m.ap.v / top) * (W - L - end) + 6} y={i * row + 15}>{fmt.dec(m.ap.v)}</text></g>)}
      </svg>
      <figcaption><b>PR-AUC, same split for every model.</b> It weighs how many flagged payments are laundering against how much laundering is found. Guessing at random would score about {fmt.dec(r.dataset.testPrevalence.v)}, the share of laundering in the test period.{est.map((m) => <Fragment key={m.name}> * {m.name}: {m.evaluation.v}.</Fragment>)}</figcaption>
    </figure>);
}

export default function Report() {
  const d = r.dataset, h = r.hold, a = r.audit, p = r.pilotRun, rd = r.restoreDrill, rb = r.rollbackRun;
  const exceptions = r.models.filter((m) => m.evaluation.v !== "full test set");
  return (
    <>
      <div className="hero">
        <div><span className="eyebrow">Benchmark report · synthetic data</span>
        <h1>The benchmark, from the result files.</h1>
        <p className="sub">Results of this repository's benchmark and rehearsal scripts. Nothing on this page is typed by hand: each table names the file it reads. The data are synthetic ({d.name.v}); none of this shows performance on real banking traffic.</p>
        <nav className="rep-toc" aria-label="Sections">
          {[["models", "Models"], ["evaluations", "Full evaluations"], ["holdout", "Holdout"], ["drift", "Drift"], ["load", "Load test"], ["bench", "End-to-end bench"], ["audit", "Live-path audit"], ["rehearsals", "Rehearsals"], ["more", "Other results"]]
            .map(([id, label]) => <a key={id} href={`#${id}`}>{label}</a>)}
        </nav></div>
        <ModelBars />
      </div>

      <Section id="models" eyebrow="Payment layer" title="Model comparison, one split" facts={[r.models, d]}>
        <p className="lede">{show(d.rows)} payments of {d.name.v}, split {d.split.v}. Every model trains on the same rows, picks its threshold on validation and is scored once on the test period: {show(d.testRows)} payments, {show(d.testPositives)} laundering (prevalence {fmt.pct(d.testPrevalence.v, 2)}). PR-AUC is the headline at that imbalance.</p>
        <Table label="Model comparison on the test period" head={["Model", "PR-AUC", "ROC-AUC", "Precision", "Recall", "F1", "Family"]}>
          {r.models.map((m) => <tr key={m.name}><td>{m.name}</td><N f={m.ap} k="d3" /><N f={m.roc} k="d3" /><N f={m.precision} k="d3" /><N f={m.recall} k="d3" /><N f={m.f1} k="d3" /><td>{m.family.v}</td></tr>)}
        </Table>
        {exceptions.map((m) => <p className="note" key={m.name}>{m.name}: {m.evaluation.v}.</p>)}
      </Section>

      <Section id="evaluations" eyebrow="Full evaluations" title="Every payment, in time order, through the live path" facts={[r.evalHI, r.evalLI]}>
        <p className="lede">Each payment goes through the live engine's past-only account state, the L1 gatekeeper and the L2 average, as the API scores it. The models train on the first part of each file, by time; the scores are for its last part, which they never saw.</p>
        <div className="stack">
          <Evaluation e={r.evalHI} id="eval-hi" />
          <Evaluation e={r.evalLI} id="eval-li" />
        </div>
        {[...r.evalHI.caveats, ...r.evalLI.caveats.filter((c) => !r.evalHI.caveats.some((x) => x.v === c.v))].map((c) => <p className="note" key={c.v as string}>{c.v}</p>)}
      </Section>

      <Section id="holdout" eyebrow="Holdout" title="Rules frozen before the data was read" facts={h}>
        <p className="lede">Ruleset {h.ruleset.v}. A message set of {show(h.messages)} messages ({show(h.scam)} scam, {show(h.legit)} legitimate) and a payment ablation on {show(h.payments)} payments.</p>
        <Table label="Message holdout, share flagged verify or more" head={["Setting", "Scam flagged", "Legitimate flagged"]}>
          {h.settings.map((s) => <tr key={s.name}><td>{s.name}</td><N f={s.scam} k="pct" /><N f={s.legit} k="pct" /></tr>)}
          <tr><td>Keyword baseline</td><N f={h.keyword.scam} k="pct" /><N f={h.keyword.legit} k="pct" /></tr>
        </Table>
        <Table label="Payment ablation" head={["Domains", "Flagged", "Laundering caught", "Laundering", "Recall"]}>
          {h.ablations.map((x) => <tr key={x.label}><td>{x.label}</td><N f={x.flagged} /><N f={x.caught} /><N f={x.laundering} /><N f={x.recall} k="pct" /></tr>)}
        </Table>
        <p className="note">{h.note.v}</p>
        {h.caveats.map((c) => <p className="note" key={c.v}>{c.v}</p>)}
      </Section>

      <Section id="drift" eyebrow="Drift monitor" title="Replay of the drift check" facts={r.drift}>
        <p className="lede">Reference: {r.drift.reference.v}. The served window is {show(r.drift.chosen)} payments, the smallest with no alert on a full history.</p>
        <Table label="Drift replay by window" head={["History", "Window", "Checks", "Ok", "Warn", "Alert", "Final score PSI", "Final status"]}>
          {r.drift.windows.map((w) => <tr key={w.history + w.window}><td>{w.history.replace("_", " ")}</td><td className="n">{fmt.int(w.window)}</td><N f={w.checks} /><N f={w.ok} /><N f={w.warn} /><N f={w.alert} /><N f={w.psi} k="d3" /><td>{w.status.v}</td></tr>)}
        </Table>
        <p className="note">AMLSim stream, {show(r.drift.amlsim.rows)} rows, window {show(r.drift.amlsim.window)}: expected {r.drift.amlsim.expected.v}, result {r.drift.amlsim.result.v}, as expected <Ok ok={r.drift.amlsim.asExpected.v} />.</p>
      </Section>

      <Section id="load" eyebrow="Load test" title="Throughput and latency" facts={[r.load, r.scale]}>
        <div className="feat">
          <div className="card"><h3>Python service load test</h3>
            <ul className="kv rows">
              <KV k="Requests" f={r.load.requests} /><KV k="Workers" f={r.load.workers} /><KV k="Errors" f={r.load.errors} /><KV k="Requests per second" f={r.load.rps} kind="d1" />
              <KV k="Latency p50 (ms)" f={r.load.p50} kind="d1" /><KV k="p95 (ms)" f={r.load.p95} kind="d1" /><KV k="p99 (ms)" f={r.load.p99} kind="d1" /><KV k="Target" f={r.load.target} kind="str" />
              <KV k="Target met"><Ok ok={r.load.met.v} /></KV>
            </ul>
            <p className="note">{r.load.machine.v}</p></div>
          <div className="card"><h3>Redis scale-out</h3>
            <ul className="kv rows">
              {r.scale.workers.map((w) => <KV key={w.workers.v} k={`Payments per second, ${show(w.workers)} worker${w.workers.v === 1 ? "" : "s"}`} f={w.pps} />)}
              <KV k="Redis bytes per account" f={r.scale.workers[0].bytes} />
              <KV k="Publish to decision p50 (ms)" f={r.scale.p50} kind="d1" /><KV k="p95 (ms)" f={r.scale.p95} kind="d1" /><KV k="p99 (ms)" f={r.scale.p99} kind="d1" />
              <KV k="at payments per second" f={r.scale.rate} />
            </ul>
            <p className="note">{r.scale.note.v}</p></div>
        </div>
      </Section>

      <Section id="bench" eyebrow="End-to-end bench" title="Rust server over HTTP" facts={r.bench}>
        <p className="lede">{show(r.bench.requests)} requests per level, {show(r.bench.cpus)} logical CPUs. {r.bench.scope.v}</p>
        <Table label="End-to-end HTTP benchmark" head={["Store", "Route", "Concurrency", "Errors", "Requests per second", "p50 (ms)", "p95 (ms)", "p99 (ms)"]}>
          {r.bench.rows.map((x) => <tr key={x.mode + x.route + x.concurrency.v}><td>{x.mode}</td><td>{x.route}</td><N f={x.concurrency} /><N f={x.errors} /><N f={x.rps} k="d1" /><N f={x.p50} k="d2" /><N f={x.p95} k="d2" /><N f={x.p99} k="d2" /></tr>)}
        </Table>
      </Section>

      <Section id="audit" eyebrow="Live-path audit" title="The served score on validation and test weeks" facts={a}>
        <Table label="Live path audit" head={["Measure", "Validation", "Test"]}>
          {([["Payments", "rows", "int"], ["Laundering", "positives", "int"], ["PR-AUC, live score", "ap", "d3"], ["PR-AUC, L2 XGBoost alone", "apXgb", "d3"], ["PR-AUC, L2 LightGBM alone", "apLgbm", "d3"],
            ["L1 pass rate", "l1Pass", "pct"], ["L1 recall", "l1Recall", "pct"], ["Block band precision", "blockPrecision", "d3"], ["Block band recall", "blockRecall", "d3"],
            ["Hold or block rate", "holdOrBlock", "pct2"], ["Verify or more rate", "stepUp", "pct2"]] as Array<[string, keyof typeof a.test, Kind]>)
            .map(([label, k, kind]) => <tr key={k}><td>{label}</td><N f={a.validation[k]} k={kind} /><N f={a.test[k]} k={kind} /></tr>)}
        </Table>
        <p className="note">Block band re-fitted on validation, tested: precision {show(a.retunedPrecision, "d3")}, recall {show(a.retunedRecall, "d3")}. {a.note.v}</p>
      </Section>

      <Section id="more" eyebrow="Other results" title="Mouse dynamics, account opening, engine state and retraining" facts={[r.mouse, r.bafRows, r.bafNotes, r.engine, r.retrained]}>
        <p className="lede">Median per-user ROC-AUC of the mouse model on {r.mouse.dataset.v}: {show(r.mouse.at10, "d3")} after 10 actions, {show(r.mouse.at50, "d3")} after 50.</p>
        <Table label="Account opening gate on the BAF variants, months 6 to 7" head={["Population", "ROC-AUC", "Recall", "False alarms", "Parity, 50+ vs under 50"]}>
          {r.bafRows.map((b) => <tr key={b.name}><td>{b.name}</td><N f={b.roc} k="d3" /><N f={b.recall} k="pct" /><N f={b.fpr} k="pct" /><N f={b.parity} k="d2" /></tr>)}
        </Table>
        {r.bafNotes.map((n) => <p className="note" key={n.v}>{n.v}</p>)}
        <Table label="Account state of the streaming engine" head={["Layout", "Payments per second", "State (MB)", "Peak (MB)"]}>
          {r.engine.layouts.map((l) => <tr key={l.name}><td>{l.name}</td><N f={l.pps} /><N f={l.stateMb} /><N f={l.peakMb} /></tr>)}
        </Table>
        <p className="note">{show(r.engine.payments)} payments streamed. Bloom and exact layouts agree on {fmt.pct(r.engine.agreement.v, 1)} of decisions. {r.engine.note.v}</p>
        <Table label="Retraining with the unused data, test period" head={["Candidate", "Data", "PR-AUC", "Caught at verify volume", "Caught at hold volume"]}>
          {r.retrained.rows.map((x) => <tr key={x.candidate + x.data}><td>{x.candidate}</td><td>{x.data}</td><N f={x.ap} k="d3" /><td className="n">{show(x.verify)} of {show(x.verifyAlerts)} alerts</td><td className="n">{show(x.hold)} of {show(x.holdAlerts)} alerts</td></tr>)}
        </Table>
        <p className="note">Adoption rule: {r.retrained.rule.v} Adopted: <Ok ok={r.retrained.adopt.v} />.</p>
      </Section>

      <section id="rehearsals" className="rep-s wide">
        <div className="head"><span className="eyebrow">Rehearsals</span><h2>Pilot, restore and rollback</h2>
          <p>Results of the shadow-pilot rehearsal, the restore drill and the model rollback rehearsal.</p></div>
        <div className="feat">
          <div className="card"><h3>Shadow-pilot rehearsal</h3><p className="note">{p.what.v}</p>
            <ul className="kv rows">
              <KV k="Sent, first pass" f={p.sent} /><KV k="Accepted" f={p.accepted} /><KV k="Failed" f={p.failed} /><KV k="Resend replayed" f={p.replayed} />
              <KV k="Same result on resend" f={p.sameResult} /><KV k="Ledger entries" f={p.ledger} /><KV k="Ledger chain valid"><Ok ok={p.chainValid.v} /></KV>
              <KV k="Server p50 (ms)" f={p.p50} kind="d2" /><KV k="Server p95 (ms)" f={p.p95} kind="d2" />
              {p.actions.map((x) => <KV key={x.name} k={`Decisions: ${x.name}`} f={x.n} />)}
              <KV k="Drift on the fixture" f={p.driftStatus} kind="str" />
              <KV k="Fixed review budget: confirmed cases found" f={p.found} /><KV k="Recall of confirmed cases" f={p.foundRecall} kind="pct" />
              <KV k="Naive incumbent: cases found" f={p.incumbentFound} /><KV k="Incumbent recall" f={p.incumbentRecall} kind="pct" />
            </ul>
            {p.driftReasons.map((x) => <p className="note" key={x.key}>{x.v}</p>)}
            <p className="note">{p.latencyNote.v}</p>
            <Src facts={collect(p)} list={r.SOURCES} /></div>
          <div className="card"><h3>Restore drill</h3>
            <ul className="kv rows">
              <KV k="Passed"><Ok ok={rd.pass.v} /></KV><KV k="Fixture payments" f={rd.fixture} /><KV k="Replayed" f={rd.replayed} /><KV k="Durable ledger" f={rd.ledger} /><KV k="Alerts" f={rd.alerts} />
              <KV k="Anonymous evidence, HTTP" f={rd.anonymous} /><KV k="Viewer review, HTTP" f={rd.viewer} />
              {rd.checks.map((c) => <KV key={c.label} k={c.label}><Ok ok={c.ok.v} /></KV>)}
              <KV k="App audit entries before" f={rd.auditBefore} /><KV k="after" f={rd.auditAfter} />
            </ul>
            <Src facts={collect(rd)} list={r.SOURCES} /></div>
          <div className="card"><h3>Model rollback rehearsal</h3>
            <Table label="Model rollback steps" head={["Step", "Release", "Ready (s)", "Hash"]}>
              {rb.steps.map((s) => <tr key={s.step.v}><td>{s.step.v}</td><td>{s.release.v}</td><N f={s.ready} k="d2" /><td>{s.hash.v}</td></tr>)}
            </Table>
            <p className="note">Status {rb.status.v}. Promotion: {rb.promotion.v}.</p>
            <Src facts={collect(rb)} list={r.SOURCES} /></div>
        </div>
      </section>
    </>
  );
}
