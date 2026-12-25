import {createHash} from "node:crypto";
import {describe, it, expect, beforeEach, afterEach, vi} from "vitest";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {calls, reply, replyError, reset} from "./setup";
import {ApiError, setKey} from "../src/lib/api";
import {FileRow} from "../src/workspace/EvidenceFiles";
import {PART, declaredType, deleteFile, evidenceError, extract, fileName, getContent, listFiles, sizeText, uploadFile} from "../src/lib/evidenceFiles";

beforeEach(reset);

describe("types, names and sizes", () => {
  it("declares a .csv as CSV whatever the browser says, and keeps every other declaration for the server to check", () => {
    expect(declaredType({name: "a.CSV", type: "application/vnd.ms-excel"})).toBe("text/csv");
    expect(declaredType({name: "a.png", type: "text/html"})).toBe("text/html");
    expect(declaredType({name: "a", type: ""})).toBe("application/octet-stream");
  });
  it("names a download after the content", () => {
    expect(fileName({sha256: "ab".repeat(32), media_type: "application/pdf"})).toBe("evidence-abababababababab.pdf");
    expect([sizeText(12), sizeText(2048), sizeText(8 * 1024 * 1024)]).toEqual(["12 bytes", "2.0 KB", "8 MB"]);
  });
});

describe("calls", () => {
  it("sends the raw file with its type, the case, the key and a nonce", async () => {
    setKey("k1");
    reply(201, {sha256: "x"});
    await uploadFile(new File(["a,b\n1,2\n"], "s.csv", {type: "application/vnd.ms-excel"}), "INV-1");
    const [url, init] = calls[0];
    expect([url, init.method, init.headers["content-type"], init.headers["X-Analyst-Key"]]).toEqual(["/api/v2/evidence/uploads?case_id=INV-1", "POST", "text/csv", "k1"]);
    expect(init.headers["X-Nonce"].length).toBeGreaterThan(20);
    expect(await (init.body as Blob).text()).toBe("a,b\n1,2\n");
  });
  it("lists and downloads with the key, deletes with a nonce and asks as JSON", async () => {
    setKey("k1");
    reply(200, "bytes"); reply(200, {}); reply(200, {}); reply(200, {configured: false, files: []});
    expect(await (await getContent({sha256: "x", size: 5})).text()).toBe("bytes");
    await deleteFile("x");
    await extract("x", "Why?");
    expect((await listFiles("INV-1")).configured).toBe(false);
    expect(calls.map(([u, i]) => [u, i.method, !!i.headers["X-Nonce"], i.headers["X-Analyst-Key"]])).toEqual([
      ["/api/v2/evidence/uploads/x/content", "GET", false, "k1"], ["/api/v2/evidence/uploads/x", "DELETE", true, "k1"], ["/api/v2/ai/evidence/x/extract", "POST", true, "k1"],
      ["/api/v2/evidence/uploads?case_id=INV-1", "GET", false, "k1"]]);
    expect([calls[2][1].headers["content-type"], calls[2][1].body]).toEqual(["application/json", '{"question":"Why?"}']);
  });
});

describe("a file over 4 MB", () => {
  const text = "ab".repeat(PART) + "end", sha = createHash("sha256").update(text).digest("hex");
  const file = () => new File([text], "s.csv", {type: ""});
  const url = (end: string) => `/api/v2/evidence/uploads/${sha}/${end}`;
  const upload = async () => { const said: string[] = []; return {said, r: await uploadFile(file(), "INV-1", (t) => said.push(t)).then((m) => ({m}), (e) => ({e: evidenceError(e)}))}; };
  beforeEach(() => setKey("k1"));
  afterEach(() => vi.unstubAllGlobals());

  it("is sent in parts of 4 MB under its own SHA-256, each with a nonce, then completed", async () => {
    for (let i = 0; i < 3; i++) reply(201, {});
    reply(201, {sha256: sha});
    const {said, r} = await upload();
    expect(r).toEqual({m: {sha256: sha}});
    expect(calls.map(([u]) => u)).toEqual([url("parts/1"), url("parts/2"), url("parts/3"), url("complete")]);
    expect(calls.slice(0, 3).map(([, i]) => (i.body as Blob).size)).toEqual([PART, PART, 3]);
    expect(await (calls[2][1].body as Blob).text()).toBe("end");
    expect(calls[3][1].body).toBe(JSON.stringify({parts: 3, case_id: "INV-1", content_type: "text/csv"}));
    expect(new Set(calls.map(([, i]) => i.headers["X-Nonce"])).size).toBe(4);
    expect(said).toEqual(["Uploading part 1 of 3…", "Uploading part 2 of 3…", "Uploading part 3 of 3…", "Putting the parts together…"]);
  });
  it("sends a part again once after a lost connection or a 503, then names it", async () => {
    reply(201, {}); replyError(new Error("offline")); reply(201, {}); reply(503, {detail: "the evidence store did not answer"}); reply(201, {}); reply(201, {sha256: sha});
    expect((await upload()).r).toEqual({m: {sha256: sha}});
    expect(calls.map(([u]) => u.split("/").pop())).toEqual(["1", "2", "2", "3", "3", "complete"]);
    calls.length = 0;
    reply(201, {}); replyError(new Error("offline")); replyError(new Error("offline"));
    expect((await upload()).r).toEqual({e: {kind: "error", text: "Part 2 of 3 could not be sent, so nothing was attached: try again. The server could not be reached (offline)."}});
    expect(calls.length).toBe(3);
  });
  it("does not repeat a refused part, and says what a refused file means", async () => {
    reply(403, {detail: "need an analyst"});
    expect((await upload()).r).toMatchObject({e: {kind: "error", text: expect.stringMatching(/^Part 1 of 3 .*Not allowed for this role/)}});
    reply(503, {detail: {code: "upload_key_missing", detail: "x"}});
    expect((await upload()).r).toMatchObject({e: {kind: "off"}});
    expect(calls.length).toBe(2);
    for (let i = 0; i < 3; i++) reply(201, {});
    reply(422, {detail: {code: "hash_mismatch", detail: "x"}});
    expect((await upload()).r).toMatchObject({e: {kind: "error", text: expect.stringMatching(/nothing was attached\. Upload it again/)}});
  });
  it("is downloaded in ranges and given only when its SHA-256 is right", async () => {
    const f = {sha256: sha, size: text.length}, said: string[] = [];
    const pieces = (last: string) => { reply(206, text.slice(0, PART)); reply(206, text.slice(PART, 2 * PART)); reply(206, last); };
    pieces("end");
    expect(await (await getContent(f, (t) => said.push(t))).text()).toBe(text);
    expect(calls.map(([u, i]) => [u, i.headers.Range])).toEqual([[url("content"), "bytes=0-4194303"], [url("content"), "bytes=4194304-8388607"], [url("content"), "bytes=8388608-8388610"]]);
    expect(said[2]).toBe("Downloading part 3 of 3…");
    pieces("enD");
    await expect(getContent(f)).rejects.toThrow(/not the stored file/);
  });
  it("goes in one request where the page has no SHA-256 (plain http)", async () => {
    vi.stubGlobal("crypto", {randomUUID: () => "n".repeat(36)});
    reply(201, {sha256: sha}); reply(200, "x");
    await upload();
    await getContent({sha256: sha, size: text.length});
    expect(calls.map(([u, i]) => [u, i.headers.Range])).toEqual([["/api/v2/evidence/uploads?case_id=INV-1", undefined], [url("content"), undefined]]);
  });
});

describe("a file while uploads may not reach AI", () => {
  const f = {sha256: "ab".repeat(32), size: 5, media_type: "text/csv", case_id: "INV-1", uploaded_by: "asha", uploaded_at: "2026-12-14T09:00:00Z", expires_at: "2027-03-14T09:00:00Z",
    extraction: {limitations: [], statements: [{id: "s1", type: "fact", text: "Kept statement.", citations: []}]}};
  const html = (ai: boolean) => renderToStaticMarkup(createElement(FileRow, {f, caseId: "INV-1", write: true, ai, canDelete: true, onDeleted: async () => {}}));
  it("disables only the extraction and still shows the saved one, without saying reports use it", () => {
    expect(html(false)).toMatch(/data-ef-ask="true" disabled=""/);
    expect(html(false)).not.toMatch(/data-ef-dl="true" disabled/);
    expect(html(false)).toContain("Kept statement.");
    expect(html(false)).not.toContain("report drafts can use it");
    expect(html(true)).not.toMatch(/data-ef-ask="true" disabled/);
    expect(html(true)).toContain("report drafts can use it");
  });
});

describe("evidenceError", () => {
  const said = async (status: number, body: unknown) => {
    reply(status, body);
    return listFiles("INV-1").then(() => { throw new Error("no error"); }, evidenceError);
  };
  it.each([
    [503, {evidence: "not_configured"}, "off", /not configured on this server.*RUSETECT_UPLOAD_DIR/],
    [503, {detail: {code: "upload_key_missing", detail: "x"}}, "off", /RUSETECT_UPLOAD_KEY/],
    [413, {detail: {code: "upload_too_large", limit_bytes: 4194304}}, "error", /at most 4 MB/],
    [413, "Request Entity Too Large", "error", /too large for this server/],
    [415, {detail: {code: "unsupported_type", detail: "x"}}, "error", /only PDF, PNG, JPEG/],
    [415, {detail: {code: "type_mismatch", detail: "x"}}, "error", /not the type its name says/],
    [401, {detail: "missing or unknown X-Analyst-Key"}, "error", /Sign-in needed/],
    [403, {detail: "deleting an upload needs a supervisor key"}, "error", /Not allowed for this role: deleting an upload needs a supervisor key/],
    [404, {detail: "no such upload"}, "gone", /expired or was deleted/],
    [422, {detail: "the file is empty"}, "error", /the file is empty/],
    [503, {ai: "not_configured"}, "policy", /AI is not configured/],
    [422, {detail: {code: "ai_uploads_off", detail: "x"}}, "policy", /Nothing was sent.*legal and privacy approval.*administrator.*RUSETECT_AI_EVIDENCE_UPLOADS=1/],
    [422, {detail: {code: "pii_unredactable", detail: "x"}}, "policy", /bank has not allowed it.*Nothing was sent/],
    [422, {detail: {code: "ai_route_capability", detail: "x"}}, "policy", /multimodal model/],
    [422, {detail: {code: "ai_file_too_large", detail: "x"}}, "policy", /too large.*Nothing was sent/],
  ])("%i %j is %s", async (status, body, kind, text) => {
    const r = await said(status, body);
    expect(r.kind).toBe(kind);
    expect(r.text).toMatch(text);
  });
  it("explains a lost connection and passes on anything else", () => {
    expect(evidenceError(new ApiError(0, "offline")).text).toContain("could not be reached");
    expect(evidenceError(new Error("odd"))).toEqual({kind: "error", text: "odd"});
  });
});
