"""Verify ML-01 against committed evidence without opening any payment rows.

Run: python3 -I research/verify_payment_baseline.py [--manifest PATH]
The reference commit must be available in the local Git object database.
"""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "research/out/payment_baseline.json"
MODEL_DIR = "service/models"
ARTIFACTS = {
    f"{MODEL_DIR}/{name}.json"
    for name in (
        "cascade_config", "l1_gatekeeper", "l2_xgb", "l2_lgbm",
        "hardening", "hardening_xgb", "drift_reference",
    )
}
CASCADE_CONFIG = f"{MODEL_DIR}/cascade_config.json"
POOLED_CONFIG = f"{MODEL_DIR}/hardening.json"
POOLED_EXPORT = "research/out/unified_pooled_base_xgb.json"
UNIFIED_REPORT = "research/out/unified_train.json"
EXCLUDED = ["fmt_code", "cur_code"]
COMMERCIAL_USE = ("allowed", "not_allowed", "unverified")
PARTS = ("train", "validation", "test")


def git_blob(commit, path):
    result = subprocess.run(
        ["git", "cat-file", "blob", f"{commit}:{path}"], cwd=ROOT,
        capture_output=True, check=False,
    )
    if result.returncode:
        raise ValueError(f"{commit}:{path}: {result.stderr.decode().strip()}")
    return result.stdout


def require_equal(subject, recorded, expected):
    if recorded != expected:
        raise ValueError(f"{subject}: recorded {recorded!r}, expected {expected!r}")


def require_text(subject, value):
    if not isinstance(value, str) or not value or value != value.strip():
        raise ValueError(f"{subject}: {value!r} is not a non-empty text without outer spaces")


def check_texts(subject, value):
    """Every text in the manifest, at any depth: a blank one hides a missing fact."""
    if isinstance(value, dict):
        for key, item in value.items():
            check_texts(f"{subject}.{key}", item)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            check_texts(f"{subject}[{index}]", item)
    elif isinstance(value, str) or value is None:
        require_text(subject, value)


def registry(manifest):
    """Every dataset by name; the pooled ones take what they do not state from pooled_defaults."""
    pooled = {name: {**manifest["pooled_defaults"], **record} for name, record in manifest["datasets"].items()}
    others = manifest["other_datasets"]
    if both := sorted(pooled.keys() & others.keys()):
        raise ValueError(f"datasets registered twice: {both}")
    return {**pooled, **others}


def check_registry_record(name, record):
    for key in ("source", "labels", "split", "label_maturity"):
        require_text(f"{name} {key}", record[key])
    for key in ("time_ordered", "accounts_disjoint"):
        if not isinstance(record[key], bool):
            raise ValueError(f"{name} {key}: {record[key]!r} is not true or false")
    accessed = record["accessed"]
    if not isinstance(accessed, dict) or not set(accessed) <= set(PARTS):
        raise ValueError(f"{name} accessed: {accessed!r} must name parts of {PARTS}")
    for part, files in accessed.items():
        require_text(f"{name} accessed {part}", files)
        for path in files.split("; "):
            if not (ROOT / path).is_file():
                raise ValueError(f"{name} accessed {part}: no file {path}")
    if record["hashes"] != "not recorded":
        for file, entry in record["hashes"].items():
            if not re.fullmatch("[0-9a-f]{64}", entry["sha256"]):
                raise ValueError(f"{name} {file}: not a SHA-256")
            if entry["sha256"] not in (ROOT / entry["evidence"]).read_text():
                raise ValueError(f"{name} {file}: SHA-256 not found in {entry['evidence']}")


def verify(manifest):
    for key in ("task", "status", "scope", "registry_rules", "promotion_gate"):
        require_text(key, manifest[key])
    check_texts("manifest", manifest)
    commit = manifest["reference_commit"]
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("reference_commit must be a full Git SHA-1")
    artifacts = manifest["artifacts"]
    require_equal("artifact paths", sorted(artifacts), sorted(ARTIFACTS))

    blobs = {}
    for path, record in artifacts.items():
        blob = blobs[path] = git_blob(commit, path)
        require_equal(f"{path} byte length", record["bytes"], len(blob))
        require_equal(f"{path} SHA-256", record["sha256"], hashlib.sha256(blob).hexdigest())

    cascade = json.loads(blobs[CASCADE_CONFIG])["features"]
    pooled = json.loads(blobs[POOLED_CONFIG])["features"]
    report = json.loads(git_blob(commit, UNIFIED_REPORT))
    require_equal("feature sets", manifest["feature_sets"], {
        "cascade": {"config": CASCADE_CONFIG, "count": len(cascade)},
        "pooled": {"config": POOLED_CONFIG, "count": len(pooled), "excluded": EXCLUDED},
    })
    require_equal("pooled feature order from cascade", pooled, [f for f in cascade if f not in EXCLUDED])
    require_equal("pooled feature order from training report", pooled, report["features"]["base"])
    require_equal(
        "pooled training export SHA-256",
        hashlib.sha256(git_blob(commit, POOLED_EXPORT)).hexdigest(),
        artifacts[f"{MODEL_DIR}/hardening_xgb.json"]["sha256"],
    )

    datasets = manifest["datasets"]
    require_equal("dataset names", sorted(datasets), sorted(report["datasets"]))
    for name, counts in report["datasets"].items():
        record = datasets[name]
        require_equal(f"{name} counts", record["pooled_historical_counts"], counts)
        # Reproduce the archived loader's arithmetic on the original row count.
        rows = counts["rows"]
        require_equal(f"{name} exclusive row cutoffs", record["pooled_row_cutoffs"], {
            "train_end": int(rows * 0.6),
            "validation_end": int(rows * 0.8),
        })
        licence = record.get("licence")
        if not isinstance(licence, dict):
            raise ValueError(f"{name}: licence object missing")
        if licence["commercial_use"] not in COMMERCIAL_USE:
            raise ValueError(f"{name} licence commercial_use: {licence['commercial_use']!r} not in {COMMERCIAL_USE}")
        for key in ("id", "source", "checked"):
            require_text(f"{name} licence {key}", licence[key])
        require_text(f"{name} domain", record["domain"])

    records = registry(manifest)
    for name, record in records.items():
        check_registry_record(name, record)
        if name in report["test"] and "test" not in record["accessed"]:
            raise ValueError(f"{name}: {UNIFIED_REPORT} scored its test part, so accessed must name test")
        if name not in datasets:
            require_text(f"{name} licence", record["licence"])
    return len(artifacts), len(records)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=MANIFEST)
    args = parser.parse_args()
    try:
        manifest = json.loads(args.manifest.read_bytes())
        artifacts, datasets = verify(manifest)
    except (OSError, KeyError, TypeError, ValueError) as error:
        parser.exit(1, f"Payment baseline verification failed: {error}\n")
    print(f"Verified {artifacts} artifacts and {datasets} dataset records at {manifest['reference_commit']}")


if __name__ == "__main__":
    main()
