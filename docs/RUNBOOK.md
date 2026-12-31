# Runbook

What to do when the live service misbehaves. Each section names the signal, the commands and the files involved. No
numbers are typed here: limits and thresholds are in the code or files named, and measurements in `results/`.

Deployment as shipped: one Vercel project (`vercel.json`, `api/rusetect.rs`), optional Upstash Redis through `KV_URL`
or `REDIS_URL` (`docs/live.md` section 6). For a pilot inside a bank the same binary runs from `deploy/` and the same
steps apply, with the bank's own process manager in place of Vercel. A demo (`RUSETECT_DEMO=1`) must use its own Redis
database or key prefix (`RUSETECT_REDIS_PREFIX`), never one a real deployment writes to: everything a demo reads is public.

## 0. Signals and where logs are

| Signal | Where |
|---|---|
| `GET /api/health`: `ready`, `durable`, `store.kind`, `store.configured`, `store.reachable`, `store.note`, `audit.stored`, `audit.unsaved`, `engine_loaded`, `auth`, `models_sha256`. `ready` needs a loaded engine and, when Redis is configured, a reachable one; `store.kind` is `"memory"` in memory mode and `"redis"` otherwise | the service itself (`health` in `crates/rusetect-server/src/lib.rs`) |
| `GET /api/v2/drift` (any key): `status`, `reasons`, `score_psi`, `features`, `bands`; `/api/health` `drift` | the service itself (`crates/rusetect/src/drift.rs`) |
| Webhook status codes (`401`, `403`, `409`, `429`, `503`) and their `detail`; `403` with `detail.code` `demo_mode_ingress_refused` means the deployment runs in demo mode (`RUSETECT_DEMO=1`), which refuses real payments | the sender's logs; the request log in Vercel |
| Process log (stderr): start-up failures, `live store: ...`, refused API keys (`auth_failure_line`, key fingerprint only) | Vercel dashboard → project → Logs, or `vercel logs <deployment-url>`; under `deploy/`, `docker compose logs api` |
| Redis commands, storage, errors | Upstash console → the database → Usage and Data Browser; `redis-cli -u "$KV_URL" INFO` |
| Deploys and their commits | Vercel dashboard → Deployments, or `vercel ls` |

Logs are not exported to a SIEM (open gap, `docs/THREAT_MODEL.md`). Vercel keeps runtime logs for a short time only, so
copy what an incident needs into its post-mortem while it is still there.

### Run the watcher

`rusetect-watch` checks every server once and exits. It is one program file; for `https` the system needs its root
certificates (package `ca-certificates`). It obeys the proxy variables of its environment (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`,
`NO_PROXY`). It only reads: it changes no payment, case, model or threshold. Run it on another machine than the servers, or nobody
hears about it when that machine stops.

1. Build it on the same kind of system that will run it: `cargo build --release -p rusetect-server --bin rusetect-watch`. Copy
   `target/release/rusetect-watch` to `/usr/local/bin` on the watcher's machine. The container image (`deploy/Dockerfile`) has it too.
2. Make an API key with the role `viewer` for the watcher (`RUSETECT_ANALYST_KEYS`, section 4).
3. Write a file `/etc/rusetect/watch.env` that only the watcher's user can read (`chmod 600`):

   ```sh
   RUSETECT_WATCH_KEY='<the viewer key>'
   # optional: an https address that gets a JSON POST {"status", "text"} when the lasting findings change
   RUSETECT_WATCH_URL='<https address>'
   ```

   Keep the single quotes. Without them the shell cuts an address at `&`.

4. Make a directory for its state that this user can write to, for example `/var/lib/rusetect`.
5. Run it once by hand. Give the address of every instance, with `https` unless the server is on the same machine, because the key
   goes with each request:

   ```sh
   set -a; . /etc/rusetect/watch.env; set +a
   rusetect-watch https://server-a https://server-b --state /var/lib/rusetect/watch.json; echo "exit code $?"
   ```

6. No output and `exit code 0` mean that all is well. Now let cron run it every minute:

   ```
   * * * * * set -a; . /etc/rusetect/watch.env; flock -n /var/lib/rusetect/watch.lock /usr/local/bin/rusetect-watch https://server-a https://server-b --state /var/lib/rusetect/watch.json >> /var/lib/rusetect/watch.log 2>&1
   ```

   `flock` skips a run while the last one still works. A run takes 20 seconds at most for each server that hangs, and 10 for the
   message, so with more than two servers use a longer interval.

   A systemd timer or a monitoring product works too: it needs only the exit code, `0` ok, `1` warn, `2` alert.
7. Test the way to a person: stop a test server, wait for the message, start the server again and wait for the message "ok".

Each finding is one JSON line. `problem` says what is wrong, `server` says where, and `runbook` names the section to open here.

- A finding that a short, normal event can cause only warns at first. It counts in full when it was there in `needed` runs in a row,
  and only then a message goes out. `RULES` in `crates/rusetect-server/src/bin/watch.rs` has the number for each finding and the reason.
- After a planned deployment, save `/api/health` of a server that you checked: `curl -sS https://server-a/api/health > good.json`. With
  `--expected good.json` the watcher compares `commit` and `models_sha256` with that file. Without it, it compares the servers with each
  other, and cannot see that all of them are wrong. Save the file again at the next deployment.
- When a server does not answer, or refuses the watcher, its earlier findings stay until they can be checked again.
- If a message cannot be delivered, the watcher warns and tries again in the next run.
- `the watcher itself failed` means that it checked nothing or could not save its state. Look at the state directory, the disk and
  `--expected`. This message goes out in every run until it is repaired.

What it does not see:

- A Redis that answers reads but refuses writes (full, or a read-only replica), as long as no audit entry waits. Watch the `503`
  answers too (section 1).
- Which instance has a problem, when one address stands for several. On Vercel each run reaches one instance, and nobody chooses which.
- Drift on an instance that has scored too few payments (`warming_up`, section 7).
- Its own end. Silence is not proof that all is well: cron may have stopped, or the message address may no longer work. A service that
  expects a sign of life from the scheduler every few minutes closes this gap. If one is used, and which, is Parth's choice.

`tools/monitoring_drill.py` makes real faults on local servers and checks that the watcher names each one, is silent after the repair
and is silent with normal traffic. Result: [monitoring_drill.json](../results/monitoring_drill.json).

`tools/watch.py` is the earlier Python version. It takes the same arguments, prints the same findings and reads the same state file, so
a machine can change from one to the other at any time. Only the words in brackets after `no answer` and in `the watcher itself failed` differ.

### A server does not answer

1. `curl -sS https://<server>/api/health` from another network too. If it works there, the fault is on the way to the server.
2. Self-hosted: look at the process (`docker compose ps`, or `systemctl status`) and at its log. `refusing to start` in the log names the
   variable that is wrong (section 9). On Vercel: look at the last deployment and its log.
3. If it stopped after a deployment, roll back (section 5). If not, start it again. Audit entries that waited in its memory are lost
   (section 5, audit log): write the time in the incident log.
4. Tell the senders to keep their events and send them again (section 6).

## 1. Redis down

Signals: the webhook answers `503` with `detail` starting `durable store unavailable:` and a `Retry-After` header;
`/api/health` shows `"ready": false, "durable": false, "store": {"reachable": false}`; `/api/v2/live` answers `503`.

Behaviour (`crates/rusetect-server/src/live.rs`, `ingest_redis`): the webhook fails closed. An event whose claim, scoring or
commit fails is not reported as committed; its claim is released (or expires after `CLAIM_TTL_S` when the commit's
outcome is unknown), so the sender's retry is scored and committed once Redis is back. Nothing falls back to memory
while Redis is configured. Analyst actions also answer `503`, because their nonce cannot be checked. The request limit goes on
with a count in each instance. Each request tries to reconnect, so recovery needs no restart. Test:
`redis_outage_fails_closed_and_recovers` and, with concurrent senders, `concurrent_outage_fails_closed`
(`crates/rusetect-server/tests/live.rs`).

**Logins and direct scoring stop too.** `/api/v2/authenticate`, `/challenge/verify`, `/identity/check`, `/payment`, `/assess`,
`/payments/batch`, `/payments/confirm` and `/alerts/{id}/reverify` work from the memory of the instance, but answer only when Redis
has just taken a write. Normally the write is the request count. When that was not possible, the server makes one test write and waits
one second at most. When it fails, the answer is `503` with `Retry-After`, and so are all others in the next second. So these routes
refuse when Redis is down, hangs, is full or is a read-only replica (`NEED_STORE`, `lib.rs`; `takes_writes`, `live.rs`; test
`no_route_decides_on_a_payment_or_a_login_unless_the_store_takes_writes`). A demo server with Redis does the same. A server without
Redis is not affected. The check is made at the start of a request, and for a batch when its turn comes: a batch that has started is
scored to its end. `ready` in `/api/health` can stay `true` while Redis hangs or refuses writes, so also watch for these `503` answers.

Steps:
1. Confirm: `curl -sS https://<project>.vercel.app/api/health` and `redis-cli -u "$KV_URL" PING`.
2. Check the Upstash status page and the database in the Upstash console (region, paused, deleted).
3. Tell senders their retries are expected to fail for now; they must keep events queued (`docs/live.md` section 4).
4. When Redis answers again, health returns `"ready": true` on the next request; watch the senders' queues drain.
5. Do not restart an instance while its `/api/health` shows `audit.unsaved` above 0: those audit entries wait in its memory and
   are lost with the process. They are stored within a second after Redis answers (`docs/live.md`, "The audit log").
6. Do not unset `KV_URL` to "fix" it: the service would then accept events into one instance's memory and lose them on
   a cold start.

A server without traffic does not notice that Redis is gone: `ready` stays `true` until its next Redis command. So do not trust
`/api/health` alone on a quiet server. Read `GET /api/v2/live` with an API key first, then read `/api/health`. The watcher
(section 0) does this.

### Failover to a replica (self-hosted)

Use this when the primary does not come back and you have a replica. Rehearsed on one machine with local Redis: promotion, restart,
sending again and the checks. Steps 1 and 10 were not rehearsed. With Upstash the provider does the failover, and that was not
rehearsed either.

1. Make sure that the old primary is stopped and cannot start again by itself. Two primaries would each take payments.
2. If the old server still runs, read `GET /api/health`. `audit.unsaved` above 0 means that its last audit entries wait in its
   memory. They are lost when you stop it, because its Redis is gone. Write the number in the incident log.
3. Promote the replica: `redis-cli -h <replica> REPLICAOF NO ONE`. Check that `redis-cli -h <replica> INFO replication` says
   `role:master`.
4. Stop every server instance, set `REDIS_URL` to the replica, and start them. With entries waiting (step 2) a server takes a few
   seconds to stop, because it tries to store them.
5. Check that `/api/health` says `"ready": true` and `"store": {"reachable": true}`.
6. Let the senders send their waiting payments. Then ask each sender to send **every** payment again from some minutes before the
   failure, also the ones that were answered, with the same `event_id` and a new signature. Replication is asynchronous: the
   replica can miss payments that the server had already answered. A payment that the replica has is answered from the store and not
   scored again. A missing one is scored once and stored. A `409` means that an unfinished claim was copied to the replica: the
   sender tries again after `Retry-After`.
7. A missing payment that is sent again can get another risk or another alert number than in its first answer. The new answer is
   the valid one. Tell the bank if it had already used the first one.
8. Sending again does not bring back analyst actions. Ask the analysts to check their last reviews, triage and cases, and to do the
   missing ones again.
9. Compare `total` of `GET /api/v2/audit` with your last note. `chain_valid: true` does not show that the newest entries are missing.
10. Set up a new replica for the promoted Redis. Start the old primary only as a replica of it.

## 2. Redis full or over quota (Upstash free tier)

Signals: `503` with `detail` holding the Redis error text (Upstash's request or storage limit message, or `OOM`);
`/api/health` can still say `"ready": true`, since `ready` tracks connection failures only. Upstash console → Usage shows
the daily commands or storage at the plan's limit.

Steps:
1. Read the exact error from the `503` `detail` or the Vercel log.
2. Commands over quota: they reset at the provider's daily boundary. Meanwhile reduce load: close idle consoles (each
   open console polls `/api/v2/live`, `docs/live.md` section 5), and ask senders to slow down. If the pilot needs more,
   move the database to a paid plan in the Upstash console; no code change.
3. Storage full: `live:alerts` has no expiry. Export, then `HDEL` final alerts (status `released` or `blocked`):
   `redis-cli -u "$KV_URL" HGETALL rusetect:live:alerts > alerts-$(date +%F).jsonl`, then
   `redis-cli -u "$KV_URL" HDEL rusetect:live:alerts <alert_id> ...`. `live:ledger`, `live:feed` and `live:shadow` are already trimmed;
   `live:ev:*` and the 24 hour windows of the accounts expire on their own; the account totals and the lists of known payees do not. Never delete or trim an `audit:*` key: the log has no expiry on
   purpose, and `chain_valid` turns `false` when an entry is missing. Move to a larger plan instead.
4. Keep the eviction policy `noeviction` (as in `deploy/docker-compose.yml`): evicting `live:ev:*` keys would break
   idempotency and could commit an event twice, and evicting an `audit:*` key would lose the audit log.

## 3. Webhook signature failures spike

Signals: many `401` on `POST /api/v2/events/payment` in the Vercel request log or the sender's logs. The `detail`
says which check failed: `bad signature`, `missing X-RuseTect-Signature`, or a timestamp message.

Steps:
1. Timestamp messages: the sender's clock is off or it retries with the first attempt's timestamp. Fix NTP on the
   sender; retries must re-sign (`docs/live.md` section 4).
2. `bad signature` from one known sender after a change: a secret mismatch (a rotation half done, section 4) or the
   sender signing different bytes than it sends (re-serialising JSON after signing).
3. `bad signature` from unknown sources: treat as an attack on a public endpoint. The rate limit applies
   (`RUSETECT_RATE_LIMIT`); add a Vercel Firewall rule for the source; if the secret may have leaked, rotate it now
   (section 4). Refused requests are not scored or stored.

## 4. Secret and key rotation

Webhook secret (no downtime; `events_payment` in `live.rs`, test `previous_secret_is_accepted_during_rotation`):
1. `openssl rand -hex 32` for the new secret.
2. In Vercel → Settings → Environment Variables, set `RUSETECT_WEBHOOK_SECRET_PREVIOUS` to the current value and
   `RUSETECT_WEBHOOK_SECRET` to the new one (or `vercel env rm` / `vercel env add` for each), then redeploy. Both
   secrets are now accepted.
3. Give the sender the new secret; it switches when ready (it may send two `v1=` signatures meanwhile).
4. When the sender's 401 count is zero on the new secret, remove `RUSETECT_WEBHOOK_SECRET_PREVIOUS` and redeploy.
   For a leaked secret skip the overlap: set only the new secret and redeploy at once. Without Redis save the audit log first: the
   redeploy erases it.

API keys (`RUSETECT_ANALYST_KEYS`, a JSON object `{key: {"analyst": name, "role": role}}`, parsed by `parse_keys` in
`crates/rusetect/src/security.rs`):
1. Generate a new key (`openssl rand -hex 24`) and add it next to the old one for the same analyst and role.
2. Redeploy (keys are read at start-up), hand out the new key, confirm the analyst uses it.
3. Remove the old key and redeploy. A refused old key then shows in the log as an `auth_failure_line` with its
   fingerprint, which tells you who has not switched.
4. A leaked key: see below.

Leaked API key (written from the code, not rehearsed). The key works until the restart, but a restart can erase the evidence: without Redis
the audit log, alerts and cases are only in memory, and with Redis down the entries that wait are lost.
1. **Stop the attacker in front of the server first**, without a restart: in the proxy or firewall refuse requests whose `X-Analyst-Key` header is
   the leaked key. If it cannot do that, let only the bank's own addresses through. Blocking one address helps only until the attacker changes it.
2. Save every page of `GET /api/v2/audit` (follow `next` with `before`). Without Redis save the alerts, their evidence packs and the cases too, from
   every instance you can reach.
3. Check `audit.unsaved` in `/api/health` of every instance. Above 0 with Redis down: repair Redis first (section 1), if step 1 holds.
4. Add a replacement key for the same analyst, then remove the leaked one. An empty key list stops the server from starting.
5. Restart or redeploy every instance. The leaked key must get `401`. Then remove the block of step 1.

If step 1 is not possible, the attacker acts while you save. With Redis working and `audit.unsaved` 0, do steps 4 and 5 at once and save the log
afterwards, because it stays in Redis. Otherwise save the audit pages only, then restart: for a supervisor or analyst key do not wait longer.

The server log holds the fingerprint of **refused** keys only: it shows who still tries the key later, not what the key did before. The audit entries
with the analyst's name show actions. Reads are not recorded, so assume that everything the role can read was read.

On Vercel an old deployment keeps its old variables, so the leaked key still works at its address. First protect the addresses of the old
deployments (Deployment Protection). Do not roll back to one of them. Delete them only when their logs are saved and a deployment with the new key
is there as a clean rollback target (section 5).

Signing key (`RUSETECT_SIGNING_KEY`; test `audit_heads_signed_with_an_earlier_key_still_verify`):
1. Save the old public key: `public_key_b64` of `GET /api/v2/keys/public`. Give it, with its date range, to everyone who
   checks your signatures.
2. Add it to `RUSETECT_SIGNING_PUBLIC_KEYS_PREVIOUS` (all earlier public keys, comma separated) and set the new
   `RUSETECT_SIGNING_KEY`. Redeploy every instance.
3. Keep the old public key there for good. Without it `GET /api/v2/audit` answers `chain_valid: false`, and
   `/api/v2/verify` refuses old evidence packs. An instance that still runs with the old settings also answers `false` until
   it is redeployed.
4. If the old private key leaked, its holder can still sign with it. Save every page of the audit log **before step 2**, because that restarts the
   server, check that `audit.unsaved` is 0, and keep that copy.
   `/api/v2/verify` goes on saying `valid: true` for that key and has no end date for it. So tell everyone who checks signatures the time of the
   leak and the old `key_id` (`signature.key_id` in a pack), and compare a pack with that `key_id` with the server's own data before you trust it.

Redis password (written from the code, not rehearsed). There is no overlap, so events and analyst actions get `503` for a short time:
1. Ask the analysts to pause. Check that `audit.unsaved` in `/api/health` of every instance is 0: entries that wait are lost at the redeploy.
   Then copy all Redis data (a snapshot, or the provider's backup) and keep it apart as evidence, before you change anything.
2. Change the password at the provider or in your Redis. Close the old connections too, because a connection that is open can stay valid.
3. Set the new `REDIS_URL` or `KV_URL` and redeploy every instance and worker. Check `ready`, then `chain_valid` of `GET /api/v2/audit`.
4. Who had the password could read and change everything in Redis. Treat it as an incident (section 6). `deploy/docker-compose.yml` sets no password.

AI provider keys: make a new key at the provider, change the variable, redeploy, then delete the old key there. For the upload key and the R2
token see section 9.

`RUSETECT_CONSORTIUM_SECRET` and `RUSETECT_HASH_SALT` have no overlap mode: changing one changes
every hashed identifier, so do it only with every party at once.

## 5. Deploy rollback on Vercel

Release rule: deploy or promote to production only the exact commit SHA on which every CI job (`rust`, `ui`, `image` and `website`
in `.github/workflows/ci.yml`) is green. A failing or missing check blocks the release; check with
`gh api repos/parth18-ux/NemesisRust1/commits/<sha>/check-runs` and compare the deployment's commit (`vercel inspect
<deployment-url>`). Advisory exceptions are only the dated rows in `docs/SECURITY_REVIEW.md` section 6.

Signals: errors or `"engine_loaded": false` / `"ready": false` right after a deploy; a failing smoke test.

Steps:
1. `vercel ls` to find the last good production deployment (or Dashboard → Deployments).
2. `vercel rollback <deployment-url>` (or Dashboard → that deployment → Instant Rollback). It switches the production
   alias back with no rebuild. Environment variables are the ones saved with that deployment.
3. Check `/api/health` and send one signed test event (`docs/live.md` section 2). `models_sha256` must equal the
   pins of the model you rolled back to (section 10).
4. Production stays pinned to the rolled-back deployment until you promote another (`vercel promote <url>`). Fix
   forward on a branch, then promote.
5. Redis needs no rollback: keys are compatible across these versions. If a release changed key layouts, its entry in
   `docs/decision.md` says so.

### Rollback of a self-hosted server

Rehearsed on one machine, from the current build to one from before PR #89 and back.

1. Keep the binary of the last good release and its commit. Do not change the settings or the keys between the two.
2. Before the switch, note `commit` in `/api/health`, and `total` and `chain_valid` of `GET /api/v2/audit`.
3. Stop the running server with a normal stop signal (`SIGTERM`), so that it stores its waiting audit entries. Start the older
   binary with the same `REDIS_URL`, prefix and secrets.
4. Check `/api/health`: `ready` is `true` and `commit` is the older commit.
5. Check that an earlier alert, its analyst actions and a case are there. Send one earlier payment again: the answer has the header
   `Idempotent-Replayed: true`.
6. If the older build is from before PR #89 (merge `19a68fb`), it has no stored audit log. It shows only the entries of its own
   process, its new evidence packs have no audit entries of earlier actions, and what it writes to its audit log is gone when it
   stops. The entries that are already in Redis stay there. Save all pages of `GET /api/v2/audit` before you stop this older build.
   The alerts, reviews and cases themselves are in Redis and are kept.
7. When you go forward again, the newer build shows the stored audit log with `chain_valid: true`. It does not contain, and does not
   report as missing, the entries that the older build wrote.

### Indexed Redis alert pages

With Redis configured, `GET /api/v2/alerts` (every call returns one page) reads the authoritative alert hash by default. This preserves
visibility of updates from older writers during a rolling deployment. Indexed steady-state performance requires
`RUSETECT_ALERT_INDEX=1` on the reader instances.

1. Deploy with the flag unset or set to `0`. Upgrade every process that writes the namespace's `live:alerts` hash
   and drain older instances and in-flight writes. Current writers record alert changes while the flag is off.
2. Once all writers record the revision and history together with the alert, set the flag to `1` and redeploy the
   readers. Confirm that a new alert and an updated alert from another instance appear in the paged list.
3. Before reintroducing an older writer, redeploy every indexed reader with the flag unset or set to `0` and drain
   the indexed instances. Keep the Redis alert hash and metadata. If restoring alert data from backup, restore
   `live:alerts`, `live:alerts_rev`, `live:alerts_n` and `live:alerts_history` together from the same snapshot.

To turn the index off again, set the flag to `0` and restart the readers. Nothing in Redis has to change. Alerts and reviews made
while it was off are in the list when it is on again.

### What was rehearsed

`tools/recovery_rehearsal.py` runs three drills with release binaries and local Redis servers: deployment and rollback, the
index on, off and on again, and the failover to a replica (once with a working replication link, once with a cut one). The third also
asks the routes with a Redis that hangs, is full or is a read-only replica. Every check
and time is in [recovery_rehearsal.json](../results/recovery_rehearsal.json); how to run it is at the top of the script. Self-test:
`python3 -B tools/test_recovery_rehearsal.py`.

Not rehearsed: `vercel rollback`, Upstash, a staging environment, two builds running at the same time, and automatic failover (Sentinel).
The times in the file are from one machine and leave out the time that people need. They are not an RPO or RTO.

### Audit log in backup and restore

The audit log is in `audit:log`, `audit:n`, `audit:by` and `audit:heads` under the prefix. It is part of every backup.

1. Use a Redis that writes to disk and has backups. `deploy/docker-compose.yml` writes to disk once a second (append-only file, in
   the `redis-data` volume), but nothing backs that volume up. `docker compose down -v` deletes it.
2. Back up the four keys together with the `live:*` keys, in one snapshot. Keep the signing key and the earlier public keys
   apart from it: without them the restored log does not verify.
3. Note `total` of `GET /api/v2/audit` with each backup, outside Redis. The check cannot know that an old copy was put back.
4. To restore, stop every instance, restore the whole prefix, then start them. A process that ran before the restore has read
   newer entries and rightly answers `chain_valid: false`.
5. Check `chain_valid: true`, `chain_signed: true` and `total`. `tools/standalone_restore.py` rehearses this
   (`docs/STANDALONE.md`).

After a failover, `chain_valid` is `false` until each running instance has stored its lost entries again, which it does with its
next entry; an instance checks a bad log again once a minute at most. An instance has only its newest 10,000 stored entries in memory. If
Redis lost older ones too, they are gone: the instance says so in its server log and starts a new chain with an entry
`audit_chain_restarted` (`entries_lost` is the number). Write that number in the incident log. If `chain_valid` stays `false`, note `total` and read
`audit.unsaved` in `/api/health` of each instance. Restart an instance only when it is 0, because a restart loses the entries that wait. Then check again. If it is `true` after that, entries of a
process that had already ended were lost: compare `total` with the last backup.

`chain_valid: false` with no restore, no failover and no missing earlier public key means that the store was changed. Treat it as an incident (section 6): copy the
Redis data before anything else, and compare it with the last backup.

When `audit.unsaved` keeps growing while Redis works and the server log says "the head of chain ... was changed", someone changed
that chain's record in `audit:heads`. The server then writes nothing and keeps its entries in memory. Do not restart it. Copy all
`audit:*` keys as evidence first. Then delete only that field (`HDEL <prefix>audit:heads <chain>`): the server stores the entries that
wait in a new chain or goes on with the old one. `chain_valid` stays `false`, which is right: the store was changed.

## 6. Incident checklist

Practice scripts for three incidents, and the drills that were run: [INCIDENT_DRILLS.md](INCIDENT_DRILLS.md).

1. **Detect**: a signal from section 0. Note the start time, the deployment (`vercel ls`) and the first error text.
2. **Contain**: stop the harm first. Rotate a leaked secret or key (section 4); roll back a bad deploy (section 5);
   block an abusive source with a Vercel Firewall rule. The webhook already fails closed when Redis is down.
3. **Communicate**: tell each sender what is failing, since when, and that queued events must be retried with the
   same `event_id`; tell analysts if alerts are delayed. For a pilot, tell the bank's technical contact and
   fraud-risk owner named in `docs/PILOT_PROPOSAL.md`. Say what is known, not guesses.
4. **Recover**: confirm `/api/health` `ready`, watch senders' queues drain, and check the ledger for gaps: every
   event the sender reports sent should be in `live:ledger` (`LRANGE`) or answered by a replay of its `event_id`.
   Decisions of a wrong model or wrong data stay as they are until people correct them (section 10).
5. **Post-mortem** (within a week, blameless): timeline, cause, what detected it, what slowed recovery, actions with
   owners. Add a test for the failure where code changed, and a `docs/decision.md` entry when a decision changed.

## 7. Drift alert

Signals: `/api/health` shows `"drift": "warn"` or `"alert"` (`ready` is not affected); `GET /api/v2/drift` lists the
checks that fired in `reasons` and ranks the score and inputs by PSI in `ranking`; a change of status is logged as a
`drift_status` JSON line (wiring, `traffic`, `status_since` and the pinned reference: [DRIFT.md](DRIFT.md)); the
console's Drift panel turns amber or red.

What it measures (`crates/rusetect/src/drift.rs`, thresholds as constants there and in `docs/decision.md` 8ag): over
the last N payments this instance scored (N in `window.capacity`; `RUSETECT_DRIFT_WINDOW` overrides the default), the
PSI of the served risk and of five payment inputs against HI-Small validation (`service/models/drift_reference.json`),
and each band's alert rate over its validation rate. Each instance has its own window: on Vercel with Redis, different
instances can disagree, and a cold instance reports `warming_up` until it has enough payments. In Redis mode the window
holds risk and band only, so input PSI is not available there. The watcher (section 0) reads the instances one by one and names
those that drift; its exit code follows the worst one.

Steps:
1. Read `reasons`. Input PSI (amount, format, currency, cross bank, round amount) means the traffic itself changed:
   a new channel, a new customer segment, a mapping or currency error at the sender. Check the sender first.
2. Score PSI or band ratios with inputs in range means the scores moved for other reasons: account history is thin
   (a new deployment, a restart without history; the console demo shows this), or the population differs from the
   training generator. The AMLSim holdout is the example: `results/drift_amlsim.json`, `docs/decision.md` 8af.
3. A band rate well above validation means analysts would be flooded and the thresholds no longer mean what they meant
   on validation. Tell the fraud-risk owner. Do not retune thresholds on live traffic (thresholds are fitted on
   validation only). In a shadow pilot (`docs/PILOT.md`) nothing acts on the score, so note the period and treat its
   alerts as out of domain when comparing with the bank's system.
4. Short windows see time-of-day mix: a warn after a batch of scheduled payments can be noise
   (`results/drift_validation.json` gives the rate on validation itself). Act on a status that persists.
5. Record the episode (start, reasons, action) in the incident log. A lasting shift needs a model trained on that
   population (`docs/RETRAINING.md`) and a fresh check under a rule written first.

## 8. A high-volume sender gets `429`

Signals: the webhook answers `429` to one sender while `/api/health` is `ready`.

The per-client rate limit (`RUSETECT_RATE_LIMIT`, requests per 10 s per client, default in `lib.rs`) applies to the
webhook too, with a count of its own, so other traffic from the same address does not use it up. The default is far below what one node's webhook can take
(`results/e2e_bench_s1.json`, `docs/SCALING.md` section 3c). The webhook is deliberately not exempt.

Steps:
1. Confirm the `429` comes from one known sender (its source address or the right-most `X-Forwarded-For` entry behind
   a trusted proxy, `docs/THREAT_MODEL.md`).
2. Set `RUSETECT_RATE_LIMIT` above that sender's peak requests per second times 10, with headroom, and redeploy. Each
   instance counts the webhook separately, so this limit is per instance. The same value is also the limit of every other
   client; with Redis that one is counted over all instances.
3. Under a self-hosted deploy, `RUSETECT_LIVE_POOL` sets how many webhook requests do Redis work at once (default
   2 x logical CPUs). Leave the tokio worker count alone.

## 9. Environment variables

Every environment variable the code reads, from
`grep -rhoE '(var|var_os|option_env!|rev_of|env)\("[A-Z][A-Z0-9_]*"' --include=*.rs crates api | sort -u`.
Rerun it after adding a variable. It misses names read through a constant: `OPENAI_API_KEY`, `GEMINI_API_KEY`,
`RUSETECT_AI_SELFHOSTED_*` (`KEY_VARS` and the constants in `crates/rusetect-ai/src/config.rs`) and
`RUSETECT_AI_DAILY_TOKENS` (`crates/rusetect-server/src/ai_ops.rs`), `RUSETECT_SIGNING_PUBLIC_KEYS_PREVIOUS` (`security.rs`) and the `RUSETECT_UPLOAD_*` and `RUSETECT_R2_*` names
(constants in `crates/rusetect-server/src/evidence.rs`), listed below. Defaults are named where the code sets them, not
copied here. `check_config` (`crates/rusetect-server/src/lib.rs`) refuses to start on a missing production secret or an unusable Redis URL.

| Variable | Default when unset | Purpose (where read) |
|---|---|---|
| `RUSETECT_DEMO` | off; then `RUSETECT_ANALYST_KEYS` is required | `1` runs the public demo with its published analyst keys and refuses the payment webhook and batch upload (`missing_production_secrets`, `refuse_in_demo`, `lib.rs`) |
| `CORS_ORIGINS` | `*` (any origin) | **security-relevant**: comma-separated origins allowed by CORS; set it for any real deployment (`build_app`, `lib.rs`) |
| `HOST` | `0.0.0.0` | listen address when `--host` is not given (`main.rs`) |
| `PORT` | `8000` | listen port when `--port` is not given (`main.rs`) |
| `VERCEL` | unset | set by Vercel; when present the server trusts `X-Forwarded-For` like `RUSETECT_TRUST_PROXY=1` (`TRUST_PROXY`, `lib.rs`), and a download over 4 MB must be asked for in ranges (`422 range_required`; `content`, `evidence.rs`) |
| `PARTITION` | `0` | worker partition when `--partition` is not given (`bin/worker.rs`) |
| `RUSETECT_ANALYST_KEYS` | none: start-up refused unless `RUSETECT_DEMO=1` | JSON `{key: {analyst, role}}` for the review desk (`security.rs`) |
| `RUSETECT_SIGNING_KEY` | per-process key, health reports `ephemeral`; required with analyst keys | base64 32-byte Ed25519 seed for signed verdicts, evidence packs and the end of each audit chain (`Signer::from_env`, `security.rs`) |
| `RUSETECT_SIGNING_PUBLIC_KEYS_PREVIOUS` | none | public keys (base64, comma separated) of earlier signing keys; what they signed still verifies (section 4; `Signer::from_env`, `security.rs`). A malformed value stops the start-up |
| `RUSETECT_CONSORTIUM_SECRET` | published demo secret; required with analyst keys | consortium ledger secret (`Consortium::new`, `consortium.rs`) |
| `RUSETECT_HASH_SALT` | published demo salt; required with analyst keys | salts hashed identifiers (`SALT`, `context_rules.rs`), the client address in the shared request count too, so every instance needs the same value |
| `RUSETECT_WEBHOOK_SECRET` | none: the ingest webhook answers `503` | HMAC secret for `/api/v2/events/payment`, 16+ characters (`events_payment`, `live.rs`) |
| `RUSETECT_WEBHOOK_SECRET_PREVIOUS` | none | old webhook secret still accepted during rotation (section 4; `events_payment`, `live.rs`) |
| `REDIS_URL` | memory store | `redis://` or `rediss://` URL of the durable store; used first (`Live::from_env`, `live.rs`); also the workers' Redis (`bin/worker.rs`, `bin/replay.rs`, default there in code) |
| `KV_URL` | memory store | Vercel/Upstash `rediss://` URL, used when `REDIS_URL` is unset or empty (`Live::from_env`) |
| `UPSTASH_REDIS_REST_URL`, `KV_REST_API_URL` | not used for storage | only detected, to explain in `store.note` that the Redis URL is missing (`Live::from_env`) |
| `RUSETECT_REDIS_PREFIX` | `rusetect:` | key namespace in Redis, and in the R2 bucket of evidence uploads (`key_prefix`, `live.rs`) |
| `RUSETECT_ALERT_INDEX` | off | `1` enables indexed alert reads; only once every writer records changes (section 5, `Live::from_env`) |
| `RUSETECT_LIVE_POOL` | in code (`live.rs`, from the CPU count) | how many webhook requests do Redis work at once (section 8) |
| `RUSETECT_MAX_EVENTS` | in code (`MEM_EVENTS`, `live.rs`) | events the memory-mode idempotency store holds before it refuses (`503`) |
| `RUSETECT_MAX_ACCOUNTS` | in code (`MAX_ACCOUNTS`, `lib.rs`) | in-memory account cap; new accounts get `503` past it |
| `RUSETECT_RATE_LIMIT` | in code (`Shared::new`, `lib.rs`) | requests per 10 s per client: one count for the webhook in each instance, and one for all other routes, over all instances with Redis (section 8) |
| `RUSETECT_TRUST_PROXY` | off (on under Vercel, `VERCEL`) | `1` trusts `X-Forwarded-For` for client identity (`TRUST_PROXY`, `lib.rs`) |
| `RUSETECT_DRIFT_WINDOW` | `WINDOW`, clamped to `MIN_N`..`MAX_WINDOW` (`drift.rs`) | payments in the drift window (section 7) |
| `RUSETECT_COORDINATION` | off | `1` turns on the local flagged-sender network rule; consortium flags stay on (`coordination.rs`) |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | none: AI gateway off, `/api/v2/ai/status` reports `"configured": false` | AI provider keys; secrets, never shown by `/api/v2/ai/status` (`Gateway::from_env`, `crates/rusetect-ai/src/config.rs`; docs/AI.md) |
| `RUSETECT_AI_SELFHOSTED_URL`, `RUSETECT_AI_SELFHOSTED_KEY` | none: no self-hosted provider | base URL of a self-hosted model and its optional key (`Gateway::from_env`) |
| `RUSETECT_AI_ROUTES` | no routes | JSON `{"profile": ["provider:model", ...]}`, list order is the fallback chain; a route the registry or the keys cannot serve is dropped with one stderr line and listed under `errors` in `/api/v2/ai/status`, never stopping start-up. A supervisor can replace the routes at run time with `PUT /api/v2/ai/config`, saved in Redis as `{prefix}ai:config` and then taking precedence over this variable (docs/AI.md) |
| `RUSETECT_AI_DAILY_TOKENS` | no budget | input plus output tokens all AI calls may use per UTC day, counted across instances in Redis (`{prefix}ai:tokens:{day}`) when configured, else per instance; once reached, AI tasks answer `429` `ai_budget_exhausted`. A value that is not a whole number allows no tokens, with one stderr line (`ai_ops::router`) |
| `RUSETECT_AI_RUN_TOKENS` | 200000 (`RUN_TOKENS`, `runs.rs`) | input plus output tokens one agentic run may use; checked before each call against the request's estimated size (bytes / 3) plus the output cap. A value that is not a positive whole number is logged once and the default is used |
| `RUSETECT_AI_ALLOW_PII` | none: every provider gets redacted text | comma-separated providers that may see identifiers unredacted (`redact_for`, `copilot.rs`); with `RUSETECT_AI_EVIDENCE_UPLOADS=1`, evidence extraction sends a PDF or image only when every provider on the multimodal route is listed (docs/EVIDENCE_UPLOADS.md) |
| `RUSETECT_AI_EVIDENCE_UPLOADS` | off: no uploaded file or extraction is sent to an AI provider | exactly `1` lets evidence extraction send uploads and AI reports read saved extractions (`ai_uploads`, `evidence.rs`). Set it only after the bank's legal and privacy sign-off (docs/EVIDENCE_UPLOADS.md, decision 3) |
| `RUSETECT_UPLOAD_DIR` | none | evidence uploads on the filesystem in this directory (created mode 0700); takes precedence over `RUSETECT_UPLOAD_STORE` (`evidence::from_env`) |
| `RUSETECT_UPLOAD_STORE` | none | `redis` keeps evidence uploads in the live store's Redis (`{prefix}evidence:*`, files up to 4 MB). `r2` keeps them in a private Cloudflare R2 bucket (`{prefix}evidence/*`, files up to 25 MB) and needs the four `RUSETECT_R2_*` variables; it was never run against real R2 (set-up steps: docs/EVIDENCE_UPLOADS.md), and `RUSETECT_DEMO=1` refuses it: uploads stay off, with one stderr line. Any other value does the same. With neither this nor `RUSETECT_UPLOAD_DIR` uploads answer `503 {"evidence":"not_configured"}` |
| `RUSETECT_R2_ENDPOINT`, `RUSETECT_R2_BUCKET` | none: with `RUSETECT_UPLOAD_STORE=r2` uploads stay off, with one stderr line | the R2 address of the account, `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` without the bucket (https only, except to this machine), and the bucket's name (`r2_client`, `evidence.rs`) |
| `RUSETECT_R2_ACCESS_KEY_ID`, `RUSETECT_R2_SECRET_ACCESS_KEY` | the same | **secret**: an R2 API token limited to that bucket, with object read and write; never logged. To rotate: make a new token, change both variables, deploy again, then delete the old token |
| `RUSETECT_UPLOAD_KEY` | none: with storage configured, uploads and reads are refused (`503` `upload_key_missing`) | **secret**: 32 bytes, standard base64 (`openssl rand -base64 32`), the AES-256-GCM key for uploads at rest; never logged. Rotating it makes earlier uploads unreadable (they fail their integrity check); delete them or let them expire |
| `RUSETECT_UPLOAD_TTL_DAYS` | `DEFAULT_TTL_DAYS` (`evidence.rs`) | days an upload is kept: the Redis TTL, or file age on the filesystem (swept at start-up, on every upload and on access) and on R2 (on access, and at most hourly during an upload; change the bucket's lifecycle rule with it). A value that is not a whole number from 1 is logged once and the default is used |
| `RUSETECT_ROOT` | repository found from the working directory or binary, else the embedded copy (`ensure_root`) | folder with `service/models` and pages (`paths.rs`) |
| `RUSETECT_HISTORY_GLOB` | none: no full account history | IBM HI-Small CSV files for full console history (`full_history_rows`, `lib.rs`) |
| `VERCEL_GIT_COMMIT_SHA`, `GITHUB_SHA` | `unknown` | build commit reported as `commit` in `/api/health`; build-time value first, then run time (`build_commit`, `lib.rs`). On GitHub `pull_request` CI runs `GITHUB_SHA` is the merge commit, not the PR head |
| `RUSETECT_BENCH_*` | none | benchmark harness only (`examples/e2e_bench.rs`), never the server |
| `UPDATE_ROUTE_TABLE` | off | tests only: `1` rewrites the expected route table (`tests/routes.rs`), never the server |

## 10. Model swap and rollback

No model is promoted by this procedure: a new model needs the gate in `docs/RETRAINING.md` first. This is how a served
model is swapped and rolled back once one is approved, and how to rehearse it.

`/api/health` reports `models_sha256`: the sha256 of each payment model file the engine loaded, read when the server
starts (`Models::payment_files` in `crates/rusetect/src/engine.rs`, plus `drift_reference.json`). The list follows
config: `hardening.json`'s `model` field names the hardening model, and `l2_mode` `mean3` or `l3_only` adds
`l3_xgb.json`. With the served config it is the set `research/out/payment_baseline.json` pins (checked by the
`health_and_pages` test). The onboarding gate's `l0_*` files are loaded too but are not payment models and are not
reported. If the engine fails to load, `models_sha256` lists only `drift_reference.json` and `engine_loaded: false`
flags it. The server does not check the hashes against a manifest on load; the operator does, as below.

Self-hosted (release binary, `RUSETECT_ROOT`):
1. Keep each model as its own release folder; `<root>/service/models` is a symlink to the active one.
2. Record the current `/api/health` `models_sha256` (model A).
3. Swap: point a new symlink at release B and rename it over `service/models` (atomic), then restart the server.
4. Check `models_sha256` equals the sha256 of B's files. On any mismatch, stop: do not take traffic, roll back.
5. Roll back: repoint the symlink to A, restart, and check `models_sha256` equals the record from step 2.

On Vercel the models are compiled into the binary (`ASSETS`, `lib.rs`), so rollback is section 5; check
`models_sha256` afterwards in the same way.

Rehearsal: `python3 -I tools/model_rollback_rehearsal.py` (after `cargo build --release -p rusetect-server --bin
rusetect-server`; self-test `python3 -I tools/test_model_rollback_rehearsal.py`). It builds A and B release folders in a
temporary directory, checks A against the baseline pins, and runs serve A, swap to B, roll back to A, refusing at the
first hash mismatch. There is no second approved model, so B is A with one marker key added to `cascade_config.json`:
it rehearses the mechanics, not a model change. Result: [model_rollback_rehearsal.json](../results/model_rollback_rehearsal.json).

### Wrong decisions after a model or data change

A rollback changes only new decisions. For the decisions already made (written from the code, not rehearsed):

1. Note the start and the end of the wrong period: the deployment times, or when the sender's data changed and was corrected. A stored
   decision does not name its model, so time is the only way to find them.
2. Export the alerts (section 2, step 3) and `live:ledger` before anything is trimmed. The ledger keeps the newest `LEDGER_MAX` entries (`live.rs`) and
   its `allow` entries have the time in `at`. Payments that were wrongly allowed have no alert: the bank finds them by `event_id`.
3. Do not send the payments again to get a new score. The same `event_id` gets the stored answer for seven days (`EVENT_TTL_S`, `live.rs`).
   A new `event_id` counts the payment a second time in the account history.
4. Let analysts judge every hold and block of the period again. A final `released` or `blocked` cannot be changed here
   (`block_and_release_are_final`, `tests/api.rs`): record the correction in a case and correct it in the bank's own system.
5. Wrong data also entered the account history, which later scores use. No tool takes single payments out. Either accept and note it, or restore the
   backup from before the period (section 5). A restore loses everything since the backup: payments, alerts, cases, analyst actions and audit
   entries. So copy the current Redis first and keep the copy. After the restore the senders send **all** payments since the backup again, in time
   order, with the same `event_id` and a new signature, the wrong ones corrected. Alerts can get other numbers. Analysts do their work since the
   backup again, with the copy beside them.
6. Mark the period in the pilot's evaluation and tell the fraud-risk owner.
