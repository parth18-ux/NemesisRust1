// One toast at a time, read out by the live region in the shell.
import {createStore} from "./store";

export const toastText = createStore("");
let timer: ReturnType<typeof setTimeout> | undefined;
export function toast(text: string) {
  toastText.set(text);
  clearTimeout(timer);
  timer = setTimeout(() => toastText.set(""), 4000);
}
