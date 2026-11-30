# Stocks and prices

## The ten stocks

| Stock | Token | Pay in 3 down | Pay in 6 down |
|---|---|---|---|
| Apple | AAPLc | 25% | 25% |
| Microsoft | MSFTc | 25% | 25% |
| Amazon | AMZNc | 30% | 25% |
| Alphabet | GOOGLc | 30% | 25% |
| Meta | METAc | 30% | 25% |
| Tesla | TSLAc | 35% | 30% |
| NVIDIA | NVDAc | 40% | 35% |
| Intel | INTCc | 50% | 40% |
| Circle | CRCLc | 50% | 50% |
| Strategy | MSTRc | 50% | 50% |

These are the launch down payments (27 Nov 2026). LIUM recalculates them every day from how much each stock's price moves, and the app always shows today's. If prices haven't been recalculated for 48 hours, new plans pause until they are.

## What the tokens are

The stocks are Coinbase stock tokens on Base, one token per share of the US stock.

- **Issuer:** Coinbase.
- **Dividends:** each token follows its stock's price, including dividends, which Coinbase adds through a multiplier on the token.
- **Shareholder rights:** a token may carry no shareholder rights, such as voting.
- **Selling:** you can hold the tokens in any Base wallet and sell them on Base markets. Redeeming them with Coinbase is limited to holders who meet Coinbase's own conditions.

## Where prices come from

- **Feeds:** lium.cash prices plans with Chainlink price feeds for each Coinbase stock token on Base. They update 24 hours a day, 5 days a week, and freeze at weekends, on US holidays and during Coinbase pauses.
- **Buying:** when your plan starts, the contract buys the stock on an Aerodrome pool on Base, and refuses the trade if the pool price is far from the feed.

## How much LIUM offers per stock

Each stock has a limit on the total of open plans, set by how much can be traded in its pool. When a stock is full, the app shows "Full for now" on that stock and suggests another.
