// One bar over a list: the search, a Filters button with the number in use, and a removable chip for each. The selects stay folded, so
// the list comes first, on a phone as well.
import {useId, useState, type ReactNode} from "react";
import {Icon} from "./Icon";

export type Active = {key: string; label: string; value: string; clear: () => void};

export function FilterBar({search, active, clear, actions, children}: {search: ReactNode; active: Active[]; clear?: ReactNode; actions?: ReactNode; children: ReactNode}) {
  const [open, setOpen] = useState(false), id = useId();
  return (
    <div className="fbar" onInvalidCapture={() => setOpen(true)}>
      <div className="fbar-row">{search}
        <button className="btn" type="button" data-filters aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}><Icon name="filter" />Filters{active.length > 0 && <span className="cnt">{active.length}</span>}</button>
        {actions}</div>
      <div className="fbar-panel" id={id} hidden={!open}>{children}</div>
      {(active.length > 0 || clear) && <div className="fbar-on">{active.map((a) => (
        <button type="button" key={a.key} className="fchip" aria-label={`Remove the filter ${a.label}: ${a.value}`} onClick={a.clear}>{a.label}: <b>{a.value}</b><Icon name="close" /></button>))}{clear}</div>}
    </div>);
}
