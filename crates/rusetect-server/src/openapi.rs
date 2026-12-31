//! OpenAPI 3.1 description of the API (FastAPI generated this from the pydantic models; here it is written out)
//! and the Swagger UI page served at /docs.
use rusetect::branding::{NAME, VERSION};
use serde_json::{json, Map, Value};

fn s(t: &str) -> Value {
    json!({"type": t})
}

fn schemas() -> Value {
    let payment = json!({
        "timestamp": {"type": "string", "description": "YYYY-MM-DD HH:MM (UTC)", "examples": ["2022-09-09 10:00"]},
        "from_bank": s("string"), "from_account": s("string"), "to_bank": s("string"), "to_account": s("string"),
        "amount_paid": {"type": "number", "exclusiveMinimum": 0},
        "payment_currency": {"type": "string", "default": "US Dollar"},
        "receiving_currency": {"anyOf": [s("string"), s("null")]},
        "payment_format": {"type": "string", "description": "ACH, Bitcoin, Cash, Cheque, Credit Card, Reinvestment, Wire. The webhook also accepts any other rail or currency name (1 to 64 characters) and stores the payment unscored"}
    });
    let req = json!(["timestamp", "from_bank", "from_account", "to_bank", "to_account", "amount_paid", "payment_format"]);
    let mut assess = payment.as_object().unwrap().clone();
    assess.insert("message".into(), json!({"anyOf": [{"type": "string", "maxLength": 5000}, s("null")], "description": "Message or call transcript the payer received (optional)"}));
    assess.insert("consent".into(), json!({"type": "boolean", "default": false, "description": "Payer opted in to message context; without it the text is ignored and not stored"}));
    assess.insert("use_intent_model".into(), json!({"type": "boolean", "default": true}));
    assess.insert("session".into(), json!({"anyOf": [{"$ref": "#/components/schemas/SessionIn"}, s("null")]}));
    json!({
        "PaymentIn": {"type": "object", "properties": payment, "required": req},
        "CopilotIn": {"type": "object", "additionalProperties": false, "required": ["message", "context"], "properties": {
            "conversation_id": {"anyOf": [s("string"), s("null")], "description": "from an earlier done event; omit to start a conversation"},
            "message": {"type": "string", "minLength": 1, "maxLength": 4000},
            "context": {"type": "object", "additionalProperties": false, "required": ["page"], "properties": {
                "page": {"type": "string", "maxLength": 64},
                "selection": {"anyOf": [{"type": "object", "additionalProperties": false, "required": ["kind", "id"],
                                         "properties": {"kind": {"type": "string", "maxLength": 32}, "id": {"type": "string", "maxLength": 128}}}, s("null")]}}}}},
        "IntelQueryIn": {"type": "object", "additionalProperties": false, "required": ["question"], "properties": {
            "question": {"type": "string", "minLength": 1, "maxLength": 2000},
            "scope": {"type": "object", "additionalProperties": false, "description": "narrows every step that takes the field", "properties": {
                "account": {"type": "string", "maxLength": 128}, "bank": {"type": "string", "maxLength": 128}, "case_id": {"type": "string", "maxLength": 128},
                "from": {"type": "string", "description": "YYYY-MM-DD or YYYY-MM-DD HH:MM (UTC)"}, "to": {"type": "string", "description": "YYYY-MM-DD or YYYY-MM-DD HH:MM (UTC)"}}}}},
        "EvidenceExtractIn": {"type": "object", "additionalProperties": false, "required": ["question"], "properties": {
            "question": {"type": "string", "minLength": 1, "maxLength": 2000}}},
        "EvidenceCompleteIn": {"type": "object", "additionalProperties": false, "required": ["parts"], "properties": {"parts": {"type": "integer", "minimum": 1},
            "case_id": {"anyOf": [s("string"), s("null")]}, "content_type": {"anyOf": [s("string"), s("null")], "description": "the declared type, checked against the content"}}},
        "RunIn": {"type": "object", "additionalProperties": false, "required": ["objective"], "properties": {
            "objective": {"type": "string", "minLength": 1, "maxLength": 2000}, "case_id": {"anyOf": [s("string"), s("null")]}}},
        "ReportIn": {"type": "object", "additionalProperties": false, "required": ["case_id", "kind"], "properties": {
            "case_id": {"type": "string", "maxLength": 128}, "kind": {"type": "string", "enum": ["case_summary", "str_draft", "executive_summary", "timeline"]}}},
        "ReportEditIn": {"type": "object", "additionalProperties": false, "required": ["edits"], "properties": {
            "edits": {"type": "array", "minItems": 1, "maxItems": 50, "items": {"type": "object", "additionalProperties": false, "required": ["id", "text"], "properties": {
                "id": {"type": "string", "description": "a statement id, s1, s2, ..."}, "text": {"type": "string", "minLength": 1, "maxLength": 2000}}}},
            "expected_updated_at": {"anyOf": [s("string"), s("null")], "description": "the updated_at of the report you edited; when it changed since, 409 with detail.code stale_report and nothing is changed. Optional; without it the later edit wins"}}},
        "ReportDecisionIn": {"type": "object", "additionalProperties": false, "required": ["expected_updated_at"], "properties": {
            "expected_updated_at": {"type": "string", "description": "the updated_at of the report you read; when it changed since, 409 with detail.code stale_report and nothing is recorded"}}},
        "AssessIn": {"type": "object", "properties": assess, "required": req},
        "EventIn": {"type": "object", "properties": {"type": {"type": "string", "description": "password_reset, new_device, new_payee, limit_raise or transfer"},
                    "minute": {"type": "integer"}}, "required": ["type", "minute"]},
        "SessionIn": {"type": "object", "description": "Signals from the bank app at payment time (session and person levels). All optional.", "properties": {
            "session_id": {"anyOf": [s("string"), s("null")]}, "on_call": s("boolean"), "call_minutes": s("number"), "video_call": s("boolean"),
            "screen_share": s("boolean"), "remote_access_app": s("boolean"), "payee_pasted": s("boolean"), "hesitation_s": s("number"),
            "app_hidden_s": s("number"), "typing_anomaly": s("boolean"),
            "device_hash": {"anyOf": [s("string"), s("null")], "description": "salted device hash, never the raw IMEI"},
            "enrolled_device_hashes": {"type": "array", "items": s("string")},
            "sim_swap_hours": {"anyOf": [s("number"), s("null")], "description": "hours since the last SIM swap, from the telecom check"},
            "events": {"type": "array", "items": {"$ref": "#/components/schemas/EventIn"}}}},
        "MessageIn": {"type": "object", "required": ["text"], "properties": {
            "text": {"type": "string", "minLength": 1, "maxLength": 5000, "examples": ["Your SBI account will be blocked today. Update PAN at http://sbi-kyc-update.in"]},
            "channel": {"type": "string", "default": "sms", "description": "sms, whatsapp, email, call_transcript"},
            "timestamp": {"anyOf": [s("string"), s("null")], "description": "YYYY-MM-DD HH:MM (UTC); defaults to now"},
            "bank": {"anyOf": [s("string"), s("null")]}, "account": {"anyOf": [s("string"), s("null")]}}},
        "ReviewIn": {"type": "object", "required": ["action"], "properties": {
            "action": {"type": "string", "description": "release, verify, hold or approve_block (a block needs two different authenticated analysts)"},
            "note": {"type": "string", "maxLength": 500, "default": ""},
            "expected_version": {"type": "integer", "minimum": 0, "description": "the alert version you decided on: the length of its actions list. A stale one gets 409 with detail.code stale_alert_version and nothing is recorded. Optional for now; without it the action applies to whatever the alert is (last decision wins)"},
            "analyst": {"anyOf": [s("string"), s("null")], "description": "ignored: the analyst is identified by the X-Analyst-Key header"}}},
        "CustomerIn": {"type": "object", "required": ["answer"], "properties": {"answer": {"type": "string", "description": "stop or continue"}}},
        "ReverifyIn": {"type": "object", "properties": {"method": {"type": "string", "default": "video_kyc", "description": "video_kyc or branch"}}},
        "DuressRegisterIn": {"type": "object", "required": ["account", "normal_pin", "duress_pin"], "properties": {"account": s("string"), "normal_pin": s("string"),
            "duress_pin": s("string"), "trusted_contacts": {"type": "array", "items": s("string")}}},
        "ConfirmIn": {"type": "object", "required": ["account", "pin"], "properties": {"account": s("string"), "pin": s("string"), "alert_id": {"anyOf": [s("string"), s("null")]}}},
        "DigraphIn": {"type": "object", "required": ["account", "digraphs"], "properties": {"account": s("string"),
            "digraphs": {"type": "object", "description": "milliseconds: a pair of letters is the time from one key down to the next, a single letter is how long that key is held down, e.g. {\"th\": 112, \"he\": 98, \"t\": 95}. Hold times are optional: with them the check can score more samples and finds more other typists"}}},
        "ConsortiumCheckIn": {"type": "object", "required": ["identifier"], "properties": {"registry": {"type": "string", "default": "mule_account"},
            "identifier": {"type": "string", "description": "for mule_account: bank:account"}}},
        "ConsortiumPublishIn": {"type": "object", "required": ["identifier"], "properties": {"bank": {"type": "string", "default": "BANK-B"},
            "registry": {"type": "string", "default": "mule_account"}, "identifier": s("string"), "reason": {"type": "string", "default": "confirmed mule"}}},
        "TriageIn": {"type": "object", "description": "At least one field.", "properties": {"assignee": s("string"),
            "priority": {"type": "string", "enum": ["low", "medium", "high", "critical"]}, "state": {"type": "string", "enum": ["new", "in_progress", "escalated", "done"]},
            "sla_hours": {"type": "number", "exclusiveMinimum": 0, "maximum": 2160}, "comment": {"type": "string", "maxLength": 1000}}},
        "InvestigationIn": {"type": "object", "required": ["title", "alert_ids"], "properties": {"title": {"type": "string", "minLength": 1, "maxLength": 200},
            "alert_ids": {"type": "array", "items": s("string"), "minItems": 1, "maxItems": 50}, "summary": {"type": "string", "maxLength": 1000},
            "priority": {"type": "string", "enum": ["low", "medium", "high", "critical"], "default": "medium"}, "assignee": s("string"),
            "sla_hours": {"type": "number", "exclusiveMinimum": 0, "maximum": 2160}}},
        "InvestigationActionIn": {"type": "object", "required": ["action"], "properties": {
            "action": {"type": "string", "enum": ["assign", "priority", "status", "sla", "comment", "add_alert", "request_close", "approve_close", "reject_close", "reopen"]},
            "assignee": s("string"), "priority": {"type": "string", "enum": ["low", "medium", "high", "critical"]},
            "status": {"type": "string", "enum": ["open", "in_progress", "pending"]}, "sla_hours": {"type": "number", "exclusiveMinimum": 0, "maximum": 2160},
            "text": {"type": "string", "maxLength": 1000, "description": "the comment, or the reason of request_close"}, "alert_id": s("string")}},
        "SanctionsIn": {"type": "object", "required": ["name"], "properties": {"name": {"type": "string", "minLength": 1, "maxLength": 300},
            "type": {"type": "string", "enum": ["individual", "entity"]}}},
        "PayeeCheckIn": {"type": "object", "required": ["entered_name", "account_name"], "properties": {
            "entered_name": {"type": "string", "minLength": 1, "maxLength": 300}, "account_name": {"type": "string", "minLength": 1, "maxLength": 300},
            "account_type": {"type": "string", "enum": ["individual", "business"]}}},
        "VerifyIn": {"type": "object", "required": ["signed_fields", "signature"], "properties": {"signed_fields": s("object"), "signature": s("string")}},
        "ApplicationIn": {"type": "object", "required": ["customer_age"], "additionalProperties": true,
            "description": "Account-opening application in the Feedzai BAF schema; omitted fields are treated as missing.",
            "properties": {"customer_age": s("integer")}}
    })
}

/// (method, path, summary, request schema, extra parameters)
const ROUTES: &[(&str, &str, &str, Option<&str>, &[(&str, &str, &str)])] = &[
    ("get", "/api/health", "Engine status", None, &[]),
    ("post", "/api/v2/payment", "Score one payment and update account state. Send payments in time order. A recent risky message to the payer, or a payee named in one, can raise the decision (never lower it).", Some("PaymentIn"), &[]),
    ("post", "/api/v2/assess", "Payment cascade + context layer (ruleset in the response). The final decision is the stricter of the two; context alone never goes beyond an analyst hold. Message text is redacted before it is returned or stored.", Some("AssessIn"), &[]),
    ("post", "/api/v2/events/payment", "Signed ingest webhook for a payment event from an outside system: the /api/v2/assess body plus event_id (and an optional auth object for the account-takeover check). Headers X-RuseTect-Timestamp (epoch seconds, within 5 minutes) and X-RuseTect-Signature: v1=hex(HMAC-SHA256(RUSETECT_WEBHOOK_SECRET, timestamp + \".\" + raw body)). Scores, decides, opens an alert on verify/hold/block, writes a ledger entry and commits the result in the same request. A repeated event_id returns the stored result (header Idempotent-Replayed: true). A payment_format or currency the models were not trained on is not scored: action shadow_review, final_decision Not scored, risk null and the reason in unscored; that is no decision, neither allow nor hold, and opens no alert. See docs/live.md.", Some("AssessIn"), &[]),
    ("get", "/api/v2/live", "Latest live ingested decisions, newest first, and whether the store is durable (Redis) or in memory. action (allow, verify, hold, block or shadow_review, else 422) lists up to 200 stored events with that action; shadow_review is an event the payment model did not score.", None, &[("action", "query", "string")]),
    ("get", "/api/v2/drift", "Drift of the last scored payments against the validation profile: PSI of the score and five inputs (warn 0.1, alert 0.25), band alert-rate ratios (warn 2x, alert 3x), status ok / warn / alert, PSI ranking, traffic (live_and_api or demo_stream), last status change and reference sha256. Per instance.", None, &[]),
    ("get", "/api/v2/alerts", "Alerts awaiting or after human review, newest first (without sort: arrival order), each with demo (true for /assess alerts on a demo-mode instance). The answer is one page, searched, filtered and sorted by q, status, band, state, priority, assigned_to, demo, sort and order: {alerts, total, all, offset, limit, next, sort, order, assignees, demo}. limit 1 to 200 (default 200); next is the offset of the following page, or null on the last. band: verify, hold or block (the shown decision; block is a recommendation only). An unknown band, state or priority is a 422.", None,
     &[("status", "query", "string"), ("q", "query", "string"), ("band", "query", "string"), ("state", "query", "string"), ("priority", "query", "string"), ("assigned_to", "query", "string"),
       ("demo", "query", "boolean"), ("sort", "query", "string"), ("order", "query", "string"), ("limit", "query", "integer"), ("offset", "query", "integer")]),
    ("get", "/api/v2/whoami", "The analyst id and role behind the presented X-Analyst-Key (401 without a known key). The key is never returned.", None, &[("x-analyst-key", "header", "string")]),
    ("post", "/api/v2/alerts/{alert_id}/review", "Analyst action. Needs X-Analyst-Key and a fresh X-Nonce. Two different analysts must approve a block; the block then publishes the payee to the consortium mule registry (hashed). Redis mode only: each entry in the answer's actions has a server-generated id, part of the signed evidence pack's pack_hash and the consortium publish hash.", Some("ReviewIn"),
     &[("alert_id", "path", "string"), ("x-analyst-key", "header", "string"), ("x-nonce", "header", "string")]),
    ("get", "/api/v2/alerts/{alert_id}/evidence", "Signed evidence pack for one alert", None, &[("alert_id", "path", "string")]),
    ("get", "/api/v2/alerts/{alert_id}/str", "STR draft built from the evidence pack (template, not a language model). For analyst review; never filed automatically.", None, &[("alert_id", "path", "string")]),
    ("post", "/api/v2/alerts/{alert_id}/triage", "Case work on an alert: assignee, priority (low, medium, high, critical), state (new, in_progress, escalated, done), sla_hours and a comment. Needs an analyst or supervisor X-Analyst-Key and a fresh X-Nonce. Never changes the alert's decision status.", Some("TriageIn"),
     &[("alert_id", "path", "string"), ("x-analyst-key", "header", "string"), ("x-nonce", "header", "string")]),
    ("get", "/api/v2/investigations", "Investigations opened from alerts, newest first, each with sla_breached.", None, &[("status", "query", "string"), ("assignee", "query", "string"), ("priority", "query", "string"), ("limit", "query", "integer")]),
    ("post", "/api/v2/investigations", "Open an investigation from 1 to 50 alerts. Needs an analyst or supervisor X-Analyst-Key and a fresh X-Nonce.", Some("InvestigationIn"), &[("x-analyst-key", "header", "string"), ("x-nonce", "header", "string")]),
    ("get", "/api/v2/investigations/{case_id}", "One investigation with its alerts as they are now and its ledger entries.", None, &[("case_id", "path", "string")]),
    ("post", "/api/v2/investigations/{case_id}/actions", "Act on an investigation: assign, priority, status, sla, comment, add_alert, request_close, approve_close, reject_close or reopen. Closing takes two people (the requester cannot approve); reopening needs a supervisor. Every action is appended to the ledger.", Some("InvestigationActionIn"),
     &[("case_id", "path", "string"), ("x-analyst-key", "header", "string"), ("x-nonce", "header", "string")]),
    ("get", "/api/v2/investigations/{case_id}/narrative", "Deterministic narrative draft (template v1, no language model): statements typed observed_fact, model_output, rule_finding, interpretation or analyst_conclusion, each with its sources (alert, transaction, ledger seq, evidence pack hash, comment), plus suggested checks and open questions. requires_human_review: true; it decides nothing.", None, &[("case_id", "path", "string")]),
    ("get", "/api/v2/dashboard", "Dashboard numbers, each with its source: payments scored, stored and flagged by band, alerts and investigations by status, flagged payees, top typologies and reason codes, an activity series, health and drift. data.kind says live, demo_stream, mixed or none.", None, &[("bucket", "query", "string")]),
    ("get", "/api/v2/transactions", "Search stored payment decisions (live events, /assess alerts, the demo feed), newest payment first unless sort (time, amount or risk) and order (desc or asc) say otherwise. sort=amount compares the stored numbers and does not convert currencies; a payment without the value comes last. format and currency match the stored value exactly. An unknown sort, order, band or source is a 422.", None,
     &[("account", "query", "string"), ("bank", "query", "string"), ("band", "query", "string"), ("source", "query", "string"), ("typology", "query", "string"),
       ("format", "query", "string"), ("currency", "query", "string"), ("sort", "query", "string"), ("order", "query", "string"),
       ("min_amount", "query", "number"), ("max_amount", "query", "number"), ("from", "query", "string"), ("to", "query", "string"), ("limit", "query", "integer"), ("offset", "query", "integer")]),
    ("get", "/api/v2/transactions/{txn_id}", "One stored decision: risk and thresholds, SHAP and motif reason codes, model, alert, related accounts, beneficiary history and ledger timeline.", None, &[("txn_id", "path", "string")]),
    ("get", "/api/v2/graph", "Entity graph around one account from stored payments: account and bank nodes, one directed edge per payment with amount, timestamp and evidence ids. Indicators are leads for review, not findings. At most 300 accounts and 1,000 payments.", None,
     &[("account", "query", "string"), ("bank", "query", "string"), ("depth", "query", "integer"), ("from", "query", "string"), ("to", "query", "string"), ("limit", "query", "integer")]),
    ("get", "/api/v2/campaigns", "Alerts linked into scam campaigns by shared payee, payee identifiers in messages, or near identical scripts.", None, &[]),
    ("post", "/api/v2/alerts/{alert_id}/customer", "The customer's answer on the pause screen.", Some("CustomerIn"), &[("alert_id", "path", "string")]),
    ("post", "/api/v2/alerts/{alert_id}/reverify", "Customer recovery: a re-verified customer goes back to an analyst for release.", Some("ReverifyIn"), &[("alert_id", "path", "string")]),
    ("post", "/api/v2/authenticate", "Account-takeover check for a login or payment: allow, challenge (sms_otp, passkey, bank_callback or cool_off) or block, with reasons in English and Hindi and tree-SHAP signals.", None, &[]),
    ("post", "/api/v2/challenge/verify", "Report whether the requested challenge passed: allow (a strong challenge also trusts the device) or block.", None, &[]),
    ("post", "/api/v2/identity/check", "Run before the OTP is sent: unenrolled device plus a recent SIM swap means no OTP and re-verification.", Some("SessionIn"), &[]),
    ("post", "/api/v2/duress/register", "Register a normal and a duress PIN", Some("DuressRegisterIn"), &[]),
    ("post", "/api/v2/payments/confirm", "Confirm a payment with a PIN. The duress PIN shows success to the customer but holds the money and alerts trusted contacts and the fraud desk.", Some("ConfirmIn"), &[]),
    ("post", "/api/v2/behaviour/enrol", "Enrol one typing session", Some("DigraphIn"), &[]),
    ("post", "/api/v2/behaviour/check", "Typing rhythm check (verifier trained and tested on real keystrokes, see research/out/typing_holds_eval.json); use the result as SessionIn.typing_anomaly.", Some("DigraphIn"), &[]),
    ("get", "/api/v2/consortium", "Signed, hash chained cross bank ledger (mule accounts, fraud devices, SIM swap takeovers); identifiers are HMAC tokens.", None, &[]),
    ("post", "/api/v2/consortium/check", "Is an identifier on a consortium registry?", Some("ConsortiumCheckIn"), &[]),
    ("post", "/api/v2/consortium/publish", "Demo: a member bank publishes a flag (needs an analyst key).", Some("ConsortiumPublishIn"), &[("x-analyst-key", "header", "string")]),
    ("get", "/api/v2/keys/public", "Ed25519 public key for verdict and evidence signatures", None, &[]),
    ("post", "/api/v2/verify", "Verify a signature over signed fields, made with this server's signing key or with an earlier one whose public key it is configured with", Some("VerifyIn"), &[]),
    ("get", "/api/v2/demo/analysts", "Demo keys (only when RUSETECT_ANALYST_KEYS is not set).", None, &[]),
    ("get", "/api/v2/fixtures/mule", "The fictional mule replay fixture (fixtures/mule_replay.json) used by the investigator demo.", None, &[]),
    ("get", "/api/v2/audit", "Hash-chained audit log, one page: the newest limit entries (1 to 200, default 200) before place before, oldest first, with total, next (the before of the preceding page, or null), chain_valid (true: the chain_checked entries checked so far, all of them, hold; false: one was changed or removed; null: some are not checked yet, ask again) and chain_signed (the chains' signed heads were checked too). With Redis it holds the entries of every server process, each process run in its own chain (field chain); in memory mode and the demo, of this process.", None,
     &[("limit", "query", "integer"), ("before", "query", "integer")]),
    ("post", "/api/v2/message", "L-1 lure detector. Scores the text, explains which scam workflow and tactics it matches, and applies the alert-fatigue policy (push only high-risk, deduplicated, capped). Entities in risky messages join a payee watchlist.", Some("MessageIn"), &[]),
    ("get", "/api/v2/messages", "Message history: the last 200 scored messages of this instance, newest first, redacted (identifiers replaced by [PHONE], [UPI] and the like; entities kept as counts), with the message model's description and thresholds. In memory only.", None,
     &[("q", "query", "string"), ("band", "query", "string"), ("limit", "query", "integer")]),
    ("post", "/api/v2/sanctions/screen", "Watchlist name screening. Returns the five closest list entries (name, list_id, program, score in [0, 1]) and hit = best score >= threshold (fitted on validation; matcher v2 and its threshold from research/out/sanctions_eval_v2.json when adopted, else research/out/sanctions_eval.json). The bundled list is fictitious test data; load the real list in deployment.", Some("SanctionsIn"), &[]),
    ("post", "/api/v2/payee/check", "Payee name check (confirmation of payee), against authorised push payment scams. Compares the name the payer entered with the account holder name (from the bank's records; passed in here) using the sanctions matcher v2, and returns verdict (match, close_match with suggested_name, or no_match), score in [0, 1] and a short reason. A name on the wrong account type (account_type given) is at most close_match. Thresholds fitted on validation in research/out/payee_check_eval.json.", Some("PayeeCheckIn"), &[]),
    ("get", "/api/v2/alerts/summary", "How many messages were scored, pushed, or suppressed (and why); how many payments a lure escalated.", None, &[]),
    ("get", "/api/v2/message-model", "Message model evaluation", None, &[]),
    ("get", "/api/v2/ai/status", "AI gateway status: configured or not, providers with a key (names only, never keys), routes per task profile in fallback order, routes dropped at start-up (errors), the capabilities each profile needs, and the model capability registry. ", None, &[]),
    ("post", "/api/v2/ai/copilot", "Copilot: answers a question about the page in view as a server-sent event stream (text/event-stream): meta {run_id, conversation_id, provider, model, model_version, task}, delta {text}, tool_call {id, name, args}, tool_result {id, ok, summary, refs}, statement {id, type, text, sources}, usage, then done {ledger_seq, output_sha256, conversation_id, statements, statements_dropped} or error {kind, message}. Any role; needs X-Nonce. The model reads only through allowlisted GET routes run with the caller's own key, and a statement citing anything those reads did not return is dropped. 503 {ai: not_configured} without a reasoning route. docs/AI.md section 4.", Some("CopilotIn"), &[]),
    ("post", "/api/v2/ai/intel/query", "Natural-language intel query: the model translates the question into a plan of at most 4 reads in a closed schema (endpoint alerts, transactions, graph, cases, investigation, dashboard or stats, with typed and bounded parameters; no paths, no SQL); the server validates it (422 invalid_plan, nothing run), applies the scope, runs the reads with the caller's own key and the model answers from the results. Answer {plan, results_summary, statements [{id, type, text, sources}], statements_dropped, limitations, synthetic, provider, model, run_id, ledger_seq, output_sha256, usage}; statements citing anything the reads did not return are dropped; limitations (written by the server) name data the backend does not store and pages or graph bounds not read. Any role; needs X-Nonce. 503 {ai: not_configured} without a reasoning route. docs/AI.md section 6.", Some("IntelQueryIn"), &[]),
    ("post", "/api/v2/evidence/uploads", "Upload evidence: a PDF, PNG, JPEG or UTF-8 text/CSV file as a multipart `file` field (optional `case_id` field) or as the raw body (optional ?case_id=). The type is decided from the content's magic bytes only (415 unsupported_type, or type_mismatch when the declared Content-Type disagrees); the id is the SHA-256 of the content; stored encrypted (AES-256-GCM) and deleted after RUSETECT_UPLOAD_TTL_DAYS (default 90). 201 with the metadata {sha256, size, media_type, case_id, uploaded_by, uploaded_at, expires_at, backend, label, ledger_seq}; appends evidence_upload (no content) to the ledger. 413 over 8 MB (filesystem and R2) or 4 MB (Redis); on R2 a file up to 25 MB is sent in parts. Analyst or supervisor; X-Nonce. 503 {evidence: not_configured} without storage; 503 upload_key_missing without RUSETECT_UPLOAD_KEY. docs/EVIDENCE_UPLOADS.md.", None, &[("case_id", "query", "string")]),
    ("get", "/api/v2/evidence/uploads", "Files stored for a case (?case_id= required, 422 without a plain id), newest first, at most 200: {configured, limit_bytes, ai_extraction (whether uploads may be sent to an AI provider, RUSETECT_AI_EVIDENCE_UPLOADS), files [metadata, with the last extraction for an analyst or supervisor], more (true when the list was cut), unreadable (files that failed to decrypt)}. Read from the upload store, not the ledger, so it survives a restart. Any role. 200 {configured: false, files: []} without storage; 503 upload_key_missing without RUSETECT_UPLOAD_KEY.", None, &[("case_id", "query", "string")]),
    ("get", "/api/v2/evidence/uploads/{sha256}", "Metadata of one upload; 404 once deleted or expired. Any role.", None, &[("sha256", "path", "string")]),
    ("delete", "/api/v2/evidence/uploads/{sha256}", "Delete an upload and its metadata; appends evidence_delete to the ledger. Supervisor; X-Nonce.", None, &[("sha256", "path", "string")]),
    ("get", "/api/v2/evidence/uploads/{sha256}/content", "The uploaded file as an attachment (Content-Disposition attachment, the detected type, nosniff, a sandbox policy). With Range: bytes=... (one range) 206 and that part of it, 416 when it is not one range inside the file. On Vercel 422 range_required when the answer would pass 4 MB: ask for the file in ranges. Analyst or supervisor.", None, &[("sha256", "path", "string")]),
    ("post", "/api/v2/evidence/uploads/{sha256}/parts/{n}", "Send part n (from 1) of a file too large for one request, as the raw body, at most 4 MB (413). sha256 is the whole file's. A part is kept encrypted for a day, for the sender alone; sending it again replaces it. 201 {sha256, part, size}; 422 bad_part for a number the store's limit does not need. Nothing is listed before complete. Analyst or supervisor; X-Nonce.", None, &[("sha256", "path", "string"), ("n", "path", "integer")]),
    ("post", "/api/v2/evidence/uploads/{sha256}/complete", "Join your parts 1 to `parts` and store the file as an upload in one request does: same checks, answer (201) and evidence_upload ledger entry. 409 part_missing (with the part) when one was not sent by you or is older than a day; 422 hash_mismatch when the parts do not have the SHA-256; 413 over the store's limit. The parts are kept after a 409, a 5xx, a wrong case_id (422) or a wrong content_type (415 type_mismatch), when the call can be repeated, and deleted otherwise. Analyst or supervisor; X-Nonce.", Some("EvidenceCompleteIn"), &[("sha256", "path", "string")]),
    ("post", "/api/v2/ai/evidence/{sha256}/extract", "Ask the multimodal route a question about one upload. Answer {run_id, task, sha256, media_type, label: extracted_unverified, statements [{id, type (fact, model_output, interpretation, recommendation), text, label, citations [{kind: upload, sha256, page, line, quote, verification (verified or location_unverified)}]}], statements_dropped, limitations, provider, model, usage, ledger_seq, output_sha256}. Quotes are checked on the cited PDF page or text line. The file goes only into the user message; no tools are offered. 422 ai_uploads_off for every file, nothing sent, unless RUSETECT_AI_EVIDENCE_UPLOADS is 1 (off by default). 422 ai_route_capability when the routed model lacks pdf or image (registry); 422 pii_unredactable for a PDF or image unless every provider on the route is in RUSETECT_AI_ALLOW_PII; 422 ai_file_too_large over 8 MB. Analyst or supervisor; X-Nonce. 503 without storage or a multimodal route. docs/EVIDENCE_UPLOADS.md.", Some("EvidenceExtractIn"), &[("sha256", "path", "string")]),
    ("post", "/api/v2/ai/reports", "AI report draft on one case (kind case_summary, str_draft, executive_summary or timeline). The model reads through the copilot's allowlisted GET routes (plus upload metadata with the last extraction when RUSETECT_AI_EVIDENCE_UPLOADS is 1), with the caller's own key, and drafts sections of statements typed fact, model_output, interpretation or recommendation; a statement whose sources no read of this report returned is dropped. Answer: the report {report_id, case_id, kind, status: draft, generated_by: llm, banner, sections [{title, statements [{id, type, text, sources, edited_by_human, edits}]}], contradictions [{id, text, sources}], missing_information [{id, text}], statements_dropped, provenance {evidence_packs, case_ledger_seqs, ruleset, models_sha256, uploads (linked to the case), uploads_read (every upload whose details the model read, linked to the case or not), provider, model, model_version, task, generated_at, usage, sources_read (the GET paths read and the ids found in their answers), ai_output}, review, ledger}. Stored for RUSETECT_AI_REPORT_TTL_DAYS (default 90). Analyst or supervisor; X-Nonce. 404 unknown case; 503 {ai: not_configured} without a reasoning route. docs/AI.md section 8.", Some("ReportIn"), &[]),
    ("get", "/api/v2/ai/reports", "The AI reports of a case (?case_id= required, 422 without a plain id), newest first, at most 200, without their text: {reports [{report_id, kind, status, created_by, created_at, updated_at, approved_by}], more (true when the list was cut), ai_uploads (whether uploads may be sent to an AI provider, RUSETECT_AI_EVIDENCE_UPLOADS)}. Analyst or supervisor.", None, &[("case_id", "query", "string")]),
    ("get", "/api/v2/ai/reports/{report_id}", "One AI report, with banner 'AI-generated draft \u{2014} not approved' until it is approved. Analyst or supervisor (it quotes upload extractions); 404 for an unknown or non-plain id.", None, &[("report_id", "path", "string")]),
    ("put", "/api/v2/ai/reports/{report_id}", "Edit the text of statements while the report is a draft: sources stay, each statement is flagged edited_by_human, and each edit appends an ai_report ledger entry (hashes of the text before and after). 409 unless draft; 409 stale_report when expected_updated_at is not the stored updated_at; 404 unknown statement. Analyst or supervisor; X-Nonce.", Some("ReportEditIn"), &[("report_id", "path", "string")]),
    ("post", "/api/v2/ai/reports/{report_id}/request_approval", "The author sends a draft for approval (status pending_approval). 403 not_author for anyone else. Analyst or supervisor; X-Nonce.", None, &[("report_id", "path", "string")]),
    ("post", "/api/v2/ai/reports/{report_id}/approve", "Approve a report pending approval: a different analyst or a supervisor; the author gets 409 same_analyst. Records the approver and appends an ai_report ledger entry; files nothing. 409 stale_report when expected_updated_at is not the stored updated_at; 422 without it. Analyst or supervisor; X-Nonce.", Some("ReportDecisionIn"), &[("report_id", "path", "string")]),
    ("post", "/api/v2/ai/reports/{report_id}/reject", "Reject a report pending approval back to draft: a different analyst or a supervisor; the author gets 409 same_analyst. 409 stale_report and 422 as for approve. Analyst or supervisor; X-Nonce.", Some("ReportDecisionIn"), &[("report_id", "path", "string")]),
    ("get", "/api/v2/ai/reports/{report_id}/export", "The report as an attachment, format json (default) or md, with its provenance block and, until approved, the 'AI-generated draft \u{2014} not approved' banner. PDF is the browser's print. Analyst or supervisor.", None, &[("report_id", "path", "string"), ("format", "query", "string")]),
    ("post", "/api/v2/ai/runs", "Agentic investigation run: the model plans the objective at once (plan: steps of {intent, tool}); the answer is the run (status planned, or failed without a valid plan). Analyst or supervisor; needs X-Nonce. 503 {ai: not_configured} without an investigation route. docs/AI.md section 5.", Some("RunIn"), &[]),
    ("get", "/api/v2/ai/runs/{run_id}", "One run: {run_id, objective, case_id, status, created_by, plan, steps [{n, tool, args, ok, error?, refs}], checkpoints [{id, kind, detail, status, request, decided_by}], summary {statements}, limits, usage, provenance, error}. Any role.", None, &[("run_id", "path", "string")]),
    ("post", "/api/v2/ai/runs/{run_id}/advance", "Run at most 5 model calls or 60 s of a planned or running run, then save it. Reads are allowlisted GETs with the caller's own key; a proposal becomes a pending checkpoint (status awaiting_approval); finish completes the run with source-checked statements. Analyst or supervisor; X-Nonce; 409 when the run cannot advance or another call holds it.", None, &[("run_id", "path", "string")]),
    ("post", "/api/v2/ai/runs/{run_id}/pause", "Pause a planned, running or awaiting_approval run. Analyst or supervisor; X-Nonce.", None, &[("run_id", "path", "string")]),
    ("post", "/api/v2/ai/runs/{run_id}/resume", "Resume a paused run (running, or awaiting_approval while a checkpoint is pending). Analyst or supervisor; X-Nonce.", None, &[("run_id", "path", "string")]),
    ("post", "/api/v2/ai/runs/{run_id}/cancel", "Cancel a run that has not ended. Analyst or supervisor; X-Nonce.", None, &[("run_id", "path", "string")]),
    ("post", "/api/v2/ai/runs/{run_id}/checkpoints/{checkpoint_id}/approve", "Mark a pending proposal approved and return its exact request {method, path, body}. Not executed: the analyst sends it through the normal API with their own key and nonce. Analyst or supervisor; X-Nonce.", None, &[("run_id", "path", "string"), ("checkpoint_id", "path", "string")]),
    ("post", "/api/v2/ai/runs/{run_id}/checkpoints/{checkpoint_id}/reject", "Mark a pending proposal rejected. Analyst or supervisor; X-Nonce.", None, &[("run_id", "path", "string"), ("checkpoint_id", "path", "string")]),
    ("post", "/api/v2/ai/runs/{run_id}/checkpoints/{checkpoint_id}/performed", "Record that the analyst sent an approved proposal: sets performed_at and performed_by and appends an ai_run ledger entry. Executes nothing. Analyst or supervisor; X-Nonce.", None, &[("run_id", "path", "string"), ("checkpoint_id", "path", "string")]),
    ("post", "/api/v2/payments/batch", "Score up to 20,000 payments (sorted by timestamp)", None, &[]),
    ("get", "/api/v2/cases", "Current ring cases", None, &[("limit", "query", "integer")]),
    ("post", "/api/v2/onboard", "L0 onboarding gate for a new account application (Feedzai BAF schema)", Some("ApplicationIn"), &[]),
    ("get", "/api/v2/model-card", "All benchmark numbers", None, &[]),
    ("get", "/api/v2/stats", "Engine counters", None, &[]),
    ("post", "/api/v2/demo/reset", "Clear state, then ingest earlier payments as account history (features only, no scoring).", None, &[("warm", "query", "boolean")]),
    ("post", "/api/v2/demo/next", "Score the next n demo payments. Labels are only used to report accuracy, never by the model.", None, &[("n", "query", "integer")]),
];

pub fn spec() -> Value {
    let mut paths: Map<String, Value> = Map::new();
    for (method, path, summary, body, params) in ROUTES {
        let mut op = json!({"summary": summary.split(". ").next().unwrap_or(summary), "description": summary,
                            "responses": {"200": {"description": "Successful Response", "content": {"application/json": {"schema": {}}}},
                                          "422": {"description": "Validation Error"}}});
        if let Some(b) = body {
            op["requestBody"] = json!({"required": true, "content": {"application/json": {"schema": {"$ref": format!("#/components/schemas/{b}")}}}});
        } else if (*method, *path) == ("post", "/api/v2/evidence/uploads") {
            op["requestBody"] = json!({"required": true, "content": {
                "multipart/form-data": {"schema": {"type": "object", "required": ["file"], "properties": {"file": {"type": "string", "format": "binary"}, "case_id": s("string")}}},
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}}}});
        } else if path.ends_with("/parts/{n}") {
            op["requestBody"] = json!({"required": true, "content": {"application/octet-stream": {"schema": {"type": "string", "format": "binary"}}}});
        } else if *path == "/api/v2/payments/batch" {
            op["requestBody"] = json!({"required": true, "content": {"application/json": {"schema": {"type": "array", "items": {"$ref": "#/components/schemas/PaymentIn"}}}}});
        }
        if !params.is_empty() {
            op["parameters"] = Value::Array(params.iter().map(|(n, at, t)| json!({"name": n, "in": at, "required": *at == "path", "schema": {"type": t}})).collect());
        }
        let entry = paths.entry(path.to_string()).or_insert_with(|| json!({}));
        entry[*method] = op;
    }
    json!({"openapi": "3.1.0", "info": {"title": format!("{NAME} API"), "version": VERSION, "description": crate::description()},
           "paths": paths, "components": {"schemas": schemas()}})
}

/// Swagger UI from jsDelivr, pinned to one release with subresource integrity, so a changed file on the CDN is refused
/// by the browser instead of running on this origin (where the app keeps the analyst key). To upgrade, change the
/// version and both hashes together (`openssl dgst -sha384 -binary FILE | base64` over the npm package's files).
pub const DOCS_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<link type="text/css" rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.32.0/swagger-ui.css"
 integrity="sha384-3nuX7df3EaAoiqLBeyS1Ola0Gpg9ryJKVtarubwfnA1cOH8AWHUdbPSIvEqPZ9VH" crossorigin="anonymous">
<link rel="shortcut icon" href="/favicon.svg">
<title>RuseTect API - Swagger UI</title>
</head>
<body>
<div id="swagger-ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.32.0/swagger-ui-bundle.js"
 integrity="sha384-7xcoc6ZKDFF7Ek627QTC3Bg/K+5Y36NJ8MWAE43D2m6+3Sh9XO3tdsfHhrS8gNIQ" crossorigin="anonymous"></script>
<script src="/assets/js/docs.js"></script>
</body>
</html>
"#;
