// The model card the server publishes (GET /api/v2/model-card): numbers come from the API response, not from this page.
import {useEffect, useState} from "react";
import {api, ApiError} from "../lib/api";
import {MODEL_CARD_CITE} from "../components/Sources";

type Card = {dataset?: Record<string, string>; protocol?: Record<string, string>; cascade?: {funnel?: Record<string, number>}; online_parity?: Record<string, number>};
const words = (k: string) => k.replaceAll("_", " ");
const show = (v: unknown) => typeof v === "number" ? (Number.isInteger(v) ? v.toLocaleString("en-US") : v.toFixed(3)) : String(v);
const Kv = ({o}: {o: Record<string, unknown>}) => <ul className="kv">{Object.entries(o).map(([k, v]) => <li key={k}>{words(k)} <b className="num">{show(v)}</b></li>)}</ul>;

export default function ModelCard() {
  const [card, setCard] = useState<Card | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api<Card>("/v2/model-card").then(setCard, (e) => setError(e instanceof ApiError ? e.explain : String(e))); }, []);
  return (
    <section id="model-card">
      <div className="head">
        <span className="eyebrow">Model card</span>
        <h2>What this server runs.</h2>
        <p>Published by this instance at <code>GET /api/v2/model-card</code>, read live when the page loads.</p>
      </div>
      {error ? <p className="banner err" role="alert">The model card could not be loaded: {error}</p>
        : !card ? <p className="muted" role="status">Loading the model card…</p>
        : <>
          <dl className="specs" data-model-card="">
            {Object.entries(card.dataset ?? {}).map(([k, v]) => <div className="spec" key={"d" + k}><dt>Data · {words(k)}</dt><dd>{v}</dd></div>)}
            {Object.entries(card.protocol ?? {}).map(([k, v]) => <div className="spec" key={"p" + k}><dt>Protocol · {words(k)}</dt><dd>{v}</dd></div>)}
            {card.cascade?.funnel && <div className="spec"><dt>Cascade funnel (offline benchmark)</dt><dd><Kv o={card.cascade.funnel} /></dd></div>}
            {card.online_parity && <div className="spec"><dt>Live vs offline scoring</dt><dd><Kv o={card.online_parity} /></dd></div>}
          </dl>
          <p className="note"><small className="src">source: <a href={`#src-${MODEL_CARD_CITE}`}>[{MODEL_CARD_CITE}] GET /api/v2/model-card</a></small></p>
        </>}
    </section>
  );
}
