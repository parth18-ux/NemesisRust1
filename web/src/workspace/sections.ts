// The workspace sections A to J. A section is either a legacy module (service/static/assets/js/<legacy>.js, mounted by
// LegacySection through mod.render) or a React page; a later PR replaces one `legacy` entry with a `page` at a time.
import type {ComponentType} from "react";
import Dashboard from "./Dashboard";
import Operations from "./Operations";
import Alerts from "./Alerts";
import Transactions from "./Transactions";
import Investigations from "./Investigations";
import Assistant from "./Assistant";
import Behaviour from "./Behaviour";
import Scam from "./Scam";
import Network from "./Network";
import Reports from "./Reports";
import {OPS_SOURCES} from "../lib/opsFacts";
import {BH_SOURCES, simulation, typingTest} from "../lib/behaviourFacts";
import {SCAM_SOURCES, SCAM_LIVE} from "../lib/scamFacts";
import * as sf from "../lib/scamFacts";

export type Section = {k: string; id: string; name: string; title: string; legacy?: string; page?: ComponentType; sources?: string[]; live?: string; facts?: unknown};

export const SECTIONS: Section[] = [
  {k: "A", id: "dashboard", name: "Executive dashboard", title: "Executive dashboard", page: Dashboard, live: "GET /api/v2/dashboard, /v2/stats, /v2/alerts/summary, /v2/drift, /v2/model-card, /v2/transactions; demo server only: POST /v2/demo/reset, /v2/demo/next, GET /v2/fixtures/mule"},
  {k: "B", id: "transactions", name: "Transaction intelligence", title: "Transaction intelligence", page: Transactions},
  {k: "C", id: "scam", name: "Scam intelligence", title: "Scam intelligence", page: Scam, sources: SCAM_SOURCES, live: SCAM_LIVE, facts: [sf.thresholds, sf.sanctionsV2, sf.payeeV2]},
  {k: "D", id: "behaviour", name: "Behavioural intelligence", title: "Behavioural intelligence", page: Behaviour, sources: BH_SOURCES, live: "POST /api/v2/behaviour/enrol and /check, /identity/check, /authenticate, /challenge/verify, /duress/register, /payments/confirm, /onboard; GET /api/v2/alerts", facts: [typingTest, simulation]},
  {k: "E", id: "network", name: "Network intelligence", title: "Network intelligence", page: Network},
  {k: "F", id: "alerts", name: "Alert management", title: "Alert management", page: Alerts},
  {k: "G", id: "investigations", name: "Investigations", title: "Investigations", page: Investigations},
  {k: "H", id: "assistant", name: "AI-assisted investigation", title: "AI-assisted investigation", page: Assistant},
  {k: "I", id: "reports", name: "Reports and evidence", title: "Reports and evidence", page: Reports},
  {k: "J", id: "pilot", name: "Operations", title: "Operations · pilot health", page: Operations, sources: OPS_SOURCES},
];

const ALIAS: Record<string, string> = {cases: "investigations", scams: "scam", operations: "pilot"};

/** The section a route id names (old aliases kept); an empty or unknown id opens the dashboard, as the old shell did. */
export const sectionOf = (id: string): Section => {
  const want = ALIAS[id] ?? id;
  return SECTIONS.find((s) => s.id === want) ?? SECTIONS[0];
};
