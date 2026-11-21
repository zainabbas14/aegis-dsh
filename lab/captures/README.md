# Captures

`python3 lab/lab.py capture` records each scenario's red CI run as `<id>.json`: the commit message,
changed files, diff and every stage's log, exactly what a CI agent would see. No ground truth is
inside. Triage is developed and scored against these files offline; `lab.py rerun` replays a
stage when triage needs the flaky check. Logs contain absolute paths from the machine that made
the capture; that is harmless, and recapturing on your machine replaces them.
