// Dark first: the saved choice, else dark. Applied before the first render so the page does not flash.
import {createStore} from "./store";

export type Theme = "dark" | "light";
const SLOT = "rt-ui-theme";
const saved = (): Theme => { try { return localStorage.getItem(SLOT) === "light" ? "light" : "dark"; } catch { return "dark"; } };

export const theme = createStore<Theme>(saved());
export function applyTheme(t: Theme = theme.get()) {
  document.documentElement.dataset.theme = t;
  theme.set(t);
  try { localStorage.setItem(SLOT, t); } catch { /* storage blocked */ }
}
