// Every landing-page number must equal its value in the committed result file it names, read here straight from disk.
import {describe, it, expect} from "vitest";
import {readFileSync, readdirSync} from "node:fs";
import {fileURLToPath} from "node:url";
import * as facts from "../src/lib/facts";
import type {Fact} from "../src/lib/facts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (src: string) => JSON.parse(readFileSync(ROOT + src, "utf8"));
// keys are dotted, but some names hold dots or spaces ("POST /api/v2/payment"): take the longest name that exists
const at = (json: any, key: string) => {
  let o = json, parts = key.split(".");
  while (parts.length) {
    let i = parts.length;
    while (i > 0 && !(parts.slice(0, i).join(".") in Object(o))) i--;
    if (!i) return undefined;
    o = o[parts.slice(0, i).join(".")]; parts = parts.slice(i);
  }
  return o;
};
function* walk(x: unknown): Generator<Fact<unknown>> {
  if (x && typeof x === "object" && "source" in x && "key" in x && "v" in x) yield x as Fact<unknown>;
  else if (Array.isArray(x)) for (const y of x) yield* walk(y);
  else if (x && typeof x === "object") for (const y of Object.values(x)) yield* walk(y);
}

describe("landing facts", () => {
  const list = [...walk(Object.values(facts).filter((v) => typeof v !== "function"))];
  it("there are facts, each from results/ or research/out/ and each with a citation number", () => {
    expect(list.length).toBeGreaterThan(40);
    for (const f of list) {
      expect(f.source).toMatch(/^(results|research\/out)\/[\w.-]+\.json$/);
      expect(facts.citeNo(f)).toBeGreaterThan(0);
    }
  });
  it("each equals the value in its file", () => {
    for (const f of list) expect(at(read(f.source), f.key), `${f.source} ${f.key}`).toEqual(f.v);
  });
  it("a missing key throws instead of showing a blank", () => {
    expect(() => facts.fact("results/x.json", {a: 1}, ["b"])).toThrow("results/x.json: no b");
  });
  it("the scoreboard holds every model of both comparisons, best first", () => {
    const n = Object.keys(read("results/model_comparison_tabular.json").models).length + Object.keys(read("results/model_comparison_sequence.json").models).length;
    expect(facts.scoreboard.length).toBe(n);
    expect(facts.scoreboard.every((m, i) => i === 0 || facts.scoreboard[i - 1].v >= m.v)).toBe(true);
  });
});

describe("no hand-typed metrics in the page source", () => {
  // a decimal like 0.715 or a percentage like 79.5% written into a page would be a number nobody can trace
  it("pages and components hold no decimal or percentage literals in their text", () => {
    for (const dir of ["web/src/routes/", "web/src/components/"]) {
      for (const f of readdirSync(ROOT + dir)) {
        const text = readFileSync(ROOT + dir + f, "utf8").replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<pre>[\s\S]*?<\/pre>/g, "")
          .replace(/d="[^"]*"/g, ""); // icon paths
        expect(text.match(/\b\d+\.\d+\b|\b\d+(\.\d+)?\s?%/g), dir + f).toBeNull();
      }
    }
  });
});
