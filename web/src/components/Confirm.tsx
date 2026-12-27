// A yes or no question before an action that cannot be undone. Escape and Cancel both close it without acting.
import {useEffect, useRef, type ReactNode} from "react";

export function Confirm({title, yes, children, onYes, onClose}: {title: string; yes: string; children: ReactNode; onYes: () => void; onClose: () => void}) {
  const dlg = useRef<HTMLDialogElement>(null);
  useEffect(() => { dlg.current?.showModal(); }, []);
  return (
    <dialog ref={dlg} aria-labelledby="confirm-h" onClose={onClose}>
      <form method="dialog" onSubmit={onYes}>
        <h2 id="confirm-h">{title}</h2>
        <p>{children}</p>
        <div className="row"><button className="btn" type="button" id="confirm-no" onClick={() => dlg.current?.close()}>Cancel</button><button className="btn danger" type="submit" id="confirm-yes">{yes}</button></div>
      </form>
    </dialog>
  );
}
