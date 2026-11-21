"""Failure scenarios for the pinned multi-agent-finance-auditor commit.

Fields
  id, title       short handle; the title states the bug and is ground truth (never shown to the agent)
  category        logic | type | lint | data | fixtures | flaky | config | deps
  fails           CI stages expected to go red: lint, type, test, fixtures, deps
  difficulty      easy (one obvious line) | medium (needs reading the domain) | hard (subtle or multi-site)
  commit_message  what the "developer" wrote: plausible, and does not name the bug
  edits           exact find/replace pairs; each find must be unique in its file

The ground-truth fix is always the reverse patch (the original code). For `flaky`, the
expected triage outcome is "flaky" and the fix still restores determinism.
"""

E = "src/auditor/rules/engine.py"
ENUMS = "src/auditor/domain/enums.py"
NORM = "src/auditor/agents/normalize.py"
AUTH = "src/auditor/auth.py"
ALOG = "src/auditor/audit_log.py"
PAY = "src/auditor/payments.py"


def ed(file: str, find: str, replace: str) -> dict:
    return {"file": file, "find": find, "replace": replace}


SCENARIOS: list[dict] = [
    # ------------------------------------------------------------------ logic: rules engine
    dict(id="S01", category="logic", fails=["test"], difficulty="medium",
         title="Rate ceiling check uses >= so billing exactly at the contract ceiling is flagged",
         commit_message="rules: treat the contract ceiling as exclusive",
         edits=[ed(E, "elif ln.unit_price > entry.max_unit_price:", "elif ln.unit_price >= entry.max_unit_price:")]),
    dict(id="S02", category="logic", fails=["test"], difficulty="medium",
         title="Near-duplicate window only looks forward from the invoice date",
         commit_message="rules: tighten near-duplicate lookup window",
         edits=[ed(E, "vendor.vendor_id, inv.total, inv.invoice_date - window, inv.invoice_date + window",
                   "vendor.vendor_id, inv.total, inv.invoice_date, inv.invoice_date + window")]),
    dict(id="S03", category="logic", fails=["test"], difficulty="medium",
         title="Line arithmetic is rounded to 0.1 instead of cents, hiding small mismatches",
         commit_message="rules: round line totals before comparing",
         edits=[ed(E, 'expected = (ln.quantity * ln.unit_price).quantize(Decimal("0.01"))',
                   'expected = (ln.quantity * ln.unit_price).quantize(Decimal("0.1"))')]),
    dict(id="S04", category="logic", fails=["test"], difficulty="medium",
         title="Subtotal check only fires when the lines exceed the subtotal, missing inflated headers",
         commit_message="rules: only flag subtotals the lines overshoot",
         edits=[ed(E, "if line_sum != inv.subtotal:", "if line_sum > inv.subtotal:")]),
    dict(id="S05", category="logic", fails=["test"], difficulty="easy",
         title="verdict_for checks REVIEW before BLOCK, so a mixed invoice is only reviewed",
         commit_message="domain: reorder verdict precedence for readability",
         edits=[ed(ENUMS, """    if Severity.BLOCK in severities:
        return Verdict.BLOCK
    if Severity.REVIEW in severities:
        return Verdict.REVIEW""", """    if Severity.REVIEW in severities:
        return Verdict.REVIEW
    if Severity.BLOCK in severities:
        return Verdict.BLOCK""")]),
    dict(id="S06", category="logic", fails=["test", "fixtures"], difficulty="easy",
         title="Remit-to mismatch (bank-detail change) downgraded from BLOCK to REVIEW",
         commit_message="domain: reduce false blocks on vendor bank updates",
         edits=[ed(ENUMS, "FindingCode.REMIT_TO_MISMATCH: Severity.BLOCK,", "FindingCode.REMIT_TO_MISMATCH: Severity.REVIEW,")]),
    dict(id="S09", category="logic", fails=["test"], difficulty="easy",
         title="PO vendor mismatch condition inverted",
         commit_message="rules: simplify PO ownership check",
         edits=[ed(E, "if facts.vendor is not None and po.vendor_id != facts.vendor.vendor_id:",
                   "if facts.vendor is not None and po.vendor_id == facts.vendor.vendor_id:")]),
    dict(id="S12", category="logic", fails=["test"], difficulty="medium",
         title="Exact duplicate no longer suppresses the near-duplicate finding",
         commit_message="rules: report every duplicate signal",
         edits=[ed(E, "        return  # an exact duplicate subsumes the fuzzy signal\n", "")]),
    # ------------------------------------------------------------------ logic: parsing / grounding
    dict(id="S14", category="logic", fails=["test"], difficulty="medium",
         title="Money cleaner no longer strips thousands separators",
         commit_message="parser: keep separators, Decimal handles them",
         edits=[ed(NORM, 'r"[\\s,$€£]|USD|PKR"', 'r"[\\s$€£]|USD|PKR"')]),
    dict(id="S15", category="logic", fails=["test"], difficulty="medium",
         title="Money renderings omit the comma-grouped form, so grounding fails on printed totals",
         commit_message="parser: one canonical money rendering",
         edits=[ed(NORM, 'return {f"{value:,.2f}", f"{value:.2f}"}', 'return {f"{value:.2f}"}')]),
    dict(id="S16", category="logic", fails=["test"], difficulty="medium",
         title="Date renderings drop the ISO form",
         commit_message="parser: prefer human date formats",
         edits=[ed(NORM, "        d.isoformat(),\n", "")]),
    # ------------------------------------------------------------------ logic: security / integrity
    dict(id="S17", category="logic", fails=["lint", "test"], difficulty="hard",
         title="Audit-chain verification ignores the entry hash, so edited entries pass",
         commit_message="audit: avoid recomputing hashes on every verify",
         edits=[ed(ALOG, "if e.seq != i or e.prev_hash != prev or e.hash != expected:",
                   "if e.seq != i or e.prev_hash != prev:")]),
    dict(id="S18", category="logic", fails=["test"], difficulty="medium",
         title="Payment receipts stored by payment id, breaking idempotent replays",
         commit_message="payments: index receipts by payment id",
         edits=[ed(PAY, "self._receipts[idempotency_key] = receipt", "self._receipts[receipt.payment_id] = receipt")]),
    dict(id="S20", category="logic", fails=["test"], difficulty="medium",
         title="Duplicate principal ids are compared case-sensitively",
         commit_message="auth: compare principal ids exactly",
         edits=[ed(AUTH, "if not pid or pid.casefold() in seen_ids:", "if not pid or pid in seen_ids:")]),
    dict(id="S21", category="logic", fails=["test"], difficulty="easy",
         title="Placeholder keys accepted in production",
         commit_message="auth: drop redundant placeholder check",
         edits=[ed(AUTH, 'if len(key) < min_len or (production and "change-me" in key):', "if len(key) < min_len:")]),
    # ------------------------------------------------------------------ type (mypy --strict)
    dict(id="S22", category="type", fails=["type"], difficulty="easy",
         title="_fmt annotated as returning int",
         commit_message="rules: annotate formatter",
         edits=[ed(E, "def _fmt(v: Decimal) -> str:", "def _fmt(v: Decimal) -> int:")]),
    dict(id="S23", category="type", fails=["type"], difficulty="easy",
         title="principals dict annotated with str values",
         commit_message="auth: annotate principal map",
         edits=[ed(AUTH, "principals: dict[str, Principal] = {}", "principals: dict[str, str] = {}")]),
    dict(id="S24", category="type", fails=["type", "test"], difficulty="medium",
         title="InMemoryAuditLog.verify returns bool, breaking the AuditLog protocol",
         commit_message="audit: verify returns a plain flag",
         edits=[ed(ALOG, """    def verify(self) -> ChainVerification:
        return verify_chain(list(self._entries))""", """    def verify(self) -> bool:
        return verify_chain(list(self._entries)).valid""")]),
    # ------------------------------------------------------------------ lint (ruff)
    dict(id="S25", category="lint", fails=["lint"], difficulty="easy",
         title="Unused import in the rules engine",
         commit_message="rules: prep for env-configurable windows",
         edits=[ed(E, "import logging\nimport re\n", "import logging\nimport os\nimport re\n")]),
    dict(id="S26", category="lint", fails=["lint"], difficulty="easy",
         title="assert used for input validation in payments (ruff S101)",
         commit_message="payments: guard against non-positive amounts",
         edits=[ed(PAY, "        with self._lock:\n            if existing",
                   "        assert amount > 0, \"amount must be positive\"\n        with self._lock:\n            if existing")]),
    dict(id="S27", category="lint", fails=["lint"], difficulty="easy",
         title="Unformatted code (ruff format --check)",
         commit_message="payments: tidy constructor",
         edits=[ed(PAY, "        self._receipts: dict[str, PaymentReceipt] = {}",
                   "        self._receipts : dict[str,PaymentReceipt] = { }")]),
    # ------------------------------------------------------------------ data / fixtures
    dict(id="S28", category="data", fails=["fixtures"], difficulty="hard",
         title="Golden scenario S06 repriced so it no longer exceeds the PO budget",
         commit_message="fixtures: update pallet rack price to current list",
         edits=[ed("tests/mock_data/fixtures.py", '_ln("PALLET_RACK", "Selective pallet rack bay", "10", "340.00")',
                   '_ln("PALLET_RACK", "Selective pallet rack bay", "10", "240.00")')]),
    dict(id="S29", category="fixtures", fails=["fixtures"], difficulty="medium",
         title="Invoice body font changed without regenerating committed PDFs",
         commit_message="render: larger body text for readability",
         edits=[ed("tests/mock_data/render_invoices.py", 'ParagraphStyle("body", parent=_SS["Normal"], fontSize=9, leading=12)',
                   'ParagraphStyle("body", parent=_SS["Normal"], fontSize=10, leading=12)')]),
    # ------------------------------------------------------------------ flaky
    # ------------------------------------------------------------------ added after first verify
    dict(id="S30", category="flaky", fails=["test"], difficulty="hard",
         title="Report summary joins finding codes from a set: order depends on PYTHONHASHSEED",
         commit_message="rules: one-line finding summary for notifications",
         edits=[ed(E, "def audit(inv: ExtractedInvoice", """def summarize_codes(findings: Iterable[Finding]) -> str:
    \"\"\"One-line summary for notifications, e.g. 'PO_UNKNOWN, VENDOR_UNKNOWN'.\"\"\"
    return ", ".join({f.code.value for f in findings})


def audit(inv: ExtractedInvoice"""),
                ed("tests/test_rules_unit.py", "from auditor.rules.engine import evaluate, resolve_rate_entry",
                   "from auditor.rules.engine import evaluate, resolve_rate_entry, summarize_codes"),
                ed("tests/test_rules_unit.py", "    ExtractedLineItem,\n    LedgerFacts,", "    ExtractedLineItem,\n    Finding,\n    LedgerFacts,"),
                ed("tests/test_rules_unit.py", "def test_unknown_vendor_blocks() -> None:", """def test_summary_lists_each_code_once() -> None:
    found = [
        Finding(code=FindingCode.VENDOR_UNKNOWN, message="a"),
        Finding(code=FindingCode.PO_UNKNOWN, message="b"),
        Finding(code=FindingCode.PO_UNKNOWN, message="c"),
    ]
    assert summarize_codes(found) == "PO_UNKNOWN, VENDOR_UNKNOWN"


def test_unknown_vendor_blocks() -> None:""")]),
    dict(id="S33", category="logic", fails=["test"], difficulty="easy",
         title="Missing-contract check tests for None, so an empty rate card skips the price check",
         commit_message="rules: rate card may be absent rather than empty",
         edits=[ed(E, "    if not facts.rate_card:\n", "    if facts.rate_card is None:\n")]),
    dict(id="S34", category="logic", fails=["test"], difficulty="medium",
         title="Payment receipt stores the full account number instead of its last 4 characters",
         commit_message="payments: keep the account on the receipt for reconciliation",
         edits=[ed(PAY, "account_tail=account[-4:],", "account_tail=account,")]),
    dict(id="S35", category="logic", fails=["test"], difficulty="hard",
         title="Audit-chain verification advances with prev_hash instead of the entry hash",
         commit_message="audit: walk the chain by stored links",
         edits=[ed(ALOG, "        prev = e.hash\n    return ChainVerification(valid=True", "        prev = e.prev_hash\n    return ChainVerification(valid=True")]),
    dict(id="S36", category="logic", fails=["test"], difficulty="easy",
         title="Minimum API key length lowered from 16 to 8",
         commit_message="auth: allow shorter keys in dev",
         edits=[ed(AUTH, "MIN_KEY_LENGTH = 16", "MIN_KEY_LENGTH = 8")]),
    dict(id="S38", category="type", fails=["type"], difficulty="medium",
         title="Simulated gateway takes amount as float, no longer matching the PaymentGateway protocol",
         commit_message="payments: accept float amounts from the API layer",
         edits=[ed(PAY, """    def execute(
        self, *, idempotency_key: str, vendor_id: str, amount: Decimal, currency: str, account: str
    ) -> PaymentReceipt:
        with self._lock:""", """    def execute(
        self, *, idempotency_key: str, vendor_id: str, amount: float, currency: str, account: str
    ) -> PaymentReceipt:
        with self._lock:""")]),
    # ------------------------------------------------------------------ config / deps
    dict(id="S31", category="config", fails=["test"], difficulty="easy",
         title="Unregistered pytest marker under --strict-markers",
         commit_message="tests: tag the slow rule tests",
         edits=[ed("tests/test_rules_unit.py", "def test_unknown_vendor_blocks() -> None:",
                   "@pytest.mark.slow\ndef test_unknown_vendor_blocks() -> None:")]),
    dict(id="S32", category="deps", fails=["deps"], difficulty="easy",
         title="Dev requirement pinned to a mypy version that does not exist",
         commit_message="deps: bump mypy",
         edits=[ed("requirements-dev.txt", "mypy==2.4.1", "mypy==2.4.99")]),
]
