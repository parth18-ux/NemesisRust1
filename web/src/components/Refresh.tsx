// A page's Refresh button with the time its figures were last read, in the shell's page header (#page-act) whatever the page shows below.
// Nothing polls: the reader decides when.
import {useEffect, useState} from "react";
import {createPortal} from "react-dom";

/** "HH:MM:SS UTC" of an instant. */
const clock = (t: number) => new Date(t).toISOString().slice(11, 19) + " UTC";

export function Refresh({at, busy, onRefresh}: {at: number | null; busy: boolean; onRefresh: () => void}) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setSlot(document.getElementById("page-act")), []); // the header is in the document once this page is
  return slot && createPortal(<div className="refresh" data-refresh>
    <span className="small muted" role="status">{at ? `Last updated ${clock(at)}` : busy ? "Reading…" : ""}</span>
    <button className="btn" type="button" disabled={busy} onClick={onRefresh}>Refresh</button></div>, slot);
}
