# Live ingest: sending payment events to RuseTect

An outside system (core banking, payment switch, PSP) pushes each payment to RuseTect as it happens. In the same HTTP
request RuseTect verifies the signature, scores the payment, decides the action, opens a review alert when a person
must look, appends a ledger entry and commits the result. There is no background worker, so it runs on Vercel's free
tier as it is.

## 1. Create the shared secret

Generate a random secret (32+ bytes) and store it as `RUSETECT_WEBHOOK_SECRET` in the Vercel project
(Settings → Environment Variables), and give the same value to the sending system. Never commit it. Until it is set
(16+ characters), the endpoint answers `503`. In demo mode (`RUSETECT_DEMO=1`) it answers `403` with
`{"detail": {"code": "demo_mode_ingress_refused", ...}}` whatever the secret, because a demo publishes what it holds;
`POST /api/v2/payments/batch` is refused the same way. Interactive routes (`/api/v2/payment`, `/assess` and the like)
still store and publicly show whatever a visitor types, so the demo must never receive real data (remaining risk of
T-02, which has no technical control).

```sh
openssl rand -hex 32
```

## 2. Send an event

`POST /api/v2/events/payment` with:

- body: the `/api/v2/assess` body (payment fields, optional `message`, `consent`, `session`) plus `event_id`
  (your unique id, 1 to 128 characters) and, optionally, `auth`: an account-takeover request (`user_id`, `ts` and the
  `device`, `network`, `behaviour`, `transaction` objects, as for `/api/v2/authenticate`);
- `X-RuseTect-Timestamp`: the current time in epoch seconds;
- `X-RuseTect-Signature`: `v1=` + hex HMAC-SHA256 of `{timestamp}.{raw body}` with the secret. Several comma separated
  `v1=` values are accepted, and during a rotation a signature under `RUSETECT_WEBHOOK_SECRET_PREVIOUS` is accepted
  too (steps in `docs/RUNBOOK.md`, section 4).

Sign the exact bytes you send. Requests more than 5 minutes from the server clock are refused. The existing input
rules apply (ids up to 128 characters, amount above 0, `timestamp` as `YYYY-MM-DD HH:MM` UTC). Send the real name of
the rail in `payment_format`. A rail or currency the models were not trained on is accepted when it has 1 to 64
characters and no control characters; the payment is then stored without a score (section 3, "Payments not scored").

### curl

```sh
URL=https://YOUR-PROJECT.vercel.app/api/v2/events/payment
BODY='{"event_id":"pay-0001","timestamp":"'"$(date -u '+%Y-%m-%d %H:%M')"'","from_bank":"070","from_account":"C123","to_bank":"011","to_account":"M456","amount_paid":9000,"payment_currency":"US Dollar","payment_format":"ACH"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$RUSETECT_WEBHOOK_SECRET" -hex | sed 's/^.*= //')
curl -sS "$URL" -H 'Content-Type: application/json' -H "X-RuseTect-Timestamp: $TS" -H "X-RuseTect-Signature: v1=$SIG" --data-raw "$BODY"
```

### Python

```python
import hashlib, hmac, json, os, time, urllib.request

def send(event: dict, url: str) -> dict:
    body = json.dumps(event, separators=(",", ":")).encode()
    ts = str(int(time.time()))
    sig = hmac.new(os.environ["RUSETECT_WEBHOOK_SECRET"].encode(), ts.encode() + b"." + body, hashlib.sha256).hexdigest()
    req = urllib.request.Request(url, data=body, method="POST", headers={
        "Content-Type": "application/json", "X-RuseTect-Timestamp": ts, "X-RuseTect-Signature": "v1=" + sig})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.load(r)
```

### Node

```js
const crypto = require("crypto");

async function send(event, url) {
  const body = JSON.stringify(event), ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac("sha256", process.env.RUSETECT_WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
  const r = await fetch(url, {method: "POST", body, headers: {
    "Content-Type": "application/json", "X-RuseTect-Timestamp": ts, "X-RuseTect-Signature": `v1=${sig}`}});
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}
```

## 3. Response

`200` with the committed decision:

| field | meaning |
|---|---|
| `event_id`, `seq` | your id; the store-wide sequence number |
| `action` | `allow`, `verify`, `hold` or `block`; `shadow_review` when RuseTect gives no decision (below) |
| `final_decision`, `payment_decision` | the engine's band names (`Approve`, `Step-up verification`, `Hold for analyst`, `Block + STR draft`) after and before the context layer; `Not scored` with `shadow_review` |
| `risk`, `context_band`, `reasons` | engine risk (null when the L1 gatekeeper cleared it or the payment was not scored), context band, top reasons (in-memory mode) |
| `unscored` | null, or why the payment model did not score it: the unknown fields and their values |
| `account_takeover` | null, or the account-takeover decision (`allow`/`challenge`/`block`), its `decision_id` and whether it `raised` the action |
| `alert_id` | the review alert opened for verify/hold/block (null for allow and `shadow_review`); analysts act on it at `/api/v2/alerts/{id}/review` |
| `ledger` | `seq` (the entry's position in this server's hash-chained log) and `hash` of the ledger entry written for this decision; the entry carries the event's `seq` as `event_seq`. With Redis, `allow` decisions and unscored events are written to `live:ledger` only, unchained, with `seq` null |
| `payment`, `received_at`, `latency_ms`, `source` | what was decided on, when, how long it took; `source` is `live` |
| `durable`, `store` | `true`/`redis` when committed to Redis; `false`/`memory` otherwise |

### Payments not scored (`shadow_review`)

The payment model abstains when `payment_format`, `payment_currency` or `receiving_currency` is not in the list it was
trained on. Names must match exactly. The answer is a normal `200`: the event is stored once, has a ledger entry, and a
repeat returns the same result. It holds `action: "shadow_review"`, `final_decision: "Not scored"`, `risk: null` and
the reason in `unscored`.

- **It is not an allow and not a hold.** RuseTect has no opinion. Continue with the bank's own process.
- It opens no alert. Analysts see these payments on the Pilot health page and in
  `GET /api/v2/live?action=shadow_review`.
- The account-takeover check still runs when the event has `auth`. It can raise the action to `verify` or `block` and open an
  alert. `risk` stays null and `unscored` stays filled.
- The `message` and `session` fields of such an event are not checked.
- The payment does not enter account history. Later payments of these accounts are scored as if it never happened, so
  RuseTect does not see money that moved over an unknown rail.

Errors: `401` bad or missing signature, or timestamp outside 5 minutes; `422` invalid body (same messages as
`/api/v2/assess`); `409` the same `event_id` is still being processed (the response carries `Retry-After: 60`, the
claim's lifetime); `429` rate limited; `503` secret not set, account state full, or durable store unreachable (the
response carries `Retry-After`; retry; section 4 covers the one case where the commit may already be applied).

## 4. Idempotency and retries

Retry on any network error, `409`, `429` or 5xx with the same body and `event_id`, and a fresh timestamp and
signature (a retry signed with the first attempt's timestamp is refused after 5 minutes). Do not retry other 4xx: fix
the request. A known `event_id` returns the stored result unchanged, with header `Idempotent-Replayed: true`, and is
not scored or written again. With Redis this holds across all function instances for 7 days; in memory it holds for the
life of one instance, for up to `RUSETECT_MAX_EVENTS` event ids (default 100,000), after which a new `event_id` is
refused with `503` and nothing is committed (an id is never forgotten and scored twice).

Every 5xx is safe to retry. When Redis confirms that the commit did not land, the claim on the `event_id` is released
and the retry is scored again. The account write saves the original account features and deduplicates per-account
totals (`seen:`). The first pair-window update saves the count and combined risk through the payment's own minute
(`pair-score:`). Both records expire after 26 h. With these records present, the retry uses the same payment-cascade
inputs even if another payment added to or pruned the pair window. With an expired or missing record, scoring uses
the available history for that input. The alert an attempt opened is taken back out when its commit did not land, and
its desk-chain entries stay, named (by seq and hash) by an `alert_action_void` entry with reason `ingest_not_committed`
(the audit log is never truncated, so no seq is reused), so the retry leaves one alert, one ledger entry and one
standing decision, and the stored `ev:` record, the alert, its evidence pack and the
ledger agree. When the outcome of the commit is unknown, the claim expires after 60 s and the retry then gets either
the stored result or a fresh scoring, never a second commit; on the instance that lost the outcome, the earlier
attempt's desk-chain entries are then voided the same way (the chain stays append-only and valid).
A success always means the decision and its feed, ledger and alert records are all written. The commit checks those
keys first and writes nothing when one has the wrong type (a `503`, claim released, the retry is processed afresh).
Otherwise it lists the records in `live:repair:{event_id}` before storing the decision; a record whose write still
fails stays listed and the answer is a `503`. Every replay completes the listed records first (each written once) and
answers with the stored result, or with a `503` again while the store cannot take them. Each claim is a token unique to its
request, and the commit and the release apply only while the token is still there: a request that outlives its claim
cannot commit over a retry or delete the retry's claim or result; it answers with the retry's result, a `409`, or a
`503` when nothing was committed.

Back off exponentially with full jitter, honouring `Retry-After` when it is larger:

```python
import http.client, random, time, urllib.error

def send_with_retry(event, url, attempts=8, base=1.0, cap=60.0):
    for n in range(attempts):
        try:
            return send(event, url)            # signs with a fresh timestamp each call
        except urllib.error.HTTPError as e:
            if e.code < 500 and e.code not in (409, 429):
                raise                          # 401, 413, 422: retrying will not help
            try:                               # seconds; an HTTP-date or garbage counts as 0
                after = min(max(float(e.headers.get("Retry-After") or 0), 0.0), 120.0)
            except ValueError:
                after = 0.0
            wait = max(after, random.uniform(0, min(cap, base * 2 ** n)))
        except (OSError, http.client.HTTPException, ValueError):  # network error, timeout, garbled reply: may be committed
            wait = random.uniform(0, min(cap, base * 2 ** n))
        if n < attempts - 1:
            time.sleep(wait)                   # no sleep after the last attempt
    raise RuntimeError(f"gave up on {event['event_id']}; queue it and alert")
```

After the last attempt, keep the event in the sender's own queue and alert: RuseTect has not committed it.

## 5. Watching it live

The Live Console (`/console`) polls `GET /api/v2/live` every 5 s, and not at all while its tab is hidden, and lists real
ingested events only, tagged `live`. The replay of recorded synthetic payments below it is tagged `demo`. A badge shows
the store: `durable: redis` or `not durable: in-memory`. With analyst keys configured, `/api/v2/live` needs an
`X-Analyst-Key`. In demo mode (`RUSETECT_DEMO=1`, no `RUSETECT_ANALYST_KEYS`) it is public, so the webhook and `POST
/api/v2/payments/batch` refuse every event there (`403`, `demo_mode_ingress_refused`). Interactive routes still accept and
publicly show what a visitor types, so configure analyst keys and unset `RUSETECT_DEMO` before sending any real payment.

Once this server's ledger holds a live decision (in memory: any event; with Redis: verify, hold or block, whose copy
on the instance would be wiped), `POST /api/v2/demo/reset` answers `409` (the console shows the message), so the
demo reset cannot wipe the alerts and ledger entries of real events.

`GET /api/v2/live?action=<allow, verify, hold, block or shadow_review>` lists up to 200 stored events with that action
(another value is `422`). In memory mode it searches every stored event. With Redis, `shadow_review` has its own list,
the latest 200, so other payments do not push these events out. This list has no expiry, but
the event itself (`ev:{id}`) is kept for 7 days, so an old row may open as "unknown transaction". The other actions are
searched in the feed, which keeps the latest 200 events of all actions together, so many events of one kind push out the
others. Alerts are kept apart from the feed and are not affected.

## 6. Durable storage for free (Upstash Redis on Vercel)

Without a store, decisions live in the memory of one function instance and are lost on a cold start;
`/api/health` reports `"durable": false`. To make them durable at no cost:

1. Vercel dashboard → the RuseTect project → **Storage** (or **Marketplace**) → **Upstash** → **Redis** → create a
   database on the **Free** plan, in the region closest to the function.
2. **Connect** it to the project for one environment only (Production, say). This sets `KV_URL` / `REDIS_URL` (a
   `rediss://` URL) and the `KV_REST_API_*` variables. RuseTect uses the `rediss://` URL; the REST variables alone are
   not enough. Each other environment that needs Redis (Preview, a demo) gets its own database, or, on the same
   database, its own `RUSETECT_REDIS_PREFIX` (for example `rusetect-preview:`) set for that environment only. A demo
   (`RUSETECT_DEMO=1`) never shares a database and prefix with a deployment that holds real data: everything a demo
   reads is public (`docs/RUNBOOK.md`).
3. Redeploy. `/api/health` should now show `"durable": true, "store": {"kind": "redis"}`. `store.configured` says a
   Redis URL is set and `store.reachable` the result of this instance's last command (null before the first);
   `durable` turns `false` when that command could not reach Redis. `ready` is `true` when the engine is loaded and a
   configured Redis was not unreachable on that last command (health itself sends no command, to save the quota).

What is written, under the prefix `RUSETECT_REDIS_PREFIX` (default `rusetect:`): `live:ev:{event_id}` (result, 7 days),
`live:feed` (latest 200), `live:shadow` (latest 200 unscored events), `live:alerts` (alert by id), `live:ledger` (ledger entries, latest 100,000 kept), `live:seq`,
and the per-account state of `scale/redis_state.rs` (`a:`, `p:`, `wo:`, `wi:`, `pr:`, `seen:` keys, 24 to 48 hour
windows). The audit log has its own keys, `audit:log`, `audit:n`, `audit:by` and `audit:heads` (next section). `nonce:{hash}`
(10 minutes) marks a used `X-Nonce`, and `rate:{hash}` (10 seconds) counts a client's requests to all instances. Neither holds the
nonce, the key or the address itself, and neither needs a backup. `live:alerts` has no expiry: it holds one entry per verify/hold/block alert until you delete it, so archive
and `HDEL` final (released or blocked) alerts when it grows. Watch the free plan's daily command and storage limits; each
event costs a few tens of commands, and each console poll one. Every API request with a good key costs one more command for the count of
its client, and an analyst action one for its nonce. The payment webhook, `/api/health` and the other public routes, and requests
without a good key, are not counted in Redis. In demo mode every request to a route that is not public costs the command.

Any instance can review a live alert: `GET /api/v2/alerts`, the review action, the evidence pack and the STR draft read
the alert from `live:alerts`, and a review action writes the updated alert back.

### The audit log

Reviews, triage, case work, AI outputs, evidence uploads and every live decision that is not `allow` go to one
hash-chained log. With Redis the log survives a restart and is the same for every instance. `live:ledger` is another list:
it also has the `allow` decisions and is trimmed.

- `audit:log` holds each entry under its place (1, 2, 3 ...). `audit:n` is the last place. Nothing is trimmed or
  expires, so the log grows with every entry. Watch its size (`HLEN`).
- `audit:by` lists the places of the entries that name an alert, a case, an event or a file. The evidence pack, the STR
  draft, the case page and the transaction timeline read their entries through it.
- `audit:heads` holds, for each chain, its last `seq` and `hash` and the number of the chain, signed with
  `RUSETECT_SIGNING_KEY`.

**One chain for each process run.** A server process starts its own chain with a random id, which is in every entry
(`chain`) and inside the entry's hash. So two instances never wait for each other to write. Two entries can have the same
`seq` in different chains: the hash names an entry.

**When an entry is stored.** Before the answer to the request that made it goes out. This costs one more Redis round trip,
and none when the request added nothing. Requests at the same time share it. What no answer waits for (the client left,
or the work runs without a request) is stored within one second. On Vercel an instance can be frozen between requests;
then the next request stores it.

**When Redis is down.** The entries wait in the memory of the process, in order. The answer of the action does not
change. A timer tries again every second; requests do not wait for a store that is known to be down. A store that accepts
connections and never answers counts as down after 5 seconds, so a request waits 5 seconds at most, once. `/api/health` shows how
many entries wait in `audit.unsaved`. **If Redis is still down when the process ends, those entries are lost.** Actions on live alerts and cases need Redis themselves
and answer `503`, so what can be lost is mostly the entries of work that does not need Redis, for example an AI output or
an alert of `/api/v2/assess`.

**When the server stops.** On SIGTERM or SIGINT (`docker stop`, Ctrl-C) it lets open requests finish for up to 3 seconds and then
stores the entries that still wait. It tries again for up to 5 seconds. It prints how many it could not store. **A process that is killed
(`kill -9`, a crash, a power loss) loses the entries that wait.** With Redis healthy these are only the entries of the requests
that are not answered yet and of work that no answer waits for, about the last second. On Vercel there is no such stop.

**When Redis comes back without its newest writes** (a failover, or a Redis that writes to disk once a second), each
running process sends its own missing entries again with its next entry, and says so in its log. Until then `chain_valid` is
`false`; then the running processes check the whole log again, once a minute at most, and answer `true`. The entries of a process that has ended cannot
come back: a running process that had read them keeps answering `false`.

**What stays in memory.** With Redis, a process keeps the entries that are not stored yet and the newest 10,000 stored ones
(`TAIL`, `crates/rusetect/src/review.rs`). It reads older ones from Redis. If Redis loses more than those 10,000, the older lost entries cannot come back,
and nothing can follow them in their chain. The process then starts a new chain. Its first entry is `audit_chain_restarted`: the old chain
(`after_chain`), how many of its entries Redis kept (`entries_kept`) and how many are lost (`entries_lost`). After it come the entries that
were still in memory, with new `seq` and `hash`; `was` holds the old ones. An evidence pack does not say that entries are lost, so read the audit log after a failover.

**A changed head.** Before a process counts an entry as stored, it compares the stored head of its chain with its own entries, or checks the
signature when the entry is no longer in memory. If the head is not its own, nothing is written: the entries wait, `audit.unsaved` grows and the
server log says so. They are stored once the head is repaired. If the process ends before that, they are lost.

**The check.** `GET /api/v2/audit` answers `chain_valid`. The server reads entries it has not checked yet, up to 50,000 in
one call, and older entries again in turn, up to 2,000 in one call. `true` means: each entry matches its hash and follows the
one before it in its chain, no place is missing, the index names every entry, and each chain ends at its signed head.
`false` means that one of these is wrong. `null` means that the check has not reached the end of the log yet; ask again.
`chain_checked` is the number of entries checked. `chain_signed` is `false` when the server has no signing key of its own;
then the heads are not signed and only the hashes are checked. A server that has a key answers `false` for a chain that
nobody signed, so do not let a server without a key write to the same prefix.

After a `false`, the log is read again from its start, up to 50,000 entries for each reading and once a minute at most. Calls in
between answer `false` from memory, so a log that is good again (for example after a failover) can show `false` for a minute. The answer is `true` again only when a whole reading is good and
holds every entry that the process had read before.

**The evidence pack** leaves out an entry that does not match its own hash, is gone, or no longer names the alert. It lists the
places of such entries in `refused_audit_entries`, which is signed with the pack. The STR draft and the website say how many
there are. The pack does not check the chain: someone who
changes an entry in Redis and also computes its hash again passes until `GET /api/v2/audit` checks that part of the log. So read
`chain_valid` before you rely on a pack. The case page and the transaction timeline show the entries as they are stored.

What the check does not find:

- A change by someone who has write access to Redis **and** the signing key.
- An old copy of the whole log put back, or its newest chains removed with their heads, when no process that saw the newer
  entries still runs. A running process that has read them answers `false`. Compare `total` with your last backup.
- A changed order between entries of different chains. The order inside a chain is checked.
- A change to an old entry in a large log is found when the check comes to it again, or after a restart, not at once.

**Alerts of `/api/v2/assess`** exist in one process only, and another process can use the same number (`A00001`). Their
evidence pack and case rows therefore read only the entries that the answering process wrote. They are not in the `linked_alerts` of
a live alert, so every instance signs the same pack.

**Memory mode and the demo** (`RUSETECT_DEMO=1`, also with Redis) store no audit log. They show the log of the process, and it
is gone after a restart. The log has no limit there: it grows with every entry until the process ends.

**The first start after the upgrade** begins with an empty stored log. Entries of earlier versions lived only in process
memory and are not in it. During a rolling upgrade, instances of the older version do not store theirs.

### Enable indexed alert pages after upgrading

Paged alert reads use the authoritative Redis hash by default. Upgrade every API instance that can write live alerts
on the same Redis prefix before setting `RUSETECT_ALERT_INDEX=1` on readers. Disable the setting and restart indexed
readers before bringing an older writer back. Leaving the setting off keeps paged reads compatible during a rolling
upgrade.

Indexed readers build a snapshot on their first read. They then read the changes tracked in `live:alerts_rev` and
fetch only the full alerts on the requested page. The revision counter `live:alerts_n` and bounded write-marker
history `live:alerts_history` allow a warm reader to detect a restored or divergent history and rebuild its snapshot.
Back up and restore the entire Redis prefix together. Disable indexed reads for bulk edits outside the API, then
restart those readers before re-enabling. If an alert changes or disappears between page selection and fetching the
full page, the API rebuilds the response from one authoritative snapshot.

## Limits to know

- With Redis, scoring uses the bank-scale path (the streaming workers' code): the payment cascade, hardening, the 24 h
  pair window and the context layer from account history. The message, session and lure signals, per-feature
  reasons and temporal-motif reasons are applied only in memory mode, and the account-takeover check's per-user history is kept per function instance.
- The ledger is hash chained within one server process; with Redis, entries from several instances are ordered by
  `event_seq`, not chained to each other, and `allow` decisions and unscored events are not chained at all: they are only in
  `live:ledger`, which keeps the latest 100,000.
- Review actions on one live alert are compare-and-set (P-02): the alert is written back to `live:alerts` only if it
  is still what the action was decided on, else `409 stale_alert_version`; the action's desk-chain entries stay and an `alert_action_void` entry names them
  (the audit log is never truncated here), and a block publishes to the consortium only after the write-back lands; a client that sends `expected_version` (`docs/API.md`) is refused when it decided on an older version. A client
  that omits it is still last decision wins. When the write-back fails with a store error (Redis unreachable, or its
  reply lost) the review answers `503` and the instance drops its copy of the alert; the next time that instance reads
  the stored alert, the action's entries stand if the stored alert holds the action (matched by the server-generated
  `id` each action gets; a stored action without one never matches), else an `alert_action_void` entry with reason
  `write_back_not_applied` names them, so the same review retried on another instance is one decision
  (`an_identical_retry_on_another_instance_voids_the_lost_write_back`). The write-back is idempotent: when the pool
  resends it after a dropped connection and the first one had landed, it succeeds
  (`a_resent_write_back_that_already_landed_succeeds`). A write whose reply was lost has landed although the client saw a
  `503`; its retry at the old `expected_version` gets `409 stale_alert_version`. Until that next read, the audit log
  lists the action as standing. It stays so for good if that instance never reads the
  alert again, evicts it from its pending list (`MAX_UNSETTLED`), or restarts: the stored alert is then the authority on which actions stood. Triage and case work take no version yet. If any error stops a published block's `published` record from being saved, the review answers `200` with `warning: "published_record_not_saved"`, not `409`. Open: a crash between the publish and that write-back leaves a published block whose alert has no `published` record, and publishing is not idempotent (a retry of the record could publish twice). The pause-screen, re-verification and duress routes change only the instance's copy and are not written back.
- With Redis, scoring and Redis calls run outside the server's state lock on a small connection pool
  (`RUSETECT_LIVE_POOL`, default 2 x logical CPUs); payments that share a payer or a payee are scored one at a time
  (both accounts' stripes), and the state lock is held only for the account-takeover check, the alert and the desk chain
  (`docs/SCALING.md` section 3c). Reading, listing and reviewing live alerts and the live feed also run their Redis calls
  outside the state lock. On Vercel an instance serves one request at a time anyway.
- Known limits, left as they are: when a commit's outcome is unknown and the retry lands on another instance, the
  first instance's desk-chain entries for the attempt stay unvoided there (its alert copy is dropped; live alerts are
  read from Redis); a retry rescored after `seen:` expired (26 h) is scored from current state; the account-takeover check's per-user
  history and the drift monitor see each scored attempt (demo replay has a drift window of its own and never enters the
  live one, `docs/DRIFT.md`); with Redis an instance holds two engines in memory (the desk's and the stateless one
  the Redis path scores with).
- Failure test (P-02): `a_partitioned_instance_loses_and_duplicates_no_decision` (`tests/live.rs`) partitions one of
  two instances from a shared Redis with an in-test TCP relay (Redis itself stays up; `redis_outage_fails_closed_and_recovers`
  and `concurrent_outage_fails_closed` cover Redis down for every instance). It checks one stored decision per event,
  every `2xx` stored as answered, every `503` absent until retried, stored analyst actions equal to the ledger entries
  that stand across both instances, both chains valid with voided entries kept, and evidence pack signatures valid.
  A failover to a replica is rehearsed by `tools/recovery_rehearsal.py` (`docs/RUNBOOK.md`, sections 1 and 5).
  Not covered: Sentinel or managed failover (production Redis is provisioned by its owner), a partition while an
  ingest holds its claim (covered by the claim expiry above). The audit log over a restart, an outage, a lost reply and
  a changed store has its own tests in the same file (`the_audit_log_survives_a_restart_and_is_shared_by_every_instance`
  and the audit tests after it, with a Redis that never answers, a stop signal and a failover), and `tools/standalone_restore.py` checks it over a restore.
- The per-client rate limit (`RUSETECT_RATE_LIMIT`, requests per 10 s) applies to the webhook too; a high-volume sender needs
  it raised (`docs/RUNBOOK.md` section 8). The webhook has its own count in each instance. All other routes share one count
  per client, over all instances with Redis. When Redis is down or slow, each instance uses its own count.
- With Redis an analyst action needs Redis to check its `X-Nonce`. When Redis does not answer within a second (`NONCE_LIMIT`), the action
  is refused with `503`, also an action that needs nothing else from Redis. Reads go on.
- With Redis, `/payment`, `/assess`, `/payments/batch`, `/payments/confirm`, `/authenticate`, `/challenge/verify`, `/identity/check` and
  `/alerts/{id}/reverify` answer only when Redis has just taken a write, although they read only the memory of the instance. The request
  count is that write; when it fails or was skipped, one test write (key `probe`) follows, with a limit of one second
  (`PROBE_LIMIT`). When it fails they answer `503`: Redis down, hung, full or a read-only replica. This holds for a demo with Redis too. The
  payee, sanctions and consortium checks go on: they do not decide. So does `/alerts/{id}/customer`; its audit entry waits in memory and is lost
  if the process ends before Redis is back.
- A batch upload (`POST /api/v2/payments/batch`) lets other requests in while it runs, but many senders at once get fewer events
  through than without it (`webhook_50_senders` in `results/security_repro.json`). Send large batches when few events arrive. Payments of others can enter account history
  between two payments of the batch. The batch itself is still all or nothing: once it has started, it is scored to its end.
- The drift window is not shared: each instance watches the payments it scored itself (`docs/DRIFT.md`).
