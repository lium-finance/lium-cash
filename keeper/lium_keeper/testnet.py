"""Test networks only: copies Base mainnet Chainlink prices into the test feeds the keeper owns, so PlanBook on Base
Sepolia prices plans at real prices. A feed is posted when the mainnet answer changed or the test feed is older than
`refresh` (6 hours), so it never reaches PlanBook's 25-hour limit."""
from __future__ import annotations

import logging

from eth_utils import to_checksum_address
from web3 import Web3

from .chain import Book

log = logging.getLogger(__name__)

FEED_ABI = [
    {"type": "function", "name": "latestRoundData", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "", "type": "uint80"}, {"name": "", "type": "int256"}, {"name": "", "type": "uint256"},
                 {"name": "", "type": "uint256"}, {"name": "", "type": "uint80"}]},
    {"type": "function", "name": "setAnswer", "stateMutability": "nonpayable", "inputs": [{"name": "answer_", "type": "int256"}], "outputs": []},
]


class FeedPoster:
    def __init__(self, book: Book, mainnet: Web3, feeds: list[tuple[str, str, str]], refresh: int = 6 * 3600):
        if book.chain_id == 8453:
            raise ValueError("test feeds are for test networks only")
        self.book = book
        self.mainnet = mainnet
        self.feeds = [(s, to_checksum_address(t), to_checksum_address(m)) for s, t, m in feeds]
        self.refresh = refresh

    @classmethod
    def connect(cls, book: Book, mainnet_rpc: str, feeds: list[tuple[str, str, str]]) -> "FeedPoster":
        return cls(book, Web3(Web3.HTTPProvider(mainnet_rpc, request_kwargs={"timeout": 20})), feeds)

    def run(self, now: int) -> list[str]:
        events = []
        for symbol, test, main in self.feeds:
            _, answer, _, _, _ = self.mainnet.eth.contract(address=main, abi=FEED_ABI).functions.latestRoundData().call()
            if answer <= 0:
                continue
            feed = self.book.w3.eth.contract(address=test, abi=FEED_ABI)
            _, current, _, updated, _ = feed.functions.latestRoundData().call()
            if current == answer and now - updated < self.refresh:
                continue
            r = self.book.send_fn(feed.functions.setAnswer(answer))
            events.append(f"posted {symbol} {answer / 1e8:.2f}" + (f" ({r.tx})" if r.tx else f" [{r.error}]") if r.ok else f"posting {symbol} failed: {r.error}")
        return events
