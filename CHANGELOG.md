# Changelog

Only substantial releases are listed here — each one bumps `version.json` (which is what the
in-app update check compares against).

## 1.8.2 — 2026-12-22

TLDR: a Fixed Rate Pair can grow from its own row, the coin you keep on Boros as collateral can
be hedged with one short, and Realize, Spot loop and Roll over show the real cost or gain.

- **Size up.** Each 4-leg group on the Positions page has a Size up button. It opens the
  "Open this strategy" wizard with the coin, the exchanges and the date already set, so you type
  only the size to add. It adds on the spread market when one is open at that date, else on the
  two single markets the group already holds, and never moves to another date. Step 2 shows each
  perp's position before and after, for example 4 → 5 BTC, and sends only what Boros filled.
  When an add cannot be sent, the button is off and its hover says why.
- **Boros collateral hedge.** BTC or ETH posted on Boros as collateral follows the coin's price.
  The coin card has a Boros collateral box that shows how much of it a short perp covers, for
  example "Hedged 0.62 of 0.66 BTC (94%)". Under 99% a Hedge button sends one market short for
  the part that is not hedged, on the exchange where the coin's short already is. The size can be
  lowered, never raised. After a coin-margined open or a Size up, the wizard shows the result
  and the coin's Boros balance, and offers "Hedge Boros collateral (optional)" for all of the
  part that is not hedged, or View position. When Hedge is off, one line says why. The hedge
  stays out of the pairs: closing a pair leaves it open. Its funding, fees and margin count in
  the coin's Total PnL and capital. Its price profit stays out, like the balance it covers, and
  shows in the box. A coin that holds only the hedge shows no ROI and no APR. A short you had
  partly excluded before this update now counts as a hedge, so its funding, fees and margin are
  back in the totals. Close position, Remove from hedge and Use as hedge change it.
  Before sending a new hedge, the terminal checks the Boros balance again. If the balance
  is stale or unavailable, the order stops. A retry keeps the size you confirmed.
  If you close the short elsewhere, a replacement starts at its own entry price.
- **Real cost or gain.** A Realize result counts a fee the exchange has not listed yet, from the
  fill and your fee rates, instead of $0. Estimates count a USDC price above 1 as a gain, and
  result rows read "Total gain" in green or "Total cost" in red. Maker + taker estimates have a
  live Price drift row, from the last hour of minute prices. The Realize screen shows the price
  impact as the average of the last 60 seconds. A refused Roll over shows an "Open fees" row that
  explains why.
- **Ask AI.** The assistant gets your account as data, so it can answer for a large book, and it
  says when it sees only part of it, for example "showing 80 of 120 perps". It is also sent how
  much of each short hedges your Boros collateral. It now also receives your Boros address, to
  compare the terminal's Boros figures with the live ones. Pendle keeps that address with the
  shared data. If you turned on Share data with Pendle in 1.8.1 you are not asked again; turn it
  off in Settings to stop sharing.
- **Pairs with no Boros position.** The card shows what the open funding is doing: the
  average funding rate on each exchange over 24 hours and over 7 days, what each perp paid or received since it
  lost its Boros position, an estimated APR and dollars a day, and the rate you could lock now. The
  funding since then is left out when the card is set to All time, or when the history is too long
  to read.
- **Current APR.** The coin card shows dollars a day under it, also when part of the coin floats.
  The hover splits it into fixed and floating, with a line for each exchange. The floating
  part uses each exchange's 7-day average funding, from Boros where it lists the coin.
- **Reduce menu.** On a pair row, Delever, Close perps and Close Boros are now one Reduce menu,
  and each line says what stays open. After a trade, Positions reads "Updating after your trade…"
  while it reads your positions again, for at most 30 seconds.
- **Telegram set up.** Set up no longer opens the Boros notifications page or asks for a second
  wallet signature. A wallet that already has a Telegram chat is linked by the click, and that chat
  gets a message. A wallet with no chat needs one press on Start in Telegram: the Telegram tab
  opens only then, and a browser that blocks it gets an Open Telegram button. The first sync goes
  out right after the link, so the row no longer reads "Checking…" for about two minutes. After a
  switch to another wallet, the row offers Set up for it instead of hiding the button.
- **Faster Positions.** The Positions page reads Gate and Boros side by side, so it opens in about
  half the time.
- **Guide.** The debt section adds a way to clear debt with cash from outside the exchange, with
  its steps and cost.
- **Fixes.** The result card of a market pair close shows slippage with the right sign: a close
  that cost money reads as a cost, in red. A running Realize compares "Fee so far" with the fee
  estimate. Both include losses from converting margin. A better conversion rate lowers total cost.
  After you abandon a run, the next can start once the last fee check or Boros retry finishes.
  Ask AI flags old profit data when the exchange fails to refresh it. The Share data with Pendle
  box in Settings no longer has extra space under its last line. If a cancel is lost while an
  order is being confirmed, the terminal sends it again. A pair keeps its first start
  date after Realize closes and opens a perp again, so its bar, its estimated APR and its perp fees
  cover the whole time. In the Roll over now bar, a click on a pair scrolls to that pair, with no jump to
  the top first.
- **Security policy.** SECURITY.md says how to report a security problem and what is out of scope.

## 1.8.1 — 2026-12-15

TLDR: Simulate returns shows what an opportunity earns on capital, Clear debt realizes profit
one exchange at a time, on any exchange, in two steps, and an opt-in Ask AI chat can see your
positions.

- **Simulate returns.** Each opportunity card has a Simulate returns button. The pop-up charts the
  return on capital against the locked Boros spread for three ways of running the perps: open and
  close, roll once, keep rolling. Drag the spread line or type a spread to try another lock. Try
  another capital, perp leverage (max, 90% or 80% of max) or fee tier. The readout shows the
  spread before fees, as the list does, with Mid and Spot under it. A box shows the notional per
  leg in coins and dollars, and the Boros and perp margin at the chosen leverage. A size the
  books cannot fill says so and points to OTC. A pair whose position limit takes less than the
  capital you typed says how much it takes.
- **Realize on any exchange.** Realize uPnL now closes a winning leg on Lighter, and on any
  exchange that settles in USDT · CrossEx: Gate, Binance, OKX, Bybit and Aster. Before, only
  Hyperliquid and Gate legs could be realized, so profit on other exchanges was counted in the
  wallet but could not be taken.
- **Clear debt in two steps.** Pick the method first; Realize uPnL, then a route, opens its own
  screen. Step 1 realizes on one exchange at a time, with its uPnL shown per exchange, and a tally
  of the debt, the cash available for it and what is left. Realize again on another exchange, or
  Continue to step 2 to move the cash. Continue is open once the route clears any of the debt,
  and says how much when it is not all. The realize no longer starts the transfer by itself.
- **Realize preview.** After shows the paying wallet's uPnL and cash before and after, in place of
  one "Realized, after cost" figure.
- **Clear debt lists every way at first,** with the recommended one on top.
- **Share data with Pendle and Ask AI.** A new switch in Settings, Off by default, needs Telegram
  alerts and a Boros login. Turning it On shows what is sent and what is never sent. The switch
  belongs to this terminal: once On, it covers every Boros wallet you log in with here, until you
  turn it Off. While logged out, sending pauses. While On,
  the terminal sends Pendle your Gate and Boros positions, margin, balances and PnL every 5
  minutes and after each action, plus your actions and their results, what a ticket showed when
  you pressed its trade button, and the fills of each trade. API keys, the Boros agent
  key and Gate account IDs are never sent. **Ask AI** in the header then opens a chat that sees
  your positions and answers in text only: it cannot trade, move money or change a setting.
  **Contact Boros** in the chat opens the Boros app's ticket page. Off stops sending at once and
  closes the chat. The README's privacy section and the user guide say the same.
- **Setup offers Share data as an optional last step,** after Telegram alerts. A terminal already
  set up sees the offer once. Skip it and nothing is sent.
- **Ask AI counts profit you already took.** After a Realize or a part close, it adds that profit to
  the open profit, so a flat pair does not read as a loss.
- **Ask AI is always in the header.** Before Share data is on, it opens what the chat unlocks
  and the steps to turn it on. Below 1024 px wide, the header buttons sit on their own line
  above the tabs.
- **TWAP Taker after follows the slice interval.** With TWAP on, a new duration or slice count
  sets Taker after to Custom at 80% of the interval: 60 minutes in 12 slices is a 5-minute
  interval, so Taker after is 4 minutes. A pick holds until the next change; a preset picked
  before TWAP is turned on that is longer than that moves down to it. Slices are at most one a
  minute.
- **TWAP Resume waits for the next slice's planned time.** With one slice every 5 minutes, a
  Pause and Resume 20 seconds after slice 2 sends slice 3 five minutes after slice 2, not at
  once. Resumed later than that, the slice goes at once.
- **Roll over moves one size on every leg.** When a pair's two Boros legs differ by a small
  amount (under $20 or 0.1%), the roll moves the smaller size on both and the rest stays to settle
  at maturity. Before, that small difference could refuse a roll into a spread market.
- **Delever names the size you hold now.** After "add back", the result counts the perps that
  came back. A rounding leftover on Boros no longer shows as "Boros 0.00 YU has no perp behind it".
- **PnL breakdown names the 3 coins that moved the total most,** gain or loss, and sums the
  rest into one Others row. With 4 coins or fewer, every coin keeps its own row.
- **An order Gate's risk control refuses says so:** "Gate's risk control blocks this account
  from trading this market. Ask Gate support why, or use another venue."

## 1.8.0 — 2026-12-07

TLDR: Rebalance can turn a perp's open profit into cash, and Delever makes a pair smaller. Large
moves run in slices. TWAP splits a perp open or close into timed slices. A perp pair can close
with Limit + hedge for lower fees. The roll-over signal compares against what holding still earns.

- **Rebalance realizes profit.** When the paying wallet is short of cash, step 1 closes part of
  the profitable perp, converts the cash and reopens the same size at once. Step 2 moves the rest.
  A realize the plan refuses (price impact over 25 bp, no margin to reopen, past the book, over
  the market-order cap) says why in one line, and the plain move still runs. The reopen retries
  until it is whole and stops only for a reason it names. Resume checks both legs before it
  reopens. The plan counts the reopen's Convert in the wallet it lands in and never closes more
  than frees cash, so a plan with two borrowing wallets, or a custom move to Lighter, shows what
  the run does.
- **Close a perp pair with Limit + hedge.** The Close perps dialog has a `Perp exit` toggle. One
  leg rests a reduce-only post-only order that follows the book; each fill closes on the other
  leg at once with a market order. On Gate CrossEx that is 2 bp + 5 bp instead of 5 bp + 5 bp.
  Limit + hedge is now the default on the open ticket and the close dialog.
- **Roll-over compares against what holding still earns.** The banner, the card and the Telegram
  roll alert used to charge the fees already paid to open the pair against "now". A lower later
  rate could then read as better. They now compare against the locked rate less the settlement
  fee.
- **Telegram alerts set up only for the logged-in wallet.** When the browser shows a wallet other
  than the one logged in, the Telegram row asks you to log in first. Before, the terminal linked
  the logged-in wallet while the bot page signed in with the browser's.
- **Aster perps.** Gate CrossEx now lists Aster BTC, ETH and HYPE perps. Fill estimates read
  Aster's own order book. Aster margin and fees use the shared USDT · CrossEx wallet, so
  Rebalance and Transfer need no change.
- **TWAP for perp opens and closes.** A TWAP switch on the Pair ticket, the Single ticket, Close
  perps, Close one leg, Delever and Realize uPnL splits the order into timed slices: you pick the
  duration, the interval and the slice size. Each slice is one limit + hedge deal. A run view
  shows the slice count, the next slice, fills, average prices, slippage and fees, with Pause,
  Resume and Hold to stop. A strip on every tab shows a running, paused or stopped TWAP.
  Unequal close legs close the matched size and name what is left.
- **Rebalance has Clear debt, Manual transfer and Delever.** The debt card recommends Clear debt
  only when the whole plan costs less than 30 days of interest. Delever makes
  a Fixed Rate Pair smaller: the perps first, then the Boros share.
- **Large realizes and Delevers run in slices** of $25k to $100k, maker or market. A run never
  closes more than one slice plus one venue minimum at a time. A stopped run shows where the money
  is, with one hold per fix and Abandon, which names any perp left uneven.
- **Ticket prices and fees group thousands** (2,866.53, not 2866.53).
- **Gate's "too many open orders" refusal stops the order and says so.** Before, the terminal sent
  the order again every 90 s.
- **A cleaner Rebalance popup.** Move cash has two-line From and To cards and one head row for Route, Time and Est. cost.
  Each route shows its fee and price impact under the cost. The After card ends with "Pays back
  in N days". Realize uPnL picks its wallet and takes an amount box with Debt and All presets.
  The hold buttons read "Hold to move" and "Hold to realize".
- **Realize uPnL pays from the plan that costs least,** not from the most-moved perp first. It
  counts fees, close and reopen price impact and the Convert fee, priced per slice when TWAP is
  on. When a perp is cheaper to close in TWAP, TWAP turns on by default.
- **Realize uPnL turns TWAP on only when slicing costs less,** time included. It prices one
  order and each slice count as whole plans: fees, price impact, the Convert fee, a cost for the
  run time and the borrow interest while it runs. A plan that clears less debt, or nets less than
  the amount, loses. Limit and Market can default differently.
- **Realize uPnL prices each TWAP choice the way the dialog quotes it:** at its own slice interval
  and order type. On a tight-margin account TWAP now turns on when only the sliced plan fits,
  instead of showing "Not enough margin to reopen". The Borrow card prices Limit + hedge, as the
  dialog opens.
- **Realize uPnL searches every TWAP slice count for the cheapest plan,** from the fewest slices
  the book and the market cap allow up to 100, not only the counts of $25k to $250k slices. A
  large close now finds the 2 to 4 slices that clear the debt for less. Polls start from the last
  pick, and a poll during a running job plans only that pick.
- **The Realize uPnL TWAP default now matches a check of every slice count,** and a poll still
  takes under 0.1 s. The server checks every count in the background, then serves that pick until
  a price, margin or balance moves.
- **Delever picks its size in the same amount box,** with 10%, 20% and 30% presets and the percent
  inside the box. A preset value has its own fill, so it reads apart from a typed one. With TWAP
  off, Delever sends one order in the mode you pick and splits only at a venue's order cap.
  Realize uPnL runs its slices with TWAP.
- **Move cash Custom amount lines up.** The From and To cards each show a label row, the wallet
  select and the amount at one height. "Max X" sits on the From label row.
- **Move cash steps are one compact row each:** number, coin, the move and the time. One or two
  steps show open; three or more fold behind "Show all steps". A folded running job still shows
  its running step, with its leg and a thin progress line.
- **Move cash drops the wallet bar chart** from the running, stopped and finished views, as the
  plan view already did. The running step names the money on the way, and a stopped move says
  where its money sits.
- **Order tickets show one leg list in the Cost card,** with the side toggle in each leg header and
  the spread as a plain row. The coin price sits right after the coin chips. The Boros pair ticket
  lists the dates both markets share and the dates only a spread lists, and shows Slippage, Trade
  fee and Total cost rows. Size per
  leg shows only when it differs from the size box. The maker price stays steady for 10 seconds
  when one order book read fails.
- **Close perps, Close Boros and Roll over show a Cost card, then an After card.** The After card
  says which leg is only a slice of a larger venue position, and which legs stay open with floating
  funding. A notice shows above the button only when it blocks. A roll the account cannot fund
  says to top up first or roll a smaller size.
- **Close perps, Close Boros and Roll over open with a Pair picker** set to the clicked pair, so the
  trader can switch to any open pair. The picked pair stays through a refresh, and the picker locks
  once an order is sent. The Roll over review shows a headline, two step cards side by side, each
  with its own Total cost, then "Can it fund?".
- **Close perps and Close Boros drop the standing line under the button** ("Reduce-only…" and
  "Cancels resting orders…"). The orders they send are unchanged.
- **Roll over takes a Custom %** after 25, 50, 75 and 100%. Close perps' After card shows the
  Boros row's size, not hedged, in amber.
- **Move cash lists the sale of idle CrossEx Gate USDC as its own step,** so the From amount plus
  the sale adds up to the amount converted.
- **One type scale in the Rebalance popup:** 14 px titles, 12 px rows, pickers and amount fields,
  11 px sub-lines.
- **The order ticket opens as a centered popup.** The coin row is three chips with icons. Venue
  and market pickers use the app dropdown with venue icons. The estimate is two cards, Cost and
  After, on CrossEx perps and Boros rates. A Boros spread's "Trade on" name opens the market on
  Boros and shows the days to maturity.
- **Maker settings sit in the Orders group** on Rebalance, the pair ticket and Close perps.
  Realize uPnL and Delever closes use the taker-after time and re-peg you set there.
- **One Orders group on the pair ticket, Close perps, Realize uPnL and Delever:** the "Orders"
  label has a hover that explains Limit + hedge and Market, and each choice shows its estimated
  cost and time, for example "Limit + hedge ≈ $3.25 · 5 min".
- **Realize uPnL and Delever steps** show a token icon and the cost of each step. The Realize
  wallet picker shows the wallet on the left and its uPnL on the right. A stale quote turns the
  hold button into "Refresh quote". HYPE shows the Hyperliquid mark.
- **Maker settings with re-peg Off survive a restart,** so a resumed Realize or Delever keeps the
  wait and re-peg you picked. On the pair ticket, a typed limit price no longer carries over to
  another coin.
- **Roll over Boros position in one panel:** the pick, then steps 1 Close and 2 Open, each with
  its legs, sizes and cost, then one Cost card and one After card. The slippage bound stays fixed
  while you hold, and Retry sends the bound on screen. A roll refused before anything traded
  offers Back, so you can raise the max slippage or change the size.
- **Close perps and Close Boros** take 25, 50, 75 and 100% presets with Custom %, like Delever,
  and Close perps offers TWAP. Close Boros shows each leg as a step row with its size before and
  after.
- **Close perps: Price PnL booked counts what earlier closes on the pair's perps booked,** so a
  re-opened leg no longer shows a false loss.
- **Delever from a pair opens over Positions** instead of jumping to Accounts.
- **An open counts the margin your resting Boros orders hold,** with the same rule Boros uses, so
  Open only says when Boros would refuse it for margin. The pair ticket's Available is the free
  cash after your orders.
- **Roll over:** the steps sit inside the mode box and the hold button spans the panel. After
  shows the Fixed APR, and Available now on a refused roll. Close perps After shows each leg
  before → after and says "Realized price PnL". Every window keeps its header padding and draws
  a line under the header once the body scrolls.
- **Roll over's Fixed APR follows your Opportunities settings** (exit mode, maker + hedge,
  rebate). The "roll now" banner prices each roll the way it prices holding, so a better roll
  is no longer hidden by a setting. A view-only wallet gets no rebate.
- **A roll refused for margin says how much cross margin is short** and suggests a top-up that
  also covers the new legs' fees.
- **Boros slippage shows its dollar cost;** click it to change the max. Every slippage editor
  says the change is for this trade only.
- **Close Boros:** the steps sit under Close size, each shows the size it closes and the mark.
- **A quote that is loading reads "Refreshing…" on the button** instead of a red banner. A
  quote that failed keeps the action's name on the disabled button. A roll refused for margin
  lists its open fees, so the figures add up to the shortfall.
- **Step rows keep equal gaps around the coin icon** and line up as each step runs.
- **A Market deal's title says "market"**, not "limit + hedge". After a part close, Close Boros
  says what each leg keeps, and the Delever plan says "0.03 YU each" for its Boros legs. A
  25% Close perps rounds both legs to the same lot, so it no longer blocks as "not one deal".
- **Run views show no empty "()"** before the first fill. A paused TWAP with one slice left
  says "1 slice". The Move cash done view says "Done." above its facts.
- **Roll over keeps its hold on screen** when the size box is empty. The hold is disabled
  until a size is typed.
- **Transfer opens on the wallet you picked** from its first frame, with no flash of the
  default wallet.
- **Close perps says when a part close is rounded to the lot**, with the size each leg
  will close.
- **Roll over**: the two single legs line up in the steps. The header names the venues
  without LONG and SHORT tags.
- **Roll over refused**: one short red alert ("Roll not sent" and the reason). Retry is the
  same size as Close and Back.
- **Roll over done**: one green card for exit and re-entry.
- **Close perps**: the After card shows only the legs in the pair.
- **Hover labels**: no (i) mark beside an underlined label.
- **Pair ticket**: the spread note sits in the Net entry spread hover. No "Open: 2 × taker"
  line, and no "Size set to … so both legs trade the same amount" warning.
- **TWAP running**: no empty header row. Pause and Hold to stop sit on one line, the order
  count is a badge, and one keep-awake line sits above the buttons.
- **Boros ticket**: slippage shows dollars. The hover holds Est and Max.
- **Move cash**: one row per wallet when a side has more than one wallet.
- **Slice table**: "Slice size" shows once.
- **Venue picker**: with no coin picked, it is off and says "Pick a coin to see its venues".
- **Roll over, Open only**: a hover says the old positions stay open with no perps until they
  mature.
- **Borrow card**: one headline "Total cost $29.45 = 23 days of interest". The line under it
  names only the route. No "Interest a month X → 0".
- **Interest now hover**: each wallet's daily cost sits under its hourly cost.
- **Rebalance tabs**: the job status (Done, Stopped, Not hedged) uses the standard small chip,
  not a tab-sized pill.
- **Position card**: the Delever button keeps its name while a run goes and opens the run.
- **Roll over header**: the title alone. The legs sit in the steps below.
- **Delever not hedged**: the red alert holds the title and the reason. Perp and Boros sizes
  sit in rows under it.
- **Wallet hovers** fit their content. Hourly and daily interest start at one edge.
- **Done, stopped and part results show in one coloured box**: green with a check, red for a
  stop, amber for a part result. Move cash, Realize uPnL, Delever, TWAP, Limit order placed,
  Close Boros, Roll over and Open only all use it.
- **The Close button is gone from result screens.** Resume and Hold to abandon (and Back and
  Retry) split the panel width.
- **Roll over steps**: the Close and Open date titles line up with their values.
- **TWAP: a pause in the last slice stays a pause.** It no longer shows a red "rest not
  opened" alert. Resume sends the rest as one more slice. The strip says "rest not opened" for
  an open and "rest not closed" for a close.
- **Realize uPnL TWAP**: a refused reopen no longer stays stuck. The deal screen after a Limit +
  hedge fill shows the same coloured result box, with no Close button.
- **A two-perp Realize TWAP** is held to the 5 min minimum as a whole, not per perp.
- **With TWAP on, the Realize tab shows the TWAP plan's size and cash.** Two perps are priced at
  the one slice size the job sends.
- **Realize uPnL runs with TWAP only; Split is gone.** TWAP turns on by default from the book
  when one order costs more than 5 bp of price impact or runs past the book, on Realize, Delever,
  and the open and close tickets.
- **Realize and Delever keep each perp's venue order cap** (Hyperliquid by leverage). The
  past-book check judges the TWAP slice that is sent.
- **The TWAP suggestion stays on when a TWAP plan is refused or a book read fails.** It turns on
  only when slices save at least 1 bp, and slices are sized to the book.
- **Abandon ends a halted Realize reopen.** Before, the reopen kept retrying every 3 s after
  Abandon, so a later fill could open an unhedged position. The gap shown after Abandon counts
  the fills that landed while the halted slice settled.
- **Realize works when free margin is too low to reopen.** Slice 1 closes, Converts the cash to
  pay the debt, then reopens. The plan refuses up front when no slice 1 can fund its reopen and
  the next slice. The start refuses with "The plan changed" when the fresh plan closes first or
  grows slice 1 by more than 1%. A restart or a laptop sleep during slice 1 reopens the leg.
- **The hold waits for the order book.** When a book read fails and no TWAP suggestion comes, the
  TWAP row says "Reading the order book… Turn TWAP on or off to go on." on the pair, single,
  close, perp-only close and Delever tickets. One click on the TWAP switch ends the wait.
- **A stopping close gives up its hedge leg only after 10 reduce-only refusals in a row.** A
  missed fill or a busy channel no longer counts. A close that turns to market after its resting
  order fails says why, for example "too many open orders on this market".
- **TWAP slices fit both venues.** Each slice is cut to the lot both legs accept and to the
  smaller venue cap. The rest moves to the next slice, so a large last slice adds one more slice
  instead of stopping the run. Added slices stop at 100, so a run whose slices fill nothing
  stops with the rest not opened. A slice stuck behind a failing hedge stops the run.
- **Rebalance after a restart:** a restart in the middle of a slice stops before the next slice
  goes out, and says when the two perps differ. Resume resets the Convert top-up count. The
  Convert cost counts in the total.
- **Realize uPnL sends the amount it priced,** and its After card counts the Convert for Debt and
  Custom too. Delever with TWAP sends the plan it priced, counts Boros gas in Total cost and shows
  one After row per leg when the legs differ.
- **Close perps and Close Boros read the live pair.** At 100% with legs of different sizes,
  Limit + hedge closes the matched size on both legs, as in 1.7.9.
- **A deal result is red when nothing filled and amber on a part fill.** When the two legs closed
  different sizes, the headline names each leg.
- **Chinese:** 55 more server messages show in Chinese, and two joined sentences no longer show
  "。.".
- **Realize uPnL's limit hold rests a maker order.** "Hold to reopen at limit" rests a post-only
  order at the best price, follows the book and goes to market after at most 5 minutes, inside
  0.25% of the price. Before, it sent the same market order as "Hedge at market".
- **Resume never drops an unhedged gap.** After a part "Close filled" on a TWAP, Resume asks you to
  close or reopen the gap with a hold first. Realize Resume reads both live legs and stops when one
  moved.
- **Close one leg at the Max figure closes the whole position,** even when the figure shown is
  cut to 4 decimals.
- **Order choices count price impact.** Limit + hedge and Market show fees plus price impact.
  With TWAP on, Limit + hedge counts the hedge leg's impact per slice, the Cost card title says
  "total", and Realize uPnL shows "Price impact X → Y".
- **Every running rebalance keeps the Mac awake,** not only TWAP runs.
- **Stop reasons name the right wallet,** and a missing borrow or a poor Convert quote gets its
  own line.
- **Pair context keeps the 29 Jan 2027 Hyperliquid ETH and BTC singles** whose only same-date
  partner is an HL-GATE spread.
- **Single mode opens a Boros single that has no same-date single partner,** as one order.
- **Switching Single back to Pair re-settles leg B,** from the ticket toggle or the trade rail. A
  spread-only date keeps its spread and chip.
- **Complete and Retry on a part-filled pair act only while the ticket still shows that trade.** A
  mode or wallet switch, Leave it, Dismiss or a card's Open ends an armed completion.
- **Settings → About has a Check for updates button.** It reads GitHub now instead of waiting up to
  6 hours, at most once in 5 minutes. A failed read keeps the last good answer.
- **Action panels read top to bottom.** Every ticket, Roll over, Close and Rebalance tab shows
  the choices first (size, orders, TWAP, maker settings), then Cost and After, then "Can it
  fund?", then the button. A choice lower down never changes a figure above it. The limit price
  sits in Maker settings, under the maker leg.
- **"Can it fund?" on every action that needs margin.** Opens, rolls and the Realize reopen show
  the margin, the buffer the venue adds and the margin left after, and the figures add up to the
  check. The card gives no verdict while the quote refreshes or fails.
- **TWAP takes Duration and Slices.** Interval and slice size show as a result line.
- **Slippage rows show Est and Max.** The right side shows the estimate in dollars. Click the
  underlined "Max" in the label to change the max. TWAP price impact shows dollars only, with no
  percent.
- **Trade cost matches the Orders row** on the pair ticket and Close perps, slippage included.
- **Roll over says "Exit" and "Roll into".** Close perps has one leg table with an
  After column, and Close Boros adds a Mark column.
- **Positions say "Cost" and "Funding".** Roll over, the pair list and Opportunities keep
  "Est. profit": it is the whole position's profit at maturity.
- **Total PnL counts the Convert loss.** Assets subtracts what each USDT ⇄ USDC Convert lost
  since the account's first open, beside borrow interest. A hover gives the dollar loss and the
  Convert count. When the Convert history cannot be read, the total says it left the loss out.
- **The Trades tab filters by type and lists Converts.** Each USDT ⇄ USDC Convert shows what
  was sent, what came back, the rate and its cost. Each column keeps one money format.
- **Action panels, round 2.** "Can it fund?" shows only when the action is short, with the
  margin required, the margin available and the top-up. Slippage reads "Est 0.12%, Max 1%". The
  steps sit in one fold above the cards. Roll over drops the Exit PnL row. Close perps shows the
  realized price PnL above Total cost. Leverage is a column in the leg table. Delever shows one
  "Hedged pair 400 → 320 ETH each" row when every leg matches. With TWAP off, the price impact
  row says what TWAP would save. "Trade cost" is now "Total cost".
- **The single ticket puts Order type first,** then Reduce only, then Size.
- **Coin card PnL breakdown:** one list button beside Total PnL shows each part and the total,
  with a per-leg link. Total account PnL shows one costs line, split in its hover, and a net
  Convert gain reads as a gain.
- **Hovers stay steady** while the pointer crosses a label, and Current capital opens only on
  its own text.
- **Trades tab:** "Search symbol" box, one control height, and pages of 50 with Previous and
  Next. Next on the last page loads more fills from Gate and never skips a row.
- **Tab counts sit in a rounded badge** (Funding Bundles 4), not "(4)".
- **Close perps realized PnL counts every close on the pair since it opened,** so an earlier
  Realize uPnL close is in it. Every pair, perp-only pairs too, opens with the Pair picker.
- **Close perps realized PnL starts fresh on a new pair.** A pair closed and opened again within
  10 minutes no longer counts the old pair's PnL; only a Realize uPnL close-and-reopen carries over.
- **TWAP price impact shows pale while TWAP is off,** without the words "if TWAP is on".
- **A Realize uPnL job a profit stop ended shows Stopped,** not Done: an amber result box, a
  Stopped chip and a stopped note, also when the stop came before the first slice.
- **Tabbed panels have no close X:** the order ticket (CrossEx perps, Boros rates) and Rebalance
  (Move cash, Realize uPnL, Delever). Escape or a click outside closes them.
- **Close perps keeps its card but drops the "Cost" title and the quote age,** and drops the
  "Boros N fixed rate · not hedged" row.
- **The After card shows available margin before → after when the action can fund,** on the
  Boros and perp tickets, Roll over and Open only. When it cannot, "Can it fund?" shows it.
- **Code clean-up with no change in behaviour:** shared helpers replace copied code across
  Rebalance, the tickets and the asset cards (about 1,750 fewer lines).
- **Funding Bundles History:** closed and matured legs move to one folded History list; the
  venue rows show only live legs and say how much of their total is in History.
- **TWAP's price impact sits on the TWAP switch line,** with TWAP on or off.
- **Move cash From and To show the cash that leaves and lands** in each wallet's own coin,
  the same figures as the After card. Idle Gate USDC that funds the round shows on From.
- **A custom move under the smallest amount says so** ("Move at least 11.07 USDC"), not that
  cash is short.
- **Realize uPnL:** a reopen refused for margin converts the whole need plus 5%; one Convert
  check quote runs before the first close, and a run never closes a leg without the quotes it
  needs to finish. A slice short of quotes says how many are left and how many it needs.
- **A running job shows one spinning icon beside its heading,** on every job panel. The step
  dot and the pending-order line stay still.
- **A Realize's Total cost is the real cost:** fees, plus the signed price gap between each
  close and its reopen, plus Convert loss. A price move while a maker close rests is not a
  cost. The Realized headline is the cash credited.
- **A Realize with TWAP off names each row by its step,** for example "Close + reopen 26.5 of
  66 ETH Short · 2 of 2". "Slice" stays for TWAP runs.
- **One top run strip for every running job:** Move cash, Realize uPnL, Delever and TWAP, with
  or without TWAP. View opens the job.
- **Move cash time left counts the steps still to run:** the running round's time left plus
  each pending round's planned time.
- **A Move cash job adds no step mid-run:** a round cut by margin or cash moves what fits. The
  result shows what was not moved, what that debt still costs a day, and any USDC left in
  USDC · Gate.
- **Delever shows the cost it really paid:** each leg's price part is its signed gap from its
  own mid, so a price that moved while a child rested is no longer a cost.
- **Move cash shows the cost it really paid:** Total cost adds what each Buy, Sell, Convert and
  transfer lost, beside the estimate the plan held.
- **Delever with TWAP off names its step:** "Pause after this step" and "Step 2 of 3", not "slice".
- **Move cash counts a Buy USDC spread once:** it is in Total cost, no longer also in Not moved.
- **A Delever with TWAP on shows Total cost:** the real cost beside the estimate, as with TWAP off.
- **Delever real cost counts the Boros fee:** the estimate held it, the real cost did not. A stopped TWAP Delever compares with the estimate for the part done, and TWAP off says "step" everywhere.
- **A Realize that never goes taker shows no time left:** a maker order set to Never can rest without end, so the step row no longer says "about 10 min".
- **Delever real cost reads each Boros fill:** the real fee and the rate gap from the mid at send time come from Boros's fill history, not an estimate. A close confirmed late is priced at its own send's mid.
- **A market pair's result has no stray "Converted" line:** it was the normal end reason of every market pair.
- **Rebalance Before and After show cents on both sides:** a Before of "248.1737" next to an After of "263.15" now reads "248.17", and an After of 305.40 no longer reads "305.4".
- **Delever counts Boros gas:** the panel shows the gas line with TWAP on or off, the "est." on the result counts it, and the real cost reads the gas each close paid from Boros. A TWAP Delever that quoted $0.12 had said "$0.09 (est. $0.06)" while it paid $0.12.
- **One Boros close reads "1 close":** the Delever gas line said "Boros gas · 1 closes".
- **Real cost adds every charge exactly:** each charge was rounded to cents before it was added, so a Boros fee under half a cent was lost each time. A TWAP Delever that paid $0.081 showed Fees $0.06. Realize adds each order's realized uPnL the same way.
- **Before and After keep cents on both sides of a row:** "Cash 656.01 → 641" now reads "656.01 → 641.00". A row where both sides are whole still reads "50 → 0".
- **Boros pair Est. slippage counts only fills worse than mid:** a leg that filled better than its mid showed as a slippage cost on the pair ticket and the roll-over cards.
- **A TWAP Delever shows the Boros fee and gas:** a row under Fees with what Boros charged for the closes. A TWAP Delever of 0.04 ETH said Fees $0.05 next to Total cost $0.11, with the $0.03 Boros paid nowhere on the card.
- **Pair ticket Est. price keeps two decimals:** "1,696.9" next to "1,696.71" now reads "1,696.90".
- **Fixes from an outside audit:** the API token check follows the route the server matched. An
  empty isolated Boros row no longer hides a cross position on the same market. Delever refuses a
  Boros market with an isolated position or orders, and Boros legs with no Boros login, before any
  perp closes. The Boros login accepts only account 0. The dev server refuses framing.
- **A Delever never closes Boros on another wallet:** it saves the Boros wallet its rows came
  from, and Resume and Retry refuse while another wallet is logged in. The Boros login cannot
  change while a Delever with Boros rows runs.
- **Realize uPnL prices every amount the way the run sends it:** Clear debt, All and Custom
  each price their own orders, capped at the venue's one-order size. Custom now shows the TWAP
  price impact line. All, when Clear debt has legs, shows a new price impact, net and All
  button amount, because it was priced as one big order before.
- **Move cash no longer stops after Gate sells all the USDC:** Gate shows the sold USDC in the
  balance for a second or more. Move cash now waits for the balance to drop before it looks
  for USDC left to sell, so it no longer stops with "did not sell all".
- **Close Boros keeps its result after Positions refreshes:** the page could crash after a full
  close. When one leg closed whole and the other in part, the form could say "Position closed"
  with the rest still open. It now keeps the rest closable.
- **Stop on a TWAP ends a hedge the venue keeps refusing:** the app sent the refused hedge again
  every 3 s after Stop, with no limit. A hedge that works still finishes first. After 3 hedges in
  a row that fill nothing, no more are sent, and the stopped TWAP shows the size not hedged.
- **Closing the filled leg of a halted slice keeps its hedge on hold:** a failed price read at
  that moment could lift the hold, so the hedge could go out too.
- **New tickets and close windows:** "How to fill" cards, one cost table, and the order runs in the
  same window until it says Done, Partly filled or Stopped. Limit + hedge is now called
  Maker + taker. Roll over has two steps: choose, then review.
- **Trade other coins:** the Pair and Single tickets search every CrossEx perp the app can price.
  These coins get no Telegram alerts, and the ticket says so. A coin stays in Total PnL after its
  last position closes.
- **A check before every perp open, for every coin:** the app sizes each leg from its own venue's
  order book. It refuses an open when a venue gives no price, when the two venues' prices are more
  than 2% apart, or when the order does not fit in the book within 2% of the price. It never
  refuses a close for these reasons.
- **Clear debt is one list of methods:** each transfer route alone and after a Realize, with its
  cost, the days of interest it equals and the share of the debt it clears. The recommended one
  shows first. After a Realize, the transfer starts on its own. If it now costs more than shown, it
  stops, and Resume accepts the new cost.
- **Delever is one page, sized to an IM-used target.** With debt, the default target is low enough
  for Clear debt to run after it.
- **The strategy wizard hedges what Boros filled:** step 2 takes the coin, venues and size from
  step 1. If the hedge ends short, it shows the amount still open and "Hedge the rest".
- **Up to 10 TWAPs run at once** on different markets. Clear debt and a TWAP never run together.
- **Positions refresh right after a trade:** at once, then after 3 and 10 seconds.
- **Opportunities shows Boros rates with 2 decimals:** a spread rate of 2.43% no longer reads 2.4%.
- **New user guide** in English and Chinese, with diagrams.

## 1.7.10 — 2026-11-27

TLDR: You can open the Jan 2027 Hyperliquid ETH and BTC Boros markets, in Single mode or as a
Gate + Hyperliquid pair on the HL-GATE spread.

- **Jan 2027 Hyperliquid markets show.** Boros lists Hyperliquid ETH and BTC for 29 Jan 2027,
  and the HL-GATE spreads for the same date, but no Gate market. Before, the terminal hid a Boros
  market that had no other market at its date, so both Hyperliquid markets were missing. Now a
  spread over the market's venue counts as its partner.
- **Single mode opens them.** Single mode now sends one Boros order on its own when no other
  market shares its collateral and date. Before, it could only quote a market that had such a
  partner.
- **A Gate + Hyperliquid pair offers 29 Jan 2027.** The pair ticket shows a date chip where Boros
  lists the HL-GATE spread but no Gate market. Picking it sends one order on that spread. Before,
  the ticket only offered dates where both venues list a market. If that spread stops taking the
  order, the ticket stays on it and says why, instead of moving to another date.
- **Switching from Single back to Pair keeps both pickers usable.** Before, a market picked in
  Single mode on the other leg's venue (Hyperliquid when the pair was Gate + Hyperliquid) left both
  legs on one venue: each picker hid it, both showed "Select market", and the ticket said "a market
  cannot offset itself". Now the other leg clears, or moves to the new date, or the pair takes the
  spread at that date.

## 1.7.9 — 2026-11-10

TLDR: The terminal suggests a Boros liquidation buffer and says how much margin to add. A Boros
pair order fills whole or does not send. Rebalance shows price impact apart from the fee.

- **Suggested Boros liquidation buffer.** The terminal suggests that a Boros position liquidates
  no closer than 5% APR from the mark rate. Fixed Rate Pairs has a new `Liq. APR` column, with the
  mark rate under the locked rate. A position closer than the suggestion turns amber and shows
  `Suggested` with the rate. The `Add Boros margin` chip gives the deposit that reaches it, one
  amount per Boros margin account. This is a suggestion. The terminal blocks nothing.
- **The pair ticket shows margin before you send.** The ticket lists Liquidation APR, Margin
  usage, Suggested top-up amount, Trade fee and Slippage. Position and Available margin show
  before → after above the size box. A slider sets the size as a share of the max size.
- **A Boros pair order fills whole or does not send.** Before, an order could fill in part and
  leave the two markets at different sizes. Now the ticket blocks a size that the book cannot
  fill whole. The button names the reason: Insufficient liquidity, Slippage above max, Executed
  rate out of range, Insufficient margin or Order too small. `Max fillable size` sets the largest
  size that fills whole, in one click.
- **Orders stay inside the rate range Boros accepts.** Before, a wide max slippage could put the
  order's rate limit outside that range, and Boros refused the order. Now the limit is the nearer
  of your max slippage and the Boros range.
- **The margin check matches Boros.** The ticket now counts the taker fee, the margin a close
  frees, and the cost of a fill that is worse than the mark rate. It counts time to maturity as
  the Boros contracts do. Before, Boros could refuse a size that the ticket allowed. When margin
  is short, the ticket says how much and in which account. `Max size your margin funds` sets the
  largest size your free margin funds.
- **The pair ticket sends the orders that free margin first.** Boros checks margin after each
  order. Before, an order that needed margin could go ahead of the close that frees it, and Boros
  refused the batch.
- **Rebalance shows price impact apart from the fee.** Each route shows its fee and its price
  impact as two numbers. Price impact is not a fee. It is USDC bought above $1 or sold below $1
  on Gate spot, and depth taken past the top of the book.
- **Rebalance recommends by fee and time.** The recommended route is the best balance of fee and
  time. Each extra hour counts for more than the last. Before, the terminal recommended the
  cheapest route of 15 minutes or less, which could cost far more than a slightly longer route.
- **Smaller things.** The route you look at and the row order stay in place when quotes refresh.
  The idle quote refreshes every 10 seconds, not every 4. The uneven-fill warning from 1.7.8 is
  gone, because an order now fills whole. A blocked ticket no longer says that the difference is
  left directional. The liquidation APR and the suggested top-up count time
  to maturity as the Boros contracts do.

Existing installs get this through the in-app Update.

## 1.7.8 — 2026-10-27

TLDR: Fixed Rate Pairs pairs your positions by venue at any Boros date. You can exclude part of a
Boros position from the arbitrage. A Boros send that times out no longer reads as "nothing traded".
Opportunities sizes every card by the capital you put in. Every screen can show Simplified Chinese.

- **Simplified Chinese.** The Language toggle in Settings switches every screen, hover and error
  to Simplified Chinese. The choice is saved per browser. Boros and Gate names, tickers and
  market names stay in English. The terms follow the Boros app's Chinese. The user guide has a
  Chinese copy with Chinese screenshots, and both guides now describe today's screens: Capital,
  Roll over, Open this strategy, the deal window, Fixed Rate Pairs, the fees window, Exclude and
  the Rebalance presets. Messages from the terminal's server are translated too, including a
  finished deal's result; raw text from Gate or
  Boros stays in English. Translations live in `web/src/locales/<language>/`, one file per
  screen area, so a wrong line is a one-line fix and a new language is a new folder.
- **Fixed Rate Pairs pairs positions by venue at any date.** Each card pairs your perps and Boros
  positions by venue and side, at any Boros date. After a half roll, the new date gets its card and
  the old Boros position goes to Ungrouped. A position on the wrong side shows a `Wrong side` tag at any date,
  and its row has a faint red tint. A USDC perp shows `No Boros hedge`: Boros tracks the USDT
  perp's funding, not the USDC one's.
- **After a half roll, the other Boros position opens at the new date.** Before, a card refused to open a
  Boros position while the venue still held one at the old date. Now it opens, and the Boros ticket
  says how much of it covers the perp twice and until when, at the size you type. For example:
  "Hyperliquid SHORT holds 10 ETH at 30 Oct. This open covers 4 ETH twice until 30 Oct."
- **Exclude part of a Boros position.** The `⋯` menu on a Boros row has one item, Exclude. It opens
  the same size popup as Edit on Funding Bundles. Nothing saves until you press Save. The
  excluded part moves to an Excluded list on both tabs, with Restore and Edit. Exclusions now
  live on the terminal, so a new browser keeps them. The first load moves the exclusions your
  browser saved to the terminal.
- **A blocked open says why.** An open that cannot go is a grey button. Its hover gives the
  reason, for example "Close the Gate Long tagged "Wrong side" (30 Oct) to open here." On Funding Bundles,
  Open more no longer opens into a Boros position that you hold the wrong way.
- **Current APR counts hedged pairs only.** The asset card's Current APR no longer counts a
  Boros position whose perps moved to another pair, nor its margin. A `Wrong side` position is left out
  on every card.
- **Close perps closes the card's size.** On a card that shares a venue position with another
  card, Close perps sends only that card's size.
- **The pair ticket warns about an uneven fill.** On a thin book the two markets can fill to
  different sizes. The ticket now says how much would be left unhedged. A Use button sets the
  size that fills on both markets.
- **A Boros send that times out is checked.** Before, a 408 from Boros read as "rejected,
  nothing traded" while Boros was still sending the batch. Sending again could double the
  position. Now the terminal asks Boros for the batch and reads each order's fill. It says "may
  or may not have filled" only when Boros has no answer after 30 seconds.
- **A close at a few cents of gas goes through.** Before, Boros refused it for gas on every
  try. Now the terminal sends it once more with a $1 gas top-up.
- **Opportunities sizes by capital.** The size box now sets Capital: the margin you post on all
  positions, which is what the APR is on. Each card finds the notional per position that uses exactly
  that capital, walks the Boros and perp books at that size, and shows it. The default is $200k
  of capital. The Notional per leg mode is gone, and a size saved in 1.7.7 does not carry over:
  the box opens on $200k once, then keeps your pick. The presets now include $1M. The Custom button is gone: click the box and
  type any amount, or pick a preset. Open this strategy fills the ticket at the
  card's own notional. Above $1M per leg, the perp slippage assumes $1M orders sent one after
  another, and a note under the size says so. Perp entry now starts on Limit + hedge, on
  Opportunities and in the pair ticket, and the ticket follows the entry you pick on
  Opportunities. A card's Return is now called Est. profit.
- **Perp legs stop under the CrossEx position cap.** CrossEx gives a perp its top leverage
  only up to a size cap, for example $50M on Gate BTC and $1M on Gate HYPE. Gate refuses an
  order past it. Before, Opportunities priced cards past that cap, and an open past it failed
  after the first leg. Now every perp stops 2% under its cap. Opportunities sizes a card 3% under
  it and says "This pair takes at most $X of capital". An open past it is refused before anything
  is sent. Open this strategy checks its perps before the Boros step too, so the Boros positions never
  open when CrossEx would refuse their hedge. The 1% between the two leaves room for the price to
  move between the steps. The check counts deals still working and orders resting on the same perp. A trade
  that shrinks a position always goes through. A market pair sends its Gate leg first.
- **A locked rate reads pay or receive everywhere.** Pair rows, Funding Bundles and Close Boros
  say "pay 8.74%" or "receive 7.12%" instead of a signed rate. Funding Bundles keeps its after-fee
  rate, and its column says so: Net fixed APR.
- **Long first on every screen.** Opportunities, Open this strategy, the Boros ticket and the perp
  ticket all list the Long side or Market A first.
- **Smaller things.** Every position row shows its venue icon, and a spread row shows its icon once.
  A spread left in Ungrouped is named as the spread, for example "ETH Spread HL-GATE", not
  "Hyperliquid". The open-only roll review names the
  spread market it opens, for example "ETH Spread HL-GATE". The coin chip says `Not fully hedged`
  when a Boros position is held but too small or the wrong way, and names the side only when it is
  truly missing. Opportunities says how many pairs it leaves out at your capital. The Boros ticket
  names its two markets Market A and Market B, and Open this strategy says which venue each step
  trades on. Boros Long and Short chips say in their hover what the side pays and receives. The
  Chinese uses one glossary on every screen. Boros and perp positions carry the same round tag in
  every table: "CrossEx" on Fixed Rate Pairs and Ungrouped, "Perp" on Funding Bundles. A missing
  position looks the same on both tabs. Small tags are easier to read, and a yellow tag and its row
  use one yellow. Limit orders shows its count once and names CrossEx when empty. Icons are the same
  set as the Boros app, including the check on the share image.

Existing installs get this through the in-app Update.

## 1.7.7 — 2026-10-21

TLDR: Boros login works when the page is not opened at localhost. A login that Boros does
not approve puts your working login back. Closing one Boros leg works when gas is in debt.

- **Log in when the page is not on localhost.** Before, the login worked only when the page
  address was `localhost` or `127.0.0.1`. From any other address, for example a proxy in front
  of the terminal, it ended with "Not approved". The browser sent the approval to Boros, and
  Boros refuses pages it does not list. Now the terminal sends the approval itself. Do not put
  the terminal behind a proxy: anyone who can load the page can trade. To reach a remote
  machine, use the SSH tunnel that the README shows.
- **A failed login keeps your working login.** The wallet signs first. The terminal saves
  nothing before the signature. Before, the new key replaced your working login while the
  wallet prompt was open, and closing the tab then left you logged out. Now the wallet that
  trades keeps trading until Boros approves the new login. If Boros does not approve it, the
  terminal puts the old login back. It says "<wallet> is still logged in" only when Boros
  shows that login approved.
- **Close one Boros leg when gas is in debt.** Before, closing one leg at a negative gas
  balance could fail with "Insufficient gas balance", and the leg stayed open. The close
  cancels that market's orders first, and that cancel went out with no gas top-up, so Boros
  refused it. Now the cancel carries the top-up ($1 plus the debt, from cross margin), and
  the close waits until Boros books it, so the top-up is paid once. If the top-up fails, the
  error says to add cash to that coin's Boros cross account.
- **Smaller things.** "Logged in" shows only for the login you just signed, not for an older
  login of the same wallet.

Existing installs get this through the in-app Update.

## 1.7.6 — 2026-10-17

TLDR: Every roll is one batch that Boros previews first, singles ↔ spread included. Fixed Rate
Pairs splits a book by size, so a part single no longer hides the spread offer. A trade shows
on the cards in seconds.

- **Every roll: one batch, one preview.** A roll sends its closes and then its opens in one
  batch, all or none. Before the send, Boros previews the whole batch and the roll window
  shows the required and available margin from it. This works for singles → singles,
  singles → spread, spread → singles and spread → spread, whole or in part. Before, a roll
  between singles and a spread showed "Simulation failed" and no margin. A roll with no
  preview is blocked. The exact size held moves, so no dust stays behind. A whole roll exits
  the old markets once they are flat, so it works at the 10-market limit.
- **Clearer roll refusals.** One bullet per cause, and each fix said once. The market limit,
  your own order on the market and low gas each have plain text. On a part roll at the
  market limit, the fix offers the whole roll only when it frees enough markets (except when
  another pair shares the market; fixed in 1.7.7).
- **Roll into a market you hold the other way.** When the new market holds the opposite side
  of another pair, the roll window shows the same tick box as the order ticket. Before, the
  roll was stuck behind a blocker with no box.
- **"Margin freed" is right.** The exit step shows the margin the close releases. Before, a
  whole close showed 0.
- **Rolls stay inside the Boros rate limit.** Roll windows refresh every 10 s and reuse the
  account reads for 15 s. The check before a send always reads fresh. Before, one open roll
  window used the whole limit and every Boros read failed for up to a minute.
- **Fixed Rate Pairs split by size.** A held single that covers part of a perp unit no longer
  turns the whole unit into singles: the rest keeps its spread offer. Opens are capped at what
  the venue lacks. Missing legs read "held / needed", for example "0 / 0.05 ETH", and the badge
  names the gap: "missing 0.05 ETH", also on the Funding Bundles row. Gaps that
  differ by under $25 a side count as even. A single under $50 no longer hides the spread offer.
- **Open-only rolls.** After a roll that keeps the old legs, the perps hedge the new, later
  legs. The old legs show as their own card, with the perps they lack, until they mature.
  Within one venue pair, the further maturity takes the perps first, unless that hedges less
  of the book. A roll that fills a hair short leaves no tiny card on the old date. The roll
  window says this in three bullets.
- **A Boros leg held the other way.** The card marks it "held other way" and offers Close,
  not Open. Before, the Open would net against it, and a wrong-way spread offered perps that
  would close the ones you hold. A single counts only on its hedge side: before, an HL long
  single behind HL short perps read as hedged.
- **Share of a shared leg.** The percent after a leg size has a hover with the whole position,
  this pair's part and the other cards' part.
- **Telegram roll alerts.** One suggestion per held pair, with its kind (singles or spread, to
  singles or spread) and its markets.
- **Boros rebate per market.** The rebate chip and "Include rebate in APR" use each market's
  own rate. A card with two rates shows "40-50%"; the hover gives each leg's rate.
- **Trades show in seconds.** After a Boros trade, the cards update within a few seconds.
  Before, they took up to 2 minutes, because the terminal re-read the fill history of every
  market the account ever traded. The header margin updates with the cards.
- **Fewer Boros reads.** A pair under $100, which shows no rate, no longer sends roll probes.
  Matured markets load in one read. A new wallet's settlement history loads once, not twice.
- **Smaller changes.** Each roll option names its target ("→ singles" or the spread). The roll
  window shows "—" until the preview is back. A Boros rate limit reads "Boros rate limit
  reached. It retries in 10 s." Exact sizes show when a short label would read
  "2.4k / 2.4k ETH". Reduce-only on a pair stays on a held spread; close singles from their
  pair card.

## 1.7.5 — 2026-10-14

TLDR: Boros spread markets. Where Boros lists one, a single Boros order hedges a
Hyperliquid/Gate pair, so a pair has 3 legs instead of 4. Low Boros gas no longer stops an
order. ETH and BTC coin books need a 0.1% match to read "Hedged".

- **Spread markets.** A spread market such as "ETH Spread HL-GATE" is one Boros market that
  pays the funding gap between two venues. Where Boros lists one for a pair's two venues,
  coin, collateral and maturity, the pair uses it: 1 Boros order, one fee and one margin
  instead of two. Without one, the pair keeps its 2 single Boros legs. Opportunities,
  Positions, Funding Bundles, close, roll, Telegram roll alerts and share links all read a
  spread leg as one leg that covers both venues. If you hold a spread and 2 singles at the
  same venues and maturity, Fixed Rate Pairs shows them as 2 pairs, so you can compare their
  rates and close or roll each one on its own. The spread pair is hedged by your perps first;
  a pair the perps do not cover shows the missing perps. Any two venues work, not only
  Hyperliquid and Gate. A spread that Boros has not launched in its app yet is treated as
  close-only: it takes no new orders.
- **Order ticket uses the spread.** Boros rates → Pair: when the two picked markets have a
  trading spread market, the order goes on the spread. A "Trade on ETH Spread HL-GATE" line
  says so. A paused or close-only spread trades the singles.
- **Low gas no longer stops an order.** An order still adds about $1 of Boros gas when gas
  runs low. If the traded coin cannot spare it, the dollar now comes from the coin with the
  most free cross margin. Before, the open was blocked and a close at gas debt failed. The
  "Top up gas by hand" box is gone, because every order tops up by itself. A close shows a
  gas line only when gas is below $0.
- **Perfect hedge 0.1% on ETH and BTC coin books.** "Hedged" and the "To complete the hedge"
  hint now need the legs within 0.1%, not 2%, on ETH and BTC coin-margined books. USDT-market
  legs, HYPE and other coins keep 2%. The locked APR and profit at maturity do not change.
- **Bigger Boros orders fill.** The order ticket now uses the same rate limit as Boros. Before,
  it used a tighter one on most markets (Gate ETHUSDT 27 Nov: ±1.05% instead of ±1.50%), so it
  blocked wider tolerances and capped large orders that Boros would have filled.
- **Liquidation APR matches Boros.** The order ticket now works out a Boros leg's liquidation
  rate the way the Boros contract does. Before, a short showed liquidation too far away once
  the rate passed the margin floor: Hyperliquid ETH 27 Nov, short at 7.87%, showed 9.48%; the
  real figure is 9.03%. As in the Boros app, a rate past 250% (or past 10 × the mark rate)
  shows "N/A", in the ticket and under held Boros legs.
- **Rolls match your coin.** Roll over and the Telegram roll alert now offer markets in the
  coin you hold. Before, a BTC Hyperliquid/Gate pair was offered a USDT market and got no
  roll alert.
- **Share links.** The share card shows a pair's Boros side as one spread row. Long Boros legs
  now read the right way round on the share page. Links shared before keep their old numbers.
- **Smaller changes.** The Pairs tab is "Fixed Rate Pairs". The form that closes only the
  Boros legs is titled "Close Boros legs". Double-click the amount on Opportunities to edit it.
  Long leg names wrap instead of running into the Size column. Boxed buttons start with a
  capital: "Open more", "Ack", "Restore", "Mark".

## 1.7.4 — 2026-10-09

TLDR: Boros gas top-ups now pay from the market you trade, in that market's own coin. Accounts
with no USDT on Boros can trade again.

- **Gas top-up from the traded market.** When prepaid Boros gas runs low, an order adds about
  $1 of gas. Before, that dollar always came out of the USDT account, so a trader with only ETH
  or BTC collateral could not trade at all. Now it comes out of the traded market's own
  collateral: ETH, BTC or USDT, at that coin's price.
- **"Top up gas" pays in the market's coin too.** The answer names the coin it paid in. With
  no market picked, it pays from the account with the most free margin.
- **A clear warning when a coin has no price.** If Boros shows no price for the collateral,
  the ticket says the order cannot top up gas, and points you to the Boros app.

## 1.7.3 — 2026-10-05

TLDR: An Accounts tab and one health status in the header, for Gate and Boros together. Roll
into a new maturity without closing the old legs. A clearer Boros pair ticket. Safer Boros
closes. Fixes from the security audit, and updates that keep your setup.

- **Accounts tab (was Balances).** One card lists every account: Gate CrossEx and each Boros
  account, with available / balance, IM used and MM used. A Boros account reads in its own
  coin first, with dollars under it. Every account liquidates at 100% MM used, so one scale
  applies: amber from 67%, red from 91%. The card starts with a verdict, such as "All
  accounts healthy" or "1 account near liquidation".
- **One health status in the header.** It reads "Healthy", or names the account at risk, such
  as "Boros ETH cross 95% MM used". It also shows Gate and Boros available / balance. Click it
  to open Accounts. Every Boros leg on Positions shows its liquidation APR.
- **Roll without closing the old legs.** The roll window has an "Open only (keep old legs)"
  mode. It opens the new maturity and leaves the old legs to settle at maturity, so you pay no
  exit fee. Its options show only the opening cost. The extra Boros pair reads "Excess hedge".
- **Roll any time.** Roll over is offered on every live pair. The reminders still start 10
  days before maturity.
- **Boros pair ticket.** Pick the coin, then each leg's market, then a maturity both markets
  list. Each market names its collateral, such as "Gate ETHUSDT · ETH". Two markets with no
  shared maturity say they cannot be paired. "Available" is now the largest size your
  collateral can open, not the collateral itself.
- **Safer Boros closes.** Both Boros legs of a pair close in one batch: both close or
  neither. Every close and roll also cancels your resting Boros orders on those markets in
  the same batch, so a forgotten order cannot reopen the leg. An unclear venue error on a
  pair now reads "unknown", and a retry cannot fill the pair twice.
- **Boros opens free their own market slots.** A Boros account can be in only so many
  markets, and a matured market keeps its slot until it is exited. Every open now exits your
  matured markets first, in the same batch. If no slot can be freed, the leg says "too many
  markets".
- **Positions.** Leftover Boros legs at two venues form a pair card with "Perp leg(s)
  missing". Each pair's maturity bar shows the time passed on one timeline shared by the
  coin's pairs, with a mark for today. The APR shows even when a pair is not hedged, with the
  floating part split out. A view-only wallet shows every position, your Gate perps
  included. It only blocks trading and hides the rebate.
- **Perp pairs.** Execute pair no longer stays disabled while the maker price moves. A maker
  re-peg snaps to the right side of the book. When the hedge fails, the maker order is
  cancelled at once. A failed status read raises an alert.
- **Updates and install.** An update keeps a custom port and folder, and installs exactly the
  release it shows. A failed download stops the update and says so. On Windows, the
  installer puts the old version back if the new one cannot start, and the app restarts
  within a minute if it stops. Uninstall with purge lists anything left on disk. The app
  sends a strict Content-Security-Policy, with more fixes from the security audit.

## 1.7.2 — 2026-09-25

TLDR: Settlement-fee rebates show in the terminal. A rebated wallet sees its rebate on every
opportunity, and the rebate it has earned counts in its PnL. Viewing a wallet you are not
logged in to is now one clean read-only view.

- **Settlement-fee rebates.** Some wallets get part of the Boros settlement fee back. For
  those wallets, each opportunity shows a small "N% fee rebate" tag, and "Include rebate in
  APR" (on by default) adds it to the APR, the return and the ranking. The details waterfall
  shows it as a green "Settlement rebate" bar. Boros computes the amounts; the terminal only
  reads them for the logged-in wallet.
- **Rebates on Positions.** The rebate earned since the start date counts in Total PnL and
  ROI. Current APR, $/day and each pair's APR and profit use the lower settlement fee. The
  PnL breakdown has a Rebates column, and the PnL waterfall a rebate bar. A wallet with no
  rebate sees no change.
- **One clean view for a wallet you are not logged in to.** Positions says "Viewing 0x…, not
  logged in" and names the logged-in wallet to switch back to. The header hides the Gate
  balance and margin, which belong to the logged-in account, and Opportunities no longer
  pairs your Gate positions with that wallet's Boros legs. Switch back and the full view
  returns.
- **Telegram per wallet.** The setup step reads done only for the wallet the alerts are
  linked to. Other wallets read "Not set up for this wallet".

## 1.7.1 — 2026-09-24

TLDR: One Boros wallet at a time, like the Boros app, and Telegram alerts for each wallet. The
bot warns you before a leg liquidates, when a wallet starts paying interest, when a pair is a
week from maturity, and when a later maturity pays a better APR. The liquidation line is the
real price, however far away, read from Gate's real margin table, so it is right on a large
account.

- **One Boros wallet, like the Boros app.** The terminal shows one wallet everywhere and
  follows the account in Rabby or MetaMask. A chip in the header shows that wallet on every
  tab, with a green dot when you are logged in to it. A wallet you are not logged in to is view only: it shows "Boros PnL ·
  0x…", hides your Gate positions, and every trade button reads "Log in to trade 0x…".
- **Login is checked on the chain.** Log in waits for Boros to confirm, then says "Logged in".
  While it waits, the wallet reads "Logging in…". A rejected prompt keeps your old login. An
  expired or revoked login says so and offers "Renew login". Settings warns 14 days before a
  login ends.
- **One login per terminal.** Logging in a second wallet asks first. The question names both
  wallets and warns about unhedged Gate perps. Gas top-up works only for the logged-in wallet.
- **After the update.** The terminal shows the account in Rabby or MetaMask, and switches when
  you switch there. With no wallet account, it shows the logged-in wallet once. There is no
  typed address any more: to see another wallet, switch to it in Rabby or MetaMask.

- **Telegram alerts for each wallet.** Settings has a Set up button. It opens the Boros
  notifications page. Confirm the terminal there, and the bot watches your legs from then on.
  Each wallet sets up once, and many wallets can use the same Telegram chat. Alerts cover the
  logged-in wallet. The alerts of your other wallets pause until you log in to them again. Four alerts: a leg nearing
  liquidation, a wallet that starts paying interest, a pair within 7 days of maturity, and a
  roll-over opportunity where a later maturity pays a better APR after fees. Each names the
  coin, the leg or the wallet, and the price or the maturity, so you know which side to fix.
  Turn any alert off in Settings. Each wallet keeps its own settings. The terminal checks roll
  targets itself every 5 minutes, so the alerts work with the browser closed.
- **The Telegram row says what is true now.** It reads "Checking…" until the first sync, and
  "not set up" for a wallet with no alerts. It links to the Boros notifications page. Opening
  it asks the bot at once, so a change made on that page shows here. "Disconnect this
  terminal" asks first.
- **Every 1.7.1 setting reads the same way.** Each Settings row opens and closes with its
  arrow. The interest caption says when a wallet starts borrowing, with the exact floors in a
  hover. The sync note is in the hover on "synced 3 min ago". A stale price says how long it has been
  missing instead of a clock time.
- **The liquidation line reads Gate's margin table.** Gate raises the margin rate in steps as a
  position grows, so a $400k HYPE leg is liquidated nearer than a flat rate says. The app now
  reads the table per coin and uses the rate for your size. On a $400k account at 3x that moves
  the line by $25.
- **The liquidation line is the real price.** The estimate used to stop at a 10x pump or a 98%
  dump. It now finds the price however far it is. A coin that no price liquidates reads
  "No HYPE price liquidates the account".
- **A coin Gate stops pricing says so.** The last good price is kept for 60 seconds, marked as
  held. Past that the card says "No liquidation estimate" and names the leg Gate stopped pricing,
  instead of showing nothing. A held price can no longer size a close: the close window drops its
  USD field until a real price arrives.
- **A setup checklist on first run.** Each step says what it needs and what is missing, so a new
  install reaches a working terminal without reading the guide. The Gate key step lists the
  four steps to a key, as the 1.7.0 guide did: fund Gate, enable CrossEx, fund CrossEx, make the
  key with its permissions. Point at a step for the detail.
- **About links to the code.** Settings › About has a GitHub link to the terminal's source.
- **A roll-over sizes to what the book fills.** The default roll size, and the size a roll-over
  alert quotes, now fill the book up to the slippage band, not only its first price level. A
  small first level no longer shrinks the default to almost nothing on a large pair, so more
  pairs can qualify for a roll-over alert.
- **Exit PnL is right for a leg entered at a negative rate.** A long entered at −5% and closed at
  −3% showed an 8% loss. It now shows the 2% gain.
- **Rebalance says when no cash can move.** When the wallets are uneven but the gap is margin for
  open positions, the card and the dialog say "Equity unbalanced but no available cash to move",
  not "Balanced".
- **First-run setup does not need a login.** "Continue without logging in" goes on to the next
  step with the wallet in view only.
- **Only coins both venues support.** A coin one venue lists and the other does not is no longer
  offered, on Opportunities and in the order ticket.
- **A close-only market says so.** The order ticket marks a close-only market and asks you to
  tick Reduce-only before it sends.
- **Your tracking start date has a sensible default.** Funding and interest are counted from
  when you started, not from the beginning of the account. Click the date to change it. The
  arrow beside it has "All time" and "Use default".
- **Boros payment history is no longer capped.** The full settlement history loads.
- **Lighter reads on the Boros API cost less.** The order book is read every 90 seconds instead
  of 60, fill history and the settlement head every 60 instead of 30, and a hidden ticket stops
  polling. The worst minute now fits inside the Boros allowance instead of running past it.
- **The Spot loop says how long it will take.** The confirm step shows the route, the fee and
  the time, "Spot loop · Fee $3.41 · about 17 h 22 m", before you hold.
- **Smaller things.** Long waits read as "about 17 h 22 m" instead of "about 1042 min". The
  Positions health strip names the nearest line first. Venue names read as Gate and Hyperliquid,
  not as codes. A bundle's Notional hover carries the exact figure beside the short one. Icons
  match the Boros app. Buttons in one row have one height.

## 1.7.0 — 2026-09-21

TLDR: Roll a 4-legged position into the next maturity from the app, as one all-or-nothing
batch. Every trade form shares one look, and a Boros order that fails says why on the leg that
failed.

- **Roll over.** Positions flags a pair inside 10 days of maturity as *ready to roll*, and as a
  *roll opportunity* when a later maturity pays more than the one you hold; a banner at the top
  says which pairs and by how much. Roll over opens the pair on every later maturity, priced
  live, and the review shows the Exit and the Re-entry side by side: what you lock, for how
  long, what it earns and what it costs today, then each batch's estimated slippage against its
  own Max, seeded from that market's max rate deviation.
- **One batch, or nothing.** The old rate legs close and the new ones open in a single batch the
  venue builds: every order fills whole or the whole roll is refused, so a roll can no longer
  leave the old legs closed and the new ones half open. The venue previews the batch while you
  look at it — the hold is blocked, with the reason, when a leg cannot fill whole inside its
  bound or the account would run short of margin once the old legs are closed. After the hold
  there are three answers: *Rolled N to <date>*, *Nothing was traded — <why>*, or the rare
  *the venue did not confirm* — check the position on Boros before sending again.
- **The roll defaults to a size the book fills whole.** A market order is matched level by
  level up to its rate bound, and the venue refuses a last level past its own band, so the
  default size is the depth inside the nearer of the two — not an average that a lumpy book
  flatters. A refusal for liquidity says how much *does* fill.
- **Margin the roll is judged on.** *Can it fund?* shows the margin the new legs need against
  what is spendable before and after the batch, as the venue simulates it — the old legs free
  theirs first. Two figures fixed: a rolled slice was charged the whole position's Boros margin
  (rolling 13% read like rolling all of it), and the perp margin behind a slice is now the
  slice's.
- **Trade forms share one look.** Order tickets and close forms — CrossEx pair and single, Boros
  pair and single, close a perp leg, close a Boros leg, close a pair — use the same market
  picker, size box with the unit inside it, and one Estimate card each.
- **A Boros failure names its leg and its reason.** A batch the venue refuses says on each leg
  what stopped it — *Insufficient liquidity*, *Rate Too Far Off*, *Not enough margin* — instead of
  the first "batch aborted" read as *unknown — check Boros*. An order refused before it was
  sent, or turned away with a status code, reads as nothing traded, never as "may or may not
  have filled". The gas top-up that rides with a close now runs after it, so its margin check
  sees the margin the close frees.
- **A rate bound outside the venue's band is refused before sending.** An order whose bound
  falls outside mark ± the market's max rate deviation used to reach the venue and come back
  *Executed Rate Out of Range*; the form now says so and blocks the hold.
- **Hide inactive pairs.** On by default, Positions shows only assets with something open; a
  pair whose every leg has matured hides with the rest.
- **Smaller things.** The maturity reminder starts 10 days out. The simulation window is
  tidier, and the roll-over controls sit where the pair's own actions are.

## 1.6.3 — 2026-09-19

TLDR: Rebalance now clears a borrow after your positions are closed, and moves any amount you
type between two CrossEx wallets.

- **Clear debt.** Close every perp and a USDT or USDC borrow can stay behind. Rebalance used to
  say "No open positions. Nothing to rebalance." right above it. Clear debt brings every
  negative wallet to zero, paid from the wallet with the most equity first. It never pays with
  cash that covers an open loss, so a borrow is cleared, not moved to another wallet. What no
  wallet can cover shows as the amount short.
- **Custom amount.** Type an amount, pick a wallet to send from and one to send to. The window
  prices it like any other move. While a new amount is being priced the hold waits and says so.
- **Every route, always.** Spot loop + Convert, Spot loop, and Convert are all listed with time
  and fee side by side. Spot loop runs until the move is done, however many rounds that takes.
  The recommendation is unchanged: the cheapest route that finishes within 15 minutes.
- **The card leads with the move worth doing.** With no positions, that is Clear debt. With
  positions and a borrow, the cheaper of the two. Verdicts name their subject: "Rebalance
  recommended." or "Clear debt recommended."
- **With no positions, a borrow is not weighed against the fee.** It blocks a withdrawal
  whatever clearing it costs, so the card says that instead.
- **A rate the app could not read is an error,** shown in amber, instead of a silent card.
- **Fewer "Refresh route" prompts.** A quote only goes stale when its fee rose by more than $1
  or 5%, the same rule the app applies when you hold.

## 1.6.2 — 2026-09-17

TLDR: Lighter is on CrossEx, and the app trades it. Rebalance splits your equity across USDT,
Hyperliquid and Lighter, and is safe for large accounts.

- **Lighter pairs in Opportunities.** Up to 50x on ETH and BTC, so a pair needs less capital.
- **Rebalance splits equity by position size.** Each wallet gets the share its legs hold. The
  Rebalance window shows each share.
- **A third wallet: USDC · Lighter.** Rebalance and Manual Transfer move money into and out of
  it. A Lighter borrow pays about 11% a year from the first dollar.
- **Balances shows your assets above Rebalance.** Borrow and interest sit under the table, with
  Rebalance and Manual Transfer. Each opens in its own window. The Borrowing pill adds up every
  wallet.
- **Rebalance says when it pays.** It says how many days of saved interest pay the fee. Past 30
  days, it reads "Not worth it yet".
- **Rebalance is safe for large accounts.** Big moves split under Gate's caps, and Converts go
  out 2 s apart. A poor Convert price stops the run. So does a Gate rate limit, and the run
  says so. A step is never sent twice without you.
- **Spot loop plans 15 min at most,** and shows only when it costs less than Convert.
- **A finished run shows what landed,** after fees.

## 1.6.1 — 2026-09-15

TLDR: One hold now makes your CrossEx USDT and USDC equity even. A new Manual Transfer card moves
money between Gate spot and your CrossEx wallets.

- **Rebalance evens your USDT and USDC wallets with one hold.** You no longer pick a direction or
  type an amount. The card shows each wallet now and after the run, each with a line at zero.
- **A borrow no longer stops the run at "To spot".** The run moves in rounds. Each round keeps
  margin above 112% of initial margin, because Gate refuses a move out under 110%.
- **You see every route before you hold.** Spot loop, Convert, or both. Each route shows its
  rounds, time and cost, and you can pick one.
- **A new Manual Transfer card.** It moves USDT and USDC between Gate spot and USDT · CrossEx, USDC · Gate
  and USDC · Hyperliquid. It shows the fee, the time, the minimum and what arrives. It locks while
  a rebalance or a deal is working.
- **A stopped run says where your money is.** Money in transit shows once, as "On the way", in
  both directions. Resume continues from the stopped step. Abandon leaves the funds where they
  are. After a restart during a transfer, the app waits for Gate, then stops before the next send.
- **Gate spot shows on the Balances tab.** The Assets table lists a Gate spot group. The Rebalance
  card tells you when spot holds money you can move in, and a link fills the Manual Transfer card.
- **Borrow costs read as Gate charges them.** The Rebalance card shows the interest per day. A
  USDT borrow pays from the first dollar. A Hyperliquid USDC borrow pays only above 10,000. The
  Borrow pill card shows what Gate lent, for which legs, and the margin it holds.
- **Your 1.6.0 API key keeps working.** Spot balances need Spot Trading Read Only on the Gate key.
  Without it, every flow still works and the app says what is missing. Add it on Gate's API
  Management page. Setup guide step 4 now asks for it.
- **Smaller things.** A refused send from Gate spot says how much spot holds. A deal waits until
  Gate takes a new transfer. The halt banner's View opens the stopped card. Errors on the
  Rebalance and Manual Transfer cards read as a sentence. The API key cannot change while a rebalance
  runs.

## 1.6.0 — 2026-09-10

TLDR: The Positions tab is rebuilt around your coins. Every perp and Boros leg in an asset sits
under one card, with a PnL that foots to the cent, a funding bundle per exchange, and a close
button on every leg. The whole app now wears the Boros look.

- **Positions are grouped by asset, not by strategy box.** One card per coin holds every perp and
  Boros leg in it, across every venue and maturity. Nothing to enrol, nothing to group by hand,
  and every number comes from the venues' own records, so two machines tracking the same address
  read the same dollars. The old strategy-box tab, hand-grouping and entry-cost overrides are
  gone.
- **Each card leads with four numbers.** Total PnL with ROI, Current APR (the fixed rate the hedge
  locks right now), Capital and Lifetime Cost, plus a PnL waterfall. Clicking Total PnL opens the
  breakdown: funding settlements + Boros trade PnL − fees + price basis, and every table on the
  card sums to it.
- **A funding bundle per exchange.** Each exchange shows its perp with every Boros leg hedging it:
  notional, the blended fixed APR you receive or pay, the floating rate now, settlements with
  fees, and trade PnL. It expands to its legs. Matured and closed legs sit behind a toggle with
  the rate they locked. A missing or short leg says so, with a button that arms the order ticket
  with exactly what is needed.
- **Close any leg from its row.** Every live leg has Edit and Close leg. A perp closes reduce-only
  at mark; a Boros leg closes at market and pays only its own taker fee. The 4-leg pairs table
  closes both perps or both Boros legs of a pair with one size box, sized per leg so a close never
  leaves a naked remainder.
- **A start date and exclusions per asset.** Set a "since" date and funding and fees are summed
  from the venues' per-tick ledgers inside that window. Exclude a whole Boros leg or a slice of it
  at a given rate. Excluded legs stay listed and can be restored.
- **Hedge status says what to fix.** "fully covered ✓" or "N legs to fix", a check that the two
  perps cancel, and a warning when Boros coverage is about to mature. Pairs are formed at one
  maturity only, never blending terms.
- **Settlement fees are part of the rate.** They are netted inside the settlement they belong to
  and inside every locked rate, never listed as a cost, so tracking now agrees with the entry
  quote on the Opportunities tab. Interest paid on a Gate borrow counts against Total PnL.
- **The 2-step wizard and the Boros ticket are redesigned.** Form on the left, live quote on the
  right, so nothing moves while the quote ticks. Wizard sizes are targets per leg, so a
  half-filled leg only trades the unfilled part. The Boros ticket shows Market A and Market B with
  one spread-direction control and slippage as "Est. X / Max: Y", measured from mid.
- **The whole app wears the Boros look.** Boros palette, Inter with tabular numerals, a header
  strip with Avail, Balance and margin meters, and the Boros mark on the favicon and share card.
  Contrast is lifted to WCAG, dialogs trap focus, hover cards open from the keyboard.
- **Fixes.** Matured Boros legs leave the hedge and capital. Dollar-sized assets no longer print a
  coin ticker. A partial close shows the realised PnL of the closed part only. Nothing prints
  "-$0.00". The USDT to USDC rebalance says "Nothing to move" when there is nothing to move.

## 1.5.1 — 2026-09-08

TLDR: Gate lends you USDC or USDT when a wallet runs short. The app now shows the borrow and
what it costs, and pays it back with one hold. Each pair says where it liquidates. The update
dialog opens by itself.

- **A Rebalance section on the Balances tab.** Your account has two wallets. USDT pays for every
  venue but Hyperliquid. USDC pays for the Hyperliquid legs. When a wallet's legs lose more than
  it holds, Gate lends the coin. It holds 20% of the loan as initial margin and 10% as maintenance
  margin. Past 10,000 borrowed it also charges interest every hour. The section shows six facts:
  what Gate lent you, the margin it holds, the interest per day, the spare USDC on Hyperliquid,
  and the interest you have paid since January 2025. The six facts are the same with and without
  a borrow. An info mark next to the title explains them.
- **An amber pill in the header shows the borrow on every tab.** It shows from 1 USDC or USDT.
  Click it to open the section.
- **One hold pays the borrow back, in either direction.** USDT to Hyperliquid USDC pays a USDC
  borrow. Hyperliquid USDC to USDT pays a USDT borrow, or moves spare USDC back when there is no
  borrow. The amount is prefilled with the borrow. A move never opens a new borrow.
- **The app picks the cheaper route and shows it.** An instant convert costs 20 bps. A spot loop
  through Gate costs $0.05 toward USDC and a flat $1 toward USDT. The quote shows the route, the
  price, what lands, the cost, and the borrow after the move.
- **You can watch a move run.** A progress bar shows each step and its seconds. A page refresh
  keeps the move running. If the app restarts during a move, the move halts, says where the funds
  are, and offers Resume and Abandon. A move and a deal do not run at the same time.
- **Each pair says where it liquidates.** A hedged pair is delta-neutral, but a move against the
  Hyperliquid leg still grows the maintenance margin. Every card on the Positions tab says
  `Liquidates if ETH hits ~$3,150 (+37%)`. That is the price at which the account liquidates if
  only that coin moves. Amber inside 30%, red inside 15%. A pair with no line within 10x says so.
  The nearest line is in the header's margin-gauge hover. The rebalance quote shows the price
  before and after the move.
- **The update dialog opens by itself.** When a new version is out, the dialog opens on every
  open of the app until you install it. Close hides it until the next open. Before, the only sign
  was an amber button in the header, and people missed it.

## 1.5.0 — 2026-08-27

An update button that updates, gas you never have to think about, and messages that say what
to do instead of naming a flag.

- **The update button in the pop-up now installs the update.** It was a pair of commands to copy
  into a terminal. Press it and the app downloads the new version, installs it, restarts, and the
  page reloads itself onto the copy that is now serving. It refuses while a deal is working or a
  Boros order may still be settling, and says which. A "Read the code changes →" link opens the
  exact GitHub comparison between the version you are running and the one that will install — and
  it installs *that* commit, not whatever `main` holds by the time the download starts.
- **The update pop-up shows what the installer is doing.** It used to say the install takes a few
  minutes and then show the same screen for those minutes, which is indistinguishable from a stuck
  update. It now names the step the installer is on, ticks off the five steps it goes through, and
  runs a clock. An update that fails and rolls back says so, with the installer's own output to
  read. The dialog asks one question first — let the app do it, or copy the command and run it
  yourself — and puts a single button under the answer.
- **⚠ Windows users must re-run the install command once.** Every Windows install so far reported
  itself as a source checkout, so the button refused it. The fix cannot install itself: run the
  install command from the pop-up one more time, and every update after this one is a button
  press. macOS installs pick this up automatically.
- **An order now pays for its own gas.** Boros bills each action to a prepaid pot, separate from
  your trading collateral, and an empty pot used to stop every order with nothing to click. An
  order now tops the pot up inside the same transaction, so there is no wait and nothing to press.
  A healthy balance shows nothing at all; a low one gets one amber line naming the amount. Closing
  a position is never charged for gas it can already afford.
- **A too-small order says what it needs, in words.** A pair that could not be sized told a browser
  user to "increase --notional", a flag no browser has, and never said which venue was the
  problem. Every one of those messages is rewritten and names the leg at fault: *this size is worth
  2.49, below BINANCE_FUTURE_ETH_USDT's minimum order value of 20 — increase it*. A Boros leg worth
  ten dollars or less is now caught while you type the size, instead of failing after you confirm.
- **Profit is counted from the day the position opened.** A position's Fixed APY spread the whole
  term's income over the days remaining rather than the days held, which overstated the headline
  and the ROI beside it. The locked spread beside it now opens a breakdown — one row per Boros
  leg with its rate, its size, the window it accrues over and what it is worth by maturity — and a
  leg with no known open date is marked rather than quietly guessed.
- **An update that installs but will not start puts the previous version back.** Both installers
  keep the old copy, and restore it if the new one does not answer. A machine can no longer be left
  with no server at all.
- **Amount boxes keep one precision rule.** Ten editable quantity fields rounded differently; they
  now agree. A value that is not a number leaves the box empty instead of writing `NaN`.
- **Security.** The local API's token check compared an address in a way that a crafted request
  could sidestep. Closed, along with two dead ends the first pass at the gas fix introduced.

## 1.4.1 — 2026-08-26

Closing a position stops asking for margin it does not need.

- **A close is never blocked by margin.** Closing was refused when available margin had gone
  negative — the one state where closing matters most. An order that only reduces an open position
  is now charged for the part that actually opens, if any, and nothing more.
- **The ticket's margin figure agrees with what it lets you do.** It quoted the full requirement
  while the gate charged the incremental one, so the number on screen and the button's behaviour
  disagreed.

## 1.4.0 — 2026-08-25

Boros legs from inside the app, a two-step pair wizard, and hand-grouped positions.

- **Open and close Boros legs directly in the app**, without a detour to the Boros front end. Both
  legs of a pair go out as one atomic batch: neither trades unless both are accepted.
- **A four-leg arb goes up in two steps** — pick the pair, confirm the size, and the legs are
  placed for you.
- **Positions pair their legs instead of pooling them by coin.** When automatic grouping cannot
  tell shared legs apart, group a composite position by hand and the app keeps your split; it also
  forgets closed legs, holds one maturity, and stops a close crossing past flat.
- **Share links are far shorter** — the same snapshot, in a URL that survives a paste into X or
  Telegram. The tracked address travels with the mint, raw and out of the link.
- **Opportunities lists every viable pair** behind a compact facet bar, with the tenor filter
  flipped to a floor and the card unpacked.
- **Position tracking and cost settings are streamlined into one place**, so what you paid and what
  you hold read together.
- **The app is renamed Arbitrage with CrossEx**, and re-homed as a Pendle open-source project.

## 1.3.0 — 2026-08-07

Share a position, explain a stopped deal, and a Windows service that stays hidden.

- **A fully hedged 4-leg position box grows a "Share ↗" button.** It renders a PNG card — "I'm
  getting X% fixed APR on $Y capital" plus the four legs — and offers the link, the PNG, and an X
  post pre-filled with the link. The numbers are frozen as you saw them, cost toggles included.
- **The link is a page that explains the trade.** `boros.pendle.finance/arbitrage-crossex/position` draws how the four
  legs hedge, the PnL waterfall and the capital split, with collapsible explainers, a roll-over /
  close-perps toggle that re-derives every number, and a "self-reported, not verified" disclaimer.
- **The whole snapshot travels in the URL.** The public page stores nothing — no database, no new
  API route. The payload is strictly validated and copied field by field, with no free-text field
  at all: your wallet address and the card's warnings have no path into a link, and leg sizes and
  the open time are rounded so a share can't be joined against a public Boros fill.
- **A deal that gives up on a crossing limit now says why.** After five post-only rejects — the
  limit price was through the market, so the order could never rest — the report used to read a
  bare "stopped". It now names the cause and points you back to the order form for a fresh price.
- **The live deal graph shows what the hedge will pay.** While Leg A rests, the Leg B column draws
  the market order the deal fires, sized to everything still unhedged and refreshed as it runs. A
  simulation off the venue book, not a promised fill.
- **The Windows background service no longer pops up a terminal window at logon** — and closing
  that window used to kill the supervisor that restarts the server. Existing installs pick the fix
  up by re-running the install command. It came in as a pull request from HubertHalim — thank you.
- **Smaller things.** The Gate API-key steps name Gate's actual fields (Trading account, IP
  Permissions "Later", Cross-Exchange with Read and Write); the README says why to leave the
  machine on while a deal is open; modals open centred instead of clipped inside the header; and
  CI now builds the public bundle too, guarding it against credential and trading-UI leakage.

## 1.2.0 — 2026-08-04

Cost modelling, order handling, and dashboard legibility.

- **The perp entry cost is itemised.** A new "Perp entry cost" assumption joins the exit one
  (now labelled Include / Omit (rolling over)), the cost breaks down per execution so a book
  built across several deals can drop the ones a position never paid, and entry slippage
  follows the deal journal even when a book was rebuilt along the way.
- **Single orders behave like single orders.** A lone limit order is placed as a plain order
  rather than a deal to supervise, its "order placed" receipt sticks, cancelling shows as
  pending instead of the order silently vanishing, and a deal frozen on a venue status the
  decoder cannot read can be unwedged. A pasted amount that isn't a number now says why.
- **Token-margined markets show notionals in token terms.** For Boros markets not margined in
  USDT, every leg's notional in the Opportunities and Positions boxes carries the token amount
  in brackets — Boros legs in their collateral token, perp position legs as their base-coin
  size. USDT-margined markets are unchanged.
- **The opportunity details link out.** Each Boros leg opens its market on Boros with the
  side prefilled.
- **"Enable CrossEx" is its own onboarding step**, before the API key and the funds.
- **Flat folder tabs.** The tab bar was machined down — colour is a signal, not decoration.
- **Install and dev hardening.** `install.sh` pins npm's prefix so a user `~/.npmrc` can't
  hijack the yarn install, and a dev stack can now run beside the installed app.

## 1.1.0 — 2026-07-30

Security pass, acting on an external audit (its findings, and what remains open, are in
`docs/REVIEW-FINDINGS.md`).

- **The local API requires a token.** Binding to loopback never stopped another local
  process from trading; every `/api` route except the installer's health probe now needs a
  per-install token stored 0600 beside your keys. Your browser gets it from the page, so the
  bookmarked http://localhost:6688 is unchanged. Scripting the API needs the `x-arb-token`
  header — see the README.
- **Hand-cancelling can no longer abandon a live deal.** The refusal guard now covers the
  client-text id the venue also accepts, and the window where an order is live on the venue
  before our ledger knows its id. Either path previously read as a deliberate STOP and gave up
  the rest of the entry permanently.
- **Install exactly what you audited.** `BOROS_REF` pins any commit, tag or branch on both
  platforms; the installers record the commit they laid down, and Settings → About shows it.
- **Windows key-file permissions no longer undo themselves** on every boot, and running from
  a source checkout no longer narrows the whole checkout to owner-only.
- **The macOS install/uninstall scripts** no longer SIGKILL an editor that happens to have
  the server path in its arguments — and no longer miss a server started with relative paths.

## 1.0.0 — 2026-07-30

- Update notifications — the terminal now tells you when a new version is out, with per-OS
  update instructions.
- User guide (docs/USER_GUIDE.md), linked from the header: how to set the Opportunities
  assumptions and how to open a pair well.
- Per-leg hedge top-ups: an under-hedged position names exactly how much more to open on each
  venue, and a one-click pair CTA completes a symmetric gap.
- Sizing gate: a strategy's headline APR / capital / PnL-by-maturity stay hidden until the
  4-leg book is genuinely built (Boros legs matched, perp legs matched, layers sized together).
- Boros order books now ride the shared 30s cache cadence — an order of magnitude fewer
  backend requests from an open dashboard.
- USDC-margined twin contracts (Binance/OKX/Bybit) removed from the venue pickers — separate
  books with independently-settled funding, unhedgeable against the Boros markets this
  terminal tracks.
