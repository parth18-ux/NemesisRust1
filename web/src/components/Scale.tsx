// A score on the line from 0 to 1, with the thresholds the server uses. Nothing is drawn when one of them is missing.
const known = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const W = 600, at = (v: number) => 10 + Math.min(1, Math.max(0, v)) * (W - 20), said = (v: number) => String(+v.toFixed(4));

/** `marks` are the thresholds in rising order; `tones` name the colour of each stretch (the first is below every threshold). */
export function Scale({score, marks, tones = ["allow", "verify", "hold", "block"]}: {score?: unknown; marks: Array<[string, unknown]>; tones?: string[]}) {
  if (!marks.length || !marks.every((m) => known(m[1])) || (score !== undefined && !known(score))) return <p className="small muted">The score or its thresholds are not available.</p>;
  const th = marks as Array<[string, number]>, stops = [0, ...th.map((m) => m[1]), 1];
  return (
    <svg className="scale" viewBox={`0 0 ${W} 64`} role="img" aria-label={`${known(score) ? `Risk ${said(score)} on a` : "A"} scale of 0 to 1; ${th.map(([k, v]) => `${k} from ${said(v)}`).join(", ")}`}>
      {stops.slice(0, -1).map((v, i) => <rect key={i} className={`b-${tones[i]}`} x={at(v)} y="28" width={Math.max(0, at(stops[i + 1]) - at(v) - 2)} height="8" />)}
      {th.map(([k, v]) => <text key={k} x={at(v)} y="54">{k}</text>)}
      {known(score) && <path className="scale-at" d={`M${at(score)} 26l-7-12h14z`} />}</svg>);
}
