// One theme for the whole site, saved under one key. assets/js/theme.js sets it on every page before the first paint: the saved choice,
// or the system's.
import {createStore} from "./store";

export type Theme = "dark" | "light";
const SLOT = "rt-theme";
export const theme = createStore<Theme>(typeof document !== "undefined" && document.documentElement.dataset.theme === "light" ? "light" : "dark");
/** The theme button: the other theme, remembered. */
export function flipTheme() {
  const t = theme.get() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  theme.set(t);
  try { localStorage.setItem(SLOT, t); } catch { /* storage blocked */ }
}
