// Landing page (/): the money ring, then what the filter does to a million payments, then the evidence. Every number comes from a
// committed result file (src/lib/facts.ts, imported at build time), from the fictional fixture the ring is drawn from, or from the
// API (the model card); each carries its source.
import type {ReactNode} from "react";
import fixture from "../../../fixtures/mule_replay.json";
import {funnel as f, typologies, scoreboard, modelAp, dataset, live, lure, onboarding, typing, latency, latencyConcurrency, takeover, fmt, type Fact} from "../lib/facts";
import {fixturePays} from "../lib/ring";
import {MoneyRing, RingTable, useMedia} from "../components/Ring";
import {How} from "../components/Answer";
import {Src} from "../components/Src";
import ModelCard from "./ModelCard";

const cleared = {...f.l1PassRate, v: 1 - f.l1PassRate.v};
const PAYS = fixturePays(fixture), ZERO = Date.parse(fixture.start.replace(" ", "T") + ":00Z");
const inr = (n: number) => "₹" + Math.round(n).toLocaleString("en-IN");

const TABLE: Array<[string, string, string, string, boolean]> = [
  ["XGBoost", "Best single score; native missing values; TreeSHAP reasons", "Needs the engineered history features", "live L1 + L2", true],
  ["LightGBM", "Fast, compact; second opinion", "Lower alone", "live L2", true],
  ["Random Forest", "Robust with little tuning", "Large model, slower per payment", "not used live", false],
  ["CatBoost", "Strong defaults, categorical handling", "Slower to train here; no gain", "not used", false],
  ["MLP (small neural net)", "Flexible", "Needs scaling; weaker on tabular data", "not used", false],
  ["Decision Tree", "Fully readable", "Unstable, lower ranking quality", "not used", false],
  ["Logistic Regression", "Simple, calibrated", "Cannot learn interactions", "not used", false],
];
const TREE = ["XGBoost", "LightGBM", "Random Forest", "CatBoost"].map((m) => modelAp(m).v);
const BEST = scoreboard[0];

const Head = ({eyebrow, title, children}: {eyebrow: string; title: string; children?: ReactNode}) => <div className="head"><span className="eyebrow">{eyebrow}</span><h2>{title}</h2>{children && <p>{children}</p>}</div>;

/** One layer or check: what it is, what it does and, where it was measured, its figure with its source. */
const Row = ({tag, title, children, value, unit, facts}: {tag: string; title: string; children: ReactNode; value?: string; unit?: ReactNode; facts?: Array<Fact<unknown>>}) => (
  <li><span className="tag">{tag}</span><div><h3>{title}</h3><p>{children}</p></div>
    {value ? <p className="fig"><b className="num">{value}</b><span>{unit} <Src facts={facts!} /></span></p> : <span />}</li>);

/** The test period to scale: one dot is a thousand payments, so what is cleared, scored and flagged can be compared by eye. */
function Dots() {
  const cols = useMedia("(max-width:700px)") ? 32 : 68;
  const n = Math.round(f.payments.v / 1000), sent = Math.round((f.payments.v * f.l1PassRate.v) / 1000), flagged = Math.max(1, Math.round(f.blockFlagged.v / 1000));
  const rows = Math.ceil(n / cols), dot = (i: number) => `M${(i % cols) * 14 + 7} ${Math.floor(i / cols) * 14 + 7}h0`;
  const run = (a: number, b: number) => Array.from({length: b - a}, (_, i) => dot(a + i)).join("");
  return (
    <svg className="dots" viewBox={`0 0 ${cols * 14} ${rows * 14}`} role="img" aria-label={`${fmt.int(f.payments.v)} payments drawn to scale, one dot for a thousand: ${fmt.pct(cleared.v)} cleared at the first gate, ${fmt.pct(f.l1PassRate.v)} scored further, ${fmt.int(f.blockFlagged.v)} flagged to block`}>
      <path className="d-flag" d={run(0, flagged)} /><path className="d-sent" d={run(flagged, sent)} /><path className="d-clear" d={run(sent, n)} /></svg>);
}

export default function Landing() {
  return (
    <>
      <div className="hero">
        <div className="hero-t">
          <h1>Catch the ring.<br />Clear the rest.</h1>
          <p className="sub">RuseTect is a layered AI filter for mule accounts and scam money flows. It clears most payments at once, scores the rest with reasons, and links them into ring cases for an analyst.</p>
          <div className="ctas"><a className="btn primary" href="/app#/dashboard">Open the workspace</a><a className="btn" href="/report">Read the benchmark</a></div>
        </div>
        <figure className="hero-r">
          <figcaption><b>Fictional example.</b> {fixture.deposits_inr.length} people are tricked into paying one mule account. It sends {fmt.pct(fixture.forward_share, 0)} of each payment on within a minute. Each payment looks normal; the ring does not.</figcaption>
          <MoneyRing pays={PAYS} zero={ZERO} amount={inr} auto names={{[fixture.mule.account]: "mule account", [fixture.collector.account]: "collector"}} />
          <RingTable pays={PAYS} zero={ZERO} amount={inr} />
        </figure>
      </div>

      <section className="funnel-card" id="funnel">
        <Head eyebrow="What the filter does" title="Most payments never wait." />
        <div className="scale">
          <Dots />
          <ol className="flow">
            <li className="k-clear"><div className="big" data-fact="cleared"><b>{fmt.pct(cleared.v)}</b><span>cleared at the first gate</span></div><p>of {fmt.int(f.payments.v)} payments in the test period <Src facts={[f.payments]} /></p></li>
            <li className="k-sent"><b className="num">{fmt.pct(f.l1PassRate.v)}</b><span>scored by the heavier models, which keep {fmt.pct(f.l1Kept.v)} of the laundering in view <Src facts={[f.l1Kept]} /></span></li>
            <li className="k-flag"><b className="num">{fmt.int(f.blockFlagged.v)}</b><span>flagged to block, and {fmt.dec(f.blockPrecision.v * 100, 0)} in 100 of those are laundering <Src facts={[f.blockPrecision]} /></span></li>
            <li><b className="num">{fmt.int(f.cases.v)}</b><span>ring cases for people to review <Src facts={[f.cases]} /></span></li>
          </ol>
        </div>
        <How><p>One dot is a thousand payments. The test period is the last fifth of a synthetic IBM AMLworld file, which holds {fmt.int(f.laundering.v)} laundering payments; the block band caught {fmt.int(f.blockCaught.v)} of them. Synthetic data does not show performance on a bank's own traffic.</p></How>
      </section>

      <section id="specs">
        <Head eyebrow="Evidence" title="Measured, with the misses.">From committed result files, on synthetic data later in time than the training data.</Head>
        <dl className="specs">
          <div className="spec"><dt>Rings caught</dt><dd><b className="num">{fmt.pct(f.ringRate.v)}</b>of the {fmt.int(f.rings.v)} rings in the test period get at least one block alert <Src facts={[f.ringRate]} /></dd></div>
          <div className="spec"><dt>Live score</dt><dd><b className="num">{fmt.dec(live.ap.v)}</b>PR-AUC on the test period; the block band has precision {fmt.dec(f.blockPrecision.v)} and recall {fmt.dec(f.blockRecall.v)} <Src facts={[live.ap, f.blockPrecision]} /></dd></div>
          <div className="spec"><dt>Time per payment</dt><dd><b className="num">{latency.v} ms</b>median per request over HTTP, in-memory store, concurrency {latencyConcurrency.v} <Src facts={[latency]} /></dd></div>
          <div className="spec"><dt>Onboarding recall</dt><dd><b className="num">{fmt.dec(onboarding.recall.v)}</b>at a {fmt.pct(onboarding.fpr.v)} false positive rate, with age fair thresholds <Src facts={[onboarding.recall]} /></dd></div>
          <div className="spec"><dt>Payment data</dt><dd><b className="num">{fmt.int(dataset.rows.v)}</b>IBM AMLworld HI-Small payments, {fmt.int(dataset.positives.v)} of them laundering <Src facts={[dataset.rows]} /></dd></div>
          <div className="spec"><dt>Test protocol</dt><dd>{dataset.split.v}; thresholds set on validation <Src facts={[dataset.split]} /></dd></div>
        </dl>
        <div className="typo-box" data-fact="typologies"><h3>Rings caught, by shape</h3>
          <ul className="typo">{typologies.map((t) => <li key={t.name}><span>{t.name.toLowerCase()}</span><svg viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true"><rect className="track" width="100" height="6" /><rect className="fill" width={t.v * 100} height="6" /></svg><b className="num">{fmt.pct(t.v, 0)}</b></li>)}</ul>
          <p className="note">{fmt.int(f.ringsCaught.v)} of {fmt.int(f.rings.v)} rings that IBM labelled in the synthetic data. <Src facts={[f.ringsCaught]} /></p></div>
      </section>

      <section id="layers">
        <Head eyebrow="How it works" title="Each layer passes on less.">A layer approves what it is confident is clean. The heavier models see only the {fmt.pct(f.l1PassRate.v)} the gatekeeper sends on.</Head>
        <ol className="rows">
          <Row tag="Lure detector" title="Catch the scam before the payment" value={fmt.dec(lure.v, 2)} unit="precision of high-band warnings on Indian scam messages (synthetic)" facts={[lure]}>Scores the message or call transcript that starts the scam, names the trick and warns once. A payment to a new payee soon after gets a cool off period.</Row>
          <Row tag="L0 · Onboarding gate" title="Stop mule accounts at opening" value={fmt.dec(onboarding.parity.v, 2)} unit={`false alarm parity, 50+ against under 50 (${fmt.dec(onboarding.parityBefore.v, 2)} before the bias variants were added)`} facts={[onboarding.parity]}>Scores each new application, with thresholds per age group that keep false alarms even across customers.</Row>
          <Row tag="L1 · Gatekeeper" title="Clear clean traffic at once" value={fmt.pct(f.l1Kept.v)} unit="of laundering kept for the next layer" facts={[f.l1Kept]}>A small XGBoost model reads each account's history, such as fan-out, pass-through and first time payees, and approves the obvious.</Row>
          <Row tag="L2 · Graph boost" title="Score what is left, with reasons" value={fmt.dec(live.ap.v)} unit="PR-AUC of the live score on the test weeks" facts={[live.ap]}>Averages XGBoost and LightGBM, asks a second model that cannot see the payment format, and adds up risk over 24 hours so split payments count together.</Row>
          <Row tag="Context layer" title="Read the message with the money">With consent, the message is redacted and scored, then read with new payee, amount and mule signals. Context alone can only hold a payment for an analyst.</Row>
          <Row tag="L4 · Ring linker" title="Review rings, not rows" value={fmt.int(f.cases.v)} unit={`cases from ${fmt.int(f.blockFlagged.v)} block alerts`} facts={[f.cases]}>Alerts that share accounts become one case. A block needs two different analysts, and every action lands in a hash chained audit log.</Row>
        </ol>
      </section>

      <section id="session">
        <Head eyebrow="Person, session, network" title="Catch the coached victim, too.">Scammers have the password and the OTP. What they cannot hide is the pattern around the payment, so RuseTect answers with a pause, not a panic.</Head>
        <ol className="rows">
          <Row tag="Session" title="Notice the call behind the payment">A live call, screen sharing, a remote access app, a pasted payee, long hesitation. Alone it only asks the customer; with other evidence it holds the money for an analyst.</Row>
          <Row tag="Person" title="Stop SIM swap takeovers before the OTP" value={fmt.dec(typing.auc.v, 2)} unit={`ROC-AUC of the typing check from about one sentence, on ${fmt.int(typing.people.v)} real typists, each scored by a model that never saw them`} facts={[typing.auc]}>An unenrolled device right after a SIM swap gets no OTP and reverifies by video KYC. Typing and mouse rhythm check the person.</Row>
          <Row tag="Pause" title="Ask the one question that breaks the spell">"Has anyone said you are under digital arrest and must pay?" in English or Hindi, with a cool off period. A duress PIN shows the scammer success while the money is held.</Row>
          <Row tag="Campaigns" title="See one scam hitting many people">Alerts link when they share a payee, a payee identifier from the messages, or a near identical script, with the reason shown for every link.</Row>
          <Row tag="Across banks" title="Catch a mule once, flag it everywhere">A payee blocked by two analysts is published to a signed ledger as a token other banks can match without learning anything else.</Row>
          <Row tag="Analysts" title="Signed in, four eyes, STR drafted">Analysts act with their own keys, a block needs two different people, and a draft report is built without sending data to any outside AI service.</Row>
          <Row tag="Takeover" title="Pick the step-up the attacker cannot pass" value={fmt.pct(takeover.check.v)} unit={`of simulated takeover attempts stopped, against ${fmt.pct(takeover.rule.v)} for the earlier rules; assumed challenge success`} facts={[takeover.check]}>Reads behaviour, device and payment signals and decides allow, challenge or block. After a SIM swap it asks for a passkey, never an SMS code.</Row>
        </ol>
      </section>

      <section id="bench">
        <Head eyebrow="Why this model" title={`${scoreboard.length} models, one scoreboard.`}>Same training rows, same threshold procedure, same held out test period. PR-AUC on laundering payments, which are {fmt.pct(dataset.testPrevalence.v, 2)} of test traffic.</Head>
        <svg className="bars" viewBox={`0 0 1000 ${scoreboard.length * 34}`} role="img" aria-label="Test PR-AUC by model" data-fact="scoreboard">
          {scoreboard.map((m, i) => (
            <g key={m.name} className={i === 0 ? "win" : undefined} transform={`translate(0 ${i * 34})`}>
              <text x="0" y="20" className="name">{m.name}</text>
              <rect x="300" y="8" width="600" height="14" rx="2" className="track" />
              <rect x="300" y="8" width={(m.v / BEST.v) * 600} height="14" rx="2" className="fill" />
              <text x="1000" y="20" textAnchor="end" className="v">{fmt.dec(m.v)}</text>
            </g>
          ))}
        </svg>
        <p className="note">The best model here is {BEST.name} at {fmt.dec(BEST.v)}. <Src facts={[BEST, scoreboard.find((m) => m.source !== BEST.source)]} /> <a href="/report">Full report</a></p>
      </section>

      <section id="why">
        <Head eyebrow="The choice" title="Boosted trees, because of the data.">Each payment becomes numbers about the accounts' past: how fast money moves on, how many new payees, how much flows back. Many are missing for new accounts. Boosted trees learn from gaps like these and give a reason for each alert.</Head>
        <div className="why-grid">
          <div><h3>Tree ensembles lead</h3><p>XGBoost scores {fmt.dec(modelAp("XGBoost").v)} PR-AUC; the four tree ensembles sit between {fmt.dec(Math.min(...TREE))} and {fmt.dec(Math.max(...TREE))}, and logistic regression reaches {fmt.dec(modelAp("Logistic Regression").v)}. <Src facts={[modelAp("XGBoost")]} /></p></div>
          <div><h3>L1 is small on purpose</h3><p>It approves {fmt.pct(cleared.v)} of payments while keeping {fmt.pct(f.l1Kept.v)} of laundering for L2. The goal is speed with very few misses, not a final decision. <Src facts={[f.l1Kept]} /></p></div>
          <div><h3>L2 averages two boosters</h3><p>The average scored {fmt.dec(live.ap.v)} PR-AUC against {fmt.dec(live.xgbAlone.v)} for its XGBoost half alone, so the case for it is robustness, not accuracy. <Src facts={[live.ap]} /></p></div>
        </div>
        <div className="mt"><table>
          <thead><tr><th>Model</th><th>PR-AUC</th><th>Strengths</th><th>Limits</th><th>Status</th></tr></thead>
          <tbody>
            {TABLE.map(([name, good, limit, status, isLive]) => (
              <tr key={name}><td>{name}</td><td className="n">{fmt.dec(modelAp(name).v)}</td><td>{good}</td><td>{limit}</td><td><span className={`badge ${isLive ? "low" : "muted"}`}>{status}</span></td></tr>
            ))}
          </tbody>
        </table></div>
        <p className="note">PR-AUC summarises precision across all recall levels. With {fmt.pct(dataset.testPrevalence.v, 2)} positives, a model that flags nothing is {fmt.pct(1 - dataset.testPrevalence.v, 2)} accurate, so accuracy says little here. <Src facts={[dataset.testPrevalence]} /></p>
      </section>

      <ModelCard />

      <section id="howto">
        <Head eyebrow="Try it" title="Three steps to your first case." />
        <ol className="rows">
          <Row tag="1" title="Load account history">Open the dashboard and load earlier payments, so every account has context, as it would in a bank. <a href="/app#/dashboard">Open the dashboard</a></Row>
          <Row tag="2" title="Stream recorded payments">Recorded payments from the synthetic IBM dataset flow through the live path. Watch clears, blocks, reasons and ring cases, checked against ground truth.</Row>
          <Row tag="3" title="Call the API">Score your own payment or account application. <a href="/docs">API docs</a></Row>
        </ol>
        <pre>{`POST /api/v2/payment
{ "timestamp": "2022-09-09 10:00",
  "from_bank": "070", "from_account": "A1",
  "to_bank": "011",   "to_account": "B2",
  "amount_paid": 9300, "payment_format": "ACH" }`}</pre>
      </section>
    </>
  );
}
