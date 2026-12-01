# Benchmark summary

Scenarios in the lab: 31. Generated 2026-12-01T09:08Z.

| Config | Ran | Fixed | Exact original | Mergeable (reviewed) | Flaky handled | Median attempts | Median s | Requests/fix | Tokens/fix | Guard reverts | Blocked |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A: OpenRouter free (Nemotron, North), then Groq | 31 | 30/31 | 27 | 29 | 1 | 1 | 101 | 6.3 | 73636 | 0 | 0 |
| C: baseline: rerun only, no model | 31 | 0/31 pass on rerun | - | - | 0 | - | 35 | 0 | 0 | - | - |

Counts are out of the scenarios each configuration ran; 31 is a small sample, so read counts, not percentages.

## Config A by difficulty and category

| Group | Resolved (fixed, or flaky correctly left alone) |
| --- | --- |
| easy | 13/13 |
| medium | 14/14 |
| hard | 4/4 |
| logic | 19/19 |
| type | 4/4 |
| lint | 3/3 |
| data | 1/1 |
| fixtures | 1/1 |
| flaky | 1/1 |
| config | 1/1 |
| deps | 1/1 |
