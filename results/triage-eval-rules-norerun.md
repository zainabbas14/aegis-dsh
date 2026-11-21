# Triage evaluation: rules-norerun

Scenarios: 31. Category correct: **30/31**. Top suspect file correct: **31/31**.
Rules decisions below 0.6 confidence (parser gaps, routed to the LLM when one is set): none.
Model calls: 0 (0.00 per scenario), tokens: 0 in / 0 out. Reruns: 0.

| Truth category | Correct |
| --- | --- |
| code_bug | 19/19 |
| type_error | 4/4 |
| lint | 3/3 |
| fixtures_stale | 2/2 |
| flaky | 0/1 |
| config | 1/1 |
| deps | 1/1 |

| Id | Truth | Triage | Method | Conf | Top file | File ok |
| --- | --- | --- | --- | --- | --- | --- |
| S01 | code_bug | code_bug | rules | 0.75 | `src/auditor/rules/engine.py` | yes |
| S02 | code_bug | code_bug | rules | 0.75 | `src/auditor/rules/engine.py` | yes |
| S03 | code_bug | code_bug | rules | 0.75 | `src/auditor/rules/engine.py` | yes |
| S04 | code_bug | code_bug | rules | 0.75 | `src/auditor/rules/engine.py` | yes |
| S05 | code_bug | code_bug | rules | 0.75 | `src/auditor/domain/enums.py` | yes |
| S06 | code_bug | code_bug | rules | 0.75 | `src/auditor/domain/enums.py` | yes |
| S09 | code_bug | code_bug | rules | 0.75 | `src/auditor/rules/engine.py` | yes |
| S12 | code_bug | code_bug | rules | 0.75 | `src/auditor/rules/engine.py` | yes |
| S14 | code_bug | code_bug | rules | 0.75 | `src/auditor/agents/normalize.py` | yes |
| S15 | code_bug | code_bug | rules | 0.75 | `src/auditor/agents/normalize.py` | yes |
| S16 | code_bug | code_bug | rules | 0.75 | `src/auditor/agents/normalize.py` | yes |
| S17 | code_bug | code_bug | rules | 0.75 | `src/auditor/audit_log.py` | yes |
| S18 | code_bug | code_bug | rules | 0.75 | `src/auditor/payments.py` | yes |
| S20 | code_bug | code_bug | rules | 0.75 | `src/auditor/auth.py` | yes |
| S21 | code_bug | code_bug | rules | 0.75 | `src/auditor/auth.py` | yes |
| S22 | type_error | type_error | rules | 0.9 | `src/auditor/rules/engine.py` | yes |
| S23 | type_error | type_error | rules | 0.9 | `src/auditor/auth.py` | yes |
| S24 | type_error | type_error | rules | 0.9 | `src/auditor/audit_log.py` | yes |
| S25 | lint | lint | rules | 0.95 | `src/auditor/rules/engine.py` | yes |
| S26 | lint | lint | rules | 0.95 | `src/auditor/payments.py` | yes |
| S27 | lint | lint | rules | 0.95 | `src/auditor/payments.py` | yes |
| S28 | fixtures_stale | fixtures_stale | rules | 0.85 | `tests/mock_data/fixtures.py` | yes |
| S29 | fixtures_stale | fixtures_stale | rules | 0.85 | `tests/mock_data/render_invoices.py` | yes |
| S30 | flaky | **code_bug** | rules | 0.75 | `tests/test_rules_unit.py` | yes |
| S33 | code_bug | code_bug | rules | 0.75 | `src/auditor/rules/engine.py` | yes |
| S34 | code_bug | code_bug | rules | 0.75 | `src/auditor/payments.py` | yes |
| S35 | code_bug | code_bug | rules | 0.75 | `src/auditor/audit_log.py` | yes |
| S36 | code_bug | code_bug | rules | 0.75 | `src/auditor/auth.py` | yes |
| S38 | type_error | type_error | rules | 0.9 | `src/auditor/payments.py` | yes |
| S31 | config | config | rules | 0.9 | `tests/test_rules_unit.py` | yes |
| S32 | deps | deps | rules | 0.95 | `requirements-dev.txt` | yes |
