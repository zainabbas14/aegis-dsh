#!/usr/bin/env python3
"""Aegis failure lab: reproducible CI failures on a pinned target repository.

    python3 lab/lab.py setup                 # clone target at the pinned commit, venv, baseline must be green
    python3 lab/lab.py list                  # scenario catalog
    python3 lab/lab.py break S03             # worktree with scenario S03 applied and committed -> prints its path
    python3 lab/lab.py check <path>          # run the CI stages there, JSON result on stdout
    python3 lab/lab.py verify [S03 ...]      # every scenario: red on its expected stage, green after the known fix
    python3 lab/lab.py capture [S03 ...]     # record each red run as lab/captures/<id>.json (triage input)
    python3 lab/lab.py rerun S30 --seed 7    # rerun one stage of a broken commit (flaky check)
    python3 lab/lab.py clean                 # remove scenario worktrees

Stages mirror the target's own CI (.github/workflows/ci.yml): lint, type, test, fixtures,
plus a `deps` stage that only runs when a requirements file changed.

Standard library only. Everything lives under .lab/ (git-ignored).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LAB = Path(os.environ.get("AEGIS_LAB_HOME", ROOT / ".lab"))
TARGET = LAB / "target"
RUNS = LAB / "runs"
VENV = LAB / "venv"
SCEN_DIR = ROOT / "lab" / "scenarios"
CATALOG = SCEN_DIR / "catalog.json"
LOCK = ROOT / "lab" / "target.lock.json"
BASE_REF = "aegis-lab-base"  # branch in TARGET: pinned commit + environment-normalised fixtures

GIT_ID = ["-c", "user.name=aegis-lab", "-c", "user.email=aegis-lab@localhost"]
STAGES = ("lint", "type", "test", "fixtures", "deps")
LOG_CAP = 16000
CAPTURES = ROOT / "lab" / "captures"


def sh(cmd: list[str], cwd: Path, env: dict[str, str] | None = None, check: bool = False) -> subprocess.CompletedProcess[str]:
    p = subprocess.run(cmd, cwd=cwd, env=env, text=True, capture_output=True)
    if check and p.returncode != 0:
        sys.exit(f"command failed ({p.returncode}): {' '.join(cmd)}\n{p.stdout}\n{p.stderr}")
    return p


def git(*args: str, cwd: Path = TARGET, check: bool = True) -> str:
    return sh(["git", *GIT_ID, *args], cwd, check=check).stdout.strip()


def venv_env(workdir: Path) -> dict[str, str]:
    env = dict(os.environ)
    env["VIRTUAL_ENV"] = str(VENV)
    env["PATH"] = f"{VENV / 'bin'}{os.pathsep}{env['PATH']}"
    env["PYTHONPATH"] = str(workdir / "src")  # the worktree's code, never the base clone's
    env.pop("AUDITOR_TEST_DATABASE_URL", None) if "AEGIS_LAB_PG" not in env else None
    env.setdefault("PYTHONDONTWRITEBYTECODE", "1")
    return env


def catalog() -> list[dict]:
    return json.loads(CATALOG.read_text())


def scenario(sid: str) -> dict:
    for s in catalog():
        if s["id"].lower() == sid.lower():
            return s
    sys.exit(f"unknown scenario {sid}")


# ----------------------------------------------------------------------------- stages
def _run(cmds: list[list[str]], cwd: Path, env: dict[str, str]) -> dict:
    t0 = time.monotonic()
    out = []
    rc = 0
    for c in cmds:
        p = sh(c, cwd, env)
        out.append(f"$ {' '.join(c)}\n{p.stdout}{p.stderr}")
        if p.returncode != 0:
            rc = p.returncode
            break
    log = "\n".join(out)
    capped = log if len(log) <= LOG_CAP else log[:3000] + "\n[... aegis-lab: log truncated ...]\n" + log[-(LOG_CAP - 3000):]
    return {"ok": rc == 0, "rc": rc, "seconds": round(time.monotonic() - t0, 1), "log_tail": log[-4000:], "log": capped}


def stage(name: str, wd: Path) -> dict:
    env = venv_env(wd)
    if name == "lint":
        return _run([["ruff", "check", "."], ["ruff", "format", "--check", "."]], wd, env)
    if name == "type":
        return _run([["mypy"]], wd, env)
    if name == "test":
        return _run([["pytest", "-q", "-p", "no:cacheprovider"]], wd, env)
    if name == "fixtures":
        # CI compares the files in the commit under test with a fresh build. Here the commit under test
        # is the WORKING TREE (a fixer's edits are not committed yet), so snapshot it, build, compare,
        # and restore the snapshot. Comparing with HEAD would fail every correct regeneration and the
        # restore would throw the fixer's work away.
        gen = wd / "tests" / "mock_data" / "generated"
        snap = Path(tempfile.mkdtemp(prefix="aegis-fixtures-"))
        try:
            if gen.exists():
                shutil.copytree(gen, snap / "generated")
            t0 = time.monotonic()
            b = sh(["python", "-m", "tests.mock_data.build"], wd, env)
            log = f"$ python -m tests.mock_data.build\n{b.stdout}{b.stderr}"
            if b.returncode != 0:
                return {"ok": False, "rc": b.returncode, "seconds": round(time.monotonic() - t0, 1), "log_tail": log[-4000:], "log": log[-LOG_CAP:]}
            # Compare only files git would commit (gitignored outputs such as the seeded .db are skipped).
            def files(root: Path) -> dict[str, bytes]:
                return {str(f.relative_to(root)): f.read_bytes() for f in root.rglob("*") if f.is_file()} if root.exists() else {}
            before, after = files(snap / "generated"), files(gen)
            names = sorted(set(before) | set(after))
            chk = subprocess.run(["git", "check-ignore", "--stdin"], cwd=wd, text=True, capture_output=True,
                                 input="\n".join(f"tests/mock_data/generated/{n}" for n in names))
            ignored = {l[len("tests/mock_data/generated/"):] for l in chk.stdout.split()}
            differ = [n for n in names if n not in ignored and before.get(n) != after.get(n)]
            stat = "".join(f" tests/mock_data/generated/{n} | Bin {len(before.get(n, b''))} -> {len(after.get(n, b''))} bytes\n" for n in differ)
            stat += f" {len(differ)} files changed\n" if differ else "generated files match a fresh build\n"
            log += f"$ compare generated files with a fresh build\n{stat}"
            ok = not differ
            return {"ok": ok, "rc": 0 if ok else 1, "seconds": round(time.monotonic() - t0, 1), "log_tail": log[-4000:], "log": log[-LOG_CAP:]}
        finally:
            shutil.rmtree(gen, ignore_errors=True)
            if (snap / "generated").exists():
                shutil.copytree(snap / "generated", gen)
            shutil.rmtree(snap, ignore_errors=True)
    if name == "deps":
        return _run([["python", "-m", "pip", "install", "--dry-run", "-q", "-r", "requirements-dev.txt"]], wd, env)
    raise ValueError(name)


def deps_changed(wd: Path) -> bool:
    changed = sh(["git", "diff", "--name-only", BASE_REF, "HEAD"], wd).stdout.split()
    return any(f.startswith("requirements") or f == "pyproject.toml" for f in changed)


def check(wd: Path, stages: tuple[str, ...] | None = None) -> dict:
    stages = stages or tuple(s for s in STAGES if s != "deps" or deps_changed(wd))
    res = {s: stage(s, wd) for s in stages}
    return {"path": str(wd), "green": all(r["ok"] for r in res.values()), "stages": res}


# ----------------------------------------------------------------------------- commands
def cmd_setup(_: argparse.Namespace) -> None:
    lock = json.loads(LOCK.read_text())
    LAB.mkdir(exist_ok=True)
    if not (TARGET / ".git").exists():
        print(f"cloning {lock['repo']} ...")
        sh(["git", "clone", "-q", lock["repo"], str(TARGET)], ROOT, check=True)
    git("fetch", "-q", "origin", lock["commit"], check=False)
    git("checkout", "-q", "-B", BASE_REF, lock["commit"])
    if not (VENV / "bin" / "python").exists():
        print(f"creating venv with {sys.executable} ...")
        sh([sys.executable, "-m", "venv", str(VENV)], ROOT, check=True)
    print("installing target dev requirements ...")
    sh([str(VENV / "bin" / "python"), "-m", "pip", "install", "-q", "-r", "requirements-dev.txt"], TARGET, check=True)

    # Generated PDFs embed zlib output, which differs across zlib builds. Rebuild once here and
    # commit, so the fixtures stage compares against what THIS environment produces.
    sh([str(VENV / "bin" / "python"), "-m", "tests.mock_data.build"], TARGET, venv_env(TARGET), check=True)
    if git("status", "--porcelain"):
        git("commit", "-qam", "aegis-lab: normalise generated fixtures for this environment")
        print("note: fixtures rebuilt for this environment's zlib (committed on the lab base branch)")

    print("checking the baseline is green ...")
    r = check(TARGET, ("lint", "type", "test", "fixtures"))
    for s, v in r["stages"].items():
        print(f"  {s:9} {'ok' if v['ok'] else 'FAIL'}  {v['seconds']}s")
    if not r["green"]:
        sys.exit("baseline is not green; the lab cannot be trusted until it is")
    print(f"lab ready: base {git('rev-parse', '--short', 'HEAD')} on branch {BASE_REF}")


def make_worktree(name: str) -> Path:
    wd = RUNS / name
    if wd.exists():
        git("worktree", "remove", "--force", str(wd), check=False)
        shutil.rmtree(wd, ignore_errors=True)
    RUNS.mkdir(parents=True, exist_ok=True)
    git("worktree", "add", "-q", "--detach", str(wd), BASE_REF)
    return wd


def apply_break(sid: str) -> Path:
    s = scenario(sid)
    wd = make_worktree(s["id"])
    patch = SCEN_DIR / f"{s['id']}.patch"
    sh(["git", "apply", "--whitespace=nowarn", str(patch)], wd, check=True)
    sh(["git", *GIT_ID, "commit", "-qam", f"{s['commit_message']}"], wd, check=True)
    return wd


def cmd_break(a: argparse.Namespace) -> None:
    print(apply_break(a.id))


def cmd_check(a: argparse.Namespace) -> None:
    stages = tuple(a.stages.split(",")) if a.stages else None
    print(json.dumps(check(Path(a.path).resolve(), stages), indent=2))


def cmd_list(_: argparse.Namespace) -> None:
    for s in catalog():
        print(f"{s['id']}  {s['category']:9} {','.join(s['fails']):14} {s['difficulty']:6} {s['title']}")


def verify_one(s: dict, flaky_runs: int) -> dict:
    wd = apply_break(s["id"])
    expected = set(s["fails"])
    if s["category"] == "flaky":
        outcomes = []
        for i in range(flaky_runs):
            env_seed = {"PYTHONHASHSEED": str(i)}
            os.environ.update(env_seed)
            outcomes.append(stage("test", wd)["ok"])
        os.environ.pop("PYTHONHASHSEED", None)
        others = check(wd, ("lint", "type", "fixtures"))  # a flaky break must not trip anything else
        red_ok = (not all(outcomes)) and any(outcomes) and others["green"]
        red = {"test_passes": sum(outcomes), "test_runs": len(outcomes), "other_stages_green": others["green"]}
    else:
        r = check(wd)
        failed = {k for k, v in r["stages"].items() if not v["ok"]}
        red_ok = failed == expected
        red = {"failed": sorted(failed)}
    # ground truth: the reverse of the break, i.e. the original code
    sh(["git", "apply", "-R", "--whitespace=nowarn", str(SCEN_DIR / f"{s['id']}.patch")], wd, check=True)
    g = check(wd)
    if s["category"] == "flaky":
        green_ok = all(stage("test", wd)["ok"] for _ in range(2)) and g["green"]
    else:
        green_ok = g["green"]
    return {"id": s["id"], "red_ok": red_ok, "green_after_fix": green_ok, **red}


def cmd_verify(a: argparse.Namespace) -> None:
    ids = a.ids or [s["id"] for s in catalog()]
    results = []
    for sid in ids:
        r = verify_one(scenario(sid), a.flaky_runs)
        mark = "PASS" if r["red_ok"] and r["green_after_fix"] else "FAIL"
        print(f"{mark} {json.dumps(r)}", flush=True)
        results.append(r)
    ok = sum(r["red_ok"] and r["green_after_fix"] for r in results)
    print(f"\n{ok}/{len(results)} scenarios verified")
    (LAB / "verify-results.json").write_text(json.dumps(results, indent=2))
    sys.exit(0 if ok == len(results) else 1)


def failure_record(sid: str, wd: Path, result: dict, seed: str) -> dict:
    """What a CI agent would see for a red commit. No ground truth (title, category) inside."""
    msg = sh(["git", "log", "-1", "--format=%B"], wd).stdout.strip()
    files = sh(["git", "diff", "--name-only", "HEAD~1", "HEAD"], wd).stdout.split()
    diff = sh(["git", "diff", "HEAD~1", "HEAD"], wd).stdout
    return {
        "run_id": f"lab-{sid}",
        "repo": json.loads(LOCK.read_text())["repo"],
        "commit_message": msg,
        "changed_files": files,
        "diff": diff[:12000],
        "env": {"PYTHONHASHSEED": seed},
        "stages": {k: {"ok": v["ok"], "rc": v["rc"], "seconds": v["seconds"], "log": v["log"]}
                   for k, v in result["stages"].items()},
    }


def run_with_seed(wd: Path, seed: str, stages: tuple[str, ...] | None = None) -> dict:
    old = os.environ.get("PYTHONHASHSEED")
    os.environ["PYTHONHASHSEED"] = seed
    try:
        return check(wd, stages)
    finally:
        os.environ.pop("PYTHONHASHSEED", None) if old is None else os.environ.__setitem__("PYTHONHASHSEED", old)


def cmd_capture(a: argparse.Namespace) -> None:
    """Record the red CI run of each scenario as lab/captures/<id>.json (inputs for triage)."""
    CAPTURES.mkdir(parents=True, exist_ok=True)
    for sid in a.ids or [s["id"] for s in catalog()]:
        s = scenario(sid)
        wd = apply_break(s["id"])
        seeds = [str(i) for i in range(40)] if s["category"] == "flaky" else ["0"]
        for seed in seeds:  # a flaky scenario is captured on a seed where it actually fails
            r = run_with_seed(wd, seed)
            if not r["green"] and (s["category"] != "flaky" or not r["stages"]["test"]["ok"]):
                break
        else:
            sys.exit(f"{sid}: no red run found")
        rec = failure_record(s["id"], wd, r, seed)
        (CAPTURES / f"{s['id']}.json").write_text(json.dumps(rec, indent=1) + "\n")
        failed = [k for k, v in r["stages"].items() if not v["ok"]]
        print(f"{s['id']}: captured (failed: {','.join(failed)}; seed {seed})", flush=True)


def cmd_rerun(a: argparse.Namespace) -> None:
    """Rerun one stage of a scenario's broken commit with another seed (the triage flaky check)."""
    wd = RUNS / scenario(a.id)["id"]
    if not wd.exists():
        wd = apply_break(a.id)
    r = run_with_seed(wd, a.seed, (a.stage,))
    v = r["stages"][a.stage]
    print(json.dumps({"id": a.id, "stage": a.stage, "seed": a.seed, "ok": v["ok"], "seconds": v["seconds"]}))


def cmd_clean(_: argparse.Namespace) -> None:
    if RUNS.exists():
        for wd in RUNS.iterdir():
            git("worktree", "remove", "--force", str(wd), check=False)
        shutil.rmtree(RUNS, ignore_errors=True)
    git("worktree", "prune", check=False)
    print("removed scenario worktrees")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("setup").set_defaults(fn=cmd_setup)
    sub.add_parser("list").set_defaults(fn=cmd_list)
    b = sub.add_parser("break"); b.add_argument("id"); b.set_defaults(fn=cmd_break)
    c = sub.add_parser("check"); c.add_argument("path"); c.add_argument("--stages"); c.set_defaults(fn=cmd_check)
    v = sub.add_parser("verify"); v.add_argument("ids", nargs="*"); v.add_argument("--flaky-runs", type=int, default=8)
    v.set_defaults(fn=cmd_verify)
    cp = sub.add_parser("capture"); cp.add_argument("ids", nargs="*"); cp.set_defaults(fn=cmd_capture)
    rr = sub.add_parser("rerun"); rr.add_argument("id"); rr.add_argument("--stage", default="test")
    rr.add_argument("--seed", default="1"); rr.set_defaults(fn=cmd_rerun)
    sub.add_parser("clean").set_defaults(fn=cmd_clean)
    a = p.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
