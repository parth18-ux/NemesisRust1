// A figure's citation: the number of its result file in the page's sources panel. The file's name is in the title and read out.
import {citeNo, type Fact} from "../lib/facts";

/** One citation. Its text is "[n] file", with the file kept for the title and for screen readers. */
export const Cite = ({n, file}: {n: number; file: string}) => <a href={`#src-${n}`} title={file}>[{n}]<span className="sr"> {file}</span></a>;

/** `list` is the numbered list of the page's sources panel (the landing page's by default). */
export function Src({facts, list}: {facts: Array<Fact<unknown> | undefined>; list?: string[]}) {
  const files = [...new Set(facts.filter((f): f is Fact<unknown> => !!f).map((f) => f.source))];
  return <small className="src"><span className="sr">source: </span>{files.map((file) => <Cite key={file} n={citeNo({v: 0, source: file, key: ""}, list)} file={file} />)}</small>;
}
