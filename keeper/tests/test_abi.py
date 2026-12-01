import json
from pathlib import Path

import pytest

from lium_keeper.chain import PLANBOOK_ABI

ARTIFACT = Path(__file__).resolve().parents[2] / "out" / "PlanBook.sol" / "PlanBook.json"


@pytest.mark.skipif(not ARTIFACT.exists(), reason="run `forge build` at the repo root")
def test_keeper_abi_matches_the_compiled_planbook():
    """keeper/lium_keeper/abi/PlanBook.json is a copy for deployment; refresh it from out/ when PlanBook changes."""
    assert PLANBOOK_ABI == json.loads(ARTIFACT.read_text())["abi"]
