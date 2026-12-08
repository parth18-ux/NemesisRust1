"""Accepted cargo-audit exceptions: read the table in docs/SECURITY_REVIEW.md section 6 and print `--ignore ID` args.

    cargo audit -D warnings $(python3 -I tools/audit_exceptions.py)
    python3 -I tools/audit_exceptions.py --self-test
    python3 -I tools/audit_exceptions.py --json     # the accepted rows as JSON (committed as results/audit_exceptions.json)

A row is accepted unless its "Why accepted" cell starts with "Not accepted". Every accepted row needs a nonblank
"Why accepted", an Owner and an Expires date (YYYY-MM-DD, extra words allowed after it); a missing column, rationale,
owner or date, or a date before today exits 1, so CI fails and the exception must be reviewed. Standard library only.
"""
import datetime, json, pathlib, re, sys

DOC = pathlib.Path(__file__).resolve().parent.parent / "docs" / "SECURITY_REVIEW.md"


def rows_and_errors(text, today):
    """(accepted rows as dicts, errors) from the section 6 table of `text`."""
    if "## 6." not in text:
        return [], ["no section 6"]
    section = text.split("## 6.", 1)[-1].split("\n## ", 1)[0]
    rows = [[c.strip() for c in line.strip().strip("|").split("|")] for line in section.splitlines() if line.startswith("|")]
    if not rows:
        return [], ["section 6 has no table"]
    head = [h.lower() for h in rows[0]]
    if "owner" not in head or "expires" not in head:
        return [], ["section 6 table has no Owner or Expires column"]
    if "why accepted" not in head:
        return [], ["section 6 table has no Why accepted column"]
    out, errors = [], []
    for row in rows[1:]:
        cell = dict(zip(head, row))
        adv, why = cell.get("advisory", ""), cell.get("why accepted", "").strip("*_ \t")
        if not re.fullmatch(r"RUSTSEC-\d{4}-\d{4}", adv) or why.lower().startswith("not accepted"):
            continue
        if not why:
            errors.append(f"{adv}: no rationale")
        date = re.match(r"\d{4}-\d{2}-\d{2}", cell.get("expires", ""))
        if not cell.get("owner"):
            errors.append(f"{adv}: no owner")
        if not date:
            errors.append(f"{adv}: no expiry date")
        elif datetime.date.fromisoformat(date.group()) < today:
            errors.append(f"{adv}: expired on {date.group()}")
        out.append({"advisory": adv, "why_accepted": why, "owner": cell.get("owner", ""), "expires": cell.get("expires", "")})
    return out, errors


def exceptions(text, today):
    """(ignore ids, errors) from the section 6 table of `text`."""
    out, errors = rows_and_errors(text, today)
    return [r["advisory"] for r in out], errors


def self_test():
    d = datetime.date(2026, 12, 3)
    t = "## 6. x\n\n| Advisory | Why accepted | Owner | Expires |\n|---|---|---|---|\n"
    ok = t + "| RUSTSEC-2026-0001 | fine | Parth | 2027-03-01 (proposed) |\n| RUSTSEC-2026-0002 | Not accepted: fixed | | |\n"
    assert exceptions(ok + "\n## 7. y\n| RUSTSEC-2026-0003 | z | | |\n", d) == (["RUSTSEC-2026-0001"], [])
    assert exceptions(t + "| RUSTSEC-2026-0001 | fine | | 2027-03-01 |\n", d)[1] == ["RUSTSEC-2026-0001: no owner"]
    assert exceptions(t + "| RUSTSEC-2026-0001 | fine | Parth | soon |\n", d)[1] == ["RUSTSEC-2026-0001: no expiry date"]
    assert exceptions(t + "| RUSTSEC-2026-0001 | fine | Parth | 2026-12-02 |\n", d)[1] == ["RUSTSEC-2026-0001: expired on 2026-12-02"]
    assert exceptions("## 6. x\n| Advisory | Why accepted |\n|---|---|\n", d)[1] == ["section 6 table has no Owner or Expires column"]
    assert exceptions("## 6. x\nno table\n", d)[1] == ["section 6 has no table"]
    assert exceptions(t + "| RUSTSEC-2026-0002 | **not accepted**: fixed | Parth | 2027-03-01 |\n", d) == ([], [])
    assert exceptions(t + "| RUSTSEC-2026-0001 | ** | Parth | 2027-03-01 |\n", d)[1] == ["RUSTSEC-2026-0001: no rationale"]
    no_why = "## 6. x\n| Advisory | Owner | Expires |\n|---|---|---|\n| RUSTSEC-2026-0001 | Parth | 2027-03-01 |\n"
    assert exceptions(no_why, d) == ([], ["section 6 table has no Why accepted column"])
    assert exceptions(t.replace("## 6.", "## 5."), d) == ([], ["no section 6"])
    assert rows_and_errors(ok, d)[0] == [{"advisory": "RUSTSEC-2026-0001", "why_accepted": "fine", "owner": "Parth", "expires": "2027-03-01 (proposed)"}]
    print("audit_exceptions self-test passed")


def main():
    if sys.argv[1:] == ["--self-test"]:
        return self_test()
    rows, errors = rows_and_errors(DOC.read_text(encoding="utf-8"), datetime.date.today())
    for e in errors:
        print(f"audit exception: {e} ({DOC.name} section 6)", file=sys.stderr)
    if errors:
        sys.exit(1)
    if sys.argv[1:] == ["--json"]:  # no date inside, so the committed file stays current until the table changes
        print(json.dumps({"source": "docs/SECURITY_REVIEW.md section 6", "accepted": rows}, indent=2))
    else:
        print(" ".join(f"--ignore {r['advisory']}" for r in rows))


if __name__ == "__main__":
    main()
