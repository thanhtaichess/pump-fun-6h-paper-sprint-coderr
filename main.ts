// Pump.fun 6h paper sprint bot (agent-fun/replay/v2).
//
// Wire contract (from the kit SDK): the harness sends one `hello` line, then one
// `batch` line per slot carrying that slot's events, marks and fills; the bot
// answers each batch with one reply holding its `orders` for that slot. Orders
// decided on slot s fill at slot s + latency_slots (2), so every decision here
// is made on data that is already two slots old at fill time. The SDK shim in
// vendor/ owns the hello/batch/orders framing; this file only decides orders.
//
// Strategy, in one paragraph: most pump.fun coins are one whale plus noise and
// die within minutes; the ones that keep going are the ones many distinct
// wallets bought early. Entry is therefore a snapshot test, not a standing
// filter: in the very slot a coin's real SOL reserve first crosses a tier
// (5 or 10 SOL), its lifetime distinct-buyer count must already clear that
// tier's breadth bar, no single buy may dominate the inflow, sells must still
// be a minority, and the creator must not have sold. The core tier (20 buyers
// by the 10 SOL crossing) trades at full stake; weaker filler tiers trade
// small, keeping the coin count up for the 20-coin guardrail in a 6-hour
// final window, and the bars relax slightly if the entry pace falls behind.
// Stake is capped by the harness's per-reply size limit (1% of the coin's real
// reserve). Exits are mechanical and bank moves rather than ride them to
// zero: take-profit, stop-loss, a trailing stop once up a third, a soft time
// stop for coins that do not follow through, and a hard time stop. (Exiting
// when the creator sells was tested and removed: creators sell into strength
// on the winners, so it amputated the best trades.) Each coin is traded at
// most once. Fully deterministic: no clock, no environment, no randomness --
// only batch data (slot counts, not wall time).

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tunable parameters (chosen by offline analysis + local grade sweeps) ----
const MIN_STAKE_LAMPORTS = 15_000_000n; // skip if the size cap forces less
// Entry is a snapshot test, not a standing filter: breadth must already be
// there in the very slot the real reserve first crosses a tier. A coin that
// only accumulates buyers later, after the pump, is a different (worse) bet.
// Two sleeves: a core tier (broad demand already present when the reserve
// crosses 10 SOL) at full stake, and filler tiers at small stake that keep
// the coin count up for the guardrails without risking much on weaker breadth.
const TIERS: {
  reserveSol: number;
  uniqueBuyers: number;
  stakeLamports: bigint;
  relaxCap: number; // how far pace-relax may lower this tier's breadth bar
}[] = [
  { reserveSol: 5, uniqueBuyers: 10, stakeLamports: 20_000_000n, relaxCap: 4 },
  { reserveSol: 10, uniqueBuyers: 12, stakeLamports: 20_000_000n, relaxCap: 4 },
  { reserveSol: 10, uniqueBuyers: 20, stakeLamports: 120_000_000n, relaxCap: 0 },
];
// Pace target: a 6-hour final window is ~100,800 slots (a quarter of the
// 24-hour dev window), so 3,200 slots/trade aims at ~31 entries -- a buffer
// over the 20-coin round-trip guardrail, not right at it. Only filler tiers
// relax: count is bought with small stakes. The core tier never relaxes --
// relaxing it only upsizes marginal coins from filler to full stake.
const PACE_SLOTS_PER_TRADE = 3200;
const PACE_RELAX_PER_DEFICIT = 1.5; // bar drop per trade behind pace
const MIN_UNIQUE_BUYERS = 6; // absolute breadth floor, relax or not
const MAX_AGE_SLOTS = 1500; // breadth must arrive early in the coin's life
const MAX_SINGLE_BUY_SHARE = 0.4; // largest buy / total buy SOL
const MAX_SELL_BUY_RATIO = 0.4; // lifetime sell SOL / buy SOL
const TAKE_PROFIT = 0.4; // sell all at +40% mark vs cost (bank the move)
const STOP_LOSS = -0.08; // sell all at -8% mark vs cost
const TRAIL_ARM = 0.35; // trailing stop arms once peak gain reaches +35%
const TRAIL_GIVEBACK = 0.25; // ...and exits on a 25% fall from the peak price
const SOFT_TIME_STOP_SLOTS = 250; // exit if not up 5% after 250 slots
const SOFT_TIME_MIN_GAIN = 0.05;
const HARD_TIME_STOP_SLOTS = 1000; // exit regardless after 1000 slots
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 1600;

interface CoinTrack {
  creator: string | null;
  creatorSold: boolean;
  buyers: Set<string>; // lifetime distinct buyer wallets
  buySol: number;
  sellSol: number;
  maxBuySol: number;
  tiersChecked: Set<number>; // tier indexes already snapshot-tested
  firstSlot: number;
  attempted: boolean; // a buy was sent for this coin (once per coin)
  retryAfterSlot: number; // after a failed/rejected buy, wait before retry
}

interface HoldingTrack {
  entrySlot: number;
  peakPrice: number;
  exiting: boolean; // an exit condition latched; keep selling until flat
  sellAttempts: number;
  nextSellSlot: number; // earliest slot a (re-)sell may be sent
}

const MAX_SELL_ATTEMPTS = 8; // stop re-sending a sell that keeps failing
const SELL_RETRY_SLOTS = 30; // backoff between sell attempts

const coins = new Map<string, CoinTrack>();
const holdings = new Map<string, HoldingTrack>();
let firstBatchSlot: number | null = null;
let buysSent = 0;

function track(mint: string, slot: number): CoinTrack {
  let c = coins.get(mint);
  if (!c) {
    c = {
      creator: null,
      creatorSold: false,
      buyers: new Set(),
      buySol: 0,
      sellSol: 0,
      maxBuySol: 0,
      tiersChecked: new Set(),
      firstSlot: slot,
      attempted: false,
      retryAfterSlot: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

// Spot price in SOL per token from virtual reserves (ratio only; scale-free).
function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (firstBatchSlot === null) firstBatchSlot = slot;
    const touched = new Set<string>();

    // A failed/rejected buy frees the coin for one later retry (the harness
    // charges only the tx fee on a failed tx, nothing on a rejection).
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status !== 'filled') {
        const c = coins.get(fill.mint);
        if (c) {
          c.attempted = false;
          c.retryAfterSlot = slot + 40;
          buysSent = Math.max(0, buysSent - 1);
        }
      }
    }

    // Fold this slot's events into per-coin lifetime stats.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = track(e.mint, slot);
        c.creator = e.creator;
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const c = track(e.mint, slot);
        if (c.creator === null) c.creator = e.creator;
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.buySol += sol;
          if (sol > c.maxBuySol) c.maxBuySol = sol;
        } else {
          c.sellSol += sol;
          if (c.creator !== null && e.user === c.creator) c.creatorSold = true;
        }
        touched.add(e.mint);
      }
    }

    // ---- exits first: they free position slots and cash for entries ----
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      let h = holdings.get(mint);
      if (!h) {
        h = {
          entrySlot: slot,
          peakPrice: spotPrice(state, mint),
          exiting: false,
          sellAttempts: 0,
          nextSellSlot: 0,
        };
        holdings.set(mint, h);
      }
      const price = spotPrice(state, mint);
      if (price > h.peakPrice) h.peakPrice = price;
      // Mark gain: current spot value of the tokens vs SOL cost (fees in).
      // A sell also pays ~1.25% curve fees, so shade the mark by that.
      const costPerToken =
        holding.token_amount > 0n
          ? Number(holding.cost_lamports) / Number(holding.token_amount)
          : 0;
      const gain = costPerToken > 0 && price > 0 ? (price * 0.9875) / costPerToken - 1 : 0;
      const heldSlots = slot - h.entrySlot;
      if (
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        (h.peakPrice > 0 &&
          costPerToken > 0 &&
          h.peakPrice / costPerToken - 1 >= TRAIL_ARM &&
          price <= h.peakPrice * (1 - TRAIL_GIVEBACK)) ||
        (heldSlots >= SOFT_TIME_STOP_SLOTS && gain < SOFT_TIME_MIN_GAIN) ||
        heldSlots >= HARD_TIME_STOP_SLOTS
      ) {
        h.exiting = true;
      }
      // No sell while the curve has no price (gone/complete): it cannot fill
      // and re-sending it every batch only bleeds tx fees. Failed sells are
      // retried with backoff and a hard attempt cap for the same reason.
      if (
        h.exiting &&
        price > 0 &&
        slot >= h.nextSellSlot &&
        h.sellAttempts < MAX_SELL_ATTEMPTS &&
        !pendingSell.has(mint) &&
        orders.length < 16
      ) {
        h.sellAttempts++;
        h.nextSellSlot = slot + SELL_RETRY_SLOTS;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }
    // Drop tracking for coins no longer held.
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint)) holdings.delete(mint);
    }

    // ---- entries: only coins touched this slot can newly qualify ----
    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    {
      // Breadth bars, relaxed deterministically when behind the entry pace
      // the 20-coin guardrail needs inside a 6-hour final window (with a
      // buffer: the pace target is ~31 entries per window, not 20).
      const elapsed = slot - firstBatchSlot;
      const deficit = elapsed / PACE_SLOTS_PER_TRADE - buysSent;
      const relax = Math.max(0, PACE_RELAX_PER_DEFICIT * deficit);
      // Rank qualifiers by breadth so the widest demand wins the slot.
      const candidates: { mint: string; unique: number; stake: bigint }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint)) continue;
        const c = track(mint, slot);
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realReserve = Number(curve.real_quote_reserves) / 1e9;
        // While the book is full, do not consume a tier's snapshot test:
        // the qualifier would be lost forever even though a slot frees up
        // within the coin's age window. It is re-tested on a later touch
        // (age and reserve checks still bound how late that can be).
        if (committed >= maxPositions) continue;
        // Snapshot-test each tier in the first slot the reserve crosses it.
        let stake = 0n;
        for (let ti = 0; ti < TIERS.length; ti++) {
          const tier = TIERS[ti];
          if (realReserve >= tier.reserveSol && !c.tiersChecked.has(ti)) {
            c.tiersChecked.add(ti);
            const bar = tier.uniqueBuyers - Math.min(tier.relaxCap, relax);
            if (c.buyers.size >= bar && tier.stakeLamports > stake) {
              stake = tier.stakeLamports;
            }
          }
        }
        if (stake === 0n) continue;
        if (slot - c.firstSlot > MAX_AGE_SLOTS) continue;
        if (c.attempted || c.creatorSold || slot < c.retryAfterSlot) continue;
        if (c.buyers.size < MIN_UNIQUE_BUYERS) continue;
        if (c.buySol <= 0) continue;
        if (c.maxBuySol / c.buySol > MAX_SINGLE_BUY_SHARE) continue;
        if (c.sellSol / c.buySol > MAX_SELL_BUY_RATIO) continue;
        candidates.push({ mint, unique: c.buyers.size, stake });
      }
      candidates.sort((a, b) => b.unique - a.unique || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (committed >= maxPositions || orders.length >= 16) break;
        const cap = state.maxBuyLamports(cand.mint);
        let stake = cand.stake;
        const capStake = (cap * 95n) / 100n;
        if (stake > capStake) stake = capStake;
        if (stake < MIN_STAKE_LAMPORTS) continue;
        if (state.freeCashLamports() < stake + state.txFeeLamports()) continue;
        track(cand.mint, slot).attempted = true;
        buysSent++;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        committed++;
      }
    }

    return orders;
  },
});
