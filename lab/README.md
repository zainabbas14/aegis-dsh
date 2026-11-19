# Failure lab (M1)

Reproducible CI failures on a pinned target:
[`multi-agent-finance-auditor`](https://github.com/zainabbas14/multi-agent-finance-auditor) at
`a815035` (v1.0.0). Each scenario is a small patch that turns the target's own CI red. The
ground-truth fix is the reverse patch.

```bash
python3 lab/lab.py setup          # clone at the pinned commit, venv, baseline must be green (~1 min)
python3 lab/lab.py list           # the catalog
python3 lab/lab.py break S03      # prints a worktree path with S03 applied and committed
python3 lab/lab.py check <path>   # runs the CI stages there; JSON on stdout
python3 lab/lab.py verify         # all scenarios: red as expected, green after the fix (~35 min)
python3 lab/lab.py clean
```

## Stages

They mirror the target's `.github/workflows/ci.yml`:

| Stage | Command |
| --- | --- |
| lint | `ruff check .` then `ruff format --check .` |
| type | `mypy` (strict, from the target's pyproject) |
| test | `pytest -q` (SQLite half; the Postgres half is skipped unless `AUDITOR_TEST_DATABASE_URL` is set and `AEGIS_LAB_PG=1`) |
| fixtures | `python -m tests.mock_data.build`, then `git diff --exit-code` on the generated files |
| deps | `pip install --dry-run -r requirements-dev.txt`; only when a requirements file or pyproject changed |

The setup rebuilds the generated PDFs once and commits them on a lab-only branch
(`aegis-lab-base`). The committed PDFs embed zlib output, which differs between zlib builds,
so a byte comparison only passes in the environment that produced them. This was found while
building the lab: the target's fixture check passes in its CI image but fails on Python 3.13
with a different zlib.

## Scenario files

- `scenarios/catalog.json`: metadata. `title` is the ground truth and is never shown to the agent.
  `commit_message` is what the agent sees, written to sound plausible without naming the bug.
- `scenarios/<id>.patch`: the break, applied with `git apply`.
- `dev/scenarios_spec.py` and `dev/author.py`: the exact find/replace edits and the generator.
  After bumping the target commit, rerun `author.py` then `verify`.
- `dev/escaped_spec.py`: mutations the target's CI does not catch (see `ESCAPED.md`).

## Rules for agents

The agent gets the worktree path, the failing stage's log and the commit message. It never sees
the catalog, the patches or `dev/`. The M3 diff guard rejects any change to `tests/` or CI
config, except for scenarios whose break is itself in a test (`S30`, `S31`).
