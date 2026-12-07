# Contracts and controls

lium.cash runs on one contract on Base, PlanBook, plus three pieces it uses. This page says who can do what.

## The pieces

- **PlanBook** holds every plan:
  - It takes your down payment, takes the rest from LIUM's funding account and buys the stock.
  - It holds the stock while you pay.
  - It splits the stock when a plan is walked away from or settled.
- **The market adapter (AeroMarket)** buys stock tokens on Aerodrome. It refuses a trade if the pool price is far from the price feed, or has moved in the same second.
- **The market calendar** lists US market holidays and early closes.
- **Coinbase's oracle registry** tells PlanBook when Coinbase has paused a stock for a corporate action.

## Prices you accept

- **Signed by LIUM:** every plan starts from a price LIUM's pricing service signs for your wallet only.
- **Short-lived:** it is valid for 2 minutes.
- **One use:** it can be used once.
- **Checked on chain:** PlanBook checks the signature, and it also checks the terms against limits written into the contract:
  - 1 to 6 payments
  - exactly 30 days apart
  - 3 to 7 grace days
  - a rate and a down payment inside set bounds

  A plan outside those limits can't be opened, even with a valid signature.

## What LIUM can change

LIUM's admin account is a multi-signature Safe. It can:

- pause and unpause new plans
- set the limits above and each stock's limit on open plans
- change the key that signs prices
- change the account that funds new plans
- switch off the sequencer uptime check (`disableSequencerCheck`) and the Coinbase registry check (`disableRegistryCheck`), for open plans too. Each switch is one way: no address can be set again, so the check cannot be pointed at a contract that blocks settling

## What LIUM can't do

- Take or move the stock in your plan while you're paying on time.
- Change the terms of a plan after it starts.
- Stop you paying, paying off, walking away, or collecting your stock. The pause only stops new plans.
- Send your stock to anyone but you. LIUM's service can only send stock to the wallet it belongs to.

## Audits

At launch the contract has been reviewed by LIUM and by independent reviewers, but not by an external audit firm. An external audit is planned before limits are raised. This page will link to it.
