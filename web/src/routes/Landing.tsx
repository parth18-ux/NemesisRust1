// Landing page (/). Every number comes from a committed result file (src/lib/facts.ts, imported at build time) or from the
// API (the model card); each carries its source.
import {funnel as f, typologies, scoreboard, modelAp, dataset, live, lure, onboarding, typing, latency, latencyConcurrency, takeover, fmt} from "../lib/facts";
import {Src} from "../components/Src";
import ModelCard from "./ModelCard";

const cleared = {...f.l1PassRate, v: 1 - f.l1PassRate.v};
// hero funnel: log-scaled columns, so a million payments and a few hundred cases share one axis
const COLS: Array<[string, number, string]> = [
  ["All payments", f.payments.v, fmt.int(f.payments.v)],
  ["Sent on by L1", f.payments.v * f.l1PassRate.v, fmt.pct(f.l1PassRate.v)],
  ["Block alerts", f.blockFlagged.v, fmt.int(f.blockFlagged.v)],
  ["L4 cases", f.cases.v, fmt.int(f.cases.v)],
];
const H = 220, TOP = Math.log10(f.payments.v);
const colH = (n: number) => Math.max(6, (Math.log10(Math.max(n, 1)) / TOP) * H);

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

const Icon = ({d}: {d: string}) => <svg className="ic" viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>;

export default function Landing() {
  return (
    <>
      <div className="hero">
        <span className="eyebrow">Mule and scam payment filtration</span>
        <h1>Catch the ring.<br />Clear the rest.</h1>
        <p className="sub">A layered AI filter for mule accounts and scam money flows. A small gatekeeper model clears most payments; the rest are scored by gradient boosted trees and linked into ring cases, with reasons. Built and benchmarked on synthetic datasets.</p>
        <div className="ctas"><a className="btn primary" href="/app#/dashboard">Watch a replay ↗</a><a className="btn" href="/report">Read the benchmark</a></div>
        <div className="card funnel-card">
          <span className="eyebrow">Full evaluation of the live models · synthetic test period</span>
          <div className="big" data-fact="cleared"><b>{fmt.pct(cleared.v)}</b><span>cleared at the first gate</span></div>
          <svg className="funnel" viewBox="0 0 1000 300" role="img" aria-label={`Payments remaining after each layer: ${COLS.map((c) => `${c[0]} ${c[2]}`).join(", ")}`}>
            {COLS.map(([label, n, text], i) => (
              <g key={label}>
                <rect x={i * 250 + 95} y={260 - colH(n)} width="60" height={colH(n)} rx="4" className={i ? "" : "in"} />
                <text x={i * 250 + 125} y={250 - colH(n)} textAnchor="middle" className="v">{text}</text>
                <text x={i * 250 + 125} y="290" textAnchor="middle">{label}</text>
              </g>
            ))}
          </svg>
          <p className="lede">Of {fmt.int(f.laundering.v)} laundering payments, L1 sent on {fmt.pct(f.l1Kept.v)}; the block band caught {fmt.int(f.blockCaught.v)} (precision {fmt.dec(f.blockPrecision.v)}).</p>
          <Src facts={[f.payments]} />
        </div>
      </div>

      <section id="layers">
        <div className="head">
          <span className="eyebrow">How it works</span>
          <h2>Layers that each pass on less.</h2>
          <p>Each layer approves what it is confident is clean and passes the rest to a heavier model, so the heavier models see only the {fmt.pct(f.l1PassRate.v)} of payments the gatekeeper sends on.</p>
        </div>
        <div className="feat">
          <article className="card">
            <Icon d="M4 5h16v11H9l-5 4zM12 8v3M12 13.5v.5" />
            <span className="tag">L-1 · Lure detector</span>
            <h3>Catch the scam before the payment</h3>
            <p>Scores the SMS, WhatsApp message or call transcript that starts the scam, names the workflow (digital arrest, KYC block, task job…) and warns once. A payment to a new payee soon after gets a cool off period.</p>
            <div className="stat num">{fmt.dec(lure.v, 2)}<small>precision of high-band warnings on the Indian scam message set (synthetic)</small><Src facts={[lure]} /></div>
          </article>
          <article className="card">
            <Icon d="M4 3h16v18H4zM12 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6M7.5 18c1-2.3 2.6-3.4 4.5-3.4s3.5 1.1 4.5 3.4" />
            <span className="tag">L0 · Onboarding gate</span>
            <h3>Stop mule accounts at opening</h3>
            <p>LightGBM scores each new application, trained on BAF Base and its bias variants. Separate thresholds per age group keep false alarms even across customers.</p>
            <div className="stat num">{fmt.dec(onboarding.parity.v, 2)}<small>false alarm parity, 50+ vs under 50, on Base test months ({fmt.dec(onboarding.parityBefore.v, 2)} before the variants were added)</small><Src facts={[onboarding.parity]} /></div>
          </article>
          <article className="card">
            <Icon d="M3 5h18l-7 8v6l-4-2v-4z" />
            <span className="tag">L1 · Gatekeeper</span>
            <h3>Clear clean traffic instantly</h3>
            <p>A small XGBoost model reads each account's history (fan-out, pass-through, first time payees) and approves the obvious.</p>
            <div className="stat num">{fmt.pct(f.l1Kept.v)}<small>of laundering kept for the next layer, while sending on {fmt.pct(f.l1PassRate.v)} of payments</small><Src facts={[f.l1Kept]} /></div>
          </article>
          <article className="card">
            <Icon d="M6 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M18 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M12 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M8 7.5l3 8.5M16 7.5l-3 8.5M8.5 6h7" />
            <span className="tag">L2 · Graph boost (live)</span>
            <h3>Score what's left, with reasons</h3>
            <p>The live API averages an XGBoost and a LightGBM model, then takes a second opinion from a model that cannot see the payment format, and sums risk over a 24 hour window so split payments add up. Reasons come from the model that set the risk.</p>
            <div className="stat num">{fmt.dec(live.ap.v)}<small>PR-AUC of the live score on the test weeks</small><Src facts={[live.ap]} /></div>
          </article>
          <article className="card">
            <Icon d="M4 6h16M4 12h10M4 18h7M18 13a3 3 0 1 0 0 6 3 3 0 0 0 0-6" />
            <span className="tag">Context layer</span>
            <h3>Read the message with the money</h3>
            <p>With consent, the scam message is redacted and scored for cues, then fused with new payee, amount and mule signature signals. A high band needs two domains; context alone can only hold a payment for an analyst.</p>
          </article>
          <article className="card">
            <Icon d="M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16" />
            <span className="tag">L4 · Ring linker and review desk</span>
            <h3>Turn alerts into ring cases</h3>
            <p>Alerts that share accounts are merged into one case per mule cluster, so analysts review rings, not rows. A block needs two different analysts, and every action lands in a hash chained audit log.</p>
            <div className="stat num">{fmt.int(f.cases.v)}<small>cases from {fmt.int(f.blockFlagged.v)} block-band alerts on the test period</small><Src facts={[f.cases]} /></div>
          </article>
        </div>
      </section>

      <section id="session">
        <div className="head">
          <span className="eyebrow">Person · session · network</span>
          <h2>Catch the coached victim, too.</h2>
          <p>Scammers have the password and the OTP; what they cannot hide is the pattern around the payment. RuseTect also reads the banking session (with consent), checks it is really the customer, links victims into campaigns, and answers with a pause, not a panic.</p>
        </div>
        <div className="feat">
          <article className="card">
            <Icon d="M6 3h4l2 5-2.5 1.5a11 11 0 0 0 5 5L16 12l5 2v4a2 2 0 0 1-2 2A17 17 0 0 1 4 5a2 2 0 0 1 2-2z" />
            <span className="tag">Session · coaching cues</span>
            <h3>Notice the call behind the payment</h3>
            <p>A live or video call, screen sharing, a remote access app, a pasted payee, long hesitation: a fourth evidence domain. Alone it only asks the customer; with payment or message evidence it holds the money for an analyst.</p>
          </article>
          <article className="card">
            <Icon d="M7 2h10v20H7zM11 18h2" />
            <span className="tag">Person · is it really them?</span>
            <h3>Stop SIM swap takeovers before the OTP</h3>
            <p>An unenrolled device right after a SIM swap gets no OTP and reverifies by video KYC. Typing and mouse rhythm check the person; account takeover chains (reset, new device, new payee, transfer) are caught in order.</p>
            <div className="stat num">{fmt.dec(typing.auc.v, 2)}<small>ROC-AUC of the typing check from one sentence, on {fmt.int(typing.people.v)} real typists it never saw (Aalto keystrokes)</small><Src facts={[typing.auc]} /></div>
          </article>
          <article className="card">
            <Icon d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M10 9v6M14 9v6" />
            <span className="tag">Pause, not panic</span>
            <h3>Ask the one question that breaks the spell</h3>
            <p>"Has anyone said you are under digital arrest and must pay?" chosen from the evidence, in English or Hindi, with a cool off period. A duress PIN shows the scammer "payment successful" while the money is held and family is alerted.</p>
          </article>
          <article className="card">
            <Icon d="M7.5 11l9-4M7.5 13l9 4M5 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M19 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M19 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5" />
            <span className="tag">Network · campaigns</span>
            <h3>See one scam hitting many people</h3>
            <p>Alerts link into a campaign when they share a payee, a payee identifier from the messages, or a near identical script, with the reason shown for every link.</p>
          </article>
          <article className="card">
            <Icon d="M3 4h18v6H3zM3 14h18v6H3zM7 7h.01M7 17h.01" />
            <span className="tag">Network · across banks</span>
            <h3>Catch a mule once, flag it everywhere</h3>
            <p>A payee blocked by two analysts is published to a signed, hash chained ledger as an HMAC token. Other banks can match it without learning anything else. Ledger entries, verdicts and evidence packs carry Ed25519 signatures.</p>
          </article>
          <article className="card">
            <Icon d="M6 2h9l3 3v17H6zM9 9h6M9 13h6M9 17h4" />
            <span className="tag">Analysts in charge</span>
            <h3>Signed in, four eyes, STR drafted</h3>
            <p>Analysts act with their own keys, a block needs two different people, replays are rejected, and a ready to review STR draft is built from the evidence pack without sending data to any outside AI service.</p>
          </article>
          <article className="card wide">
            <Icon d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6zM9 12l2 2 4-4" />
            <span className="tag">PRAMAAN · Account takeover</span>
            <h3>Pick the step-up the attacker can't pass</h3>
            <p>A monotone XGBoost reads behaviour, device and payment signals and decides allow, challenge or block. After a SIM swap it asks for a passkey, never an SMS code; a remote-access app gets a bank call-back. Ported from the PRAMAAN project.</p>
            <div className="stat num">{fmt.pct(takeover.pramaan.v)}<small>of simulated takeover attempts stopped, against {fmt.pct(takeover.rule.v)} for the earlier rules · same traffic, assumed challenge success</small><Src facts={[takeover.pramaan]} /></div>
          </article>
        </div>
      </section>

      <section>
        <div className="split">
          <div>
            <div className="head">
              <span className="eyebrow">What the model sees</span>
              <h2>See the whole ring.</h2>
              <p>A single transfer looks normal. The pattern around it does not.</p>
            </div>
            <ol className="steps">
              <li><span className="n">01</span><h3>History, not just the payment</h3><p>Features per payment are computed only from earlier activity: money in then straight out, sudden fan-out, money flowing back.</p></li>
              <li><span className="n">02</span><h3>Reasons an analyst can use</h3><p>Every block lists its top drivers in plain words, such as "minutes since money came in" or "new counterparty", ready for the STR draft.</p></li>
              <li><span className="n">03</span><h3>Rings by typology</h3>
                <p>Against IBM's labelled synthetic rings, {fmt.int(f.ringsCaught.v)} of {fmt.int(f.rings.v)} test-period rings get at least one block-band alert. By typology:</p>
                <ul className="typo" data-fact="typologies">{typologies.map((t) => <li key={t.name}><span>{t.name.toLowerCase()}</span> <b className="num">{fmt.pct(t.v, 0)}</b></li>)}</ul>
                <Src facts={[f.ringsCaught]} /></li>
            </ol>
          </div>
          <div className="card ring" role="img" aria-label="A fan-out ring: one source splits money across mule accounts that converge on a cash out account (illustration)">
            <svg viewBox="16 50 494 280" aria-hidden="true">
              <g className="ln"><path d="M80 190 C 170 110, 200 80, 250 80" /><path d="M80 190 C 170 160, 200 150, 250 150" /><path d="M80 190 C 170 220, 200 230, 250 230" /><path d="M80 190 C 170 270, 200 300, 250 300" />
                <path d="M250 80 C 330 90, 360 160, 430 190" /><path d="M250 150 C 330 160, 360 180, 430 190" /><path d="M250 230 C 330 220, 360 200, 430 190" /><path d="M250 300 C 330 290, 360 220, 430 190" /></g>
              <g className="nd"><circle cx="80" cy="190" r="13" /><circle cx="250" cy="80" r="9" /><circle cx="250" cy="150" r="9" /><circle cx="250" cy="230" r="9" /><circle cx="250" cy="300" r="9" /></g>
              <circle cx="430" cy="190" r="14" className="hot" />
              <g className="lb"><text x="80" y="226" textAnchor="middle">Victim payment</text>
                <text x="268" y="84">mule 1</text><text x="268" y="154">mule 2</text><text x="268" y="234">mule 3</text><text x="268" y="304">mule 4</text>
                <text x="430" y="228" textAnchor="middle">Cash out</text></g>
            </svg>
            <div className="legend"><span><i className="k-acc" />accounts in one L4 case</span><span><i className="k-hot" />held, block recommended to two analysts</span><span>illustration</span></div>
          </div>
        </div>
      </section>

      <section id="why">
        <div className="head">
          <span className="eyebrow">Why this model</span>
          <h2>Boosted trees, because of the data.</h2>
          <p>Each payment becomes numbers about the accounts' past behaviour: how fast money moves on, how many new payees, how much flows back. Many are missing for new accounts, and laundering is {fmt.pct(dataset.testPrevalence.v, 2)} of test payments. Gradient boosted trees fit that shape well: they learn interactions without hand built crosses, handle missing values natively, and XGBoost gives per feature reasons for each alert.</p>
        </div>
        <div className="why-grid">
          <div className="card"><h3>Tree ensembles lead the comparison</h3><p>XGBoost scores {fmt.dec(modelAp("XGBoost").v)} PR-AUC on the test period; the four tree ensembles sit between {fmt.dec(Math.min(...TREE))} and {fmt.dec(Math.max(...TREE))}, and logistic regression reaches {fmt.dec(modelAp("Logistic Regression").v)}.</p><Src facts={[modelAp("XGBoost")]} /></div>
          <div className="card"><h3>L1 is small on purpose</h3><p>The gatekeeper approves {fmt.pct(cleared.v)} of payments while keeping {fmt.pct(f.l1Kept.v)} of laundering for L2. The goal is speed with very few misses, not a final decision.</p><Src facts={[f.l1Kept]} /></div>
          <div className="card"><h3>L2 averages XGBoost and LightGBM</h3><p>Two boosters grown differently give a steadier score. In the live path audit the average scored {fmt.dec(live.ap.v)} PR-AUC against {fmt.dec(live.xgbAlone.v)} for its XGBoost half alone, so the case for it is robustness, not accuracy.</p><Src facts={[live.ap]} /></div>
        </div>
        <div className="mt"><table>
          <thead><tr><th>Model</th><th>PR-AUC</th><th>Strengths</th><th>Limits</th><th>Status</th></tr></thead>
          <tbody>
            {TABLE.map(([name, good, limit, status, isLive]) => (
              <tr key={name}><td>{name}</td><td className="n">{fmt.dec(modelAp(name).v)}</td><td>{good}</td><td>{limit}</td><td><span className={`badge ${isLive ? "low" : "muted"}`}>{status}</span></td></tr>
            ))}
          </tbody>
        </table></div>
        <p className="note">PR-AUC (average precision) summarises precision across all recall levels. With {fmt.pct(dataset.testPrevalence.v, 2)} positives, a model that flags nothing is {fmt.pct(1 - dataset.testPrevalence.v, 2)} accurate, so accuracy is meaningless here. A fresh comparison is in the <a href="/report#models">report</a>. <Src facts={[dataset.testPrevalence]} /></p>
      </section>

      <section id="specs">
        <div className="head">
          <span className="eyebrow">Specifications</span>
          <h2>Reported results.</h2>
          <p>From this repository's committed result files, on synthetic data later in time than the training data. They do not show performance on real banking traffic.</p>
        </div>
        <dl className="specs">
          <div className="spec"><dt>Payment data</dt><dd><b className="num">{fmt.int(dataset.rows.v)}</b>IBM AMLworld HI-Small payments, {fmt.int(dataset.positives.v)} laundering <Src facts={[dataset.rows]} /></dd></div>
          <div className="spec"><dt>Test protocol</dt><dd>{dataset.split.v}; thresholds set on validation <Src facts={[dataset.split]} /></dd></div>
          <div className="spec"><dt>Live score</dt><dd><b className="num">{fmt.dec(live.ap.v)}</b>PR-AUC on the test period; block band precision {fmt.dec(f.blockPrecision.v)}, recall {fmt.dec(f.blockRecall.v)} <Src facts={[live.ap, f.blockPrecision]} /></dd></div>
          <div className="spec"><dt>Rings caught</dt><dd><b className="num">{fmt.pct(f.ringRate.v)}</b>of the {fmt.int(f.rings.v)} test period rings get at least one block-band alert <Src facts={[f.ringRate]} /></dd></div>
          <div className="spec"><dt>Onboarding recall</dt><dd><b className="num">{fmt.dec(onboarding.recall.v)}</b>at a {fmt.pct(onboarding.fpr.v)} false positive rate, with age fair thresholds <Src facts={[onboarding.recall]} /></dd></div>
          <div className="spec"><dt>Latency (live path)</dt><dd><b className="num">{latency.v} ms</b>median per payment request over HTTP, in-memory store, concurrency {latencyConcurrency.v} <Src facts={[latency]} /></dd></div>
        </dl>
      </section>

      <section id="bench">
        <div className="head">
          <span className="eyebrow">Benchmarks</span>
          <h2>{scoreboard.length} models, one scoreboard.</h2>
          <p>Same training rows, same threshold procedure, same held out test period. PR-AUC on laundering payments ({fmt.pct(dataset.testPrevalence.v, 2)} of test traffic).</p>
        </div>
        <svg className="bars" viewBox={`0 0 1000 ${scoreboard.length * 34}`} role="img" aria-label="Test PR-AUC by model" data-fact="scoreboard">
          {scoreboard.map((m, i) => (
            <g key={m.name} className={i === 0 ? "win" : undefined} transform={`translate(0 ${i * 34})`}>
              <text x="0" y="20" className="name">{m.name}</text>
              <rect x="300" y="8" width="600" height="14" rx="6" className="track" />
              <rect x="300" y="8" width={(m.v / BEST.v) * 600} height="14" rx="6" className="fill" />
              <text x="1000" y="20" textAnchor="end" className="v">{fmt.dec(m.v)}</text>
            </g>
          ))}
        </svg>
        <p className="note">The best model here is {BEST.name} at {fmt.dec(BEST.v)}. <Src facts={[BEST, scoreboard.find((m) => m.source !== BEST.source)]} /> <a href="/report">Full report →</a></p>
      </section>

      <ModelCard />

      <section id="howto">
        <div className="head"><span className="eyebrow">How to</span><h2>Try it in three steps.</h2></div>
        <div className="how">
          <article className="card"><span className="n">01</span><h3>Load account history</h3><p>Open the dashboard and load earlier payments, so every account has context, as it would in a bank.</p><a className="btn" href="/app#/dashboard">Open dashboard</a></article>
          <article className="card"><span className="n">02</span><h3>Stream recorded payments</h3><p>Recorded test period payments from the synthetic IBM dataset flow through the live path. Watch clears, blocks, reasons and ring cases, checked against ground truth.</p></article>
          <article className="card"><span className="n">03</span><h3>Call the API</h3><p>Score your own payment or account application.</p>
            <pre>{`POST /api/v2/payment
{ "timestamp": "2022-09-09 10:00",
  "from_bank": "070", "from_account": "A1",
  "to_bank": "011",   "to_account": "B2",
  "amount_paid": 9300, "payment_format": "ACH" }`}</pre>
            <a className="btn" href="/docs">API docs</a></article>
        </div>
      </section>
    </>
  );
}
