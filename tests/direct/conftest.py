"""Direct-mode setup (genlayer-test). Runs contracts/source_check.py against the REAL GenVM
standard library named by the contract's runner pin, taken from the genvm-manager release in
GENVM_VERSION (default: v0.6.0-rc17, what Testnet Bradbury and Testnet Clarke nodes run).

One seam is fixed here: in GenVM v0.6 the host answers ExecPrompt with TEXT in both response
formats and the SDK itself json.loads() it for response_format="json". genlayer-test 0.30's LLM
mock pre-parses JSON mocks into a dict, which the v0.6 SDK rejects ("JSON result is not text").
The wrapper hands the SDK the text the host would.
"""

import json
import os
import sys
from pathlib import Path

os.environ.setdefault("GENVM_VERSION", "v0.6.0-rc17")

import pytest  # noqa: E402

import gltest.direct.wasi_mock as wasi_mock  # noqa: E402

CONTRACT = str(Path(__file__).resolve().parents[2] / "contracts" / "source_check.py")
MODULE_NAME = "_contract_source_check"  # how genlayer-test registers the loaded contract

_stock_llm = wasi_mock._handle_llm_request


def _llm_as_text(vm, data):
    response = vm._match_llm_mock(data.get("prompt", ""))
    if response is None:
        return _stock_llm(vm, data)
    if not isinstance(response, str):
        response = json.dumps(response)
    return {"ok": response}


@pytest.fixture(autouse=True)
def _llm_text(monkeypatch):
    monkeypatch.setattr(wasi_mock, "_handle_llm_request", _llm_as_text)


@pytest.fixture
def contract(direct_vm, direct_deploy, direct_alice):
    direct_vm.check_pickling = True
    direct_vm.strict_mocks = True
    c = direct_deploy(CONTRACT)
    direct_vm.sender = direct_alice
    return c


@pytest.fixture
def module(contract):
    """The loaded contract module, for its module-level helpers."""
    return sys.modules[MODULE_NAME]


def mock_page(direct_vm, url_regex: str, text: str) -> None:
    direct_vm.mock_web(url_regex, {"status": 200, "body": text})


def mock_judgement(direct_vm, status: str, why: str = "grounded reason") -> None:
    direct_vm.mock_llm(r"usable EVIDENCE", json.dumps({"status": status, "why": why}))
