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
/// none is final.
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

/// Entries of the log that stay in memory after the shared store has them. A failover that loses more of this process's
/// newest entries than these loses them for good.
pub const TAIL: usize = 10_000;

/// (chain, seq, hash) of an entry, as [`ReviewDesk::append`] returned it.
pub type EntryId = (String, usize, String);

#[derive(Default)]
pub struct ReviewDesk {
    pub alerts: ReviewAlerts,
    /// The newest entries: all of them without a shared store, else those it does not hold yet and [`TAIL`] before them.
    pub log: Vec<Value>,
    /// Random id of this log, inside every entry's hash: the chains of several process runs share one store.
    pub chain: String,
    /// Seq of the last entry that the shared store holds; the later ones wait to be written there.
    pub saved: usize,
    /// Seq and hash of the last entry dropped from the start of `log`.
    cut: (usize, String),
    /// Seqs of the entries in `log` by "field:id" of the [`INDEXED`] fields.
    places: HashMap<String, Vec<usize>>,
    next_id: u64,
    /// Seq and hash of the last entry [`verify_new`](Self::verify_new) has already checked.
    verified: (usize, String),
    /// The chains this log had before [`restart_chain`](Self::restart_chain), and how many entries of each the store kept.
    earlier: Vec<(String, usize)>,
    /// Hash of an entry -> its copy in the chain that followed.
    moved: HashMap<String, EntryId>,
}

impl ReviewDesk {
    pub fn new() -> Self {
        ReviewDesk { next_id: 1, chain: new_chain(), cut: no_entry(), ..Default::default() }
    }

    pub fn reset(&mut self) {
        *self = Self::new();
    }

    /// Entries this chain has, with those dropped from `log`: the seq of the last one.
    pub fn total(&self) -> usize {
        self.cut.0 + self.log.len()
    }

    /// The hash of entry `seq` when it is in `log` or is the last one dropped.
    pub fn hash_of(&self, seq: usize) -> Option<&str> {
        match seq.checked_sub(self.cut.0)? {
            0 => Some(&self.cut.1),
            i => self.log.get(i - 1)?["hash"].as_str(),
        }
    }

    /// The entries of `log` after entry `seq`.
    pub fn after(&self, seq: usize) -> &[Value] {
        self.log.get(seq.saturating_sub(self.cut.0)..).unwrap_or_default()
    }

    pub fn append(&mut self, event: Value) -> Value {
        let (seq, prev) = (self.total() + 1, self.hash_of(self.total()).unwrap_or_default().to_string());
        let mut e = Map::new();
        e.insert("seq".into(), json!(seq));
        e.insert("chain".into(), json!(self.chain));
        e.insert("at".into(), json!(utc_now_z()));
        if let Value::Object(m) = event {
            e.extend(m);
        }
        e.insert("prev".into(), json!(prev));
        let h = hash_obj(&Value::Object(e.clone()));
        e.insert("hash".into(), json!(h));
        let v = Value::Object(e);
        for k in index_keys(&v) {
            self.places.entry(k).or_default().push(seq);
        }
        self.log.push(v.clone());
        v
    }

    /// The store holds the first `have` entries of this chain. Those older than [`TAIL`] leave the memory; an entry that is
    /// not stored never does. A store that lost entries which are no longer here either gets a new chain.
    pub fn stored(&mut self, have: usize) {
        if have < self.cut.0 {
            return self.restart_chain(have);
        }
        self.saved = have.min(self.total());
        let n = self.saved.saturating_sub(self.cut.0 + TAIL);
        if n == 0 {
            return;
        }
        let seq = self.cut.0 + n;
        self.cut = (seq, self.hash_of(seq).unwrap_or_default().to_string());
        for k in self.log.drain(..n).flat_map(|e| index_keys(&e).collect::<Vec<_>>()) {
            if let Some(seqs) = self.places.get_mut(&k) {
                seqs.retain(|s| *s > seq);
                if seqs.is_empty() {
                    self.places.remove(&k);
                }
            }
        }
    }

    /// The entries between the first `have` and `log` are lost, so nothing can follow the stored ones. A new chain says so
    /// in its first entry and takes the entries of `log`, each with the id it had (`was`).
    fn restart_chain(&mut self, have: usize) {
        let lost = self.cut.0 - have;
        let log = std::mem::take(&mut self.log);
        let old = std::mem::replace(&mut self.chain, new_chain());
        self.places.clear();
        (self.saved, self.cut, self.verified) = (0, no_entry(), Default::default());
        self.append(json!({"type": "audit_chain_restarted", "after_chain": old, "entries_kept": have, "entries_lost": lost}));
        self.earlier.push((old, have));
        for mut e in log {
            let (Some(was), Some(m)) = (entry_id(&e), e.as_object_mut()) else { continue };
            for k in ["seq", "chain", "prev", "hash"] {
                m.shift_remove(k);
            }
            m.insert("was".into(), json!({"chain": was.0, "seq": was.1, "hash": was.2}));
            // a void entry goes on naming the entries it voids
            for i in 0..m.get("voids").and_then(Value::as_array).map_or(0, Vec::len) {
                if let Some((_, seq, hash)) = m["voids"][i].as_str().and_then(|h| self.moved.get(h)).cloned() {
                    m["voids"][i] = json!(hash);
                    m["voided_seqs"][i] = json!(seq);
                }
            }
            let e = self.append(e);
            self.moved.extend(entry_id(&e).map(|id| (was.2, id)));
        }
    }

    /// Where the entry `id` stands now: as it is, or its copy in a later chain. None after a reset, or when it was lost.
    pub fn standing(&self, id: &EntryId) -> Option<EntryId> {
        let mut id = id;
        while let Some(copy) = self.moved.get(&id.2) {
            id = copy;
        }
        let (chain, seq, hash) = id;
        let here = if *chain == self.chain { *seq <= self.cut.0 || self.hash_of(*seq) == Some(hash) }
            else { self.earlier.iter().any(|(c, kept)| c == chain && seq <= kept) };
        here.then(|| id.clone())
    }

    /// This log wrote the entry: it is of its chain, or of one it had before.
    pub fn wrote(&self, e: &Value) -> bool {
        e["chain"] == self.chain || self.earlier.iter().any(|(c, _)| e["chain"] == *c)
    }

    /// The log entries that name any of `ids` ((an [`INDEXED`] field, its id)), oldest first, found by index.
    pub fn entries(&self, ids: &[(&str, &str)]) -> Vec<Value> {
        let places: BTreeSet<usize> = ids.iter().filter_map(|(k, id)| self.places.get(&format!("{k}:{id}"))).flatten().copied().collect();
        places.into_iter().filter_map(|seq| self.log.get(seq.checked_sub(self.cut.0 + 1)?)).filter(|e| names(e, ids)).cloned().collect()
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

    /// Full check of the chain from the first entry in memory (tests, and any caller that must see an edit to an old entry).
    /// The first one must follow the last one dropped; those are in the store, which GET /v2/audit reads and checks itself.
    pub fn verify_chain(&self) -> bool {
        let mut prev = self.cut.1.clone();
        self.log.iter().all(|e| entry_ok(e, &mut prev))
    }

    /// The chain check of GET /v2/audit: re-hashes only the entries appended since the last successful call. The checked
    /// prefix is remembered by its last seq and hash; when the log no longer holds that hash there (a truncate, a
    /// reset, an edit of that entry) the check starts again from the first entry in memory. An edit inside the checked prefix is
    /// found by the full [`verify_chain`](Self::verify_chain).
    pub fn verify_new(&mut self) -> bool {
        let (seq, mut prev) = if self.hash_of(self.verified.0) == Some(&self.verified.1) { &self.verified } else { &self.cut }.clone();
        if !self.after(seq).iter().all(|e| entry_ok(e, &mut prev)) {
            return false;
        }
        self.verified = (self.total(), prev);
        true
    }

    /// The evidence pack of an alert, from this desk's alerts and log.
    pub fn evidence(&self, alert_id: &str) -> Option<Value> {
        let a = self.alerts.get(alert_id)?;
        Some(evidence_pack(a, linked_alerts(a, self.alerts.values()), self.entries(&[("alert_id", alert_id)]), vec![]))
    }
}

fn new_chain() -> String {
    format!("{:016x}", rand::random::<u64>())
}

/// What the first entry of a chain follows.
fn no_entry() -> (usize, String) {
    (0, "0".repeat(64))
}

pub fn entry_id(e: &Value) -> Option<EntryId> {
    Some((e["chain"].as_str()?.into(), e["seq"].as_u64()? as usize, e["hash"].as_str()?.into()))
}

/// "field:id" for each [`INDEXED`] field of the entry.
fn index_keys(e: &Value) -> impl Iterator<Item = String> + '_ {
    INDEXED.iter().filter_map(|k| Some(format!("{k}:{}", e[k].as_str()?)))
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

    fn desk_of(n: usize) -> ReviewDesk {
        let mut d = ReviewDesk::new();
        for i in 1..=n {
            d.append(json!({"type": "note", "alert_id": format!("A{i}"), "case_id": "C"}));
        }
        d
    }

    #[test]
    fn only_stored_entries_older_than_the_tail_leave_the_memory() {
        let mut d = desk_of(TAIL + 5);
        let first = d.log[0].clone();
        d.stored(TAIL);
        assert_eq!((d.log.len(), d.saved), (TAIL + 5, TAIL), "the tail is whole and the rest is not stored yet");
        assert!(d.verify_new());
        d.stored(TAIL + 3);
        assert_eq!((d.log.len(), d.total(), d.saved), (TAIL + 2, TAIL + 5, TAIL + 3));
        assert_eq!((d.log[0]["seq"].clone(), d.after(d.saved).len(), d.after(0).len()), (json!(4), 2, TAIL + 2));
        assert_eq!((d.places.len(), d.places["case_id:C"].len()), (TAIL + 3, TAIL + 2), "the index shrinks with the log");
        assert_eq!((d.entries(&[("alert_id", "A3")]).len(), d.entries(&[("alert_id", "A4")])[0]["seq"].clone()), (0, json!(4)));
        // the chain goes on over the cut, and the first entry in memory must follow the last one dropped
        let e = d.append(json!({"type": "x"}));
        assert_eq!((&e["seq"], &e["prev"]), (&json!(TAIL + 6), &d.log[TAIL + 1]["hash"]));
        assert!(d.verify_new() && d.verify_chain());
        d.log.remove(0);
        d.verified = Default::default();
        assert!(!d.verify_chain() && !d.verify_new());
        // a dropped entry still stands, and one of another log does not
        let id = entry_id(&first).unwrap();
        assert_eq!(d.standing(&id), Some(id.clone()));
        assert_eq!(d.standing(&("other".into(), id.1, id.2)), None);
    }

    #[test]
    fn a_store_that_lost_dropped_entries_gets_a_new_chain() {
        let mut d = desk_of(TAIL + 5);
        let voided = d.append(json!({"type": "analyst_action", "alert_id": "V"}));
        d.append(json!({"type": "alert_action_void", "alert_id": "V", "voided_seqs": [voided["seq"]], "voids": [voided["hash"]]}));
        let (old, kept, lost, moved) = (d.chain.clone(), entry_id(&d.log[1]).unwrap(), entry_id(&d.log[3]).unwrap(), entry_id(&voided).unwrap());
        d.stored(TAIL + 5);
        d.stored(5);
        assert_eq!((&d.chain, d.saved), (&old, 5), "nothing dropped is lost: the same chain is stored again from there");
        d.stored(2);
        assert_ne!(d.chain, old);
        assert_eq!((d.log.len(), d.total(), d.saved), (TAIL + 3, TAIL + 3, 0), "the new chain's first entry, then all that was in memory, to be stored");
        let first = &d.log[0];
        assert_eq!((&first["type"], &first["after_chain"], &first["entries_kept"], &first["entries_lost"]), (&json!("audit_chain_restarted"), &json!(old), &json!(2), &json!(3)));
        assert_eq!((&d.log[1]["was"]["seq"], &d.log[1]["was"]["chain"], &d.log[1]["alert_id"]), (&json!(6), &json!(old), &json!("A6")));
        assert!(d.verify_chain() && d.verify_new() && d.wrote(&voided));
        // the void entry names the copy, and so does whoever still holds the old id
        let of_v = d.entries(&[("alert_id", "V")]);
        assert_eq!((&of_v[1]["voids"][0], &of_v[1]["voided_seqs"][0]), (&of_v[0]["hash"], &of_v[0]["seq"]));
        assert_eq!((d.standing(&moved), d.standing(&kept), d.standing(&lost)), (entry_id(&of_v[0]), Some(kept.clone()), None));
        // and once more: the copies move on
        d.stored(d.total());
        d.append(json!({"type": "x"}));
        d.stored(d.total());
        d.stored(0);
        let of_v = d.entries(&[("alert_id", "V")]);
        assert_eq!((d.standing(&moved), &of_v[1]["voids"][0]), (entry_id(&of_v[0]), &of_v[0]["hash"]));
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
