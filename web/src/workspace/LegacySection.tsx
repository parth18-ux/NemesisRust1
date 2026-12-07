// Adapter for the old vanilla section modules: loads /assets/js/<file>.js and calls mod.render(main, ctx), exactly as the
// old shell did, so each module keeps drawing into #main and using #scrim and #toast. Renders nothing itself: the module owns
// the children of the host element (the shell gives each section a fresh <main>, so nothing of the last one is left behind).
import {useEffect, type RefObject} from "react";
import {parseHash, type Route} from "../lib/router";

type LegacyModule = {render: (main: HTMLElement, ctx: {params: string[]; query: URLSearchParams; isCurrent: () => boolean}) => Promise<void> | void};

const el = (tag: string, cls: string, text: string, role: string) => {
  const e = document.createElement(tag);
  e.className = cls; e.textContent = text; e.setAttribute("role", role);
  return e;
};

export function LegacySection({file, route, host}: {file: string; route: Route; host: RefObject<HTMLElement | null>}) {
  useEffect(() => {
    const main = host.current;
    if (!main) return;
    let live = true;
    // the modules rewrite the hash without a hashchange (history.replaceState), so read it now, as the old shell did
    const now = parseHash(location.hash) ?? route;
    main.replaceChildren(el("p", "muted", "Loading…", "status"));
    // a runtime URL, not bundled: the server serves the module (and the files it imports) from /assets/js
    import(/* @vite-ignore */ `/assets/js/${file}.js`).then(async (mod: LegacyModule) => {
      if (live) await mod.render(main, {params: now.params, query: now.query, isCurrent: () => live});
    }).catch((e) => {
      if (live) main.replaceChildren(el("div", "banner err", `This view failed to load: ${e?.explain || e?.message || e}`, "alert"));
    });
    return () => {
      live = false;
      document.querySelectorAll(".drawer, dialog").forEach((d) => d.remove());
      const scrim = document.getElementById("scrim");
      if (scrim) scrim.hidden = true;
    };
  }, [file, route, host]);
  return null;
}
