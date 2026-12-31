// Section D, Behavioural intelligence. Live from the API: typing enrol and check, identity check, account-takeover check and
// challenge verify, duress register and payment confirm, onboarding, and the session signals on stored alerts. Model figures
// (the typing verifier's test result, the account-takeover simulation) come from the committed result files, each with a source caption.
// Keeps the DOM ids the old module used (#bh-type, #bh-pf, #bh-df, ...) so the smoke tests read the same.
import {Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode} from "react";
import {all, api} from "../lib/api";
import {fmt} from "../lib/facts";
import {BH_SOURCES, simulation, typingTest} from "../lib/behaviourFacts";
import * as b from "../lib/behaviour";
import {Src} from "../components/Src";
import sampleApplications from "../../../service/models/sample_applications.json";
import {ErrorState, Loading} from "../components/States";
import {How} from "../components/Answer";
import {useMedia} from "../components/Ring";

const tabId = Math.random().toString(36).slice(2, 8);
const enc = encodeURIComponent;
const Consent = () => <span className="pill p-demo plain" title="Consent-based demonstration">consent-based demonstration</span>;
const Err = ({text}: {text: string}) => <p className="msg err" role="alert">{text}</p>;
const Dec = ({d}: {d: string}) => <span className={`pill ${b.pillOf(d)}`} data-decision={d}>{b.words(d)}</span>;
const Card = ({id, title, children}: {id: string; title: string; children: ReactNode}) => (
  <section className="card" aria-labelledby={`${id}-h`}><div className="card-h"><h2 id={`${id}-h`}>{title}</h2><Consent /></div>{children}</section>);
const Field = ({label, children}: {label: string; children: ReactNode}) => <label className="field">{label}{children}</label>;

// ---- keystroke check

type Shown = {name: string; sample: b.Sample; r?: b.TypingResult};

function TypingResult({r, what}: {r: b.TypingResult; what: string}) {
  const kind = b.typingKind(r);
  return (
    <div className="bh-res" data-typing={kind}>
      <p className="verdict">{kind === "anomaly" ? "Typing unlike the profile" : kind === "match" ? "Typing like the profile" : "Not enough samples yet"}</p>
      <p>{what}: {kind === "anomaly" ? <span className="pill p-bad">anomaly</span> : kind === "match" ? <span className="pill p-ok">no anomaly</span> : <span className="pill">profile not ready</span>}</p>
      <dl className="kv"><dt>Score</dt><dd className="mono">{b.score3(r.score)}</dd>
        <dt>Threshold</dt><dd className="mono">{b.na(r.threshold)}</dd></dl>
      <How label="Method and measures"><dl className="kv"><dt>Method</dt><dd>{r.method ?? "n/a"}</dd><dt>Median z</dt><dd className="mono">{b.na(r.median_z)}</dd>
        <dt>Shared timings</dt><dd className="mono">{b.na(r.pairs)}</dd>{r.note && <><dt>Note</dt><dd>{r.note}</dd></>}</dl></How>
    </div>
  );
}

const LINE: Record<string, string> = {match: "l-match", anomaly: "l-anomaly"};
/** The typing rhythm: one step for each letter pair of the sentence, its height the time between the two keys. */
function RhythmArt({enrolled, shown}: {enrolled: b.Sample[]; shown: Shown[]}) {
  const phone = useMedia("(max-width:700px)");
  const R = b.rhythm(enrolled, shown.map((x) => x.sample));
  const W = phone ? 360 : 900, H = phone ? 220 : 300, L = phone ? 30 : 44, foot = 26;
  const top = Math.max(200, Math.ceil((R?.max ?? 0) / 100) * 100), n = R?.pairs.length || b.PAIRS.length;
  const x = (i: number) => L + ((i + 0.5) * (W - L - 6)) / n, y = (v: number) => H - foot - (v / top) * (H - foot - 14);
  const path = (l: Array<number | null>) => { let pen = false; return l.map((v, i) => { if (v === null) { pen = false; return ""; } const c = `${pen ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`; pen = true; return c; }).join(""); };
  const said = R ? `Typing rhythm over ${n} letter pairs, from 0 to ${top} milliseconds. ${enrolled.length} enrolled sample(s).${shown.map((s, i) => ` ${s.name}: ${R.inside[i][1] ? `${R.inside[i][0]} of ${R.inside[i][1]} pairs inside the enrolled range.` : `${b.pairCount(s.sample)} pairs.`}`).join("")}` : "";
  return (
    <figure className="bh-art">
      <svg viewBox={`0 0 ${W} ${H}`} role={R ? "img" : undefined} aria-hidden={!R || undefined} aria-label={R ? said : undefined}>
        {[0, top / 2, top].map((v) => <g key={v} className="axis"><path d={`M${L} ${y(v)}H${W}`} /><text x={L - 6} y={y(v) + 4} textAnchor="end">{v}</text></g>)}
        {R?.band.map((r, i) => r && <path key={R.pairs[i]} className="band" strokeWidth={Math.max(3, (W - L) / n - 4)} d={`M${x(i)} ${(y(r.lo) + 1).toFixed(1)}V${(y(r.hi) - 1).toFixed(1)}`} />)}
        {R?.lines.map((l, k) => <g key={k} className={`line ${LINE[shown[k].r ? b.typingKind(shown[k].r!) : ""] ?? ""}`}><path d={path(l)} />{l.map((v, i) => v !== null && <circle key={i} cx={x(i)} cy={y(v)} r={phone ? 1.8 : 3} />)}</g>)}
        {R?.pairs.map((p, i) => (!phone || i % 5 === 0) && <text key={p} x={x(i)} y={H - 6} textAnchor="middle">{p}</text>)}
        {!R && <text className="hint" x={(W + L) / 2} y={H / 2} textAnchor="middle">Your rhythm is drawn here while you type</text>}
      </svg>
      <figcaption className="small muted">Milliseconds between two letters of the sentence, measured in this browser.{enrolled.length > 0 && <> <span className="lg"><i className="key band" /> range of the {enrolled.length} enrolled sample{enrolled.length === 1 ? "" : "s"}</span></>}
        {shown.map((s, i) => <Fragment key={s.name}> <span className="lg"><i className={`key ${LINE[s.r ? b.typingKind(s.r) : ""] ?? ""}`} /> {s.name}{R && R.inside[i][1] > 0 && `: ${R.inside[i][0]} of ${R.inside[i][1]} pairs inside the range`}</span></Fragment>)}</figcaption>
    </figure>);
}

function Typing() {
  const events = useRef<b.KeyEvent[]>([]);
  const box = useRef<HTMLTextAreaElement>(null);
  const [account, setAccount] = useState(`demo-typing-${tabId}`);
  const acct = useRef(account);
  const [status, setStatus] = useState(`Profile ${account}: no session enrolled.`);
  const [sessions, setSessions] = useState(0);
  const [out, setOut] = useState<ReactNode>(null);
  const [busy, setBusy] = useState(false);
  const [enrolled, setEnrolled] = useState<b.Sample[]>([]), [shown, setShown] = useState<Shown[]>([]);
  const use = (a: string) => { acct.current = a; setAccount(a); setEnrolled([]); setShown([]); };
  const clear = () => { events.current = []; if (box.current) box.current.value = ""; };
  const live = () => { const sample = b.digraphsOf(events.current); setShown(b.pairCount(sample) ? [{name: "This sample", sample}] : []); };

  const enrol = async (dg: b.Sample, what: string) => {
    try {
      const r = await api("/v2/behaviour/enrol", {method: "POST", body: {account: acct.current, digraphs: dg}});
      setSessions(r.sessions); setEnrolled((l) => [...l, dg]); setShown([]);
      setStatus(b.enrolStatus(acct.current, r));
      setOut(<p className="msg ok small">{what}: enrolled ({b.pairCount(dg)} letter pairs).</p>);
      return r;
    } catch (e) { setOut(<Err text={b.failText(e)} />); return null; }
  };
  const check = (dg: b.Sample) => api("/v2/behaviour/check", {method: "POST", body: {account: acct.current, digraphs: dg}});
  const typed = () => {
    const s = b.typedSample(events.current);
    if ("error" in s) { setOut(<Err text={s.error} />); return null; }
    return s.digraphs;
  };
  const guard = async (fn: () => Promise<void>) => { setBusy(true); try { await fn(); } finally { setBusy(false); } };
  const onEnrol = () => guard(async () => { const dg = typed(); if (dg && await enrol(dg, "Your typing")) clear(); });
  const onCheck = () => guard(async () => {
    const dg = typed();
    if (!dg) return;
    try { const r = await check(dg); setOut(<TypingResult r={r} what="Your typing" />); setShown([{name: "Your sample", sample: dg, r}]); clear(); } catch (e) { setOut(<Err text={b.failText(e)} />); }
  });
  const onSynth = () => guard(async () => {
    use(`demo-synthetic-${tabId}-${Date.now() % 100000}`); clear();
    for (let i = 0; i < b.ENROL_NEEDED; i++) if (!(await enrol(b.synthetic("owner", 11 + i), `Synthetic owner session ${i + 1}`))) return;
    try {
      const so = b.synthetic("owner", 99), si = b.synthetic("impostor", 7), own = await check(so), imp = await check(si);
      setOut(<div className="grid cols-eq"><TypingResult r={own} what="Synthetic owner sample" /><TypingResult r={imp} what="Synthetic impostor sample" /></div>);
      setShown([{name: "Synthetic owner", sample: so, r: own}, {name: "Synthetic impostor", sample: si, r: imp}]);
      setStatus(`Synthetic profile ${acct.current}: ${b.ENROL_NEEDED} sessions enrolled, then one owner-like and one impostor-like sample checked.`);
    } catch (e) { setOut(<Err text={b.failText(e)} />); }
  });
  const onReset = () => { const a = `demo-typing-${tabId}-${Date.now() % 100000}`; use(a); clear(); setSessions(0); setStatus(`New empty profile ${a}.`); setOut(null); };

  return (
    <section className="bh-desk" aria-labelledby="bh-k-h">
      <div className="bh-type">
        <p><Consent /></p>
        <h2 id="bh-k-h">Is it the same person typing?</h2>
        <p>Type this sentence three times to enrol, then a fourth time to check. Or run the synthetic demonstration.</p>
        <p className="bh-phrase">{b.PHRASE}</p>
        <label className="field" htmlFor="bh-type">Type here</label>
        <textarea id="bh-type" ref={box} rows={2} autoComplete="off" autoCapitalize="off" spellCheck={false}
          onKeyDown={(e) => { if (e.key.length === 1 && !e.repeat) { events.current.push([e.key.toLowerCase(), performance.now()]); live(); } }}
          onKeyUp={(e) => { const k = events.current.findLast((x) => x[0] === e.key.toLowerCase()); if (k) k[2] ??= performance.now(); }}
          onInput={(e) => { if (!e.currentTarget.value) { events.current = []; live(); } }} />
        <div className="row-btns">
          <button className="btn" id="bh-enrol" type="button" disabled={busy} onClick={onEnrol}>Enrol this sample</button>
          <button className="btn primary" id="bh-check" type="button" disabled={busy} onClick={onCheck}>Check this sample</button>
          <button className="btn" id="bh-synth" type="button" disabled={busy} onClick={onSynth}>Run synthetic demo</button>
          <button className="btn" id="bh-reset" type="button" onClick={onReset}>New profile</button>
        </div>
        <progress className="bh-prog" max={b.ENROL_NEEDED} value={Math.min(sessions, b.ENROL_NEEDED)} aria-label={`Enrolment sessions: ${sessions} of ${b.ENROL_NEEDED} needed`} />
        <p className="small muted" id="bh-tstat" role="status">{status}</p>
        <How label="What is sent"><p>Only the timing of letter keys is captured (no text is sent): the browser sends the mean time between each pair of consecutive letters, and how long each letter key is held down.</p></How>
      </div>
      <div className="bh-see">
        <RhythmArt enrolled={enrolled} shown={shown} />
        <div id="bh-tout" aria-live="polite">{out}</div>
        <p className="small muted">A supporting signal only: the backend uses it as the session's typing_anomaly and never holds a payment on it alone.</p>
        <p className="src cap">Source: POST /api/v2/behaviour/enrol and /check</p>
      </div>
    </section>
  );
}

// ---- duress: the PINs are password fields, cleared after each call, and never shown back

function Duress() {
  const [account, setAccount] = useState(`DEMO-${tabId.toUpperCase()}`);
  const [out, setOut] = useState<ReactNode>(null);
  const normal = useRef<HTMLInputElement>(null), duress = useRef<HTMLInputElement>(null), pin = useRef<HTMLInputElement>(null);
  const register = async () => {
    const body = {account: account.trim(), normal_pin: normal.current?.value ?? "", duress_pin: duress.current?.value ?? "", trusted_contacts: ["family member"]};
    try {
      const r = await api("/v2/duress/register", {method: "POST", body});
      setOut(<p className="msg ok small">Registered {r.account} with {r.trusted_contacts} trusted contact(s). PINs are stored as salted PBKDF2 hashes in this server's memory and are not shown again.</p>);
    } catch (x) { setOut(<Err text={b.failText(x)} />); }
    if (normal.current) normal.current.value = "";
    if (duress.current) duress.current.value = "";
  };
  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const r: b.ConfirmResult = await api("/v2/payments/confirm", {method: "POST", body: {account: account.trim(), pin: pin.current?.value ?? ""}});
      const record = b.duressRecord(r);
      setOut(<div className="bh-res">
        <p>Customer's screen: <b data-customer-sees>{b.customerView(r)}</b></p>
        {r.result === "not_registered" && <p className="small muted">Register the account's PINs first.</p>}
        <details className="bh-op" data-duress={r.result}><summary>Server record (demo operator only)</summary>
          <p className="small">Result: <b>{b.words(r.result)}</b></p>
          {record.length > 0 && <dl className="kv">{record.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>}
        </details></div>);
    } catch (x) { setOut(<Err text={b.failText(x)} />); }
    if (pin.current) pin.current.value = "";
  };
  return (
    <Card id="bh-d" title="Duress PIN">
      <p className="small">A customer forced to pay enters the duress PIN: their screen shows success exactly as for the normal PIN, while the money is held and trusted contacts are alerted.
        The page shows the customer's screen first; the server's own record is folded away below it for the demo operator.</p>
      <form id="bh-df" className="form" onSubmit={confirm}>
        <Field label="Account"><input type="text" name="account" value={account} maxLength={64} onChange={(e) => setAccount(e.target.value)} /></Field><span />
        <Field label="Normal PIN (4 to 6 digits)"><input type="password" name="normal" ref={normal} inputMode="numeric" maxLength={12} autoComplete="new-password" /></Field>
        <Field label="Duress PIN (4 to 6 digits)"><input type="password" name="duress" ref={duress} inputMode="numeric" maxLength={12} autoComplete="new-password" /></Field>
        <div className="row-btns full"><button className="btn" type="button" id="bh-dreg" onClick={register}>Register PINs</button></div>
        <Field label="PIN to confirm a payment"><input type="password" name="pin" ref={pin} inputMode="numeric" maxLength={12} autoComplete="off" /></Field>
        <div className="row-btns"><button className="btn primary" type="submit">Confirm payment</button></div>
      </form>
      <div id="bh-dout" aria-live="polite">{out}</div>
      <p className="src cap">Source: POST /api/v2/duress/register, POST /api/v2/payments/confirm</p>
    </Card>
  );
}

// ---- identity check

function Identity() {
  const [f, setF] = useState({dev: "device-new", enrolled: "device-home", sim: "5"});
  const [out, setOut] = useState<ReactNode>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const r = await api("/v2/identity/check", {method: "POST", body: b.identityBody(f)});
      setOut(<div className="bh-res" data-identity={r.decision}><p><Dec d={r.decision} /> {r.reason && <span className="small">{r.reason}</span>}</p>
        <dl className="kv"><dt>New device</dt><dd>{String(r.new_device)}</dd><dt>Recent SIM swap</dt><dd>{String(r.recent_sim_swap)}</dd>
          <dt>OTP</dt><dd>{r.intervention?.otp ?? "sent as usual"}</dd>{r.intervention?.message && <><dt>Customer sees</dt><dd>{r.intervention.message.en}</dd></>}</dl></div>);
    } catch (x) { setOut(<Err text={b.failText(x)} />); }
  };
  const set = (k: keyof typeof f) => (e: {target: {value: string}}) => setF({...f, [k]: e.target.value});
  return (
    <Card id="bh-i" title="Identity check before an OTP">
      <form id="bh-if" className="form" onSubmit={submit}>
        <Field label="Device hash"><input type="text" name="dev" value={f.dev} maxLength={128} onChange={set("dev")} /></Field>
        <Field label="Enrolled device hashes (comma separated)"><input type="text" name="enrolled" value={f.enrolled} maxLength={500} onChange={set("enrolled")} /></Field>
        <Field label="SIM swap (hours ago, blank if none)"><input type="text" name="sim" value={f.sim} inputMode="decimal" onChange={set("sim")} /></Field>
        <div className="row-btns full"><button className="btn primary" type="submit">Check identity</button></div>
      </form>
      <div id="bh-iout" aria-live="polite">{out}</div><p className="src cap">Source: POST /api/v2/identity/check</p>
    </Card>
  );
}

// ---- account-takeover check

function TakeoverView({r, before}: {r: any; before?: string}) {
  return (
    <div className="bh-res" data-takeover={r.decision}>
      {before && <p className="small">{before}</p>}
      <p><Dec d={r.decision} /> {r.challenge_type && <>challenge <b>{b.words(r.challenge_type)}</b></>} {r.rule && <span className="small muted">rule {r.rule}</span>}</p>
      <dl className="kv"><dt>Risk score</dt><dd className="mono">{r.risk_score}</dd>
        <dt>Customer sees</dt><dd>{r.message_en}<br /><span className="small" lang="hi">{r.message_hi}</span></dd>
        <dt>Reasons</dt><dd>{r.reasons?.length ? <ul className="sc-ul">{r.reasons.map((x: any, i: number) => <li key={i}>{x.text_en} <span className="small muted">({x.family}, +{x.contribution})</span></li>)}</ul> : <span className="muted">none (allowed)</span>}</dd>
        <dt>By family</dt><dd className="mono small">{b.familyLine(r.family_contribution)}</dd>
        <dt>Model</dt><dd className="mono">{r.model_version ?? "n/a"} · {r.latency_ms} ms · decision {r.decision_id}</dd></dl>
      {r.decision === "challenge" && <div className="row-btns"><button className="btn" type="button" data-ch={r.decision_id} data-pass="1">Challenge passed</button>
        <button className="btn" type="button" data-ch={r.decision_id} data-pass="0">Challenge failed</button></div>}
    </div>
  );
}

function Takeover() {
  const [f, setF] = useState<b.TakeoverForm>({...b.PRESETS.owner});
  const [out, setOut] = useState<ReactNode>(null);
  const [log, setLog] = useState<Array<{at: string; what: string; r: any}>>([]);
  const clock = useRef(Math.floor(Date.now() / 1000));
  const user = `demo-user-${tabId}`;
  const remember = (what: string, r: any) => setLog((l) => [{at: new Date().toISOString().slice(11, 19), what, r}, ...l].slice(0, 12));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const bad = b.takeoverProblem(f);
    if (bad) { setOut(<Err text={bad} />); return; }
    clock.current += 3600;
    try {
      const r = await api("/v2/authenticate", {method: "POST", body: b.takeoverBody(user, clock.current, f)});
      setOut(<TakeoverView r={r} />);
      remember(`payment ${f.amount} from ${f.device_id}`, r);
    } catch (x) { setOut(<Err text={b.failText(x)} />); }
  };
  const challenge = async (id: string, passed: boolean) => {
    try {
      const r = await api("/v2/challenge/verify", {method: "POST", body: {decision_id: id, passed}});
      setOut(<TakeoverView r={r} before={`After the challenge ${passed ? "passed" : "failed"}:`} />);
      remember("challenge result", r);
    } catch (x) { setOut(<Err text={b.failText(x)} />); }
  };
  const set = (k: keyof b.TakeoverForm) => (e: {target: {value: string}}) => setF({...f, [k]: e.target.value});
  return (
    <Card id="bh-p" title="Account-takeover check">
      <p className="small">Checks one payment: allow, challenge (which one) or block, with reasons. Each attempt is for demo user <span className="mono">{user}</span>, an hour after the previous one.</p>
      <p className="row-btns">{b.PRESET_LABELS.map(([k, label]) => <button key={k} className="btn" type="button" data-preset={k} onClick={() => setF({...b.PRESETS[k]})}>{label}</button>)}</p>
      <form id="bh-pf" className="form" onSubmit={submit}>
        <Field label="Device id"><input type="text" name="device_id" value={f.device_id} maxLength={64} required onChange={set("device_id")} /></Field>
        <Field label="Amount"><input type="text" name="amount" value={f.amount} inputMode="decimal" onChange={set("amount")} /></Field>
        <Field label="SIM changed (hours ago, blank if not)"><input type="text" name="sim" value={f.sim} inputMode="decimal" onChange={set("sim")} /></Field>
        <Field label="Seconds to submit"><input type="text" name="submit_s" value={f.submit} inputMode="decimal" onChange={set("submit")} /></Field>
        <Field label="Input events"><input type="text" name="events" value={f.events} inputMode="numeric" onChange={set("events")} /></Field>
        <fieldset className="field bh-checks"><legend className="sr">Session signals</legend>
          <label><input type="checkbox" name="call" checked={f.call} onChange={(e) => setF({...f, call: e.target.checked})} /> unknown call active</label>
          <label><input type="checkbox" name="share" checked={f.share} onChange={(e) => setF({...f, share: e.target.checked})} /> screen share active</label></fieldset>
        <div className="row-btns full"><button className="btn primary" type="submit">Authenticate payment</button></div>
      </form>
      <div id="bh-pout" aria-live="polite" onClick={(e) => { const t = (e.target as HTMLElement).closest<HTMLElement>("[data-ch]"); if (t) challenge(t.dataset.ch!, t.dataset.pass === "1"); }}>{out}</div>
      <h3 className="mt">Outcomes in this tab</h3>
      <ul className="log" id="bh-plog">{log.length ? log.map((x, i) => <li key={i}><span className="mono small">{x.at}</span> {x.what}: <Dec d={x.r.decision} /> {x.r.challenge_type ? b.words(x.r.challenge_type) : ""} <span className="small muted">{x.r.rule ?? ""}</span></li>)
        : <li className="muted">None yet. The server keeps no history of these checks to list.</li>}</ul>
      <p className="src cap">Source: POST /api/v2/authenticate, POST /api/v2/challenge/verify</p>
    </Card>
  );
}

// ---- onboarding

const SAMPLES = sampleApplications as Record<string, b.Application>;
const SAMPLE_LABELS: Array<[string, string]> = [["genuine", "Genuine sample"], ["mule", "Mule-like sample"]];

function Onboarding() {
  const [base, setBase] = useState<b.Application>(SAMPLES.genuine);
  const [f, setF] = useState<b.OnboardForm>(b.formOf(SAMPLES.genuine));
  const [out, setOut] = useState<ReactNode>(null);
  const pick = (k: string) => { setBase(SAMPLES[k]); setF(b.formOf(SAMPLES[k])); setOut(null); };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const bad = b.onboardProblem(f);
    if (bad) { setOut(<Err text={bad} />); return; }
    try {
      const r = await api("/v2/onboard", {method: "POST", body: b.onboardBody(base, f)});
      setOut(<div className="bh-res" data-onboard={r.flag ? "flag" : "open"}>
        <p><span className={`pill ${r.flag ? "p-warn" : "p-ok"}`}>{r.decision}</span></p>
        <dl className="kv"><dt>Risk</dt><dd className="mono">{typeof r.risk === "number" ? r.risk.toFixed(3) : "n/a"}</dd><dt>Threshold</dt><dd className="mono">{typeof r.threshold === "number" ? r.threshold.toFixed(3) : "n/a"}</dd>
          <dt>Flagged</dt><dd>{String(r.flag)}</dd></dl></div>);
    } catch (x) { setOut(<Err text={b.failText(x)} />); }
  };
  const text = (k: "age" | "income" | "similarity" | "credit") => (e: {target: {value: string}}) => setF({...f, [k]: e.target.value});
  return (
    <Card id="bh-o" title="Onboarding application">
      <p className="small">An account-opening application scored before the account exists (the L0 onboarding model, Feedzai BAF schema). A sample application supplies every field; the fields below change it.</p>
      <p className="row-btns">{SAMPLE_LABELS.map(([k, label]) => <button key={k} className="btn" type="button" data-sample={k} onClick={() => pick(k)}>{label}</button>)}</p>
      <form id="bh-of" className="form" onSubmit={submit}>
        <Field label="Customer age"><input type="text" name="age" value={f.age} inputMode="numeric" onChange={text("age")} /></Field>
        <Field label="Income band (0 to 1)"><input type="text" name="income" value={f.income} inputMode="decimal" onChange={text("income")} /></Field>
        <Field label="Name and email similarity (0 to 1)"><input type="text" name="similarity" value={f.similarity} inputMode="decimal" onChange={text("similarity")} /></Field>
        <Field label="Credit risk score"><input type="text" name="credit" value={f.credit} inputMode="numeric" onChange={text("credit")} /></Field>
        <Field label="Device OS"><select name="os" value={f.os} onChange={(e) => setF({...f, os: e.target.value})}>{b.OS_VALUES.map((o) => <option key={o}>{o}</option>)}</select></Field>
        <fieldset className="field bh-checks"><legend className="sr">Application flags</legend>
          <label><input type="checkbox" name="free" checked={f.freeEmail} onChange={(e) => setF({...f, freeEmail: e.target.checked})} /> free email provider</label>
          <label><input type="checkbox" name="mobile" checked={f.mobileValid} onChange={(e) => setF({...f, mobileValid: e.target.checked})} /> mobile number valid</label>
          <label><input type="checkbox" name="home" checked={f.homeValid} onChange={(e) => setF({...f, homeValid: e.target.checked})} /> home number valid</label></fieldset>
        <div className="row-btns full"><button className="btn primary" type="submit">Score application</button></div>
      </form>
      <div id="bh-oout" aria-live="polite">{out}</div>
      <p className="src cap">Source: POST /api/v2/onboard. Sample applications: service/models/sample_applications.json</p>
    </Card>
  );
}

// ---- model figures, from the committed result files

const pct = (x: number) => fmt.pct(x, 2);
function Figures() {
  const t = typingTest, s = simulation;
  return (
    <section className="card" aria-labelledby="bh-f-h" id="bh-figs">
      <div className="card-h"><h2 id="bh-f-h">Model figures</h2></div>
      <div className="grid cols-eq">
        <div>
          <h3>Typing verifier, test people</h3>
          <p className="small">{t.chosen.v} on {fmt.int(t.people.v)} people, each scored by a model not trained on them; the live model is trained on all of them. Each enrolled with 8 samples of 60 keystrokes, about a sentence, and was tested on one or three from a second session.</p>
          <div className="table-wrap"><table id="bh-typing-fig"><caption className="sr">Typing verifier test result by number of samples typed</caption>
            <thead><tr><th scope="col">Typed</th><th scope="col" className="r">ROC AUC</th><th scope="col" className="r">Equal error</th><th scope="col" className="r">False alarms</th><th scope="col" className="r">Impostors caught</th></tr></thead>
            <tbody>{([["1 sample", t.one], ["3 samples", t.three]] as const).map(([n, r]) => <tr key={n}><td>{n} <span className="small muted">({fmt.int(r.attempts.v)} attempts)</span></td>
              <td className="num r">{fmt.dec(r.auc.v, 4)}</td><td className="num r">{fmt.dec(r.eer.v, 4)}</td><td className="num r">{pct(r.falseAlarm.v)}</td><td className="num r">{pct(r.caught.v)}</td></tr>)}</tbody></table></div>
          <Src facts={[t.chosen, t.people, t.one.auc, t.one.eer, t.one.falseAlarm, t.one.caught, t.three.auc, t.three.caught, t.few, t.password]} list={BH_SOURCES} />
          <p className="small muted">People copied text in two sessions ({t.dataset.v}), and the threshold was set for about 5% false alarms on them. Enrolled with only 3 samples, as in the demo above, one sample caught {pct(t.few.v)} of impostors. On other people, who came back on other days to type one password, false alarms were {pct(t.password.v)}. Phone banking typing needs its own pilot data.</p>
        </div>
        <div>
          <h3>Account-takeover check in simulation, with behaviour</h3>
          <p className="small">Share of attack requests stopped and genuine requests challenged or refused, on {fmt.int(s.requests.v)} simulated requests ({fmt.int(s.attacks.v)} attacks), this check against the identity rule.</p>
          <div className="table-wrap"><table id="bh-sim-fig"><caption className="sr">Account-takeover check against the identity rule on simulated traffic</caption>
            <thead><tr><th scope="col">Measure</th><th scope="col" className="r">Account-takeover check</th><th scope="col" className="r">Identity rule</th></tr></thead>
            <tbody>
              <tr><td>Attack requests stopped</td><td className="num r">{pct(s.check.stopped.v)}</td><td className="num r">{pct(s.rule.stopped.v)}</td></tr>
              <tr><td>Genuine challenged</td><td className="num r">{pct(s.check.challenged.v)}</td><td className="num r">{pct(s.rule.challenged.v)}</td></tr>
              <tr><td>Genuine refused</td><td className="num r">{pct(s.check.refused.v)}</td><td className="num r">{pct(s.rule.refused.v)}</td></tr>
              {s.scenarios.map((x) => <tr key={x.name}><td>Stopped: {b.words(x.name)}</td><td className="num r">{pct(x.check.v)}</td><td className="num r">{pct(x.rule.v)}</td></tr>)}
            </tbody></table></div>
          <Src facts={[s.requests, s.attacks, s.check.stopped, s.check.challenged, s.check.refused, s.rule.stopped, ...s.scenarios.map((x) => x.check)]} list={BH_SOURCES} />
          <p className="small muted">{s.note.v}.</p>
        </div>
      </div>
    </section>
  );
}

// ---- session signals on stored alerts

function Sessions() {
  const [state, setState] = useState<{rows: b.SessionRow[]; total: number} | string | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    all("/v2/alerts").then((a) => live && setState(b.sessionRows(a)), (e) => live && setState(b.failText(e)));
    return () => { live = false; };
  }, [again]);
  return (
    <section className="card mt" aria-labelledby="bh-s-h"><div className="card-h"><h2 id="bh-s-h">Session signals on stored alerts</h2></div>
      <div id="bh-sess">{state === null ? <Loading rows={2} /> : typeof state === "string" ? <ErrorState what="The stored alerts could not be loaded." text={state} onRetry={() => { setState(null); setAgain(again + 1); }} />
        : state.rows.length ? <>
          <div className="table-wrap"><table id="bh-stable"><caption className="sr">Stored alerts that carry session signals</caption>
            <thead><tr><th scope="col">Alert</th><th scope="col">Payer</th><th scope="col" className="r">Points</th><th scope="col">Cues</th><th scope="col" className="r">Coercion index</th><th scope="col">Identity</th><th scope="col">Decision</th></tr></thead>
            <tbody>{state.rows.map((r) => <tr key={r.id}><td><a className="mono" href={`#/alerts/${enc(r.id)}`}>{r.id}</a></td><td className="mono">{r.payer}</td><td className="r mono">{String(r.points)}</td>
              <td className="bh-wrap">{r.cues.length ? r.cues.map((c) => <span key={c}><span className="pill plain">{b.words(c)}</span> </span>) : <span className="muted">none</span>}</td>
              <td className="r mono">{String(r.coercion)}</td><td>{r.identity ? <Dec d={r.identity} /> : <span className="muted">n/a</span>}</td>
              <td>{r.decision}{r.forced && <span className="small muted"> (verify forced)</span>}</td></tr>)}</tbody></table></div>
          <p className="small muted">{state.total} stored alert(s) with session signals, newest 25 shown. The channel sent the signals with the payment.</p>
          <p className="src cap">Source: GET /api/v2/alerts; the signals were sent with POST /api/v2/assess (session object)</p></>
        : <p className="empty">No stored alert carries session signals. They arrive only when a channel sends the session object (call, screen share, remote app, pasted payee, SIM swap, typing) with POST /api/v2/assess.</p>}</div>
    </section>
  );
}

export default function Behaviour() {
  return (
    <>
      <div className="banner demo" role="note"><Consent /> Everything on this page is a demonstration that you start yourself. Typing timings, device ids and PINs entered here are sent only to this
        RuseTect server and kept in its memory (lost on restart); no real customer data is shown. PINs are never displayed back. The duress demo shows both the customer view and the operator-only record.</div>
      <Typing />
      <h2 className="bh-group">Other checks to try</h2>
      <div className="grid cols-eq"><div className="stack"><Takeover /><Identity /></div><div className="stack"><Duress /><Onboarding /></div></div>
      <div className="mt"><Figures /></div>
      <Sessions />
      <section className="card mt" aria-labelledby="bh-u-h"><div className="card-h"><h2 id="bh-u-h">Not available</h2></div>
        <ul className="checks" id="bh-na">
          <li data-na="mouse"><span className="pill">not available</span> <span><strong>Mouse dynamics</strong>: module exists, not served. <span className="small muted">crates/rusetect/src/mouse_dynamics.rs scores a session with a per-customer ExtraTrees model trained against other people's actions, and it was evaluated offline on the Balabit desktop data (results/balabit_eval.json). The server ships no enrolment sessions and no impostor population to fit such a model, and the evaluation is desktop mouse data, not phone touch, so no route serves it.</span></span></li>
          <li data-na="aggregates"><span className="pill">not available</span> <span><strong>Behaviour summary counts</strong>: no endpoint aggregates typing checks, account-takeover checks, identity checks or duress events.</span></li>
          <li data-na="history"><span className="pill">not available</span> <span><strong>Account-takeover and typing history</strong>: the server keeps account state in memory for scoring but no route lists past decisions; profiles are lost on restart.</span></li>
        </ul></section>
    </>
  );
}
