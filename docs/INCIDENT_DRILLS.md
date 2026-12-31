# Incident drills

Backlog row S-09. Part 1 is a script for a talk-through exercise (a "tabletop"). **It has not been held.** Part 2 lists the technical
drills that were run, from their result files. The commands are in [RUNBOOK.md](RUNBOOK.md); this page names the section to open.

## 1. Tabletop script

### How to run it

- People: one leads and reads the events aloud, one decides (the accountable maintainer), one writes times and decisions. In a pilot, also
  the bank's technical contact and fraud-risk owner. One person may not play all roles.
- Plan about one hour for each scenario. Touch no real system. Open the RUNBOOK and follow it as written. If a step is unclear, write that down.
- Read one event, wait for the decision, then read the next one.
- Afterwards fill in the record. Every lesson gets an owner and a date.

Before the first exercise, fill in this list. An empty line is itself a finding.

| Question | Answer |
|---|---|
| Accountable maintainer, and a deputy | |
| Who may rotate keys, roll back and stop the service | |
| Who tells the bank, and by which channel if email is down | |
| Who decides on reports to an authority (the bank, with its specialist: [GOVERNANCE.md](GOVERNANCE.md#4-rules-that-may-apply)) | |
| Where incident notes and copies of evidence are kept | |

### Scenario A: a key has leaked

Events: (1) An analyst's API key is found in a shared chat. It may have been there for two weeks. (2) The audit log shows a review
under that analyst's name at night. The analyst did not do it. (3) The same chat also has the signing key of the server.

| Step | What to do and to ask | RUNBOOK |
|---|---|---|
| Detect | How did we hear of it? Nothing raises an alarm for a valid key used by the wrong person. Which entries in `GET /api/v2/audit` carry the analyst's name? What was only read leaves no trace: say so | 0, 4 |
| Contain | Stop the leaked key in front of the server, without a restart. Save every audit page and check `audit.unsaved`. Only then add a replacement key, remove the leaked one, change the signing key and restart every server. Check that the old key gets `401`. On Vercel, protect the old deployments; delete none yet. Ask: do we run without Redis, so that a restart erases the log? What if we cannot block in front? | 4 |
| Communicate | Tell the bank: which data the role could read, since when, what is certain and what is not. Tell everyone who checks our signatures from which time the old signing key proves nothing | 6 |
| Recover | A second analyst checks every action made with the key. Compare doubtful evidence packs with the server's own data | 4, 6 |
| Discuss | A second analyst must agree before a payment is blocked. Would that have helped if one person held two keys? (G-24) | |

Done when: the old key is refused on every server, each doubtful action has a decision by a named person, and the holders of the public key are informed.

### Scenario B: an audit record was changed in Redis

Events: (1) The watcher says that the audit log fails its check. (2) There was no restore, failover or key change this week. (3) One entry of a blocked payment differs from last week's backup. (4) A colleague proposes to "just restore the backup".

| Step | What to do and to ask | RUNBOOK |
|---|---|---|
| Detect | `chain_valid: false`. First rule out the harmless causes: a restore, a failover, a missing earlier public key | 5 (audit log) |
| Contain | Copy the Redis data before anything else. Do not restart a server while `audit.unsaved` is above 0. Find out who can write to Redis, then change its password | 5, 4 |
| Communicate | Tell the bank that the log cannot be relied on for a named period. Do not say who did it before there is proof | 6 |
| Recover | Compare with the last backup and its noted `total`. Decide with the bank: keep the broken log as evidence and go on, or restore. A restore loses everything since the backup, so copy the current Redis first. `chain_valid` stays `false` if nothing is restored, and that is right | 5 |
| Discuss | A person with Redis access and the signing key can rewrite the log unseen, and so can an old copy of all of it (T-10). Where would we keep a copy that this person cannot reach? | |

Done when: a copy of the evidence is safe, the changed entries are listed, access is closed, and the bank has agreed how to go on.

### Scenario C: wrong decisions after a model or data change

Events: (1) One day after a deployment, analysts report far more holds than usual. (2) `/api/v2/drift` says `alert`. (3) The bank says that it also changed the currency field in its feed that day. (4) It asks which payments were judged wrongly.

| Step | What to do and to ask | RUNBOOK |
|---|---|---|
| Detect | Is it the model, the data or both? Compare `commit` and `models_sha256` in `/api/health` with the last good record. Read the reasons for the drift | 7, 10 |
| Contain | Model: roll back. Data: ask the sender to stop and keep its events. In a pilot nothing acts on the score; check that this is still true. Do not change thresholds on live traffic | 5, 7, 10 |
| Communicate | Tell the fraud-risk owner the period, the kind of error, and that the answers of that period are not reliable | 6, 7 |
| Recover | List the payments of the period and let analysts judge them again. A payment sent again gets its **old** answer. Wrong data also stays in the account history | 10 (wrong decisions) |
| Discuss | A decision record does not name the model that made it. How sure are we about the start and the end of the period? | |

Done when: the good model or feed is confirmed by hash or by a test event, every hold and block of the period has a new human decision, and the period is marked in the pilot's evaluation.

### Record (copy it for each exercise, leave it empty until then)

| Field | Value |
|---|---|
| Scenario, and commit of the RUNBOOK used | |
| Date, start and end time (UTC) | |
| People and roles | |
| Time to: detect / contain / first message / recover | |
| Decisions made, and by whom | |
| RUNBOOK steps that were wrong, missing or unclear | |
| Lessons, each with an owner and a date | |
| Next exercise | |

## 2. Technical drills that were run

All ran on one machine with local servers and synthetic payments. A script made the fault and checked the result. **No person had to notice
anything, decide or inform anybody**, so none of them is an incident exercise. The numbers are in the files.

| Drill | Result committed | Result file | Result in the file | Not covered |
|---|---|---|---|---|
| Watcher: drift, Redis killed, server stopped, other model file, audit entries that cannot be stored | 31 December 2026 | [monitoring_drill.json](../results/monitoring_drill.json) | `pass` true | Vercel, Upstash, messages to a person, how fast real drift is found |
| Deployment and rollback, alert index on and off, failover to a replica, a Redis that takes no writes | 30 December 2026 | [recovery_rehearsal.json](../results/recovery_rehearsal.json) | `pass` true | Two builds at once, `vercel rollback`, automatic failover, the time people need |
| Backup and restore of Redis: signatures, alerts, audit log | 27 December 2026 | [standalone_restore.json](../results/standalone_restore.json) | `pass` true | A changed or stolen backup, a restore on another machine, an agreed recovery time |
| Model swap and rollback by file hash | 5 December 2026 | [model_rollback_rehearsal.json](../results/model_rollback_rehearsal.json) | `status` passed | A really different model (B is a marked copy of A), review of past decisions |
| Pilot feed: send, and send again | 22 November 2026 | [pilot_rehearsal.json](../results/pilot_rehearsal.json) | Every event was replayed, none scored twice | An incident. It shows only that sending again is safe |

For the scenarios this means:

- **A**: never drilled. Only tests cover parts of it: `previous_secret_is_accepted_during_rotation` and
  `audit_heads_signed_with_an_earlier_key_still_verify` (`crates/rusetect-server/tests/live.rs`).
- **B**: the test `a_changed_audit_store_is_not_valid` (same file) shows that a change is found. Saving the evidence and deciding what to do were never tried.
- **C**: the alarm for drift and for a changed model file, and the file swap, were drilled. The review of wrong decisions was not.

## 3. Gaps found while writing the scenarios

Corrected in the RUNBOOK with this page: what the log shows about a leaked key, old Vercel deployments with old keys, a leaked signing key,
a leaked Redis password (section 4), and how to handle past wrong decisions (section 10). These new steps come from reading the code and were not rehearsed.

Still open:

| Gap | Effect | Closes under |
|---|---|---|
| Reads and accepted API keys are not logged | After a leak nobody can say what was read | S-02, S-09 |
| No end date for an earlier signing key: `/api/v2/verify` accepts it for ever | A forged pack passes after a leak | S-02 |
| The audit log has no copy outside the server | A full rewrite or an old copy is not seen | S-05 |
| A decision record holds no model hash or commit | The wrong period is known only by time | ML-05 |
| Wrong payments cannot be taken out of the account history | Later scores stay affected, or a restore is needed | P-04, ML-05 |
| The watcher runs nowhere and nobody gets its messages | Detection depends on luck | G-02 |
