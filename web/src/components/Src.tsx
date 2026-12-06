// Caption naming the result file each number came from, with its citation number in the sources panel.
import {citeNo, type Fact} from "../lib/facts";

export function Src({facts, list}: {facts: Array<Fact<unknown> | undefined>; list?: string[]}) {
  const files = [...new Set(facts.filter((f): f is Fact<unknown> => !!f).map((f) => f.source))];
  return (
    <small className="src">source:{" "}
      {files.map((file, i) => {
        const n = citeNo({v: 0, source: file, key: ""}, list);
        return <span key={file}>{i ? "; " : ""}<a href={`#src-${n}`} aria-label={`source ${n}: ${file}`}>[{n}] {file}</a></span>;
      })}
    </small>
  );
}
