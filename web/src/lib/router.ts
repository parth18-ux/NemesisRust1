// Hash router, ported from service/static/assets/js/app.js (route()): "#/id/a/b?x=1" -> {id, params, query}. A hash that does
// not start with "#/" is an in-page anchor (the skip link, "#layers") and is not a route, so it leaves the page as it is.
import {createStore, useStore} from "./store";

export type Route = {id: string; params: string[]; query: URLSearchParams};

export function parseHash(hash: string): Route | null {
  if (hash && !/^#\/|^#?$/.test(hash)) return null;
  const [path, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const [id = "", ...params] = path.split("/").map(decodeURIComponent);
  return {id, params, query: new URLSearchParams(query)};
}

const route = createStore<Route>(parseHash(typeof location === "undefined" ? "" : location.hash) ?? parseHash("")!);
if (typeof window !== "undefined") addEventListener("hashchange", () => { const r = parseHash(location.hash); if (r) route.set(r); });

/** The current route; in-page anchors keep the last route. */
export const useRoute = () => useStore(route);
