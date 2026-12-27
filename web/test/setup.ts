// Browser APIs the client uses, as Node stand-ins: a Map-backed sessionStorage and a queued fetch.
import {vi} from "vitest";

export const store = new Map<string, string>();
(globalThis as any).sessionStorage = {getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, String(v))};

export type Call = [string, RequestInit & {headers: Record<string, string>}];
export const calls: Call[] = [];
const answers: Array<{status: number; body?: unknown; headers?: Record<string, string>} | Error> = [];
export const reply = (status: number, body?: unknown, headers?: Record<string, string>) => answers.push({status, body, headers});
export const replyError = (e: Error) => answers.push(e);

export function reset() {
  store.clear(); calls.length = 0; answers.length = 0;
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    calls.push([url, init]);
    const a = answers.shift();
    if (!a) throw new Error(`no answer queued for ${url}`);
    if (a instanceof Error) throw a;
    return {ok: a.status >= 200 && a.status < 300, status: a.status, statusText: "x", headers: new Headers(a.headers), text: async () => (a.body === undefined ? "" : JSON.stringify(a.body)), blob: async () => new Blob([String(a.body)])} as Response;
  }) as any;
}
