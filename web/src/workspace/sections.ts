// The workspace sections, each a React page, in nav order. Comments and docs also call them by letter: A dashboard, B transactions,
// C scam, D behaviour, E network, F alerts, G investigations, H assistant, I reports, J operations, L AI settings.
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
import AiSettings from "./AiSettings";
import {OPS_SOURCES} from "../lib/opsFacts";
import {BH_SOURCES, simulation, typingTest} from "../lib/behaviourFacts";
import {SCAM_SOURCES, SCAM_LIVE} from "../lib/scamFacts";
import * as sf from "../lib/scamFacts";

export const GROUPS = ["Monitor", "Investigate", "Report", "System"] as const;
export type Section = {group: (typeof GROUPS)[number]; id: string; name: string; title: string; page: ComponentType; sources?: string[]; live?: string; facts?: unknown};

export const SECTIONS: Section[] = [
  {group: "Monitor", id: "dashboard", name: "Executive dashboard", title: "Executive dashboard", page: Dashboard, live: "GET /api/v2/dashboard, /v2/stats, /v2/alerts/summary, /v2/drift, /v2/model-card, /v2/transactions; demo server only: POST /v2/demo/reset, /v2/demo/next, GET /v2/fixtures/mule"},
  {group: "Monitor", id: "alerts", name: "Alert management", title: "Alert management", page: Alerts},
  {group: "Investigate", id: "transactions", name: "Transaction intelligence", title: "Transaction intelligence", page: Transactions},
  {group: "Investigate", id: "scam", name: "Scam intelligence", title: "Scam intelligence", page: Scam, sources: SCAM_SOURCES, live: SCAM_LIVE, facts: [sf.thresholds, sf.sanctionsV2, sf.payeeV2]},
  {group: "Investigate", id: "behaviour", name: "Behavioural intelligence", title: "Behavioural intelligence", page: Behaviour, sources: BH_SOURCES, live: "POST /api/v2/behaviour/enrol and /check, /identity/check, /authenticate, /challenge/verify, /duress/register, /payments/confirm, /onboard; GET /api/v2/alerts", facts: [typingTest, simulation]},
  {group: "Investigate", id: "network", name: "Network intelligence", title: "Network intelligence", page: Network},
  {group: "Investigate", id: "investigations", name: "Investigations", title: "Investigations", page: Investigations},
  {group: "Investigate", id: "assistant", name: "AI-assisted investigation", title: "AI-assisted investigation", page: Assistant},
  {group: "Report", id: "reports", name: "Reports and evidence", title: "Reports and evidence", page: Reports},
  {group: "System", id: "pilot", name: "Operations", title: "Operations · pilot health", page: Operations, sources: OPS_SOURCES},
  {group: "System", id: "ai-settings", name: "Admin · AI settings", title: "Admin · AI settings", page: AiSettings, live: "GET /api/v2/ai/status, GET and PUT /api/v2/ai/config (supervisor); POST /api/v2/ai/copilot"},
];

const ALIAS: Record<string, string> = {cases: "investigations", scams: "scam", operations: "pilot"};

/** The section a route id names (old aliases kept); an empty or unknown id opens the dashboard, as the old shell did. */
export const sectionOf = (id: string): Section => {
  const want = ALIAS[id] ?? id;
  return SECTIONS.find((s) => s.id === want) ?? SECTIONS[0];
};
