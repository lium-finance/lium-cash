# Use your AI agent

Your AI agent can read your plans, tell you what is due and when, and get your next payment ready for you to approve. You can also put every due date in your calendar.

Nothing here takes a payment by itself. LIUM Own never signs or sends anything for you: your wallet approves every payment.

## What you can do

- **See your due dates in your calendar.** One link, added once.
- **Ask your agent about your plans.** It reads the stock, the payments made, the next amount, the due date and the last day to pay.
- **Let your agent get a payment ready.** It prepares the steps. You, or an agent that you gave a wallet, approve and send them.

## Get your links

1. Open **Your plans** in the app with your wallet connected.
2. In the reminders row, press **Set up** (it reads **Remind me** or **Change** when email or Telegram reminders are available).
3. Copy the **Calendar** link or the **AI agent** link.

The row shows while you have an open plan. Both links contain your wallet address.

## Put your due dates in your calendar

Add the **Calendar** link as a subscription, so it keeps itself up to date:

- **Google Calendar:** on a computer, next to **Other calendars** press **+**, choose **From URL** and paste the link.
- **Apple Calendar:** on a Mac, choose **File**, then **New Calendar Subscription**, and paste the link.
- **Outlook:** choose **Add calendar**, then **Subscribe from web**, and paste the link.

Each payment appears as its own event at its due time, with the amount and a link to the plan.

{% hint style="info" %}
The events carry alerts 3 days and 1 day before each due date, but your calendar app decides whether to show them. Google Calendar leaves alerts out of subscribed calendars, and Apple Calendar asks whether to remove them. Calendar apps also refresh on their own timetable, sometimes only a few times a day. Check the plan page for the exact state of a plan.
{% endhint %}

## Ask an agent that can open links

Paste the **AI agent** link into a chat and ask, for example:

> This link lists my LIUM Own plans. What do I owe next, and when is the last day to pay?

This works with any agent that can open a web link. The answer comes straight from the same contract the app reads.

## Add the connector

A connector lets your agent look up plans by itself, without you pasting a link each time. The connector address is the app's web address followed by `/api/mcp`. It needs no sign-in.

| Agent | Where to add it |
|---|---|
| Claude | **Customize**, then **Connectors**, then **Add custom connector**. Paste the address and press **Add**. On Team and Enterprise plans an owner adds it under **Organization settings**, then **Connectors**. |
| ChatGPT | **Settings**, then **Apps & Connectors**, then **Advanced settings**: turn on **Developer mode**. Back in **Apps & Connectors**, press **Create**, paste the address, give it a name and choose no authentication. Developer mode depends on your plan. |
| Grok | Open `grok.com/connectors`, press **New Connector**, choose **Custom** and paste the address. |

Then tell the agent your wallet address and ask about your plans.

The connector gives the agent three things it can do:

- **List plans** for a wallet address.
- **Get one plan** by its number, with every payment still to come.
- **Prepare a payment** for a plan and a paying wallet.

{% hint style="warning" %}
We tested the link and the connector with the standard connector tools, and paid a test payment through them on the test network. We have not tested the menus inside each agent app, and those menus change. If a step looks different, look for "custom connector" in the app's settings.
{% endhint %}

## Pay through your agent

1. Ask the agent to prepare your next payment, and tell it which wallet pays.
2. It shows the amount, the plan, the network and up to two steps: allow USDC for exactly that amount, then pay.
3. Approve the steps in your wallet. An agent with no wallet of its own hands the steps to you.

Before you approve, check three things: the amount matches your plan page, the network is Base, and the payment goes to the PlanBook contract listed on [status and addresses](../how-it-works/status-and-addresses.md).

- **One send, one payment.** Each pay step pays exactly one payment. Never send the same pay step twice. After paying, have the agent read the plan again.
- **Any wallet can pay.** Paying a plan does not change who owns it.
- **Nothing is automatic.** A payment happens only when a wallet sends it. If your agent has its own wallet, give it only as much USDC as you want it to be able to spend.

### Bankr wallets

The connector is built to work with Bankr wallets, whose agent can add a connector by its address and send the prepared steps itself. In the Bankr console, open the account menu, choose **Connections**, press **Connect** on **Custom MCPs**, paste the connector address, and pick **HTTP** with no sign-in. Each prepared step is a plain contract call on Base, so Bankr refuses it unless the wallet has **Enable arbitrary contract calls** switched on, two-step sign-in set up and its permitted-recipients list off. The wallet pays its own network fee in ETH. We followed Bankr's published documentation and have not yet tested this with a Bankr wallet.

## What the links show

Anyone who has one of your links can see that wallet's plans and due dates. That information is already public on Base. The links cannot move money or change a plan, and they carry no email address or Telegram details.

{% hint style="info" %}
Calendars and agents are a convenience. Your due dates and grace days apply whether or not one of them reminds you.
{% endhint %}
