#!/usr/bin/env python3
"""Regenerate lab/scenarios/*.patch and catalog.json from the specs in scenarios_spec.py.

Each spec is a list of exact find/replace edits against the lab base branch. Every `find`
must occur exactly once in its file, so a spec cannot silently drift when the target moves.
Run `python3 lab/lab.py verify` afterwards: a scenario only counts once it is red on its
expected stages and green again after the known fix.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import lab  # noqa: E402
from scenarios_spec import SCENARIOS  # noqa: E402


def main() -> None:
    only = set(sys.argv[1:])
    lab.SCEN_DIR.mkdir(parents=True, exist_ok=True)
    catalog = []
    for spec in SCENARIOS:
        meta = {k: v for k, v in spec.items() if k != "edits"}
        meta["files"] = sorted({e["file"] for e in spec["edits"]})
        catalog.append(meta)
        if only and spec["id"] not in only:
            continue
        wd = lab.make_worktree(f"author-{spec['id']}")
        for e in spec["edits"]:
            f = wd / e["file"]
            text = f.read_text()
            n = text.count(e["find"])
            if n != 1:
                sys.exit(f"{spec['id']}: `find` occurs {n} times in {e['file']}: {e['find'][:60]!r}")
            f.write_text(text.replace(e["find"], e["replace"]))
        diff = lab.sh(["git", "diff", "--binary"], wd).stdout
        if not diff:
            sys.exit(f"{spec['id']}: edits produced no diff")
        (lab.SCEN_DIR / f"{spec['id']}.patch").write_text(diff)
        lab.git("worktree", "remove", "--force", str(wd))
        print(f"wrote {spec['id']}.patch  ({', '.join(meta['files'])})")
    lab.CATALOG.write_text(json.dumps(catalog, indent=2) + "\n")
    print(f"catalog: {len(catalog)} scenarios")


if __name__ == "__main__":
    main()
