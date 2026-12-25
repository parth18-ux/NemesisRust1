// The three states every page shares: loading (skeleton rows), an error with Retry, and empty. Plus the boundary that turns a render
// error into the same error message, so one broken page never blanks the workspace.
import {Component, createContext, useContext, type ReactNode} from "react";

/** Loads the current page again from scratch. The workspace shell provides it; it is what Retry does unless a page passes its own. */
export const Reload = createContext<() => void>(() => location.reload());

export const Loading = ({label = "Loading…", rows = 3}: {label?: string; rows?: number}) => (
  <div className="skel" role="status" aria-busy="true"><span className="sr">{label}</span>{Array.from({length: rows}, (_, i) => <i key={i} />)}</div>);

/** `what` says in plain words what is missing; `text` is the reason as the server or the browser gave it. */
export function ErrorState({what, text, id, onRetry, children}: {what: string; text: string; id?: string; onRetry?: () => void; children?: ReactNode}) {
  const reload = useContext(Reload);
  return (
    <div className="banner err" role="alert" id={id}><div><b>{what}</b><p>{text}</p></div>{children}
      <button type="button" className="btn" data-retry onClick={onRetry ?? reload}>Retry</button></div>);
}

export const Empty = ({children, action}: {children: ReactNode; action?: ReactNode}) => <div className="empty"><p>{children}</p>{action}</div>;

/** `at` is the route: a new one clears the error, so the next page opens as usual. */
export class ErrorBoundary extends Component<{at: unknown; children: ReactNode}, {at: unknown; err: Error | null}> {
  state = {at: this.props.at, err: null as Error | null};
  static getDerivedStateFromError(err: Error) { return {err}; }
  static getDerivedStateFromProps(p: {at: unknown}, s: {at: unknown}) { return p.at === s.at ? null : {at: p.at, err: null}; }
  render() {
    return this.state.err ? <ErrorState what="This page could not be drawn. The rest of the workspace still works." text={this.state.err.message} /> : this.props.children;
  }
}
