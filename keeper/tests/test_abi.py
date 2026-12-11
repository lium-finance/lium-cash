import json
from pathlib import Path

import pytest

from lium_keeper.chain import BASKETBOOK_ABI, PLANBOOK_ABI

ARTIFACT = Path(__file__).resolve().parents[2] / "out" / "PlanBook.sol" / "PlanBook.json"


@pytest.mark.skipif(not ARTIFACT.exists(), reason="run `forge build` at the repo root")
def test_keeper_abi_matches_the_compiled_planbook():
    """keeper/lium_keeper/abi/PlanBook.json is a copy for deployment; refresh it from out/ when PlanBook changes."""
    assert PLANBOOK_ABI == json.loads(ARTIFACT.read_text())["abi"]


BASKET_ARTIFACT = ARTIFACT.parents[1] / "BasketBook.sol" / "BasketBook.json"


@pytest.mark.skipif(not BASKET_ARTIFACT.exists(), reason="run `forge build` at the repo root")
def test_keeper_abi_matches_the_compiled_basketbook():
    assert BASKETBOOK_ABI == json.loads(BASKET_ARTIFACT.read_text())["abi"]


def test_basketbook_fields_sit_where_the_keeper_reads_them():
    """chain.BasketBook reads getPlan and getBasket by position."""
    def fields(fn):
        return [c["name"] for c in next(e for e in BASKETBOOK_ABI if e.get("name") == fn)["outputs"][0]["components"]]

    assert fields("getPlan") == ["owner", "status", "periods", "paid", "grace", "basket", "funder", "start", "treasury",
                                 "balance", "instalment", "principal", "down", "fee", "due", "coupons", "units"]
    basket = fields("getBasket")
    assert (basket[5], basket[6], basket[7]) == ("maxOpen", "name", "legs")
    legs = next(e for e in BASKETBOOK_ABI if e.get("name") == "getBasket")["outputs"][0]["components"][7]["components"]
    assert legs[0]["name"] == "stock"


def test_the_basketbook_abi_is_version_2():
    """The keep rule: `stop` and a treasury, and nothing left that settles at a price. The version-1 ABI must not
    come back into this folder: the keeper would then call functions the version-2 contract does not have."""
    functions = {e["name"] for e in BASKETBOOK_ABI if e.get("type") == "function"}
    assert {"stop", "claimFor", "defaultAt", "nextDue", "nextPayment", "treasury"} <= functions
    assert not {"settle", "settleWithoutPrice", "feedDead", "owedNow", "valueNow", "quoteFee"} & functions
