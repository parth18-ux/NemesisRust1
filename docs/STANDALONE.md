# RuseTect standalone v1

The standalone candidate runs the signed payment webhook and the analyst workspace with the bundled synthetic
payments and checked-in model files. It can be installed and exercised on a single Linux host with loopback Redis
and configured analyst roles. The private rehearsal uses the same Redis scoring path as the signed webhook.

## Build and check the inputs

From the repository root, install Rust 1.97.0, Python 3.11 or newer, and Redis 7 with both `redis-server` and
`redis-cli` on your PATH. Run:

```sh
sha256sum -c results/standalone_models.sha256
cargo +1.97.0 build --locked --release -p rusetect-server --bin rusetect-server
cargo +1.97.0 test --locked --release --workspace
python3 -I tools/pilot_sender.py --self-test
```

## Open the workspace

Start a loopback demo with the bundled assets:

```sh
RUSETECT_DEMO=1 ./target/release/rusetect-server --host 127.0.0.1 --port 8001
```

Open [the workspace](http://127.0.0.1:8001/app) and follow the synthetic payment walkthrough in
[DEMO_SCRIPT.md](DEMO_SCRIPT.md). Exit the demo process before starting your own instance. For a persistent
self-hosted installation, configure analyst keys, a stable signing seed, the webhook secret and a Redis instance
with persistence enabled. The required environment and signed sender commands are in
[PILOT_ONBOARDING.md](PILOT_ONBOARDING.md). Keep a single API instance for this deployment.

## Verify backup and restore

Run the fixture against an isolated server and Redis with configured roles:

```sh
python3 -B tools/standalone_restore.py --out results/standalone_restore.json
python3 -B tools/standalone_restore.py --self-test
```

The drill refuses a binary whose parent directory is not named `release` unless `--allow-debug` is passed, and
records the server revision, the Rust profile and that flag in its output. `server_revision` is the commit of the
checkout the drill ran from, with `-dirty` after it when the checkout had changes that were not committed; the binary is
not checked against it. `pass` means every `require()` check in the drill passed.

The drill starts private services on loopback, ingests the bundled payment fixture, records an analyst hold,
copies a Redis snapshot into a fresh store, then starts a fresh application process with the same signing seed.
It checks stored decisions, alert and action persistence, idempotent replays, role enforcement and both signatures. It
also checks that the restored audit log is the same and still valid, and that the evidence pack is the same, with the same
`pack_hash`.
The drill uses temporary credentials and cleans up its processes and data directories. See the recorded run in
[results/standalone_restore.json](../results/standalone_restore.json).

For an operational restore, preserve the Redis data and signing seed separately. Restore the entire Redis prefix
from a consistent snapshot or your provider's supported backup into an isolated destination. Check the stored
sequence, durable ledger, `total` and `chain_valid` of `GET /api/v2/audit`, a sampled alert and an identical replay before switching traffic. Retain the original
signed evidence pack and signing public key with exported reports. Redis restores the alert data, the live
decision ledger and the audit log.

What a restore does not bring back: anything written after the snapshot was taken, and audit entries that were never
stored because Redis was down when the process ended ([live.md](live.md), "The audit log").

## Understand the measurements

- [Scaling measurements](SCALING.md) describe throughput and latency across alert volumes and concurrent desk reads.
- [Model card](MODEL_CARD.md) and [AMLSim holdout protocol](HOLDOUT_PREREG.md) describe the historical research
  and its inputs. The [archived holdout result](../research/out/holdout_amlsim.json) records failed transfer to
  AMLSim. The raw holdout transaction log is an external input to `research/holdout_amlsim.py`. The bundled fixture
  is appropriate for exercising the workflow. Evidence for real payment accuracy requires separately labelled data.
- [Pilot protocol](PILOT.md#compare-chronological-review-queues) shows how to freeze queue thresholds on an earlier
  interval and measure case coverage under the same analyst capacity on a later interval.
