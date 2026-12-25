// A minimal external store for React's useSyncExternalStore: one value, set replaces it and notifies subscribers.
import {useEffect, useRef, useSyncExternalStore} from "react";

export function createStore<T>(initial: T) {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(v: T) { value = v; subs.forEach((f) => f()); },
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; },
  };
}

export const useStore = <T,>(s: ReturnType<typeof createStore<T>>) => useSyncExternalStore(s.subscribe, s.get, s.get);

/** `current` is false once the component is gone, so an answer that comes later changes nothing. */
export function useLive() {
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  return live;
}
