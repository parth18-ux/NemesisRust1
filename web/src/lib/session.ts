// Session store: the instance's health, whether it is the public demo (GET /v2/demo/analysts lists demo analysts only then)
// and who the current key belongs to. Demo-only UI renders only when `isDemo` is true.
import {api, getKey} from "./api";
import {useEffect, useState} from "react";
import {createStore} from "./store";

export type Health = {
  ready?: boolean; version?: string; commit?: string; drift?: string; auth?: string; durable?: boolean;
  store?: {kind?: string; reachable?: boolean | null}; audit?: {stored?: boolean; unsaved?: number}; signing?: {key_id?: string; ephemeral?: boolean}; models_sha256?: Record<string, string>;
};
export type Session = {
  health: Health | null;
  healthError: string | null;
  isDemo: boolean;
  demoAnalysts: Array<{key: string; analyst: string; role: string}>;
  whoami: {analyst: string; role: string} | null;
};

export const session = createStore<Session>({health: null, healthError: null, isDemo: false, demoAnalysts: [], whoami: null});

/**
 * Who the current key belongs to, asked from the server: in demo mode the session store does not follow the chosen key (a new key
 * remounts the section). Undefined until the answer is in, null without a key or when it is not known.
 */
export function useMe(): Session["whoami"] | undefined {
  const [me, setMe] = useState<Session["whoami"] | undefined>(getKey() ? undefined : null);
  useEffect(() => { let live = true; if (getKey()) api("/v2/whoami").then((m) => live && setMe(m), () => live && setMe(null)); return () => { live = false; }; }, []);
  return me;
}

/** Loads all three; a failure leaves that part empty (health records why), so the page still renders. */
export async function loadSession(): Promise<Session> {
  const [health, demo, whoami] = await Promise.allSettled([
    api<Health>("/health"),
    api("/v2/demo/analysts"),
    getKey() ? api("/v2/whoami") : Promise.resolve(null),
  ]);
  const demoAnalysts = demo.status === "fulfilled" && Array.isArray(demo.value) ? demo.value : [];
  const s: Session = {
    health: health.status === "fulfilled" ? health.value : null,
    healthError: health.status === "rejected" ? String(health.reason?.explain ?? health.reason) : null,
    isDemo: demoAnalysts.length > 0,
    demoAnalysts,
    whoami: whoami.status === "fulfilled" ? whoami.value : null,
  };
  session.set(s);
  return s;
}
