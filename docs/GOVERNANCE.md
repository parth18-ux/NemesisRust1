# Governance: gaps, evidence and data

Backlog row S-10. This is a draft written by the developers for a bank's reviewer. **It is not legal advice and it does not say that RuseTect
meets any law, rule or standard.** Nobody outside the project has checked it. No bank uses RuseTect.

"Specialist" below means a qualified person for that field (law, privacy, bank regulation), engaged by Parth or by the bank. Nobody is engaged yet.

## 1. Gap register

| Area | What exists | What is missing | Who closes it |
|---|---|---|---|
| Responsibility | Parth is the maintainer | A formally named accountable person and a deputy, support hours | Parth |
| Reports of weaknesses | [SECURITY.md](../SECURITY.md) | GitHub private reporting is off (checked 30 December 2026) | Parth |
| Incidents | [RUNBOOK](RUNBOOK.md), scripts in [INCIDENT_DRILLS](INCIDENT_DRILLS.md) | A held exercise, bank contacts, agreed reporting times | Parth, bank |
| Independent security test | Internal [review](SECURITY_REVIEW.md) and [threat register](THREAT_MODEL.md#6-threat-register) | An outside test and a retest (S-08) | Parth |
| Access control | [Keys and four roles](SECURITY_REVIEW.md#1-auth-and-roles-per-route), two analysts for a block | Single sign-on, second factor, expiry of keys (S-01, S-02), a record of reads | Dev; Parth and bank choose the login service |
| Separation of customers | One deployment for one bank, by design | The recorded decision (S-03) | Parth |
| Audit trail | [Signed, chained audit log](SECURITY_REVIEW.md#5-the-audit-log) | A copy outside the server (S-05) | Dev; Parth |
| Logs and monitoring | A [watcher](RUNBOOK.md#run-the-watcher) | A place to run it, log storage and its duration (G-01, G-02) | Parth, bank |
| Recovery | [Local drills](INCIDENT_DRILLS.md#2-technical-drills-that-were-run) | Agreed recovery time and data loss, drills at the real provider (P-04) | Parth, bank |
| Data agreement | Checklist in [OUTREACH](OUTREACH.md#before-any-data-is-shared-checklist) | A contract on data, roles, breach notice, deletion, audit rights and exit | Parth, bank, specialist |
| Privacy | Section 3 below | Legal basis, privacy assessment, handling of requests from customers to see or delete data. No code finds or deletes all data of one person | Bank, specialist; then Dev |
| Retention | Section 3 below | Periods set by the bank. Alerts, cases, account totals and the audit log have no end date | Bank, specialist; then Dev |
| Companies that process data | Section 3 below | Contracts with them, region and backup settings, the bank's consent | Parth, bank |
| Model risk | [Model card](MODEL_CARD.md), [evidence](MODEL_EVIDENCE.md), [change rules](RETRAINING.md) | Validation by independent people and on the bank's data, the bank's own model record, monitored limits (ML-03 to ML-05) | Bank; Dev |
| Fairness to customers | Reasons on alerts, a person decides | No test of unequal effects on groups in payment scoring; a way for customers to object belongs to the bank | Bank, specialist; Dev |
| Rights to data and models | [Licence notes](MODEL_CARD.md#training-data), [registry](../research/out/payment_baseline.json) | Some training data is published for non-commercial use only. Commercial use of the served model is unresolved (ML-01) | Parth, specialist |
| Sanctions data | A list bundled with the program | A current, authorised list (R-04) | Bank |
| Software supply chain | [Checks in CI](SECURITY_REVIEW.md#6-cargo-audit) | Signed builds (possible since the repository is public, not built), release process | Dev; Parth |

A gap may be accepted only by the bank, in writing, with a name and an end date. Nobody has accepted one so far.

## 2. Evidence pack for a bank's reviewer

Send the files of one commit and name that commit. The server shows its own commit in `/api/health`.

| Question | Where | Mind |
|---|---|---|
| What is offered, and what is not claimed? | [PILOT_PROPOSAL](PILOT_PROPOSAL.md) | An offer, no contract |
| How is it tested without touching payments? | [PILOT](PILOT.md), [PILOT_ONBOARDING](PILOT_ONBOARDING.md) | |
| What can go wrong with security? | [THREAT_MODEL](THREAT_MODEL.md), [SECURITY_REVIEW](SECURITY_REVIEW.md) | Written by the authors of the code |
| How is it operated? | [RUNBOOK](RUNBOOK.md) | Used only by the developers so far |
| Which faults were tried? | [INCIDENT_DRILLS](INCIDENT_DRILLS.md) | Local machines only |
| How good are the models? | [MODEL_CARD](MODEL_CARD.md), [MODEL_EVIDENCE](MODEL_EVIDENCE.md) | No real bank transfers |
| Which data trained them? | [DATASET_AUDIT](DATASET_AUDIT.md), [datasets](datasets.md) | Licence question open |
| How are models changed and watched? | [RETRAINING](RETRAINING.md), [DRIFT](DRIFT.md) | |
| How much load does it take? | [SCALING](SCALING.md), [load_qualification.json](../results/load_qualification.json) | Two of its rules failed |
| What does the AI part do? | [AI](AI.md), [EVIDENCE_UPLOADS](EVIDENCE_UPLOADS.md) | Off without a provider key |
| Which parts are in the program? | The `sbom` file of the CI run of that commit | GitHub deletes it after some time: download it |
| Why was it decided so? | [decision](decision.md) | |
| What is still open? | [PRE_DOMAIN_ROADMAP](PRE_DOMAIN_ROADMAP.md), section 1 above | |

Not available, so do not promise it: an outside security report, a certificate, an insurance, a customer reference, an agreed service level.

## 3. Data: where it goes and how long it stays

The planned pilot runs inside the bank. Then none of the companies below gets data unless the bank turns that part on. The flow
inside the server is in [THREAT_MODEL](THREAT_MODEL.md#2-deployment-variants-trust-boundaries-and-data-flows).

### Companies that can receive data

| Company | When | What it gets | Default |
|---|---|---|---|
| Vercel (hosting) | Only if the server runs there, as the public demo does | Every request and answer, and the server log. The repository sets no region (`vercel.json`) | Demo: on, made-up data only. Pilot: not used |
| Redis provider (Upstash in our guide) | Only with `REDIS_URL` or `KV_URL` set to it | Payments with account numbers, alerts, cases, the audit log, AI conversations and reports. The application does not encrypt them, except uploaded files. Region and backups are not reviewed | Off: without a URL all stays in memory |
| Cloudflare (R2) | Only with `RUSETECT_UPLOAD_STORE=r2` | Uploaded files, encrypted before they leave, and links from a file to a hashed case id | Off, refused in demo mode, never tried on the real service |
| AI provider: Anthropic, OpenAI or Google | Only with a provider key **and** a route. The model list has only Anthropic models today | See below | Off |
| Own AI server of the bank | Only with `RUSETECT_AI_SELFHOSTED_URL`, a model entry and a route | The same | Off |
| jsDelivr | A browser opens `/docs` | The address of the browser, no payment data | On; the bank can block it |
| The receiver of watcher messages | Only with `RUSETECT_WATCH_URL` | Server addresses and faults, no payments | Off |
| GitHub | Development | Code, test runs, made-up data. No bank data may be put there | On |

**What an AI provider gets.** The question of the analyst, the page in view, and what the model reads through the server: alerts, payments, cases, audit
entries. Values in known account and name fields, payment addresses and e-mail addresses are replaced by placeholders, unless
`RUSETECT_AI_ALLOW_PII` names the provider. In free text an account number is replaced only if it is an unbroken run of 9 to 18 digits or was already seen in
that conversation. **Other account numbers, for example with letters, spaces or fewer digits, can go out**, and so can names typed into free text. Amounts,
times, banks and analyst names stay ([rules](AI.md#redaction)). Uploaded files are not sent unless `RUSETECT_AI_EVIDENCE_UPLOADS=1`
([rules](EVIDENCE_UPLOADS.md#privacy-and-ai-providers)). What the provider keeps depends on its contract, which nobody has reviewed. The AI has no
tool that decides on a payment.

### How long data stays (as the code does it)

Without Redis, data is in memory and is gone when the server stops; uploads in a directory stay. With Redis:

| Data | Kept | Set in |
|---|---|---|
| Alerts, cases | No end date | `live:alerts`, `live:cases` (`live.rs`) |
| Audit log, with analyst names | No end date, on purpose | [live.md, "The audit log"](live.md) |
| Totals and known payees of each account | No end date | `RedisState` (`scale/redis_state.rs`) |
| Recent payments of an account, for the 24 hour rules | One to two days after the last one | same file |
| Result of a payment, to answer a repeat | Seven days | `EVENT_TTL_S` (`live.rs`) |
| Decision ledger | The newest `LEDGER_MAX` entries, whatever their age | `live.rs` |
| Live list and list of unscored payments | The newest `FEED` entries each | `live.rs` |
| Payment, decision and `deadletter` streams of the workers (the last holds refused payments in full) | No end date, no size limit | `scale/producer.rs`, `scale/worker.rs` |
| AI conversations / AI runs / AI reports | 24 hours / 7 days / `RUSETECT_AI_REPORT_TTL_DAYS` (90 by default) | `copilot.rs`, `runs.rs`, `reports.rs` |
| Uploaded files | `RUSETECT_UPLOAD_TTL_DAYS` (90 by default) | [EVIDENCE_UPLOADS](EVIDENCE_UPLOADS.md#retention) |

- Message texts: only with consent, redacted, the newest `MSG_LOG_MAX` in memory (`lib.rs`). A check result also carries an `expires_at` date
  (`RETENTION_DAYS`, `context_rules.rs`), but **no code deletes anything on that date**.
- Uploads in a directory or on R2 are deleted only when the server starts (directory), at an upload or when somebody asks for the file, so an idle server
  keeps expired files longer.
- Backups and server logs follow the settings of whoever runs them. The project sets no period.

### Limits of the models, in one line each

- Payment score: built almost only on simulated data; on a new simulated bank it [did not transfer](MODEL_CARD.md#fresh-holdout-ibm-amlsim).
- Its number is for ranking. It is [not a probability](PRE_DOMAIN_ROADMAP.md#phase-1-machine-learning) (row ML-03).
- Delayed payments and new payees [hide from it](MODEL_CARD.md#evasion-results).
- A currency or payment type it does not know gets no score and goes to a person's list ([decision](decision.md), 8ax).
- Account opening check: [simulated applications](datasets.md#in-use) only.
- Message check: no licensed Indian messages were tested ([roadmap](PRE_DOMAIN_ROADMAP.md#phase-1-research-backlog), row R-03).
- Login, typing, mouse, payee and sanctions checks: [measured apart, not on bank data](MODEL_EVIDENCE.md#4-product-layers-r-04).
- AI texts can be wrong. Sources are checked for existence, [not for meaning](AI.md#answers-and-the-source-check).

## 4. Rules that may apply

The project aims at banks in India ([OUTREACH](OUTREACH.md)). No document aims at the EU, so EU law was not looked at. The pages were read on
**30 December 2026** with a tool that summarises them, so check every point in the original. The text below is our short reading, not the text of the rule.
The RBI rules named here are for commercial banks; other types of bank can have their own version.

| Rule and source | What it seems to ask, in short | Effect on RuseTect | Applies? |
|---|---|---|---|
| Digital Personal Data Protection Act 2023 and Rules 2025. Read: [government summary](https://pib.gov.in/PressReleasePage.aspx?PRID=2190655). **Rules not opened** | Security safeguards; tell affected people of a breach without delay; phased start over eighteen months | Role of the bank and of Parth, contract, deletion, breach notice | To be confirmed by a qualified specialist |
| RBI [outsourcing directions for commercial banks](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13139), 28 November 2025 | For IT services given to others: the bank reports a cyber incident to RBI within six hours after the provider detects it; audit access, approval of sub-contractors, exit plan, storage in India as applicable | Decides contract and reporting time. Paragraph 5(2)(v) leaves out software bought "on a licence or subscription basis" and changes to it that the bank asks for. That may cover a copy the bank runs itself. Open: does a free pilot count as such a licence, and do support, operation or hosting by Parth bring it back in (cloud services are in scope)? | To be confirmed by a qualified specialist |
| RBI [digital payment security controls](https://www.rbi.org.in/scripts/NotificationUser.aspx?Id=13642), 31 July 2026 | Monitoring of suspicious payments, security tests including source code, source code escrow or another arrangement for licensed applications | Outside test (S-08), access to the code, escrow | To be confirmed by a qualified specialist |
| RBI [authentication directions](https://www.rbi.org.in/scripts/BS_ViewMasDirections.aspx?id=12898), 25 September 2025 | Two factors for digital payments; the issuer may add checks based on risk | Only if the login check is used. It does not replace a factor | To be confirmed by a qualified specialist |
| RBI [fraud risk management directions](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13641), 31 July 2026 | Monitoring of transactions, attention to mule accounts, a fair hearing before a person is named in a fraud | An alert is a hint for a person, no finding of fraud | To be confirmed by a qualified specialist |
| RBI [guidance on model risk](https://rbi.org.in/scripts/bs_viewcontent.aspx?Id=5240), [issued 3 December 2026](https://rbi.org.in/scripts/BS_PressReleaseDisplay.aspx?prid=64113) | The bank answers for bought models too: list of models, independent validation, monitoring, people in control of AI. No start date found on the page | Rows ML-02 to ML-05, and documents for the bank's validators | To be confirmed by a qualified specialist |
| RBI [questions and answers on payment data storage](https://rbi.org.in/Scripts/FAQView.aspx?Id=130), dated 26 June 2019 | Payment data is stored only in India, with limited exceptions; also at service providers | Vercel, Redis, R2 and AI providers outside India are a question to settle first | To be confirmed by a qualified specialist |
| CERT-In directions of 28 April 2022. Read: [government press release](https://pib.gov.in/PressReleasePage.aspx?PRID=1820904). **Directions not opened** | Incidents must be reported and logs of systems kept; the release gives no hours | Reporting time and log storage (G-01) | To be confirmed by a qualified specialist |
| Reports of suspicious transactions (FIU-IND) | Not looked at | RuseTect only drafts; the bank decides and files | To be confirmed by a qualified specialist |

Not confirmed at an official source, because the sites of MeitY and CERT-In could not be opened from here:

- DPDP Rules: other publishers report that most duties start in [May 2027](https://taxguru.in/corporate-law/dpdp-act-status-2027-readiness.html),
  that the ministry has discussed an earlier date, and that a report to the Data Protection Board is due within 72 hours.
- CERT-In: a law firm reports a limit of [six hours](https://www.linklaters.com/en/insights/blogs/digilinks/2022/may/india-new-and-onerous-cyber-security-framework-and-breach-reporting-obligations).

Before regulated use the bank or its specialist has to confirm which rules apply, close or accept each gap of section 1 in writing, and set the
periods of section 3. Until then row S-10 stays open.
