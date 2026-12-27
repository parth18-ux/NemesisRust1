//! Analyst review, audit trail and evidence packs (port of service/review.py).
//!
//! * Every assessed payment that needs a human (final decision above Approve) becomes an ALERT with an id.
//! * Analysts act on alerts: release, verify, hold, or approve_block (two different analysts must approve a block).
//!   The model never blocks on its own: "Block + STR draft" is shown as "Hold + recommend block" until then.
//! * Every event is appended to a hash-chained audit log, so an edit to history is detectable.
//! * An evidence pack bundles what the model saw and what people did, with its own content hash.
use crate::pyfmt::{dumps, utc_now_z, HASH_STYLE};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ops::Index;
use std::sync::Arc;

pub const ACTIONS: [&str; 4] = ["approve_block", "hold", "release", "verify"]; // sorted, as Python prints them

/// sha256 of `json.dumps(obj, sort_keys=True, default=str)`
pub fn hash_obj(obj: &Value) -> String {
    hex::encode(Sha256::digest(dumps(obj, HASH_STYLE).as_bytes()))
}

#[derive(Debug)]
pub enum ReviewError {
    NotFound,
    Invalid(String),
}

/// Alerts kept in memory. Beyond it the oldest final (released or blocked) alert is dropped, or the oldest alert when
/// none is final; the hash-chained log is kept whole, since trimming its head would break verify_chain.
pub const MAX_ALERTS: usize = 10_000;

/// Keyed lookup and stable arrival order, with a separate index for final alerts.
#[derive(Default)]
pub struct ReviewAlerts {
    by_id: HashMap<String, u64>,
    /// shared, so a reader takes every alert out of the state lock without copying it
    by_arrival: BTreeMap<u64, (String, Arc<Value>)>,
    final_alerts: BTreeSet<u64>,
    next_arrival: u64,
}

impl ReviewAlerts {
    pub fn contains_key(&self, id: &str) -> bool {
        self.by_id.contains_key(id)
    }

    pub fn get(&self, id: &str) -> Option<&Value> {
        self.by_id.get(id).and_then(|arrival| self.by_arrival.get(arrival)).map(|(_, alert)| &**alert)
    }

    pub fn iter(&self) -> impl DoubleEndedIterator<Item = (&String, &Value)> + ExactSizeIterator {
        self.by_arrival.values().map(|(id, alert)| (id, &**alert))
    }

    pub fn values(&self) -> impl DoubleEndedIterator<Item = &Value> + ExactSizeIterator {
        self.iter().map(|(_, alert)| alert)
    }

    pub fn shared(&self) -> impl DoubleEndedIterator<Item = &Arc<Value>> + ExactSizeIterator {
        self.by_arrival.values().map(|(_, alert)| alert)
    }

    /// Restore or refresh a stored alert. A refresh retains the alert's original position. Beyond MAX_ALERTS the
    /// oldest final alert, else the oldest alert, other than this one is dropped, so restores keep the desk bounded.
    pub fn insert(&mut self, id: String, alert: Value) {
        let arrival = if let Some(&arrival) = self.by_id.get(&id) {
            arrival
        } else {
            let arrival = self.next_arrival;
            self.next_arrival += 1;
            self.by_id.insert(id.clone(), arrival);
            arrival
        };
        self.index_final_status(arrival, alert["status"].as_str());
        self.by_arrival.insert(arrival, (id, Arc::new(alert)));
        self.evict_over_capacity(arrival);
    }

    pub fn remove(&mut self, id: &str) {
        if let Some(&arrival) = self.by_id.get(id) {
            self.remove_at(arrival);
        }
    }

    fn get_mut(&mut self, id: &str) -> Option<&mut Value> {
        let arrival = self.by_id.get(id)?;
        self.by_arrival.get_mut(arrival).map(|(_, alert)| Arc::make_mut(alert))
    }

    fn index_final_status(&mut self, arrival: u64, status: Option<&str>) {
        if matches!(status, Some("released" | "blocked")) {
            self.final_alerts.insert(arrival);
        } else {
            self.final_alerts.remove(&arrival);
        }
    }

    fn note_status(&mut self, id: &str, status: Option<&str>) {
        self.index_final_status(self.by_id[id], status);
    }

    fn remove_at(&mut self, arrival: u64) {
        if let Some((id, _)) = self.by_arrival.remove(&arrival) {
            self.by_id.remove(&id);
            self.final_alerts.remove(&arrival);
        }
    }

    /// Drop alerts beyond MAX_ALERTS, oldest final first, never the one just inserted (`keep`).
    fn evict_over_capacity(&mut self, keep: u64) {
        while self.by_arrival.len() > MAX_ALERTS {
            let Some(oldest) = self.final_alerts.iter().copied().find(|&a| a != keep)
                .or_else(|| self.by_arrival.keys().copied().find(|&a| a != keep)) else { break };
            self.remove_at(oldest);
        }
    }
}

impl<K: AsRef<str>> Index<K> for ReviewAlerts {
    type Output = Value;

    fn index(&self, id: K) -> &Self::Output {
        self.get(id.as_ref()).expect("unknown alert")
    }
}

/// The fields of an audit entry that readers look entries up by; the log and its Redis copy are indexed on them.
pub const INDEXED: [&str; 4] = ["alert_id", "case_id", "event_id", "sha256"];

#[derive(Default)]
pub struct ReviewDesk {
    pub alerts: ReviewAlerts,
    pub log: Vec<Value>,
    /// Random id of this log, inside every entry's hash: the chains of several process runs share one store.
    pub chain: String,
    /// Entries at the start of `log` that the shared store holds; the rest wait to be written there.
    pub saved: usize,
    /// Places in `log` by "field:id" of the [`INDEXED`] fields.
    places: HashMap<String, Vec<usize>>,
    next_id: u64,
    /// Length and last hash of the log prefix [`verify_new`](Self::verify_new) has already checked.
    verified: (usize, String),
}

impl ReviewDesk {
    pub fn new() -> Self {
        ReviewDesk { next_id: 1, chain: format!("{:016x}", rand::random::<u64>()), ..Default::default() }
    }

    pub fn reset(&mut self) {
        *self = Self::new();
    }

    pub fn append(&mut self, event: Value) -> Value {
        let prev = self.log.last().and_then(|e| e["hash"].as_str()).map(String::from).unwrap_or_else(|| "0".repeat(64));
        let mut e = Map::new();
        e.insert("seq".into(), json!(self.log.len() + 1));
        e.insert("chain".into(), json!(self.chain));
        e.insert("at".into(), json!(utc_now_z()));
        if let Value::Object(m) = event {
            e.extend(m);
        }
        e.insert("prev".into(), json!(prev));
        let h = hash_obj(&Value::Object(e.clone()));
        e.insert("hash".into(), json!(h));
        let v = Value::Object(e);
        for (k, id) in INDEXED.iter().filter_map(|k| Some((k, v[k].as_str()?))) {
            self.places.entry(format!("{k}:{id}")).or_default().push(self.log.len());
        }
        self.log.push(v.clone());
        v
    }

    /// The log entries that name any of `ids` ((an [`INDEXED`] field, its id)), oldest first, found by index.
    pub fn entries(&self, ids: &[(&str, &str)]) -> Vec<Value> {
        let places: BTreeSet<usize> = ids.iter().filter_map(|(k, id)| self.places.get(&format!("{k}:{id}"))).flatten().copied().collect();
        places.into_iter().filter_map(|i| self.log.get(i)).filter(|e| names(e, ids)).cloned().collect()
    }

    /// Open an alert for an assessed payment (None when the final decision is Approve).
    pub fn open_alert(&mut self, payment_in: &Map<String, Value>, assessed: &Value) -> Option<Value> {
        let fd = assessed["final_decision"].as_str().unwrap_or("Approve");
        if fd == "Approve" {
            return None;
        }
        let aid = format!("A{:05}", self.next_id);
        self.next_id += 1;
        self.open_alert_as(aid, payment_in, assessed)
    }

    /// [`open_alert`](Self::open_alert) under a caller-chosen id (the live ingest path uses a store-wide sequence, so
    /// ids from several server instances do not collide).
    pub fn open_alert_as(&mut self, aid: String, payment_in: &Map<String, Value>, assessed: &Value) -> Option<Value> {
        let fd = assessed["final_decision"].as_str().unwrap_or("Approve");
        if fd == "Approve" || fd == crate::engine::NOT_SCORED {
            return None;
        }
        let shown = if fd == "Block + STR draft" { "Hold + recommend block" } else { fd };
        let payment: Map<String, Value> = ["timestamp", "from_bank", "from_account", "to_bank", "to_account", "amount_paid", "payment_currency", "payment_format"]
            .iter().map(|k| (k.to_string(), payment_in.get(*k).cloned().unwrap_or(Value::Null))).collect();
        let inputs_hash = hash_obj(&Value::Object(payment.clone()));
        let a = json!({"alert_id": aid, "status": "open", "shown_decision": shown, "payment": payment, "assessed": assessed,
                       "actions": [], "block_approvals": []});
        self.alerts.insert(aid.clone(), a.clone());
        self.append(json!({"type": "alert_opened", "alert_id": aid, "decision": shown, "context_band": assessed["context_band"],
                           "ruleset": assessed["context"]["ruleset"], "inputs_hash": inputs_hash}));
        Some(a)
    }

    /// Replace the stored assessment (the API finishes the result object after opening the alert).
    pub fn set_assessed(&mut self, alert_id: &str, assessed: Value) {
        if let Some(a) = self.alerts.get_mut(alert_id) {
            a["assessed"] = assessed;
        }
    }

    pub fn act(&mut self, alert_id: &str, analyst: &str, action: &str, note: &str) -> Result<Value, ReviewError> {
        if !self.alerts.contains_key(alert_id) {
            return Err(ReviewError::NotFound);
        }
        if !ACTIONS.contains(&action) {
            return Err(ReviewError::Invalid(format!("action must be one of ['{}']", ACTIONS.join("', '"))));
        }
        if analyst.is_empty() {
            return Err(ReviewError::Invalid("analyst id is required".into()));
        }
        let a = self.alerts.get_mut(alert_id).unwrap();
        if a["status"] == "blocked" || a["status"] == "released" {
            return Err(ReviewError::Invalid("alert is final".into()));
        }
        if action == "approve_block" {
            let appr = a["block_approvals"].as_array_mut().unwrap();
            if appr.iter().any(|x| x == analyst) {
                return Err(ReviewError::Invalid("four-eyes: the same analyst cannot approve a block twice".into()));
            }
            appr.push(json!(analyst));
            let n = appr.len();
            a["status"] = json!(if n >= 2 { "blocked" } else { "block_pending_second_approval" });
        } else {
            a["block_approvals"] = json!([]); // a later block needs two fresh approvals
            a["status"] = json!(match action {
                "release" => "released",
                "verify" => "customer_verification",
                _ => "held",
            });
        }
        a["actions"].as_array_mut().unwrap().push(json!({"analyst": analyst, "action": action, "note": note}));
        let out = a.clone();
        self.alerts.note_status(alert_id, out["status"].as_str());
        self.append(json!({"type": "analyst_action", "alert_id": alert_id, "analyst": analyst, "action": action, "status": out["status"]}));
        Ok(out)
    }

    /// Customer and system events (pause screen answer, re-verification, duress hold, consortium publish).
    pub fn system_event(&mut self, alert_id: &str, status: &str, actor: &str, detail: &str, set_status: bool) -> Result<Value, ReviewError> {
        let a = self.alerts.get_mut(alert_id).ok_or(ReviewError::NotFound)?;
        if set_status && a["status"] != "blocked" {
            a["status"] = json!(status);
        }
        a["actions"].as_array_mut().unwrap().push(json!({"analyst": actor, "action": status, "note": detail}));
        let out = a.clone();
        if set_status {
            self.alerts.note_status(alert_id, out["status"].as_str());
        }
        self.append(json!({"type": "event", "alert_id": alert_id, "actor": actor, "action": status, "status": out["status"]}));
        Ok(out)
    }

    /// Case-work fields of an alert (assignee, priority, state, sla_due) and analyst comments. They live under
    /// `workflow` and never touch `status`: the decision on the payment stays with [`act`](Self::act) and its four-eyes
    /// rule. The change is recorded in the alert's actions and in the ledger (a comment by its hash only).
    pub fn triage(&mut self, alert_id: &str, analyst: &str, changes: Map<String, Value>, comment: &str) -> Result<Value, ReviewError> {
        let a = self.alerts.get_mut(alert_id).ok_or(ReviewError::NotFound)?;
        if !a["workflow"].is_object() {
            a["workflow"] = json!({});
        }
        for (k, v) in &changes {
            a["workflow"][k.as_str()] = v.clone();
        }
        a["actions"].as_array_mut().unwrap().push(json!({"analyst": analyst, "action": if changes.is_empty() { "comment" } else { "triage" },
                                                         "note": comment, "changes": changes, "at": utc_now_z()}));
        let out = a.clone();
        let mut e = json!({"type": "alert_triage", "alert_id": alert_id, "analyst": analyst, "changes": changes});
        if !comment.is_empty() {
            e["comment_hash"] = json!(hash_obj(&json!(comment)));
        }
        self.append(e);
        Ok(out)
    }

    pub fn set_field(&mut self, alert_id: &str, k: &str, v: Value) {
        if let Some(a) = self.alerts.get_mut(alert_id) {
            let status = (k == "status").then(|| v.as_str().map(str::to_owned));
            a[k] = v;
            if let Some(status) = status {
                self.alerts.note_status(alert_id, status.as_deref());
            }
        }
    }

    /// Full check of the chain from its first entry (tests, and any caller that must see an edit to an old entry).
    pub fn verify_chain(&self) -> bool {
        let mut prev = "0".repeat(64);
        self.log.iter().all(|e| entry_ok(e, &mut prev))
    }

    /// The chain check of GET /v2/audit: re-hashes only the entries appended since the last successful call. The checked
    /// prefix is remembered by its length and last hash; when the log no longer holds that hash there (a truncate, a
    /// reset, an edit of that entry) the check starts again from the first entry. An edit inside the checked prefix is
    /// found by the full [`verify_chain`](Self::verify_chain).
    pub fn verify_new(&mut self) -> bool {
        let (n, h) = &self.verified;
        let (n, mut prev) = match n.checked_sub(1).map(|i| self.log.get(i).and_then(|e| e["hash"].as_str())) {
            Some(Some(x)) if x == h => (*n, h.clone()),
            _ => (0, "0".repeat(64)),
        };
        if !self.log[n..].iter().all(|e| entry_ok(e, &mut prev)) {
            return false;
        }
        self.verified = (self.log.len(), prev);
        true
    }

    /// The evidence pack of an alert, from this desk's alerts and log.
    pub fn evidence(&self, alert_id: &str) -> Option<Value> {
        let a = self.alerts.get(alert_id)?;
        Some(evidence_pack(a, linked_alerts(a, self.alerts.values()), self.entries(&[("alert_id", alert_id)]), vec![]))
    }
}

/// The entry names one of `ids`.
pub fn names(e: &Value, ids: &[(&str, &str)]) -> bool {
    ids.iter().any(|(k, id)| e[*k] == *id)
}

/// The ids of the alerts among `alerts` that share an account with `a`.
pub fn linked_alerts<'a>(a: &Value, alerts: impl Iterator<Item = &'a Value>) -> Vec<Value> {
    fn accts(x: &Value) -> [&Value; 2] {
        let p = &x["payment"];
        [&p["from_account"], &p["to_account"]]
    }
    let mine = accts(a);
    alerts.filter(|b| accts(b).iter().any(|x| mine.contains(x)) && b["alert_id"] != a["alert_id"]).map(|b| b["alert_id"].clone()).collect()
}

/// The evidence pack of alert `a`: `linked` its [`linked_alerts`], `audit` the entries that name it, `refused` the places
/// in the stored log of entries that name it and were changed or are gone.
pub fn evidence_pack(a: &Value, linked: Vec<Value>, audit: Vec<Value>, refused: Vec<u64>) -> Value {
    // entries a later void entry names (by hash) did not stand: the pack lists them (signed with it), entries stay as hashed.
    // By hash too: entries of several process runs can share a seq
    let voids: Vec<&Value> = audit.iter().filter_map(|e| e["voids"].as_array()).flatten().collect();
    let voided: Vec<&Value> = audit.iter().filter(|e| voids.contains(&&e["hash"])).collect();
    let mut pack = json!({"alert": a, "linked_alerts": linked, "audit_entries": audit,
                          "disclaimer": "Draft for compliance review. Risk points are rule outputs, not fraud probabilities."});
    if !voided.is_empty() {
        pack["voided_seqs"] = voided.iter().map(|e| e["seq"].clone()).collect();
        pack["voided_hashes"] = voided.iter().map(|e| e["hash"].clone()).collect();
    }
    if !refused.is_empty() {
        pack["refused_audit_entries"] = json!(refused);
    }
    let h = hash_obj(&pack);
    pack["pack_hash"] = json!(h);
    pack
}

/// The hash in `e` matches its body.
pub fn hash_ok(e: &Value) -> bool {
    let mut body = e.as_object().cloned().unwrap_or_default();
    let h = body.shift_remove("hash");
    h.as_ref().and_then(|x| x.as_str()) == Some(hash_obj(&Value::Object(body)).as_str())
}

/// True when `e` chains to `prev` and its hash matches its body; `prev` becomes its hash.
pub fn entry_ok(e: &Value, prev: &mut String) -> bool {
    if e["prev"].as_str() != Some(prev.as_str()) || !hash_ok(e) {
        return false;
    }
    *prev = e["hash"].as_str().unwrap_or_default().to_string();
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evidence_lists_voided_entries() {
        let mut d = ReviewDesk::new();
        d.alerts.insert("A1".into(), json!({"alert_id": "A1", "payment": {}, "actions": []}));
        let lost = d.append(json!({"type": "analyst_action", "alert_id": "A1"}));
        d.append(json!({"type": "alert_action_void", "alert_id": "A1", "voids": [lost["hash"]]}));
        let pack = d.evidence("A1").unwrap();
        assert_eq!((&pack["voided_seqs"], &pack["voided_hashes"]), (&json!([1]), &json!([lost["hash"]])));
        assert_eq!(d.log.len(), 2, "nothing is removed");
    }

    #[test]
    fn entries_are_found_by_alert_case_or_event_in_log_order() {
        let mut d = ReviewDesk::new();
        d.append(json!({"type": "a", "alert_id": "A1", "event_id": "e1"}));
        d.append(json!({"type": "b", "alert_id": "A2"}));
        d.append(json!({"type": "c", "case_id": "A1"}));
        d.append(json!({"type": "d", "event_id": "e1"}));
        let types = |ids: &[(&str, &str)]| d.entries(ids).iter().map(|e| e["type"].as_str().unwrap().to_string()).collect::<String>();
        assert_eq!((types(&[("alert_id", "A1")]), types(&[("event_id", "e1"), ("alert_id", "A1")]), types(&[("case_id", "A1")])),
                   ("a".into(), "ad".into(), "c".into()), "each entry once, and a case id is not an alert id");
        assert!(types(&[("alert_id", "none")]).is_empty());
    }

    #[test]
    fn tampering_breaks_the_chain() {
        let mut d = ReviewDesk::new();
        d.append(json!({"type": "x"}));
        d.append(json!({"type": "y"}));
        assert!(d.verify_chain());
        d.log[0]["type"] = json!("edited");
        assert!(!d.verify_chain());
    }

    #[test]
    fn verify_new_checks_new_entries_and_restarts_after_truncate_and_reset() {
        let mut d = ReviewDesk::new();
        d.append(json!({"type": "x"}));
        d.append(json!({"type": "y"}));
        assert!(d.verify_new());
        assert_eq!(d.verified.0, 2, "the checked prefix is cached");
        d.append(json!({"type": "z"}));
        d.log[2]["type"] = json!("edited");
        assert!(!d.verify_new(), "a changed new entry is found");
        assert!(!d.verify_new(), "and stays found");
        // a raw truncate and re-append under the cached length: the cached hash no longer sits there, so it starts over
        d.log.truncate(1);
        d.append(json!({"type": "v"}));
        d.log[0]["type"] = json!("edited");
        assert!(!d.verify_new(), "the restart re-checks from the first entry");
        d.reset();
        assert_eq!(d.verified.0, 0);
        d.append(json!({"type": "x"}));
        assert!(d.verify_new() && d.verify_chain());
    }

    #[test]
    fn alerts_are_capped_evicting_final_ones_first() {
        let mut d = ReviewDesk::new();
        let hold = json!({"final_decision": "Hold"});
        for _ in 0..MAX_ALERTS {
            d.open_alert(&Map::new(), &hold);
        }
        d.act("A00005", "analyst", "release", "").unwrap();
        d.open_alert(&Map::new(), &hold);
        assert_eq!(d.alerts.iter().len(), MAX_ALERTS);
        assert!(!d.alerts.contains_key("A00005") && d.alerts.contains_key("A00001"), "the final alert goes first");
        d.open_alert(&Map::new(), &hold);
        assert!(!d.alerts.contains_key("A00001") && d.verify_chain(), "then the oldest; the log stays whole");
    }

    #[test]
    fn restoring_evicted_alerts_keeps_the_desk_capped() {
        let mut d = ReviewDesk::new();
        let hold = json!({"final_decision": "Hold"});
        for _ in 0..MAX_ALERTS + 3 {
            d.open_alert(&Map::new(), &hold);
        }
        assert!(!d.alerts.contains_key("A00001"));
        d.act("A00010", "analyst", "release", "").unwrap();
        // a live read restores evicted alerts from the store, as live::with_alert does
        for id in ["A00001", "A00002", "A00003"] {
            d.alerts.insert(id.into(), json!({"alert_id": id, "status": "released"}));
            assert!(d.alerts.contains_key(id), "the restored alert stays for the caller");
            assert_eq!(d.alerts.iter().len(), MAX_ALERTS);
        }
        assert!(!d.alerts.contains_key("A00010"), "the oldest final alert went first");
    }

    #[test]
    fn restoring_and_removing_alerts_keeps_eviction_in_arrival_order() {
        let mut d = ReviewDesk::new();
        for i in 0..MAX_ALERTS {
            d.alerts.insert(format!("stored-{i}"), json!({"status": "open"}));
        }
        d.alerts.insert("stored-5".into(), json!({"status": "blocked"}));
        d.alerts.insert("stored-2".into(), json!({"status": "released"}));
        d.alerts.insert("stored-3".into(), json!({"status": "released"}));
        d.set_field("stored-2", "status", json!("open"));
        d.alerts.remove("stored-3");
        d.alerts.insert("stored-3".into(), json!({"status": "released"}));
        let hold = json!({"final_decision": "Hold"});
        d.open_alert(&Map::new(), &hold);
        assert!(!d.alerts.contains_key("stored-5"));
        assert!(d.alerts.contains_key("stored-2"));
        assert_eq!(d.alerts.iter().rev().nth(1).unwrap().0, "stored-3");
        d.open_alert(&Map::new(), &hold);
        assert!(!d.alerts.contains_key("stored-3"));
        assert_eq!(d.alerts.iter().next().unwrap().0, "stored-0");
    }
}
