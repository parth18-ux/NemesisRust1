// The menu every page shares (/, /report and /app): the side with its sections and site links, which folds to a narrow rail on a wide
// window and opens from the menu button on a narrow one, and the bar of main sections at the foot of a phone. Styled by shared.css.
import {useEffect, useLayoutEffect, useRef, useState, type RefObject} from "react";
import {GROUPS, SECTIONS} from "../workspace/sections";
import {flipTheme} from "../lib/theme";
import {Icon} from "./Icon";
import {Mark} from "./Ring";

const SITE: Array<[string, string, string]> = [["overview", "/", "Overview"], ["how", "/#layers", "How it works"], ["report", "/report", "Benchmark report"], ["docs", "/docs", "API docs"]];
const TABS: Array<[string, string]> = [["dashboard", "Dashboard"], ["alerts", "Alerts"], ["transactions", "Payments"], ["network", "Network"], ["investigations", "Cases"]];
const RAIL = "rt-rail";

export const Brand = () => <a className="brand" href="/"><Mark />RuseTect</a>;
export const ThemeButton = () => (
  <button className="btn icon" id="theme" type="button" aria-label="Switch colour theme" onClick={flipTheme}><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 1.5a6.5 6.5 0 0 1 0 13z" fill="currentColor" /></svg></button>);
export const SkipLink = ({main}: {main: RefObject<HTMLElement | null>}) => (
  <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); main.current?.focus(); main.current?.scrollIntoView(); }}>Skip to content</a>);

/** The menu on a narrow window. Open, it takes the focus and gives it back, or passes it to the chosen section; Escape, a new route and a wide window close it. */
export function useMenu(route: unknown, main: RefObject<HTMLElement | null>) {
  const btn = useRef<HTMLButtonElement>(null), side = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const toMain = useRef(false);
  const choose = () => { toMain.current = true; setOpen(false); };
  useEffect(() => { if (open) choose(); }, [route]); // eslint-disable-line react-hooks/exhaustive-deps -- a link or the Back button
  useEffect(() => {
    if (!open) { if (toMain.current) { toMain.current = false; main.current?.focus({preventScroll: /^#[\w-]+$/.test(location.hash)}); } return; } // a part of the page keeps its place
    side.current?.querySelector<HTMLElement>("[aria-current]")?.focus();
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); btn.current?.focus(); } };
    const wide = matchMedia("(min-width:1101px)"), close = () => setOpen(false), part = () => choose(); // the width where shared.css shows the side again
    document.addEventListener("keydown", k); wide.addEventListener("change", close); addEventListener("hashchange", part);
    return () => { document.removeEventListener("keydown", k); wide.removeEventListener("change", close); removeEventListener("hashchange", part); };
  }, [open, main]);
  return {open, setOpen, choose, btn, side};
}
type Menu = ReturnType<typeof useMenu>;

export const MenuButton = ({menu}: {menu: Menu}) => (
  <button type="button" className="btn icon" id="menu" ref={menu.btn} aria-label="Sections" aria-expanded={menu.open} aria-controls="side" onClick={() => menu.setOpen(!menu.open)}><Icon name="menu" /></button>);

/** `current` is the open section's id, or a site page's ("overview", "report"). `app` is the address the section links start with. */
export function Side({menu, current, app = ""}: {menu: Menu; current: string; app?: string}) {
  const [rail, setRail] = useState(() => { try { return localStorage.getItem(RAIL) === "1"; } catch { return false; } });
  useLayoutEffect(() => { document.documentElement.toggleAttribute("data-rail", rail); }, [rail]);
  const flip = () => { try { localStorage.setItem(RAIL, rail ? "0" : "1"); } catch { /* storage blocked */ } setRail(!rail); };
  const again = (id: string) => (menu.open && id === current ? menu.choose : undefined); // the same section is no new route
  return (
    <>
      <aside className={`side ${menu.open ? "open" : ""}`} id="side" aria-label="Sections" ref={menu.side}>
        <nav className="nav" id="nav" aria-label="Workspace">
          {GROUPS.map((g) => <div key={g} role="group" aria-labelledby={`nav-${g}`}><p className="nav-g" id={`nav-${g}`}>{g}</p>
            {SECTIONS.filter((x) => x.group === g).map((x) => (
              <a key={x.id} href={`${app}#/${x.id}`} data-id={x.id} title={rail ? x.name : undefined} aria-current={x.id === current ? "page" : undefined} onClick={again(x.id)}><Icon name={x.id} /><span>{x.name}</span></a>))}</div>)}
        </nav>
        <nav className="links" aria-label="Site"><p className="nav-g" aria-hidden="true">RuseTect</p>
          {SITE.map(([id, href, name]) => <a key={id} href={href} title={rail ? name : undefined} aria-current={id === current ? "page" : undefined} onClick={again(id)}><Icon name={id} /><span>{name}</span></a>)}
        </nav>
        <p className="side-foot">Decision support for analysts, part of NEMESIS. Nothing here blocks a payment on its own.</p>
        <button type="button" className="rail-btn" id="rail" aria-pressed={rail} title={rail ? "Show the names" : undefined} onClick={flip}><Icon name="rail" /><span>Narrow menu</span></button>
      </aside>
      {menu.open && <div className="nav-scrim" onClick={() => menu.setOpen(false)} />}
    </>);
}

/** Phone only: the sections used most. The full menu stays behind the menu button. */
export const TabBar = ({current, app = ""}: {current: string; app?: string}) => (
  <nav className="tabbar" aria-label="Main sections">{TABS.map(([id, name]) => (
    <a key={id} href={`${app}#/${id}`} aria-current={id === current ? "page" : undefined}><Icon name={id} /><span>{name}</span></a>))}</nav>);
