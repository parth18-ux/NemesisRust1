import {describe, it, expect} from "vitest";
import {decode, sseParser, type SseEvent} from "../src/lib/sse";

const run = (chunks: string[]) => { const out: SseEvent[] = []; const p = sseParser((e) => out.push(e)); chunks.forEach((c) => p.push(c)); p.end(); return out; };
const wire = 'event: meta\ndata: {"a":1}\n\n: keep-alive\n\nevent: delta\ndata: {"text":"hi"}\n\n';

describe("sse parser", () => {
  it("reads events and skips comment lines", () => {
    expect(run([wire])).toEqual([{event: "meta", data: '{"a":1}'}, {event: "delta", data: '{"text":"hi"}'}]);
  });
  it("gives the same events however the bytes are cut, even one character at a time or inside CRLF", () => {
    const want = run([wire]);
    expect(run([...wire])).toEqual(want);
    const crlf = wire.replace(/\n/g, "\r\n");
    expect(run([...crlf])).toEqual(want);
    expect(run([crlf.slice(0, 20), crlf.slice(20, 21), crlf.slice(21)])).toEqual(want);
  });
  it("joins multi-line data with a newline, drops one leading space and defaults the name", () => {
    expect(run(["data: a\ndata:  b\ndata\n\n"])).toEqual([{event: "message", data: "a\n b\n"}]);
  });
  it("drops an event cut off before its blank line, and does not deliver an empty one", () => {
    expect(run(['event: done\ndata: {"x":1}'])).toEqual([]);
    expect(run(["event: x\n\n\n"])).toEqual([]);
  });
});

describe("decode", () => {
  it("returns known events with an object payload and nothing else", () => {
    expect(decode({event: "delta", data: '{"text":"a"}'})).toEqual({name: "delta", data: {text: "a"}});
    expect(decode({event: "delta", data: "{not json"})).toBeNull();
    expect(decode({event: "delta", data: "[1]"})).toBeNull();
    expect(decode({event: "delta", data: "null"})).toBeNull();
    expect(decode({event: "mystery", data: "{}"})).toBeNull();
  });
});
