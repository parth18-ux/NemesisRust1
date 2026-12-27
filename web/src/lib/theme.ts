// One theme for the whole site, saved under one key (/, /report and /app; assets/js/theme.js applies it on /app before the first
// paint). Without a saved choice the landing page is dark and /app follows the system.
import {createStore} from "./store";

export type Theme = "dark" | "light";
const SLOT = "rt-theme";
/** The landing page's old key. It was written on every visit, so only its "light" was ever a choice. */
const OLD_SLOT = "rt-ui-theme";
const read = (): Theme => {
  const set = typeof document === "undefined" ? undefined : document.documentElement.dataset.theme;
  if (set === "light" || set === "dark") return set;
  try { return (localStorage.getItem(SLOT) ?? localStorage.getItem(OLD_SLOT)) === "light" ? "light" : "dark"; } catch { return "dark"; }
};

export const theme = createStore<Theme>(read());
export function applyTheme(t: Theme = theme.get()) {
  document.documentElement.dataset.theme = t;
  theme.set(t);
}
/** The theme button: the other theme, remembered. */
export function flipTheme() {
  applyTheme(theme.get() === "dark" ? "light" : "dark");
  try { localStorage.setItem(SLOT, theme.get()); } catch { /* storage blocked */ }
}
