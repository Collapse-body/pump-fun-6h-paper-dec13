// Pump.fun 6h paper-replay bot: confirmed-momentum entries, pyramided sizing,
// trailing exits, and cheap guardrail probes.
//
// Idea in one paragraph: most fresh pump.fun curves are noise or bundled launches
// that get dumped within minutes, and the curve fee (~1.25% each way) plus the
// 2-slot fill latency punish anyone who buys the first green candle. So this bot
// only buys already-strong curves (15-60 SOL of real reserve, a few minutes old)
// whose recent tape shows broad, accelerating buy pressure (several distinct
// buyers, at least 3 SOL net inflow in ~16 seconds, price rising but not
// vertical, still near its short-window high, no single wallet dominating).
// Weak/young curves were tested and simply bleed fees into dumps. The first fill is deliberately small; size is only added
// in steps while the price keeps stepping up and net flow stays positive, so a
// false start costs a probe-sized loss and a real runner ends up with the size.
// Exits are mechanical and tight (this is a scalp, not a ride: wide trailing
// stops gave the gains back in testing): take profit at +12% versus cost, hard
// stop at -6%, an 8% trailing stop once up 2%, a half scale-out on a big spike,
// a flow-fade exit when recorded sells overwhelm buys, a dead-curve exit, and
// a ~100-second time cap. The
// competition guardrail (round trips of at least 0.01 SOL on at least 20 coins)
// is paced with tiny buy-then-sell probes on liquid curves whenever the main
// strategy's own round trips lag the clock, and everything is flattened near
// the end of the 6-hour window instead of trusting the harness close.
//
// Deterministic: no clock, no environment, no Math.random. All timing comes from
// batch slots and event block times; iteration is over insertion-ordered maps
// and explicitly sorted candidate lists with mint tie-breaks.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

// ---- entry signal -----------------------------------------------------------
const WINDOW = 40; // slots of tape the entry signal reads (~16 seconds)
const MIN_AGE = 900; // slots since CreateEvent before a curve may be bought
const MIN_NET_SOL = 3; // net recorded inflow over the window
const MIN_BUYS = 6; // buy trades in the window
const MIN_BUYERS = 6; // distinct buying wallets in the window
const MIN_UP = 0.04; // price rise across the window, lower bound
const MAX_UP = 0.6; // ... and upper bound: already-vertical curves are skipped
const NEAR_HIGH = 0.98; // last price at least this share of the window high
const MAX_TOP_SHARE = 0.6; // largest single buyer's share of window buy SOL
const MAX_SELL_RATIO = 0.5; // window sell SOL at most this share of buy SOL
const MIN_RQ_SOL = 15; // real SOL reserve bounds at entry
const MAX_RQ_SOL = 60;

// ---- sizing -----------------------------------------------------------------
const INITIAL_SOL = 0.12; // first buy of a position
const ADD_SOL = 0.4; // each pyramid add
const ADD_STEP = 0.08; // add only when price is this far above the last add
const STAKE_SOL = 2; // most SOL into one position
const MAX_EXPOSURE_SOL = 5; // most SOL at cost across all positions
const MAX_MAIN = 4; // main positions at once (one cap slot stays for probes)
const MIN_BUY_SOL = 0.012; // smallest buy worth sending (also clears 0.01 guardrail)
const BUY_SLIP_BPS = 1200;

// ---- exits ------------------------------------------------------------------
const TAKE_PROFIT = 0.12; // sell whole once value reaches cost * (1 + this)
const STOP_LOSS = 0.06; // sell whole below cost * (1 - this)
const TRAIL = 0.08; // trailing stop distance from peak close value
const TRAIL_ARM = 0.02; // trailing stop arms once peak reached cost * (1 + this)
const SCALE_OUT_AT = 0.7; // sell half once value reaches cost * (1 + this)
const FADE_WINDOW = 12; // slots of tape for the flow-fade exit
const FADE_NET_SOL = 0.5; // exit when net flow over FADE_WINDOW < -this
const BIG_SELL_SOL = 2; // a single recorded sell this big triggers an exit check
const MAX_HOLD = 250; // slots before the time exit (~100 seconds)
const HOLD_EXTEND_UP = 0.25; // time exit waived while up at least this much...
const MAX_HOLD_HARD = 3000; // ...but never past this many slots
const DEAD_SLOTS = 300; // no recorded trade for this long + underwater = exit
const COOLDOWN = 200; // slots after an exit before the same curve may re-enter
const MAX_ENTRIES = 2; // entries per curve over the run

// ---- guardrail pacing / endgame (final window is 6 hours) -------------------
const TARGET_COINS = 26; // round-tripped coins to have banked (guardrail: 20)
const PACE_SECS = 16_200; // reach TARGET_COINS by this elapsed block time (4.5h)
const PROBE_SOL = 0.012; // probe round-trip size (guardrail minimum is 0.01)
const ENTRY_CUTOFF_SECS = 19_800; // no new main entries after 5.5h elapsed
const FLATTEN_SECS = 20_880; // sell everything after 5.8h elapsed

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  scaledOut: boolean;
  lastAddPrice: number;
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Set<Pubkey>();
const buyCoins = new Set<Pubkey>(); // coins with a filled buy >= 0.01 SOL
const roundTrips = new Set<Pubkey>(); // of those, coins also sold by us
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1 };
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL flow (buys minus sells) over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/**
 * Entry score for a curve, or -1 when it does not qualify. Higher is stronger:
 * net inflow scaled by how far price has already confirmed the move.
 */
function entryScore(t: Tape, now: number, rqSol: number): number {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return -1;
  if (t.created === null || now - t.created < MIN_AGE) return -1;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return -1;
  const net = buySol - sellSol;
  if (net < MIN_NET_SOL) return -1;
  if (sellSol > MAX_SELL_RATIO * buySol) return -1;
  if (startPrice <= 0 || last <= 0) return -1;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return -1;
  if (last < high * NEAR_HIGH) return -1;
  if (netNew <= 0 || netNew < netOld) return -1; // flow must be accelerating
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > MAX_TOP_SHARE * buySol) return -1;
  return net * (1 + up);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) buyCoins.add(f.mint);
      if (f.side === 'sell' && buyCoins.has(f.mint)) roundTrips.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        t.lastTradeSlot = e.slot;
        traded.add(e.mint);
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSell.add(e.mint);
      }
    }
    const keep = WINDOW + 10;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    const sellPending = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
    }
    const feeRate =
      (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    // ---- exits first ---------------------------------------------------------
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries = Math.max(0, t.entries - 1);
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - feeRate) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const t = tapeOf(mint);
      const age = now - h.opened;

      let exit = h.exiting || elapsed >= FLATTEN_SECS;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && flow(t, now, FADE_WINDOW) < -FADE_NET_SOL && value < cost * 1.05) exit = true;
      if (!exit && bigSell.has(mint) && value < cost * 1.1) exit = true;
      if (!exit && now - t.lastTradeSlot > DEAD_SLOTS && value < cost) exit = true;
      if (!exit && age > MAX_HOLD && value < cost * (1 + HOLD_EXTEND_UP)) exit = true;
      if (!exit && age > MAX_HOLD_HARD) exit = true;

      if (exit) {
        h.exiting = true;
        if (sellPending.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        continue;
      }
      // One half scale-out on a spike; the rest rides the trailing stop.
      if (!h.scaledOut && value >= cost * (1 + SCALE_OUT_AT) && !pendingByMint.has(mint) && orders.length < cap) {
        h.scaledOut = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
      }
    }

    // ---- probes: sell as soon as the probe buy has landed --------------------
    for (const mint of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // ---- entries and pyramid adds --------------------------------------------
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }

    if (elapsed < FLATTEN_SECS) {
      // Rank fresh candidates by signal strength; adds are handled in place.
      const candidates: { mint: Pubkey; score: number }[] = [];
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
        const score = entryScore(t, now, Number(curve.real_quote_reserves) / LAMPORTS);
        if (score > 0) candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      const tryBuy = (mint: Pubkey, want: number): number => {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure, free - tx);
        if (amount < MIN_BUY_SOL || orders.length >= cap) return 0;
        amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        free -= amount + tx;
        exposure += amount;
        return amount;
      };

      if (elapsed < ENTRY_CUTOFF_SECS) {
        for (const c of candidates) {
          if (slotsLeft <= 0 || mainLeft <= 0 || orders.length >= cap) break;
          const curve = state.curves.get(c.mint)!;
          const amount = tryBuy(c.mint, INITIAL_SOL);
          if (amount <= 0) continue;
          held.set(c.mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            scaledOut: false,
            lastAddPrice: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
            lastValue: 0,
          });
          tapeOf(c.mint).entries++;
          slotsLeft--;
          mainLeft--;
        }
      }

      // Pyramid adds into strength only.
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const h = held.get(mint);
        if (h === undefined || h.exiting || !h.filled) continue;
        if (pendingByMint.has(mint) || h.invested >= STAKE_SOL - MIN_BUY_SOL) continue;
        const curve = state.curves.get(mint);
        const pos = state.positions.get(mint);
        if (curve === undefined || curve.complete || pos === undefined) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS > MAX_RQ_SOL) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < h.lastAddPrice * (1 + ADD_STEP)) continue;
        if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 0.98) continue;
        if (flow(tapes.get(mint)!, now, WINDOW) < 0.3) continue;
        const amount = tryBuy(mint, Math.min(ADD_SOL, STAKE_SOL - h.invested));
        if (amount > 0) {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // ---- guardrail probes when round trips lag the clock -------------------
      const pace = Math.min(1, elapsed / PACE_SECS);
      const need = Math.ceil(TARGET_COINS * pace);
      const have = roundTrips.size + probes.size + held.size;
      const lateCatchUp = elapsed > 18_000 && roundTrips.size < 22;
      if ((have < need || lateCatchUp) && elapsed > 600 && slotsLeft > 0 && probes.size < 1) {
        for (const mint of traded) {
          if (orders.length >= cap || slotsLeft <= 0) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (roundTrips.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          // Liquid enough that the 1%-of-reserve cap clears the probe size with room.
          if (Number(curve.real_quote_reserves) / LAMPORTS < 2) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.add(mint);
          free -= PROBE_SOL + tx;
          slotsLeft--;
          break;
        }
      }
    }
    return orders;
  },
});
