import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeleverPlan, DeleverRequest } from '../api/types';
import { fmtApprox, fmtUsd } from '../lib/fmt';
import { deleverPlans, openPairs } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import type { OpenPair } from './assets/pairs';
import { DeleverTab } from './DeleverTab';
import { setTwapDuration } from '../test/twapDuration';
import { readFillCard } from '../test/fillCards';

const openState = vi.hoisted(() => ({ pairs: [] as OpenPair[], entries: [] as unknown[], loading: false, failed: false, retry: () => {} }));
const walletState = vi.hoisted(() => ({ state: 'can-trade' as string | null, canTrade: true, loginLabel: null as string | null }));

vi.mock('./assets/pairs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./assets/pairs')>()),
  useOpenPairs: () => openState,
}));

vi.mock('./trackedAddress', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./trackedAddress')>()),
  useActiveWallet: () => ({ address: '0xabc', viewOnly: false, endsSoon: null, openLogin: () => {}, ...walletState }),
}));

const BTC = openPairs.btc900[0]!;
const ETH: OpenPair = {
  ...BTC,
  key: 'ETH:HYPERLIQUID:GATE:1794816000:spread',
  base: 'ETH',
  size: 6200,
  imUsd: 1_100_000,
  perps: BTC.perps.map((p) => ({ ...p, symbol: p.symbol.replace('BTC', 'ETH'), qty: 6200 })),
  boros: [{ marketId: 201, size: 6200 }],
};
const BTC_LIGHTER: OpenPair = { ...BTC, key: 'BTC:GATE:LIGHTER:1797379200:spread', longVenue: 'GATE', shortVenue: 'LIGHTER', size: 250, imUsd: 1_700_000 };

function twapReply(close: number, input: NonNullable<DeleverRequest['twap']>): NonNullable<DeleverPlan['twap']> {
  const durationSec = input.durationSec ?? 0;
  const slices = input.slices ?? 1;
  const intervalSec = Math.round(durationSec / slices);
  const sliceQty = String(close / slices);
  const plan = { slices, sliceQty, lastQty: sliceQty, intervalSec, durationSec, takerAfterSec: Math.floor(intervalSec * 0.8) };
  return { plan, refusal: null, price: 100_000 };
}

function servePlan(plan: DeleverPlan | { error: string }, twapOverride?: DeleverPlan['twap']) {
  const sent: DeleverRequest[] = [];
  server.use(
    http.post('/api/rebalance/delever/plan', async ({ request }) => {
      const body = (await request.json()) as DeleverRequest;
      sent.push(body);
      if ('error' in plan) return HttpResponse.json({ ok: false, error: { category: 'unknown', message: plan.error } }, { status: 400 });
      if (!body.twap) return HttpResponse.json(env({ ...plan, twap: null, priceImpact: null, twapDefault: null }));
      const lead = plan.legs[plan.makerLeg]!;
      const twap = twapOverride ?? twapReply(lead.closeQty, body.twap);
      const sliceQty = twap.plan ? Math.max(Number(twap.plan.sliceQty), Number(twap.plan.lastQty)) : 0;
      const hedged = sliceQty > 0 ? { notHedgedMaxQty: sliceQty, notHedgedMaxUsd: (plan.notHedgedMaxUsd / plan.notHedgedMaxQty) * sliceQty } : {};
      return HttpResponse.json(env({ ...plan, ...hedged, twap, priceImpact: { whole: null, sliced: 1200, slicedLegs: [1200] }, twapDefault: null }));
    }),
  );
  return sent;
}

function show(pairs: OpenPair[], pairKey: string | null = null, onStarted = () => {}) {
  openState.pairs = pairs;
  return renderWithClient(<DeleverTab pairKey={pairKey} holdMs={50} lock={null} onStarted={onStarted} />);
}

const trigger = () => screen.getByRole('button', { name: 'Pair' });
const holdButton = () => screen.getByRole('button', { name: /^Hold to delever/ });
async function afterRows(): Promise<string[]> {
  const table = (await screen.findByText('Before')).closest<HTMLElement>('[role="table"]')!;
  return within(table)
    .getAllByRole('row')
    .flatMap((row) => {
      const [before, after] = within(row)
        .queryAllByRole('cell')
        .map((cell) => cell.textContent ?? '');
      if (after === undefined) return [];
      const head = within(row).getByRole('rowheader').textContent ?? '';
      return [before ? `${head} ${before} → ${after}` : `${head} ${after}`];
    });
}

async function stepList(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: 'Show steps' }));
  return screen.getByRole('button', { name: 'Hide steps' }).closest('div')!.parentElement!;
}

const stepItems = async (): Promise<string[]> =>
  within(await stepList())
    .getAllByRole('listitem')
    .map((li) => li.textContent ?? '');

const defaultOption = (plan: DeleverPlan) => plan.sliceOptions.find((o) => !o.custom && o.sizeUsd === plan.defaultSliceUsd)!;

beforeEach(() => {
  openState.loading = false;
  openState.failed = false;
  openState.entries = [];
  Object.assign(walletState, { state: 'can-trade', canTrade: true, loginLabel: null });
});

describe('DeleverTab pair', () => {
  it('opens on the largest IM pair', () => {
    servePlan(deleverPlans.twentyPct);
    show([ETH, BTC_LIGHTER, BTC]);
    expect(trigger()).toHaveTextContent('BTC');
    expect(trigger()).toHaveTextContent('900 BTC');
    expect(trigger()).toHaveTextContent('Hyperliquid');
  });

  it('opens on the pair it is given', () => {
    servePlan(deleverPlans.twentyPct);
    show([BTC, ETH], ETH.key);
    expect(trigger()).toHaveTextContent('6,200 ETH');
  });

  it('picker filters by coin or venue, in Fixed Rate Pairs order', async () => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show([BTC, BTC_LIGHTER, ETH]);
    await user.click(trigger());
    const list = screen.getByRole('listbox');
    expect(within(list).getAllByRole('option')).toHaveLength(3);
    for (const head of ['Pair', 'Size', 'Initial margin']) expect(screen.getAllByText(head).length).toBeGreaterThan(0);
    await user.type(screen.getByRole('combobox', { name: 'Search coin or venue' }), 'eth');
    expect(within(list).getAllByRole('option')).toHaveLength(1);
    expect(within(list).getByRole('option')).toHaveTextContent('6,200 ETH');
    await user.clear(screen.getByRole('combobox'));
    await user.type(screen.getByRole('combobox'), 'lighter');
    expect(within(list).getAllByRole('option')).toHaveLength(1);
    expect(within(list).getByRole('option')).toHaveTextContent('250 BTC');
  });

  it('picker says no pairs match when a search finds none', async () => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show([BTC, BTC_LIGHTER, ETH]);
    await user.click(trigger());
    await user.type(screen.getByRole('combobox', { name: 'Search coin or venue' }), 'doge');
    const list = screen.getByRole('listbox');
    expect(within(list).queryAllByRole('option')).toHaveLength(0);
    expect(within(list).getByText('No pairs match')).toBeInTheDocument();
    await user.clear(screen.getByRole('combobox'));
    expect(within(list).getAllByRole('option')).toHaveLength(3);
    expect(within(list).queryByText('No pairs match')).not.toBeInTheDocument();
  });

  it('no open pairs', () => {
    show(openPairs.none);
    expect(screen.getByText('No open pairs')).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
  });

  it('no open pairs when only a dollar-sized pair is open', () => {
    show(openPairs.dollarPair);
    expect(screen.getByText('No open pairs')).toBeInTheDocument();
  });

  it('a failed pair read shows an error with retry, never no open pairs', async () => {
    const retry = vi.fn();
    openState.failed = true;
    openState.retry = retry;
    show(openPairs.none);
    expect(screen.queryByText('No open pairs')).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalled();
  });

  it('picker rows put the days left in brackets after the maturity', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    expect(trigger()).toHaveTextContent(/Matures \d{4}-\d{2}-\d{2} \((\d+d left|matured)\)/);
  });

  it('escape closes the picker, not the dialog', async () => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    await user.click(trigger());
    expect(screen.getByRole('combobox', { name: 'Search coin or venue' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('combobox', { name: 'Search coin or venue' })).not.toBeInTheDocument();
    expect(outer).not.toHaveBeenCalled();
    window.removeEventListener('keydown', outer);
  });
});

const sizeBox = () => screen.getByRole('textbox', { name: 'Size to delever, each leg' });

describe('DeleverTab guards', () => {
  it.each(['0', 'abc', '-5'])('a typed %s shows the invalid sentence and turns the hold off', async (typed) => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await user.clear(sizeBox());
    await user.type(sizeBox(), typed);
    expect(screen.getByText(/^(Not a number|Must be more than 0)$/)).toBeInTheDocument();
    expect(holdButton()).toBeDisabled();
  });

  it('a size above the pair size names the most in red and turns the hold off', async () => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await user.clear(sizeBox());
    await user.type(sizeBox(), '900.001');
    expect(screen.getByText('Maximum is 900')).toHaveClass('text-guava');
    expect(sizeBox().nextElementSibling).toHaveTextContent(/^BTC$/);
    expect(holdButton()).toBeDisabled();
  });

  it('an empty size shows the unit only, no line, and turns the hold off', async () => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await user.clear(sizeBox());
    expect(sizeBox().nextElementSibling).toHaveTextContent(/^BTC$/);
    expect(screen.queryByText('Must be more than 0')).toBeNull();
    expect(holdButton()).toBeDisabled();
    await user.type(sizeBox(), '0');
    expect(screen.getByText('Must be more than 0')).toBeInTheDocument();
    expect(holdButton()).toBeDisabled();
  });

  it('the hold stays disabled until the plan for the picked size returns', async () => {
    const user = userEvent.setup();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post('/api/rebalance/delever/plan', async ({ request }) => {
        const body = (await request.json()) as DeleverRequest;
        const qty = body.perps[0]?.qty ?? 0;
        if (qty === 270) await gate;
        const legs = deleverPlans.twentyPct.legs.map((leg) => ({ ...leg, closeQty: qty, after: leg.before - qty }));
        return HttpResponse.json(env({ ...deleverPlans.twentyPct, legs, twapDefault: null }));
      }),
    );
    show(openPairs.btc900);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hold to delever 180 BTC' })).toBeEnabled());
    await user.click(screen.getByRole('radio', { name: '30%' }));
    expect(screen.getByRole('button', { name: 'Refreshing…' })).toBeDisabled();
    release();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hold to delever 270 BTC' })).toBeEnabled());
  });

  it('a wallet that cannot trade cannot start a delever with a Boros leg', async () => {
    Object.assign(walletState, { state: 'not-approved', canTrade: false, loginLabel: null });
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    expect(await screen.findByText('This build cannot close Boros positions. Close them in the Boros app.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Hold to delever/ })).toBeDisabled();
  });
});

describe('DeleverTab size', () => {
  it('reduce by options', () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const group = screen.getByRole('radiogroup', { name: 'Reduce by' });
    expect(within(group).getAllByRole('radio').map((r) => r.textContent)).toEqual(['10%', '20%', '30%', 'Custom %']);
    expect(within(group).getByRole('radio', { name: '20%' })).toHaveAttribute('aria-checked', 'true');
    expect(sizeBox()).toHaveValue('180');
    expect(sizeBox().nextElementSibling).toHaveTextContent('BTC · 20%');
    expect(sizeBox().parentElement).toHaveClass('bg-wash/[0.15]');
  });

  it('Custom opens a percent box; Enter fills the size box and Custom comes back', async () => {
    const user = userEvent.setup();
    const sent = servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const group = screen.getByRole('radiogroup', { name: 'Reduce by' });
    await user.click(within(group).getByRole('radio', { name: 'Custom %' }));
    expect(within(group).queryByRole('radio', { name: 'Custom %' })).toBeNull();
    const pct = screen.getByRole('textbox', { name: 'Custom percent of the pair' });
    expect(pct).toHaveFocus();
    await user.type(pct, '150{Enter}');
    expect(screen.getByRole('textbox', { name: 'Custom percent of the pair' })).toBeInTheDocument();
    expect(sizeBox()).toHaveValue('180');
    await user.clear(pct);
    await user.type(pct, '50{Enter}');
    expect(screen.queryByRole('textbox', { name: 'Custom percent of the pair' })).toBeNull();
    expect(within(group).getByRole('radio', { name: 'Custom %' })).toHaveAttribute('aria-checked', 'false');
    expect(sizeBox()).toHaveValue('450');
    expect(sizeBox().nextElementSibling).toHaveTextContent('BTC · 50%');
    expect(within(group).getAllByRole('radio').every((r) => r.getAttribute('aria-checked') === 'false')).toBe(true);
    await waitFor(() => expect(sent.at(-1)?.perps.map((p) => p.qty)).toEqual([450, 450]));
  });

  it.each([1234.567, 1234.564])('Custom 100%% of a %s pair fills the exact pair size', async (size) => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show([{ ...BTC, size, perps: BTC.perps.map((p) => ({ ...p, qty: size })) }]);
    const group = screen.getByRole('radiogroup', { name: 'Reduce by' });
    await user.click(within(group).getByRole('radio', { name: 'Custom %' }));
    await user.type(screen.getByRole('textbox', { name: 'Custom percent of the pair' }), '100{Enter}');
    expect(sizeBox()).toHaveValue(String(size));
    expect(screen.queryByText(/^Maximum is/)).toBeNull();
  });

  it('Escape closes the percent box and keeps the size', async () => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const group = screen.getByRole('radiogroup', { name: 'Reduce by' });
    await user.click(within(group).getByRole('radio', { name: 'Custom %' }));
    await user.type(screen.getByRole('textbox', { name: 'Custom percent of the pair' }), '50{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Custom percent of the pair' })).toBeNull();
    expect(sizeBox()).toHaveValue('180');
  });

  it('a preset is lit only while the box holds its size', async () => {
    const user = userEvent.setup();
    const sent = servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const group = screen.getByRole('radiogroup', { name: 'Reduce by' });
    await user.click(within(group).getByRole('radio', { name: '30%' }));
    expect(sizeBox()).toHaveValue('270');
    await user.clear(sizeBox());
    await user.type(sizeBox(), '100');
    expect(within(group).getAllByRole('radio').every((r) => r.getAttribute('aria-checked') === 'false')).toBe(true);
    expect(sizeBox().nextElementSibling).toHaveTextContent('BTC · 11.1%');
    expect(sizeBox().parentElement).toHaveClass('bg-wash/[0.05]');
    await user.clear(sizeBox());
    await user.type(sizeBox(), '90');
    expect(within(group).getByRole('radio', { name: '10%' })).toHaveAttribute('aria-checked', 'true');
    expect(sizeBox().nextElementSibling).toHaveTextContent('BTC · 10%');
    expect(sizeBox().parentElement).toHaveClass('bg-wash/[0.15]');
    await waitFor(() => expect(sent.at(-1)?.perps.map((p) => p.qty)).toEqual([90, 90]));
    expect(sent.at(-1)?.boros).toEqual([{ marketId: 101, size: 90 }]);
  });

  it('asks the plan for the same coin size on both perps and the same share of Boros', async () => {
    const sent = servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await waitFor(() => expect(sent.length).toBeGreaterThan(0));
    expect(sent[0]).toEqual({
      perps: BTC.perps.map((p) => ({ symbol: p.symbol, qty: 180 })),
      boros: [{ marketId: 101, size: 180 }],
      exec: 'maker',
    });
  });
});

describe('DeleverTab steps', () => {
  // $5,000 of IM per BTC on each leg: closing 1 BTC of the pair frees $10,000.
  const legs = BTC.perps.map((p) => ({ symbol: p.symbol, positionQty: String(p.side === 'LONG' ? 900 : -900), initialMargin: '4500000', markPrice: '100000' }));
  function serveLeverage(lots: string[] | null = null) {
    window.localStorage.removeItem('crossex.resizeTarget.v1');
    server.use(
      http.get('/api/account', () => HttpResponse.json(env({ marginBalance: '10000000', initialMargin: '9500000', availableMargin: '500000' }))),
      http.get('/api/positions', () =>
        HttpResponse.json(env({ positions: legs, exposure: [{ base: 'BTC', legs: legs.map((l) => ({ symbol: l.symbol })) }] })),
      ),
      http.get('/api/symbols/:symbol', ({ params }) => {
        const at = BTC.perps.findIndex((p) => p.symbol === String(params.symbol));
        return lots === null
          ? HttpResponse.json({ ok: false, error: { category: 'network', message: 'down' } }, { status: 500 })
          : HttpResponse.json(env({ symbol: String(params.symbol), lotSize: lots[at] ?? lots[0], leverageMax: 50 }));
      }),
    );
  }
  const targetBox = () => screen.getByRole('textbox', { name: 'Target IM used, % of max leverage' });

  it('reads CrossEx IM used against the guide target, filled in, and a target of 80% prefills the delever that lands on it', async () => {
    const user = userEvent.setup();
    serveLeverage();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    expect(await screen.findByText('CrossEx IM used 95% of max leverage · $500,000 available')).toBeInTheDocument();
    // The guide's BTC buffer of 10%: 1 / 1.1 of max, in the box as its value.
    expect(targetBox()).toHaveValue('90.9');
    expect(screen.getByText("Default 90.9%: keeps the guide's buffer above max-leverage margin (BTC 10%, ETH 25%, other coins 35%).")).toBeInTheDocument();
    // ($9.5M − 10M / 1.1) / $10,000 a BTC = 40.909… BTC, floored, never rounded up.
    expect(sizeBox()).toHaveValue('40.909');
    await user.clear(targetBox());
    await user.type(targetBox(), '80');
    expect(screen.queryByRole('radiogroup', { name: 'Action' })).toBeNull();
    // ($9.5M − 80% of $10M) / $10,000 a BTC.
    expect(sizeBox()).toHaveValue('150');
    // IM used after is the plan's row only, never a second line of our own.
    expect(screen.queryByText(/target 80%/)).toBeNull();
    expect(screen.getByRole('button', { name: "Use the guide's 90.9%" })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: "Use the guide's 90.9%" }));
    expect(targetBox()).toHaveValue('90.9');
    expect(sizeBox()).toHaveValue('40.909');
  });

  it('with debt, the default target lets Clear debt run, and the note says why', async () => {
    const user = userEvent.setup();
    serveLeverage();
    server.use(
      http.get('/api/account', () =>
        HttpResponse.json(env({ marginBalance: '10000000', initialMargin: '9500000', availableMargin: '500000', assets: [{ coin: 'USDT', exchangeType: 'CROSSEX', liability: '30000' }] })),
      ),
    );
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const note = 'Default 88%: low enough to clear debt, which stops above 89.3%.';
    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(targetBox()).toHaveValue('88');
    expect(sizeBox()).toHaveValue('70');
    await user.clear(targetBox());
    await user.type(targetBox(), '80');
    await user.click(screen.getByRole('button', { name: note }));
    expect(targetBox()).toHaveValue('88');
  });

  it('floors the prefilled size to the coarser lot of the two perps', async () => {
    serveLeverage(['0.001', '0.01']);
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await waitFor(() => expect(sizeBox()).toHaveValue('40.9'));
  });

  it.each(['0', '100', 'abc'])('a target of %s turns red, says the range, and sizes nothing from the guide', async (typed) => {
    const user = userEvent.setup();
    serveLeverage();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await screen.findByText(/^CrossEx IM used 95%/);
    await user.clear(targetBox());
    await user.type(targetBox(), typed);
    expect(targetBox()).toHaveAttribute('aria-invalid', 'true');
    expect(targetBox().parentElement).toHaveClass('!border-rose-500/60');
    expect(screen.getByText('Enter a target between 1 and 99%.')).toBeInTheDocument();
    expect(sizeBox()).toHaveValue('');
    expect(holdButton()).toBeDisabled();
  });

  it('a target box left blank follows the guide, not an error', async () => {
    const user = userEvent.setup();
    serveLeverage();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await screen.findByText(/^CrossEx IM used 95%/);
    await user.clear(targetBox());
    await user.type(targetBox(), '80');
    expect(sizeBox()).toHaveValue('150');
    await user.clear(targetBox());
    expect(targetBox()).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByText('Enter a target between 1 and 99%.')).toBeNull();
    expect(sizeBox()).toHaveValue('40.909');
    expect(screen.getByText(/^Default 90\.9%/)).toBeInTheDocument();
  });

  it('IM used already under the target says nothing needs closing, over the fifth-of-the-pair size', async () => {
    const user = userEvent.setup();
    serveLeverage();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await screen.findByText(/^CrossEx IM used 95%/);
    expect(screen.queryByText(/already under the target/)).toBeNull();
    await user.clear(targetBox());
    await user.type(targetBox(), '96');
    expect(screen.getByText('IM used is already under the target (96%). Nothing needs closing; the size below is 20% of the pair.')).toBeInTheDocument();
    expect(sizeBox()).toHaveValue('180');
  });

  it('a pair switch from a typed size prefills the new pair to the target, not an empty box', async () => {
    const user = userEvent.setup();
    serveLeverage();
    servePlan(deleverPlans.twentyPct);
    show([BTC, ETH], ETH.key);
    await screen.findByText(/^CrossEx IM used 95%/);
    await user.clear(sizeBox());
    await user.type(sizeBox(), '7');
    await user.click(trigger());
    await user.click(within(screen.getByRole('listbox')).getByRole('option', { name: /900 BTC/ }));
    expect(sizeBox()).toHaveValue('40.909');
  });

  it('says when the pair alone cannot reach the target, and where closing all of it lands', async () => {
    const user = userEvent.setup();
    serveLeverage();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await screen.findByText(/^CrossEx IM used 95%/);
    expect(screen.queryByText(/can't reach the target/)).toBeNull();
    await user.clear(targetBox());
    await user.type(targetBox(), '1');
    // ($9.5M − $0.1M) / $10,000 = 940 BTC, more than the 900 the pair holds.
    expect(sizeBox()).toHaveValue('900');
    expect(screen.getByText(/^This pair alone can't reach the target\. Closing all of it takes IM used to [\d.]+%\.$/)).toBeInTheDocument();
  });
});

describe('DeleverTab plan', () => {
  it('below venue minimum', async () => {
    servePlan(deleverPlans.belowMin);
    show(openPairs.btc900);
    expect(await screen.findByText('Gate takes at least 0.001 BTC')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Hold to delever/ })).not.toBeInTheDocument();
  });

  it('two perps on the same side refuse with no hold', async () => {
    servePlan(deleverPlans.sameSide);
    show(openPairs.btc900);
    expect(await screen.findByText('Both perps are on the same side. Delever needs one long and one short.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Hold to delever/ })).not.toBeInTheDocument();
  });

  it('after legs', async () => {
    servePlan(deleverPlans.twoBoros);
    show(openPairs.btc900);
    expect(await afterRows()).toEqual(
      expect.arrayContaining(['Hyperliquid Long · Gate Short 900 → 720 BTC each', 'Boros 500 → 400 YU', 'Boros 400 → 320 YU']),
    );
  });

  it('each Boros after row names its market', async () => {
    const names = ['Hyperliquid BTC 26 Dec 2026', 'Binance BTC 26 Dec 2026'];
    const plan = deleverPlans.twoBoros;
    servePlan({ ...plan, boros: plan.boros.map((b, i) => ({ ...b, name: names[i] })) });
    show(openPairs.btc900);
    expect(await afterRows()).toEqual(
      expect.arrayContaining(['Boros · Hyperliquid BTC 26 Dec 2026 500 → 400 YU', 'Boros · Binance BTC 26 Dec 2026 400 → 320 YU']),
    );
  });

  it('the Boros step carries the Boros price impact, and the two steps still add up to the total', async () => {
    const base = deleverPlans.twentyPct;
    const maker = { ...base.estimates.maker, impactBorosUsd: 1_234 };
    servePlan({ ...base, estimates: { ...base.estimates, maker } });
    show(openPairs.btc900);
    const items = await stepItems();
    const borosUsd = maker.feeBorosUsd + 1_234;
    expect(items[1]).toContain(fmtUsd(borosUsd));
    expect(items[0]).toContain(fmtUsd(maker.totalUsd - borosUsd));
  });

  it('im used is one CrossEx row', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const rows = (await afterRows()).filter((row) => row.startsWith('IM used'));
    expect(rows).toEqual(['IM used · CrossEx 91.2% → 74.2%']);
  });

  it('steps close the perps first, then Boros, each with its cost', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const list = await stepList();
    const items = within(list).getAllByRole('listitem').map((li) => li.textContent ?? '');
    expect(items).toHaveLength(2);
    expect(items[0]).toMatch(/Close .*180 BTC each.*\$/);
    expect(items[1]).toMatch(/Close Boros · .* YU.*\$/);
    expect(within(list).getByText('Cost')).toBeInTheDocument();
  });

  it.each([
    ['twoBorosEqual', 'Close Boros · 90 YU each'],
    ['twoBoros', 'Close Boros · 100 + 80 YU'],
  ] as const)('the Boros step of %s names each leg, never the legs added', async (key, text) => {
    servePlan(deleverPlans[key]);
    show(openPairs.btc900);
    expect((await stepItems())[1]).toContain(text);
  });

  it('Delever shows no Max not hedged, no Boros gap and no yellow warning', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await stepList();
    expect(screen.queryByText('Boros not hedged')).toBeNull();
    expect(screen.queryByText('Max not hedged')).toBeNull();
    expect(document.querySelector('.text-gold')).toBeNull();
  });

  it('Cost comes before After, like Realize and Move cash', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const cost = await screen.findByText('Total cost');
    const after = screen.getByText('Before');
    expect(cost.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('price impact explains itself as a close, not a close and reopen', async () => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await user.hover(await screen.findByRole('button', { name: 'Price impact' }));
    expect(await screen.findByText('Not a fee. Each close takes depth past the top of the book.')).toBeInTheDocument();
  });

  it('delever cost rows', async () => {
    const plan = deleverPlans.twentyPct;
    servePlan(plan);
    show(openPairs.btc900);
    const card = (await screen.findByText('Trading fee · perps')).closest('.card') as HTMLElement;
    const labels = ['Trading fee · perps', 'Trading fee · Boros', 'Price impact', 'Total cost'];
    const shown = within(card).getAllByText((_, el) => el?.tagName === 'SPAN' && labels.includes(el.textContent ?? '')).map((el) => el.textContent);
    expect([...new Set(shown)]).toEqual(labels);
    expect(within(card).getByRole('button', { name: /Price impact/ })).toBeInTheDocument();
    expect(card).toHaveTextContent(fmtUsd(plan.estimates.maker.totalUsd));
  });

  it('orders toggle prices one order for each mode while TWAP is off', async () => {
    const plan = deleverPlans.twentyPct;
    servePlan(plan);
    show(openPairs.btc900);
    const orders = await screen.findByRole('radiogroup', { name: 'How to fill' });
    const [limit, market] = within(orders).getAllByRole('radio');
    const option = defaultOption(plan);
    expect(option.whole).toBe(true);
    expect(readFillCard(limit!)).toEqual({
      title: 'Maker + taker',
      cheaper: true,
      cost: fmtUsd(plan.estimates.maker.totalUsd, 0),
      time: `about ${fmtApprox(option.seconds.maker)}`,
    });
    expect(limit).toHaveAttribute('aria-checked', 'true');
    expect(readFillCard(market!)).toEqual({
      title: 'Taker + taker',
      cheaper: false,
      cost: fmtUsd(plan.estimates.market.totalUsd, 0),
      time: `about ${fmtApprox(option.seconds.market)}`,
    });
    expect(screen.queryByText(/^Slice size/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Split the close' })).not.toBeInTheDocument();
  });

  it('with TWAP off, a close the venue cap splits reads per slice in both modes', async () => {
    const plan = deleverPlans.twentyPct;
    servePlan({ ...plan, sliceOptions: plan.sliceOptions.map((o) => (o.whole ? { ...o, count: 3 } : o)) });
    show(openPairs.btc900);
    const orders = await screen.findByRole('radiogroup', { name: 'How to fill' });
    const [limit, market] = within(orders).getAllByRole('radio');
    expect(limit).toHaveTextContent(/a slice$/);
    expect(market).toHaveTextContent(/a slice$/);
  });

  it('orders toggle reads per slice once TWAP is on', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    const orders = await screen.findByRole('radiogroup', { name: 'How to fill' });
    await waitFor(() => expect(within(orders).getAllByRole('radio')[0]).toHaveTextContent(/a slice$/));
  });

  it('with TWAP on at Limit, the Market row shows the market interval, not the Limit one', async () => {
    const plan = deleverPlans.twentyPct;
    const twapDefault = { on: false, maker: { durationSec: 14_400, intervalSec: 300 }, market: { durationSec: 3_600, intervalSec: 60 } };
    server.use(
      http.post('/api/rebalance/delever/plan', async ({ request }) => {
        const body = (await request.json()) as DeleverRequest;
        const twap = body.twap ? twapReply(plan.legs[plan.makerLeg]!.closeQty, body.twap) : null;
        return HttpResponse.json(env({ ...plan, twap, priceImpact: null, twapDefault }));
      }),
    );
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    const orders = await screen.findByRole('radiogroup', { name: 'How to fill' });
    const [limit, market] = within(orders).getAllByRole('radio');
    await waitFor(() => expect(limit).toHaveTextContent(`${fmtApprox(300)} a slice`));
    expect(market).toHaveTextContent(`${fmtApprox(60)} a slice`);
  });

  it('one order past the book refuses in place of the hold and points at TWAP', async () => {
    const plan = deleverPlans.twentyPct;
    servePlan({ ...plan, sliceOptions: plan.sliceOptions.map((o) => (o.whole ? { ...o, pastBook: true } : o)) });
    show(openPairs.btc900);
    expect(await screen.findByText('Order book too thin to price.')).toBeInTheDocument();
    expect(screen.getByText('Turn on TWAP to close it in parts.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Hold to delever/ })).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'TWAP' })).toBeEnabled();
  });

  it('short hold label', async () => {
    const started = vi.fn();
    const starts: { delever: DeleverRequest }[] = [];
    server.use(
      http.post('/api/rebalance', async ({ request }) => {
        starts.push((await request.json()) as { delever: DeleverRequest });
        return HttpResponse.json(env({ id: 'delv0001' }));
      }),
    );
    const plan = deleverPlans.twentyPct;
    servePlan(plan);
    show(openPairs.btc900, null, started);
    const hold = await screen.findByRole('button', { name: 'Hold to delever 180 BTC' });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(started).toHaveBeenCalled());
    expect(starts[0]).toMatchObject({ kind: 'delever', exec: 'maker', costUsd: plan.estimates.maker.totalUsd, delever: { exec: 'maker' } });
    expect(starts[0]!.delever.twap).toBeUndefined();
    expect(starts[0]).not.toHaveProperty('sliceUsd');
    expect(starts[0]!.delever).not.toHaveProperty('sliceUsd');
  });

  it('the hold names the lot-rounded size the plan closes, not the typed size', async () => {
    const plan = deleverPlans.twentyPct;
    servePlan({ ...plan, legs: plan.legs.map((leg) => ({ ...leg, closeQty: 179.5, after: leg.before - 179.5 })) });
    show(openPairs.btc900);
    expect(await screen.findByRole('button', { name: 'Hold to delever 179.5 BTC' })).toBeInTheDocument();
  });

  it('an empty size box names no size on the hold', async () => {
    const user = userEvent.setup();
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await user.clear(sizeBox());
    expect(screen.getByRole('button', { name: 'Hold to delever' })).toBeDisabled();
  });

  it('two perps of different sizes get one After row each', async () => {
    const plan = deleverPlans.twentyPct;
    servePlan({ ...plan, legs: plan.legs.map((leg, i) => (i === 1 ? { ...leg, before: 850, after: 670 } : leg)) });
    show(openPairs.btc900);
    const rows = await afterRows();
    expect(rows).toEqual(expect.arrayContaining(['Hyperliquid Long 900 → 720 BTC', 'Gate Short 850 → 670 BTC']));
    expect(rows.some((row) => row.includes('each'))).toBe(false);
  });

  it('every leg at the same size before and after reads as one Hedged pair row', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    const rows = (await afterRows()).filter((row) => !row.startsWith('IM used'));
    expect(rows).toEqual(['Hedged pair 900 → 720 BTC each']);
  });

  const twenty = deleverPlans.twentyPct;
  it.each([
    ['two equal Boros legs under the perps', deleverPlans.twoBorosEqual, ['Hyperliquid Long · Gate Short 900 → 720 BTC each', 'Boros 450 → 360 YU each']],
    ['a Boros leg smaller than the perps', { ...twenty, boros: [{ ...twenty.boros[0]!, before: 800, after: 640, closeSize: 160 }] }, ['Hyperliquid Long · Gate Short 900 → 720 BTC each', 'Boros 800 → 640 YU']],
    [
      'perps equal before but not after',
      { ...twenty, legs: twenty.legs.map((leg, i) => (i === 1 ? { ...leg, after: 700, closeQty: 200 } : leg)) },
      ['Hyperliquid Long 900 → 720 BTC', 'Gate Short 900 → 700 BTC', 'Boros 900 → 720 YU'],
    ],
  ] as const)('%s keeps a row per side, never Hedged pair', async (_name, plan, expected) => {
    servePlan(plan as DeleverPlan);
    show(openPairs.btc900);
    const rows = (await afterRows()).filter((row) => !row.startsWith('IM used'));
    expect(rows).toEqual(expected);
  });

  it.each(['belowMin', 'sameSide'] as const)('a %s refusal hides the Orders group and the After card', async (key) => {
    servePlan(deleverPlans[key]);
    show(openPairs.btc900);
    await screen.findByText(/Gate takes at least|same side/);
    expect(screen.queryByRole('radiogroup', { name: 'How to fill' })).toBeNull();
    expect(screen.queryByText('Before')).toBeNull();
  });

  it('a plan that fails shows the error, never a cost', async () => {
    servePlan({ error: 'No order book for GATE_FUTURE_BTC_USDT.' });
    show(openPairs.btc900);
    expect(await screen.findByText('No order book for GATE_FUTURE_BTC_USDT.')).toBeInTheDocument();
    expect(screen.queryByText('Total cost')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Hold to delever/ })).not.toBeInTheDocument();
  });
});

async function turnTwapOn(duration: string, slices: string) {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('switch', { name: 'TWAP' }));
  setTwapDuration(duration);
  const slicesBox = screen.getByRole('textbox', { name: 'Slices' });
  await user.clear(slicesBox);
  await user.type(slicesBox, slices);
}

describe('DeleverTab TWAP', () => {
  it('twap off shows no slice row', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    expect(await screen.findByRole('switch', { name: 'TWAP' })).toBeInTheDocument();
    expect(screen.queryByText(/^Slice size/)).not.toBeInTheDocument();
    expect(screen.queryByText('Boros close per slice')).not.toBeInTheDocument();
  });

  it('twap area shows the interval and slice size and no Boros per slice row', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    expect(await screen.findByText(/^Every 5m/)).toBeInTheDocument();
    expect(screen.queryByText('Boros close per slice')).toBeNull();
    expect(screen.queryByText(/^Slice size \$/)).not.toBeInTheDocument();
  });

  it('twap hold label', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    expect(await screen.findByRole('button', { name: 'Hold to delever 180 BTC · TWAP 4h' })).toBeInTheDocument();
  });

  it('cost box kept with twap', async () => {
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    await screen.findByText(/^Every 5m/);
    expect(screen.getByText('Trading fee · perps')).toBeInTheDocument();
    expect(screen.getByText('Total cost')).toBeInTheDocument();
  });

  it('twap start body carries twap only with the switch on', async () => {
    const starts: { delever: DeleverRequest }[] = [];
    server.use(
      http.post('/api/rebalance', async ({ request }) => {
        starts.push((await request.json()) as { delever: DeleverRequest });
        return HttpResponse.json(env({ id: 'delv0002' }));
      }),
    );
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    const hold = await screen.findByRole('button', { name: 'Hold to delever 180 BTC · TWAP 4h' });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]!.delever.twap).toMatchObject({ durationSec: 14_400, slices: 48, repegBehindBp: 5 });
    expect(starts[0]!.delever.twap).not.toHaveProperty('intervalSec');
    expect(starts[0]!.delever).not.toHaveProperty('sliceUsd');
  });

  it('a twap start sends the slice size the plan was priced with', async () => {
    const starts: { delever: DeleverRequest }[] = [];
    server.use(
      http.post('/api/rebalance', async ({ request }) => {
        starts.push((await request.json()) as { delever: DeleverRequest });
        return HttpResponse.json(env({ id: 'delv0004' }));
      }),
    );
    const sent = servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    await screen.findByText(/^Every 5m/);
    const priced = sent[sent.length - 1]!.twap;
    const hold = await screen.findByRole('button', { name: 'Hold to delever 180 BTC · TWAP 4h' });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]!.delever.twap).toEqual(priced);
  });

  it('Boros gas counts in Total cost, the Orders price and the Boros step, not the perps step', async () => {
    const plan = { ...deleverPlans.twentyPct, borosCloses: 48, borosGasUsd: 12 } as DeleverPlan;
    servePlan(plan);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    await screen.findByText('Boros gas · 48 closes');
    const est = plan.estimates.maker;
    const card = screen.getByText('Total cost').closest('.card') as HTMLElement;
    expect(card).toHaveTextContent(fmtUsd(est.totalUsd + 12));
    const orders = screen.getByRole('radiogroup', { name: 'How to fill' });
    expect(readFillCard(within(orders).getAllByRole('radio')[0]!).cost).toBe(fmtUsd(plan.estimates.maker.totalUsd + 12, 0));
    const items = await stepItems();
    expect(items[0]).toContain(fmtUsd(est.totalUsd - est.feeBorosUsd));
    expect(items[1]).toContain(fmtUsd(est.feeBorosUsd + 12));
  });

  it('order settings fold sends the taker wait and re-peg on the twap plan request', async () => {
    const sent = servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    await screen.findByText(/^Every 5m/);
    expect(screen.getByRole('button', { name: /Order settings/ })).toBeInTheDocument();
    await waitFor(() => expect(sent[sent.length - 1]!.twap).toMatchObject({ repegBehindBp: 5 }));
    expect(sent[sent.length - 1]!.twap).toHaveProperty('takerAfterSec');
  });

  it('taker after Never sends a null taker wait, not the default', async () => {
    const sent = servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    await screen.findByText(/^Every 5m/);
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    fireEvent.click(await screen.findByRole('radio', { name: 'Never' }));
    await waitFor(() => expect(sent[sent.length - 1]!.twap).toMatchObject({ takerAfterSec: null }));
  });

  it('with twap off, Maker + taker has the same order settings and the start sends them; Taker + taker has none', async () => {
    const starts: { maker?: unknown; delever: DeleverRequest }[] = [];
    server.use(
      http.post('/api/rebalance', async ({ request }) => {
        starts.push((await request.json()) as { maker?: unknown; delever: DeleverRequest });
        return HttpResponse.json(env({ id: 'delv0003' }));
      }),
    );
    servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await screen.findByText('Total cost');
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    fireEvent.click(await screen.findByRole('radio', { name: '10m' }));
    const orders = screen.getByRole('radiogroup', { name: 'How to fill' });
    await waitFor(() => expect(within(orders).getAllByRole('radio')[0]).toHaveTextContent(/about 10 min$/));
    const hold = screen.getByRole('button', { name: 'Hold to delever 180 BTC' });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]!.maker).toEqual({ takerAfterSec: 600, repegBehindBp: 5 });
    expect(starts[0]!.delever.twap).toBeUndefined();
    await userEvent.click(within(orders).getAllByRole('radio')[1]!);
    expect(screen.queryByRole('button', { name: /Order settings/ })).toBeNull();
  });

  it('one Boros close reads "1 close"', async () => {
    servePlan({ ...deleverPlans.twentyPct, borosCloses: 1, borosGasUsd: 0.01 } as DeleverPlan);
    show(openPairs.btc900);
    expect(await screen.findByText('Boros gas · 1 close')).toBeInTheDocument();
  });

  it('boros gas line with the close count in the cost box, with TWAP off and on', async () => {
    servePlan({ ...deleverPlans.twentyPct, borosCloses: 48, borosGasUsd: 0.24 } as DeleverPlan);
    show(openPairs.btc900);
    expect(await screen.findByText('Boros gas · 48 closes')).toBeInTheDocument();
    await turnTwapOn('4h', '48');
    expect(await screen.findByText('Boros gas · 48 closes')).toBeInTheDocument();
    expect(screen.getByText('$0.24')).toBeInTheDocument();
  });

  it('a twap slice past the book refuses with the text and fix from the plan', async () => {
    const refusal = {
      field: 'sliceSize' as const,
      text: 'Book too thin for 15 BTC a slice.',
      fix: { label: 'Use 9 BTC', patch: { durationSec: 3_600, sliceQty: '9' } },
    };
    servePlan(deleverPlans.twentyPct, { plan: null, refusal, price: 100_000 });
    show(openPairs.btc900);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'TWAP' }));
    expect(await screen.findByText(/^Book too thin for 15 BTC a slice\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use 9 BTC' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Hold to delever/ })).toBeDisabled();
  });

  it('the plan request carries the twap input and no slice size', async () => {
    const sent = servePlan(deleverPlans.twentyPct);
    show(openPairs.btc900);
    await turnTwapOn('4h', '48');
    await screen.findByText(/^Every 5m/);
    const last = sent[sent.length - 1]!;
    expect(last.twap).toMatchObject({ durationSec: 14_400, slices: 48 });
    expect(last).not.toHaveProperty('sliceUsd');
  });

  it('a twap refusal clears the cost box', async () => {
    const refusal = { field: 'sliceSize' as const, text: 'Book too thin for 15 BTC a slice.', fix: null };
    servePlan(deleverPlans.twentyPct, { plan: null, refusal, price: 100_000 });
    show(openPairs.btc900);
    expect(await screen.findByText('Total cost')).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('switch', { name: 'TWAP' }));
    expect(await screen.findByText(/^Book too thin for 15 BTC a slice\./)).toBeInTheDocument();
    expect(screen.queryByText('Total cost')).not.toBeInTheDocument();
  });
});
