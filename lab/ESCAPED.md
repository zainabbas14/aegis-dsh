# Bugs the target's CI does not catch

While building the lab, seven plausible one-line bugs were planted in
`multi-agent-finance-auditor` at `a815035`. With each one in place, every CI stage still passed
(lint, mypy --strict, 198 SQLite tests, fixtures). They are test gaps in the target, not lab
scenarios: a green CI never triggers the agent.

| Id | Bug that went unnoticed | Why it matters |
| --- | --- | --- |
| S07 | Remit-to check compares only the last 4 characters of the bank account | A fraudster's account with the same last 4 digits passes the business-email-compromise check. Highest risk of the six. |
| S08 | PO budget compares the pre-tax subtotal instead of the total | Invoices whose tax pushes them over budget pass |
| S10 | Ambiguous rate-card descriptions resolve to the first candidate | Silently picks a price ceiling instead of escalating to a human |
| S11 | Description normaliser drops digits | Numbered items ("Tier 1" vs "Tier 2") can match the wrong rate |
| S13 | Findings sorted by message only | Output order changes; reports and logs stop being byte-stable |
| S37 | Audit entries skip the JSON round-trip before hashing | `entry_hash` serialises with no `default=`, so a `Decimal` or `datetime` in `details` would crash `append`; no test passes such values |
| S19 | Role check requires every listed role instead of any | Latent: every endpoint today passes at most one role to `require()`, so nothing breaks yet; the first multi-role endpoint would reject single-role users |

The edits are in `dev/escaped_spec.py`. Each gap needs one focused unit test in the target
repo; a test that fails on the mutated line and passes on the original closes it. Once those
tests exist in the target, these become valid lab scenarios.
