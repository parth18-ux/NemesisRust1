"""Reject a leaking or reused split of one registered dataset (ML-01). Exit code 1 and one clear line per fault.

    python3 -I research/check_splits.py <dataset> --train F [--validation F] [--test F] [--rerun "why"]

<dataset> is a name in the registry, research/out/payment_baseline.json. Give the test or confirmation file as --test: it is
refused before it is opened when the registry says that this part was already read, unless --rerun says why. Any file whose
hash the registry lists for a dataset with a read test part is refused too, also as --train or --validation.
Limit: a relabelled slice, or a file whose hash is not recorded, cannot be recognised.
Payment files only: CSV or CSV.gz with the header of the converted payment files (ts, fb, fa, tb, ta, amt_..., ...). The checks:
  * the same payment in two parts (all columns except the row number and the label; times, amounts and spaces normalised)
  * a part that starts before the earlier part ends (equal times are allowed: row cutoffs fall inside a minute)
  * accounts (with their bank, when fb and tb are there) in two parts: an error only if the registry says accounts_disjoint, else a count
"""
import argparse
import csv
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import gzip
import hashlib
from itertools import combinations
import json
import math
from pathlib import Path
import sys
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent))
from verify_payment_baseline import MANIFEST, PARTS, check_registry_record, registry  # noqa: E402

NOT_PAYMENT = ("row", "y")


def file_sha256(path):
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def parse_time(text):
    try:
        value = float(text)
    except ValueError:
        time = datetime.fromisoformat(text.replace("/", "-"))
        return time.astimezone(timezone.utc) if time.tzinfo else time
    if not math.isfinite(value):
        raise ValueError(f"time {text!r} is not finite")
    return value


def parse_amount(text):
    try:
        value = Decimal(text)
    except InvalidOperation:
        raise ValueError(f"amount {text!r} is not a number") from None
    if not value.is_finite():
        raise ValueError(f"amount {text!r} is not finite")
    return str(value.normalize() + 0)


def read_part(path, time_ordered):
    """Header, payment digests, accounts, first and last time of one file.
    shortcut: digests and accounts stay in memory, sort on disk when a file no longer fits."""
    with (gzip.open if str(path).endswith(".gz") else open)(path, "rt", newline="", encoding="utf-8-sig") as file:
        reader = csv.reader(file, strict=True)
        header = [name.strip() for name in next(reader, [])]
        needed = {"fa", "ta"} | ({"ts"} if time_ordered else set())
        if len(set(header)) != len(header) or not needed <= set(header):
            raise ValueError(f"{path}: the header must have {sorted(needed)} and no column twice, it is {header}")
        payment = [i for i, name in enumerate(header) if name not in NOT_PAYMENT]
        amounts = [i for i, name in enumerate(header) if name.startswith("amt")]
        ts = header.index("ts") if "ts" in header else None
        banks = {"fb", "tb"} <= set(header)
        ends = [[header.index(name) for name in end] for end in ((("fb", "fa"), ("tb", "ta")) if banks else (("fa",), ("ta",)))]
        rows, accounts, first, last = set(), set(), None, None
        for cells in reader:
            try:
                if len(cells) != len(header):
                    raise ValueError(f"{len(cells)} cells, the header has {len(header)}")
                cells = [cell.strip() for cell in cells]
                pair = [tuple(cells[i] for i in end) for end in ends]
                if not all(map(all, pair)):
                    raise ValueError("empty account or bank")
                if ts is not None:
                    time = parse_time(cells[ts])
                    cells[ts] = str(time)
                    if time_ordered:
                        first = time if first is None else min(first, time)
                        last = time if last is None else max(last, time)
                for i in amounts:
                    cells[i] = parse_amount(cells[i])
            except (ValueError, TypeError) as error:
                raise ValueError(f"{path} line {reader.line_num}: {error}") from None
            rows.add(hashlib.blake2b(json.dumps([cells[i] for i in payment]).encode(), digest_size=16).digest())
            accounts.update(pair)
    if not rows:
        raise ValueError(f"{path}: no rows")
    return header, rows, accounts, first, last


def check(records, dataset, files, rerun=None):
    """Return (faults, notes). files maps parts of PARTS to paths."""
    if dataset not in records:
        raise ValueError(f"{dataset!r} is not in the registry; add it there first. Known: {', '.join(sorted(records))}")
    record = records[dataset]
    check_registry_record(dataset, record)
    faults = []
    notes = [f"already read: {part} of {dataset}, by {by}" for part, by in record["accessed"].items()]
    used = []
    if "test" in files and "test" in record["accessed"]:
        used.append(f"the test part of {dataset} was already read by {record['accessed']['test']}")
    if not used or rerun:
        for part, path in files.items():
            digest = file_sha256(path)
            for name, other in records.items():
                listed = other["hashes"] != "not recorded" and digest in (h["sha256"] for h in other["hashes"].values())
                if listed and (part == "test" or "test" in other["accessed"]):
                    read = ", ".join(other["accessed"]) or "none"
                    used.append(f"the {part} file {path} is listed in the registry under {name} (parts already read: {read})")
    if used and not rerun:
        return [f"{reason}. Use --rerun \"why\" only to repeat an old result" for reason in used], notes
    notes += [f"declared rerun ({rerun}): {reason}" for reason in used]

    parts = {part: read_part(files[part], record["time_ordered"]) for part in PARTS if part in files}
    for (a, (head_a, rows_a, acc_a, _, last_a)), (b, (head_b, rows_b, acc_b, first_b, _)) in combinations(parts.items(), 2):
        if head_a != head_b:
            faults.append(f"{a} and {b} have different headers, so their rows cannot be compared")
        elif same := len(rows_a & rows_b):
            faults.append(f"{same} payments are in both {a} and {b}")
        if record["time_ordered"] and first_b < last_a:
            faults.append(f"{b} starts at {first_b}, before {a} ends at {last_a}")
        shared = f"{len(acc_a & acc_b)} accounts are in both {a} and {b}"
        if record["accounts_disjoint"] and acc_a & acc_b:
            faults.append(f"{shared}, and the registry says accounts_disjoint")
        else:
            notes.append(shared)
    return faults, notes


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("dataset")
    parser.add_argument("--train", type=Path, required=True)
    parser.add_argument("--validation", type=Path)
    parser.add_argument("--test", type=Path)
    parser.add_argument("--rerun", metavar="WHY")
    parser.add_argument("--manifest", type=Path, default=MANIFEST)
    args = parser.parse_args()
    files = {part: getattr(args, part) for part in PARTS if getattr(args, part)}
    if len(files) < 2:
        parser.error("give --validation, --test or both")
    if args.rerun is not None and not args.rerun.strip():
        parser.error("--rerun needs a reason")
    try:
        faults, notes = check(registry(json.loads(args.manifest.read_bytes())), args.dataset, files, args.rerun)
    except (OSError, EOFError, KeyError, TypeError, ValueError, csv.Error, zlib.error) as error:
        parser.exit(1, f"Split check failed: {error}\n")
    for note in notes:
        print(f"note: {note}")
    if faults:
        parser.exit(1, "".join(f"REJECTED: {fault}\n" for fault in faults))
    print(f"Split of {args.dataset} accepted: {', '.join(files)}")


if __name__ == "__main__":
    main()
