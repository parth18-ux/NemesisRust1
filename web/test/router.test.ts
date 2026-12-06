import {describe, it, expect} from "vitest";
import {parseHash} from "../src/lib/router";

describe("parseHash", () => {
  it("routes #/id/params?query", () => {
    const r = parseHash("#/alerts/A%201/x?q=1")!;
    expect([r.id, r.params, r.query.get("q")]).toEqual(["alerts", ["A 1", "x"], "1"]);
  });
  it("an empty hash is the landing route", () => {
    for (const h of ["", "#", "#/"]) expect(parseHash(h)?.id).toBe("");
  });
  it("an in-page anchor is not a route", () => {
    for (const h of ["#main", "#layers", "#src-2"]) expect(parseHash(h)).toBeNull();
  });
});
