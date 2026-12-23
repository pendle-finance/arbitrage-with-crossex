# Getting started

The same coin's funding often trades at different fixed rates on different exchanges. This terminal helps you lock in that gap and earn it as a fixed return, with no bet on price.

**Set up in four steps:**

1. **Fund Gate** ([sign up](https://www.gate.com/signup)) and **enable CrossEx** at [gate.com/crossex](https://www.gate.com/crossex). Move funds into CrossEx, with a buffer on top of what you plan to trade (see Managing your arbitrage position).
2. **Create an API key** in [API Management](https://www.gate.com/myaccount/api_key_manage): APIv4, Trading account, IP permissions "Later" unless your IP is fixed. Turn on **Cross-Exchange: Read and Write** and **Spot Trading: Read Only**. Leave everything else off, including Withdrawal.
3. Paste the key into the **Gate API key** step. It never leaves this machine.
4. **Connect your Boros wallet** and log in, so the terminal can track and trade your Boros positions.

Then read **How the strategy works** once. Already trading? **Managing your arbitrage position** has the daily routine.

---

# How the strategy works

> **TL;DR** You hold four positions of the same size. Price moves and floating funding cancel out, and you earn the gap between two fixed rates until maturity.

## What do you hold?

Say ETH funding is priced at 5% fixed on Gate and 8% fixed on Hyperliquid. You open:

```diagram
strategy
```

- The two **perps** cancel each other's price moves.
- Each **Boros** position swaps its venue's floating funding for a fixed rate.
- What's left is the **locked spread**: 8% − 5% = 3% a year on the full size, until the Boros market matures.

On an Opportunities card, **More details** shows the same legs:

```diagram
legs
```

Some pairs have a Boros **spread market** (e.g. "ETH Spread HL-GATE"). One spread position then replaces the two Boros positions, with one fee and one margin.

## How is my profit calculated?

**Est. profit** = locked spread × size × time to maturity − costs.

**APR** = that profit as a yearly return on your **capital**, the margin the perps and Boros positions post. Roughly, APR ≈ (locked spread − costs) × leverage.

In the example above, $200k of capital at 8× leverage holds $1.6M a leg. The 3% spread earns 24% on capital before costs, and about 19% after them, which is the APR the card's **Net effect** line shows.

## What fees do I pay?

| Fee | When | New position | Rollover |
|---|---|---|---|
| Boros taker fee | Opening the Boros side | ✓ | ✓ |
| Boros settlement fee | Over the life of the position | ✓ | ✓ |
| Perp entry fees and slippage | Opening the perps | ✓ | — you already hold them |
| Perp exit fees and slippage | Only if you close the perps at maturity | If you close | If you close |

```diagram
profit
```

> **Pro tip** Rolling over is the cheapest way to keep earning: keep the perps open and lock a new Boros rate on them. Keep rolling and the perps never pay fees again.

---

# Opening a position

> **TL;DR** Pick an opportunity, lock the rate on Boros, then hedge with the perps. Try a small amount first.

## 1. Find an opportunity

![The assumptions bar above the Opportunities scan](./Assumptions.png)

The bar on top sets how every card is priced:

| Setting | What it does |
|---|---|
| **Capital to simulate** | The margin you'll post. Each card sizes its position to use it. |
| **Perp entry** | **2 market orders**, or **Limit + Market** (one side pays the cheaper maker fee) |
| **Perps at maturity** | **Roll over** (no closing fees) or **Close positions** |

Each card shows its **APR** on capital, **Est. profit**, **Capital**, **Notional** and **Maturity**. **Filters** narrow by venue and maturity. Tick **I already hold the perps** when you're rolling over, so the card drops the perp entry costs.

Click a card for **More details**: the legs and Net effect shown in How the strategy works, a profit chart like the one above, and the capital the trade needs.

## 2. Lock the rate

Click **Open this strategy**. Step one is the Boros order, filled in from the card. Always do this first: Boros prices move more with size, so lock the rate before you hedge.

If you leave after this step, you hold the rate with no hedge, which carries price risk. The Positions tab will offer to finish it.

## 3. Hedge the perps

Step two is the perp pair, sized to match your Boros position. Under **How to fill**, pick one of two (Maker + taker is what the card calls Limit + Market):

```flow
? Is the order large? | More than the book takes at once
yes: Turn on TWAP | Splits it over time. Less impact, but price can move.
? Are you in a hurry?
yes: Taker + taker | Both legs at market
end: Maker + taker | A limit order on one side, each fill hedged at market. Cheaper.
```

With Maker + taker, **Order settings** sets **Taker after** (when whatever is still unfilled goes to market: 5m, 10m, Never or a custom time) and **Re-peg if behind** (how far the limit may fall behind the book before it moves). With TWAP on, **Taker after** applies to each slice and follows the slice interval: a change to the duration or the slice count sets it to 80% of the new interval. A TWAP takes at most one slice a minute.

For paired perpetual closes, set **Max close spread** under **Order settings**, or leave it blank for no limit. With TWAP off, both maker and market closes wait for the full matched size and submit one paired close when eligible. Any unmatched size remains open. With TWAP on, before each slice the app walks both books for the full slice including carry. It subtracts the average long exit bid from the average short buyback ask in USD per coin, treating USDT and USDC at par and excluding fees. A limit of 0.10 allows spreads up to $0.10, including negative spreads. If the spread is higher or either book is unavailable or too thin, the slice waits and resumes automatically when eligible. This can extend the run. You can still pause or stop. The check only gates the start of a close or slice. Resting orders and hedges continue, so the final spread can exceed the limit.

While the limit order rests, the run window shows it on the order book. **To best** moves it to the best price, or type a price to move it there. **Market order now** finishes at market, and **Hold to stop** ends the run.

> **Pro tip** For a large position, open it in a few rounds (5 × $100k rather than $500k at once).

---

# Tools

## Positions

![A coin card on the Positions tab](./CurrentPosition.png)

One card per coin: **Total PnL**, **Current APR** (the fixed rate you've locked, plus an estimate for any part with no Boros position; hover it for the split), **Current capital**, and the **liquidation chip**: the coin price at which CrossEx liquidates (amber inside a 30% move, red inside 15%).

Click a pair for **Close perps**, **Close Boros**, **Roll over** and **Share**. **Fees ›** picks which perp fees count against the pair. **Exclude** (⋯ menu) takes a position out of the hedge, PnL and capital. A position tagged **Wrong side** adds risk instead of hedging it, so close it.

## Accounts

Each account's margin (it liquidates at 100% maintenance used), each CrossEx wallet's cash and uPnL, and the **Clear debt** card, which tells you whether clearing your debt is worth it now.

## Rebalance

| Tool | Use it to |
|---|---|
| **Move cash** | Clear debt, balance wallets by position size, or move a custom amount |
| **Realize uPnL, then** a route | Inside **Clear debt**, two steps. Step 1: pick an exchange with a winning leg and realize; the tally shows how much of the debt the route now clears. Realize on another exchange if you need more. Step 2: **Continue** to the route and move the cash. Your size stays the same. |
| **Delever** | Shrink a pair: perps and Boros together. Open it from the pair on **Positions**, or from **Delever a pair** on the Clear debt card. |

Cash moves by **Spot loop** (a few dollars a round, needs available margin), **Convert** (instant, 0.2%), or **Spot loop + Convert** (loop what margin allows, convert the rest). Realize, Delever and TWAP runs can be paused while they run; Stop (TWAP) or Abandon (Realize, Delever) ends one. A cash move can't be stopped once started. If a run stops on its own, **Resume** never sends a step twice.

## Manual transfer

Moves USDT and USDC between Gate spot and your CrossEx wallets, which Gate's website can't do. Your key needs **Spot Trading: Read Only**.

| Wallet | In | Out |
|---|---|---|
| USDT · CrossEx | Free, 3 s | Free, 3 s |
| USDC · Gate | Free, 5 s | Free, 5 s |
| USDC · Hyperliquid | $0.05, 2 min | $1.00, 6.5 min |
| USDC · Lighter | $1.03, 4 min | Free, 3 min |

---

# Risks

> **TL;DR** "Fixed" means the rate is fixed, not that the trade is risk-free. Some risks you can watch and act on. Others come with the trade, and you accept them when you open it.

## Risks to watch

### On CrossEx: liquidation in a rally

Your perps cancel each other's price, but not each other's margin. In a rally the position grows, so it needs more margin. At the same time the short leg's wallet goes into debt, and that debt needs margin too. A big enough rally can liquidate a hedged account. A fall is gentler: it costs interest and some yield, but it doesn't liquidate.

**What to do:** keep a buffer, watch the liquidation chip, and act before it turns red.

### On CrossEx: debt

A big enough move puts the losing leg's wallet into debt, because only cash can move between wallets, not gains. Debt pays interest every hour and ties up margin. Left alone through a long trend, it can take a large share of the yield.

**What to do:** clear it while it's cheap. **Managing your arbitrage position** shows how.

### On Boros: liquidation from a rate move

Each Boros position has its own margin. It liquidates if the funding rate moves far enough against your side.

**What to do:** keep your liquidation APR around 5% away from the current mark rate. **Add Boros margin** appears when it's closer.

### On Boros: maturity

When a Boros market matures, its fixed rate ends. Perps still open after that earn or pay floating funding again, with nothing locked.

**What to do:** roll over or close in the last 10 days before maturity, when **Roll over** lights up. Rolling much earlier gives up the rate you locked (see the FAQ).

### When you trade: costs and unhedged moments

Perp slippage, exit fees and Boros settlement fees are estimates, and leverage multiplies any miss: on a thin spread, one point of extra cost can cut the return by a third or more. A thin Boros book can fill a large order worse than expected. Realize uPnL, or a partly filled order, can leave a leg unhedged for a moment.

**What to do:** prefer a wider spread at lower leverage, split large orders, check the rate after impact, and check both legs match after every trade.

## Risks to accept

### On CrossEx: the exchange

Your funds sit with Gate. CrossEx sets the margin rules, and Gate can change them at any time. Outages, delays, or a sudden gap between two venues' prices can happen too.

**Keep in mind:** only deposit what you can afford to have tied up, and keep a buffer for surprises.

### On Boros: the protocol

Boros is a smart contract protocol, with the risks that come with any onchain protocol.

**Keep in mind:** size your Boros side with that in mind.

Do your own research, weigh the risks and rewards, and make your own decisions.

---

# Managing your arbitrage position

> **TL;DR** Size with a buffer, check once a day, and clear debt as soon as it pays to. That's most of the job.

## What are you optimizing for?

Keep as much of the locked spread as you can. That means three things: never get liquidated, keep interest and fees low, and keep the position at its target size so your APR on capital holds.

## A quick refresher on the risks

- **A rally** is the direction that can liquidate a hedged account.
- **Big moves create debt**, which costs interest and margin until you clear it.
- **Boros has its own margin**, and its own liquidation rate.

## How much buffer should you keep?

The **Capital** on an Opportunities card is the minimum margin: the perps at each venue's maximum leverage, plus the Boros margin. Opening with only that leaves nothing spare. Keep a buffer on top:

| Coin | Buffer on top of the card's capital | On $200k capital |
|---|---|---|
| BTC | At least 10% | Hold ~$220k |
| ETH | At least 25% | Hold ~$250k |
| Other coins | More than ETH | They move more |

We backtested this on 2021–2026 prices: with these buffers and the routine below, no position was liquidated. Without a routine for clearing debt, many were. Start with more buffer if you're new, or if one account holds several coins.

**On Boros**, keep your liquidation APR around 5% away from the current mark rate. The Positions tab shows **Add Boros margin** when it's closer.

## What should you check each day?

Go top to bottom. The first **Yes** is today's job.

```flow
? Is the book at risk? | Liquidation chip amber or red, or "Add Boros margin" showing
yes: Protect it | Add cash, or realize the winning leg (below)
? Is a pair near maturity?
yes: Roll over or close | Rolling over is cheapest
? Is there debt? | Shown on the Accounts tab
yes: Deal with the debt | See the flowchart below
end: Routine upkeep | Balance wallets, check Boros margin
```

Turn on **Telegram alerts** in Settings (**Near liquidation**, **Started paying interest**) to hear about it between checks.

## What causes debt?

CrossEx keeps each leg's cash in its own wallet, and **only cash can move between wallets**, not unrealized gains. Once the losing leg loses more than its wallet holds, that wallet drops below zero:

```diagram
wallets
```

Gate lends you the gap, charges interest every hour, and holds part of the debt as margin.

| Wallet | Holds the cash of | Debt interest |
|---|---|---|
| USDT · CrossEx | Gate, Binance, OKX, Bybit legs | From $1, ~5.9% a year |
| USDC · Hyperliquid | Hyperliquid legs | Free up to 10,000 USDC, then ~5% |
| USDC · Lighter | Lighter legs | From $1, ~11% a year |

## What should you do when you have debt?

```flow
? Does clearing it pay back within 30 days? | Accounts shows "Clearing debt recommended"
no: Leave it for now | Check again tomorrow. Hyperliquid debt under 10k USDC is free.
? Do your other wallets have spare cash?
yes: Rebalance: Clear debt | Move cash into the wallet in debt. Cheapest fix.
? Do you have idle cash outside the exchange, about the size of the debt?
yes: Bridge with outside capital | Deposit it, realize the winning leg, then withdraw. Costs the fees to close and reopen plus transfer fees, and it needs no available margin. Not yet backtested: see below.
end: Realize uPnL, then Clear debt | In **Clear debt**, pick **Realize uPnL, then** a route. Step 1 closes and reopens just enough of the winning leg on the exchange you pick. Step 2 moves the cash across.
```

### Bridge with outside capital (not yet backtested)

Your own cash repays the debt first, so the realized gain never has to cross between wallets. We haven't backtested this route yet. Try it on a small debt first; this section will change once a live run confirms it.

1. **Size it.** Coins to close and reopen = debt ÷ (current price − the winning leg's entry price), ignoring the sign. Example: $20,000 of debt after BTC rose from $100,000 to $110,000 means 2 BTC of the long. **Realize uPnL** works this out when you type the amount.
2. **Deposit idle cash, about the size of the debt, into the wallet in debt.** Send it to Gate spot, then move it in with **Manual transfer**. The debt is repaid and available margin turns positive.
3. **Close and reopen the winning leg at once.** In Rebalance, open **Realize uPnL**, pick the winning leg's exchange, and type the debt as the amount. Its gain becomes cash in that leg's wallet. Your size stays the same.
4. **Withdraw the realized cash** from that wallet with **Manual transfer**, and swap it back to the coin you started with outside the exchange.

**Cost:** the trading fees to close and reopen that size, plus transfer fees (see **Manual transfer**). At the base fee tier the two orders cost 0.07% of the size (maker close, taker reopen) to 0.1% (both taker): $154 to $220 on the 2 BTC example. **Realize uPnL** shows the cost before you confirm. It needs no available margin beforehand.

**Keep in mind:** your cash sits on the exchange until you withdraw it. A withdrawal must leave 112% of initial margin in the account, so part of the bridge can stay inside until margin improves.

Then keep your leverage at target, so your APR on capital holds:

```flow
? Did a rally push CrossEx IM used above your target? | **Delever** on the pair (Positions) shows IM used against your target: the buffer above by default. A 10% BTC buffer is a target of about 91% IM used (1 ÷ 1.1); ETH's 25% is 80%; other coins use 35%, about 74%
yes: Delever back to target | The size is set to land on your target. Closes perps and Boros together and frees margin.
end: Hold | After a dump, add by opening more of the pair from Opportunities, then top up the buffer.
```

| Fix | Cost |
|---|---|
| Move cash, Spot loop | A few dollars. Needs available margin. |
| Bridge with outside capital | Fees to close and reopen part of the winning leg, plus transfer fees. Needs idle cash, not available margin. |
| Move cash, Convert | 0.2% of the amount |
| Realize uPnL | Fees to close and reopen part of the winning leg, plus moving the cash |
| Delever | Fees on what closes |

> **Pro tip** Clear debt early. While you have available margin, cash moves by Spot loop for a few dollars. Once margin is tight, it can only move by Convert at 0.2%, unless you bridge with outside capital.

## Routine upkeep

- **Balance your wallets** now and then (on the Clear debt card, press **Clear debt** or **Move cash**, then pick the goal **Balance positions**), so cash sits where the positions are and no wallet runs dry.
- **Check Boros margin**: keep each liquidation APR around 5% away from the current mark rate.
- **Roll over** before maturity.
- **Top up the buffer** after you add to a position.

## Ask AI and data sharing

**Share data with Pendle** in Settings is Off by default. Turn it on to get the **Ask AI** chat, which can see your positions, and personal service from the Pendle team: a private group, OTC deals, alerts on opportunities, big market moves and unhealthy positions, and direct support. Until it is on, **Ask AI** in the header lists the steps left to unlock it.

- **It needs** Telegram alerts set up and a Boros login.
- **It covers this terminal:** once on, it stays on for every Boros wallet you log in with here. While you are logged out, sending pauses.
- **What is sent:** your Gate and Boros positions, margin, balances and PnL every 5 minutes and after each action, the opportunities you view, what a ticket shows when you press its trade button, and each action with its result and fills. **What is sent** in Settings shows the full list.
- **Never sent:** your Gate API key and secret, your Boros agent key and your Gate account IDs.
- **Ask AI** answers in text only. It can explain your positions and the app, but it cannot place an order, move money or change a setting.
- **Contact Boros** in the chat opens the ticket page on the Boros app.
- **Turn it off** any time in Settings. Sending stops right away, and the chat closes. Pendle keeps the data already sent.

---

# FAQ

### How do I earn more?

Roll over instead of closing: a rolled position pays no perp fees. A higher Gate VIP tier cuts perp fees, which can add several points of APR. Fill perps as Maker + taker in a calm market. With two single Boros markets, try a limit order on one.

### I'm hedged. Why do I have debt?

Each leg's cash lives in its own wallet. The losing leg's goes negative, and the winning leg's gain can't cross until you realize it.

### Should I clear the debt now?

If it pays back within 30 days, yes. The Accounts tab tells you.

### Transfer cash or Realize uPnL?

Transfer when the other wallets have cash. If they don't but you have idle cash outside, bridge with it (see **What should you do when you have debt?**). Otherwise realize first. **Clear debt** picks between transfer and realize for you.

### Why can't I withdraw, or use Spot loop?

Available margin is too low: each move has to leave 112% of initial margin in the account. Use Convert, add cash, or realize uPnL.

### Why was my add refused?

There's no margin for it. Only add while available margin stays positive.

### When should I roll over?

In the last 10 days before maturity, when the **Roll over** banner shows the pair is due. Roll sooner only if the next maturity pays clearly more than you earn now, after fees. The banner tells you when it does.

Rolling too early has a cost, because it closes your current Boros positions before they mature:

- **You give up the rate you locked.** The days left on the current maturity stop earning your old spread and earn the new one instead, which may be lower.
- **You may lock in a Boros loss.** If the rate has moved against your Boros position since you opened it, closing turns that paper loss into a real one. Held to maturity, the perps' funding pays it back, which is what the hedge is for.

Within those last 10 days you can roll in parts, so you lock several rates instead of one.
