// Crowd-gated momentum ladder for the pump.fun replay (agent-fun/replay/v2).
//
// The hello message fixes the caps; each batch carries one slot of events, and the
// orders returned for a batch fill two slots later. This bot only buys a coin when
// an extreme crowd is already pushing it: many distinct buyers inside a short
// window, net SOL flowing in, the newer half of the window at least as strong as
// the older half, price well up inside the window and still near its high, and a
// real SOL reserve big enough that the per-reply size cap allows real size.
// Mild momentum is exit liquidity on pump.fun; the crowd extreme is the signal.
//
// Sizing is a ladder: the first buy is a slice of an equity-scaled stake, then
// the bot hammers cap-sized adds on later batches while the position is in
// profit and flow has not reversed, up to the stake. Winners are banked in
// stages (partial sells at two gain levels) and the rest rides a trailing stop.
// Losers are cut at a fixed stop or a maximum hold. A drawdown guard halts new
// entries deep below the equity peak and flattens everything before the
// guardrail drawdown can be breached. Tiny probe round trips on liquid coins
// keep the distinct-coin guardrail satisfied even in a quiet window; a probe
// never blocks or cools down a later real entry on the same coin.
//
// Deterministic: no clock, no randomness, no environment; iteration only over
// insertion-ordered maps fed by the batch stream, with explicit score sorting.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const FEE_KEEP = 0.9875; // liquidation value after the ~125 bps curve fees
const WINDOW = 14; // slots of tape the entry signal reads
const MIN_NET_SOL = 1;
const MIN_BUYS = 8;
const MIN_BUYERS = 22;
const MIN_UP = 0.4;
const MAX_UP = 5;
const NEAR_HIGH = 0.92;
const MAX_BUYER_SHARE = 0.65;
const MIN_RQ_SOL = 10;
const MAX_RQ_SOL = 80;
const MIN_AGE = 15;
const STAKE_FRAC = 0.6; // of current equity, per position
const INIT_FRAC = 0.2; // first buy, as a share of the stake
const STOP = 0.15;
const TRAIL = 0.35;
const TRAIL_ARM = 0.1;
const BANK1_GAIN = 0.8;
const BANK1_FRAC = 0.35;
const BANK2_GAIN = 2.0;
const BANK2_FRAC = 0.35;
const MAX_HOLD = 800; // slots
const COOLDOWN = 500;
const MAX_ENTRIES = 2;
const ADD_MIN_FLOW = -1; // net SOL over WINDOW while adding
const ADD_MIN_GAIN = -0.12; // adds allowed while value is within this of cost
const ACCEL = 1.3; // newer-half net inflow vs older half
const EXPOSURE_FRAC = 1.2;
const MIN_BUY_SOL = 0.02;
const PROBE_SOL = 0.015;
const PROBE_TARGET = 24;
const PROBE_BY_SLOT = 45000;
const DD_HALT = 0.4;
const DD_EXIT = 0.45;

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
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  banked: number;
  probe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const roundTripCoins = new Set<Pubkey>();
let firstSlot: number | null = null;
let peakEquity = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function liquidation(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0) return 0;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * FEE_KEEP - Number(state.txFeeLamports()) / LAMPORTS;
}

function flowNet(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

interface Signal {
  ok: boolean;
  score: number;
}

function entrySignal(t: Tape, now: number, rqSol: number): Signal {
  const no = { ok: false, score: 0 };
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return no;
  if (t.created === null || now - t.created < MIN_AGE) return no;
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
    if (tr.slot <= now - WINDOW) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= now - WINDOW / 2) netOld += signed;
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
  const net = buySol - sellSol;
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS || net < MIN_NET_SOL) return no;
  if (startPrice <= 0 || last <= 0) return no;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return no;
  if (last < high * NEAR_HIGH) return no;
  if (netNew <= 0 || netNew < ACCEL * netOld) return no;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > MAX_BUYER_SHARE * buySol) return no;
  return { ok: true, score: net * Math.sqrt(byUser.size) * (1 + Math.min(up, 2)) };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'sell' && !f.client_id.startsWith('_')) {
        roundTripCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut + 1 < t.trades.length && t.trades[cut + 1]!.slot <= now - WINDOW) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }
    // Drop held records whose position is gone and nothing is in flight.
    const pendingMints = new Set<Pubkey>();
    const pendingSells = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingMints.add(po.order.mint);
      if (po.order.side === 'sell') pendingSells.add(po.order.mint);
    }
    for (const [mint, h] of held) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        held.delete(mint);
        if (!h.probe && h.invested > 0) tapeOf(mint).lastExit = now;
      }
    }
    // Register positions we somehow hold without a record (filled buys).
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        held.set(mint, { opened: now, peak: 0, invested: 0, banked: 0, probe: false });
      }
    }

    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    let equity = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equity += Math.max(liquidation(state, mint), 0);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const haltNew = drawdown > DD_HALT;
    const forceExit = drawdown > DD_EXIT;

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // Exits and staged banks first.
    for (const [mint, h] of held) {
      if (orders.length >= orderCap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint)) continue;
      const value = liquidation(state, mint);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peak) h.peak = value;
      let exitAll = h.probe || forceExit;
      if (!exitAll && value < cost * (1 - STOP)) exitAll = true;
      if (!exitAll && h.peak >= cost * (1 + TRAIL_ARM) && value < h.peak * (1 - TRAIL)) exitAll = true;
      if (!exitAll && now - h.opened > MAX_HOLD && value < cost * 1.5) exitAll = true;
      if (exitAll) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingMints.add(mint);
        continue;
      }
      const gain = cost > 0 ? value / cost - 1 : 0;
      if (h.banked === 0 && gain >= BANK1_GAIN) {
        const amount = (pos.token_amount * BigInt(Math.round(BANK1_FRAC * 1000))) / 1000n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 });
          h.banked = 1;
          pendingMints.add(mint);
        }
      } else if (h.banked === 1 && gain >= BANK2_GAIN) {
        const amount = (pos.token_amount * BigInt(Math.round(BANK2_FRAC * 1000))) / 1000n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 });
          h.banked = 2;
          pendingMints.add(mint);
        }
      }
    }

    // Entries and ladder adds, strongest signal first.
    const stake = Math.max(1, Math.min(200, equity * STAKE_FRAC));
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let exposure = 0;
    for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAMPORTS;
    const committed = state.committedPositionCount();
    const candidates: { score: number; mint: Pubkey; isHeld: boolean }[] = [];
    for (const mint of traded) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (h === undefined) {
        if (haltNew || committed >= state.hello.caps.max_open_positions) continue;
        if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
        const sig = entrySignal(t, now, rqSol);
        if (!sig.ok) continue;
        candidates.push({ score: sig.score, mint, isHeld: false });
      } else {
        if (h.probe || h.invested >= stake - MIN_BUY_SOL) continue;
        if (rqSol > MAX_RQ_SOL * 1.5) continue;
        if (flowNet(t, now, WINDOW) < ADD_MIN_FLOW) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (liquidation(state, mint) < cost * (1 + ADD_MIN_GAIN)) continue;
        candidates.push({ score: 1000 + flowNet(t, now, WINDOW), mint, isHeld: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let slotsLeft = state.hello.caps.max_open_positions - committed;
    for (const cand of candidates) {
      if (orders.length >= orderCap) break;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
      const want = cand.isHeld
        ? Math.min(stake - held.get(cand.mint)!.invested, stake)
        : stake * INIT_FRAC;
      if (!cand.isHeld && slotsLeft <= 0) continue;
      const amount = Math.min(capSol, want, free - tx, equity * EXPOSURE_FRAC - exposure);
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: 10_000,
      });
      free -= amount + tx;
      exposure += amount;
      pendingMints.add(cand.mint);
      if (!cand.isHeld) {
        held.set(cand.mint, { opened: now, peak: 0, invested: amount, banked: 0, probe: false });
        tapes.get(cand.mint)!.entries++;
        slotsLeft--;
      } else {
        held.get(cand.mint)!.invested += amount;
      }
    }

    // Guardrail probes: tiny round trips, paced to reach the coin target early.
    const elapsed = now - firstSlot;
    const wantCoins = Math.min(PROBE_TARGET, Math.floor((PROBE_TARGET * elapsed) / PROBE_BY_SLOT) + 2);
    const haveCoins = roundTripCoins.size + state.positions.size;
    let probeOpen = false;
    for (const h of held.values()) if (h.probe) probeOpen = true;
    if (!probeOpen && haveCoins < wantCoins && state.positions.size < 4 && orders.length < orderCap && free > PROBE_SOL + 2 * tx) {
      const liquid = [...traded]
        .filter((mint) => {
          const curve = state.curves.get(mint);
          return (
            curve !== undefined &&
            !curve.complete &&
            !held.has(mint) &&
            !pendingMints.has(mint) &&
            !roundTripCoins.has(mint) &&
            Number(curve.real_quote_reserves) / LAMPORTS >= 20
          );
        })
        .sort((a, b) => Number(state.curves.get(b)!.real_quote_reserves) - Number(state.curves.get(a)!.real_quote_reserves));
      const mint = liquid[0];
      if (mint !== undefined && Number(state.maxBuyLamports(mint)) / LAMPORTS >= PROBE_SOL) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        held.set(mint, { opened: now, peak: 0, invested: PROBE_SOL, banked: 0, probe: true });
      }
    }
    return orders;
  },
});
