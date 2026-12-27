// Shared page parts: the main answer (the largest thing on a page), and the control that keeps method and sources one click away.
import type {ReactNode} from "react";

/** One page, one answer: a short label, the answer itself, one line of support, and what goes beside it. */
export const Answer = ({label, value, unit, note, children, id, tone}: {label: ReactNode; value: ReactNode; unit?: ReactNode; note?: ReactNode; children?: ReactNode; id?: string; tone?: "ok" | "warn" | "bad"}) => (
  <section className={`answer ${tone ?? ""}`} id={id}>
    <div className="answer-main">
      <h2 className="answer-k">{label}</h2>
      <p className="answer-v"><b>{value}</b>{unit && <> <span>{unit}</span></>}</p>
      {note && <p className="answer-n">{note}</p>}
    </div>
    {children && <div className="answer-side">{children}</div>}
  </section>);

/** Method, limits and sources of a figure: closed at first, so the page stays quiet and nothing is lost. */
export const How = ({children, label = "How this is worked out"}: {children: ReactNode; label?: string}) => (
  <details className="how-it"><summary>{label}</summary><div>{children}</div></details>);
