// Server-sent events, parsed by hand: EventSource cannot send the X-Analyst-Key and X-Nonce headers or a POST body, so the copilot
// reads fetch()'s ReadableStream. Follows the WHATWG field rules: lines end in LF, CRLF or CR, a blank line ends an event, `data`
// lines join with "\n", ": comment" lines (the server's keep-alive) are skipped, and an event cut off before its blank line is dropped.

export type SseEvent = {event: string; data: string};

export function sseParser(onEvent: (e: SseEvent) => void) {
  let buf = "", event = "", data: string[] = [];
  const line = (l: string) => {
    if (l === "") { if (data.length) onEvent({event: event || "message", data: data.join("\n")}); event = ""; data = []; return; }
    if (l[0] === ":") return;
    const i = l.indexOf(":");
    const field = i < 0 ? l : l.slice(0, i);
    let v = i < 0 ? "" : l.slice(i + 1);
    if (v[0] === " ") v = v.slice(1);
    if (field === "event") event = v; else if (field === "data") data.push(v);
  };
  return {
    push(chunk: string) {
      let text = buf + chunk;
      const hold = text.endsWith("\r") ? "\r" : ""; // a CR may be the first half of a CRLF split across chunks
      text = text.slice(0, text.length - hold.length);
      const lines = text.split(/\r\n|\n|\r/);
      buf = lines.pop()! + hold;
      lines.forEach(line);
    },
    /** The stream ended: finish the last complete line; a half-received event is not delivered. */
    end() { const rest = buf.replace(/\r$/, ""); buf = ""; if (rest) line(rest); event = ""; data = []; },
  };
}

/** The events the copilot sends (docs/AI.md section 4). */
export const COPILOT_EVENTS = ["meta", "delta", "tool_call", "tool_result", "statement", "usage", "error", "done"] as const;
export type CopilotEventName = (typeof COPILOT_EVENTS)[number];

/** JSON object payload of a known event; null for an unknown event name, bad JSON or a payload that is not an object. */
export function decode(e: SseEvent): {name: CopilotEventName; data: Record<string, any>} | null {
  if (!(COPILOT_EVENTS as readonly string[]).includes(e.event)) return null;
  try {
    const d = JSON.parse(e.data);
    return d && typeof d === "object" && !Array.isArray(d) ? {name: e.event as CopilotEventName, data: d} : null;
  } catch { return null; }
}
