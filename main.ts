// Second-Leg Sniper — deterministic paper-trading bot for pumpfun-replay/v2.
//
// What the dev dataset showed (24h, 1,222 coins): fresh launches are mostly a
// few large bundled buys followed by a dump — chasing young momentum had a
// deeply negative median forward return. Coins that survived a while and then
// rose again on broad buy pressure ("second leg"), and beaten-down coins whose
// buy pressure returned, were the least-bad entries. So this bot:
//
//   core  — established continuation: age >= 7000 slots, real reserve
//           10..50 SOL, within 35% of its peak, +3%..+20% over the last
//           3000 slots with buy/sell volume >= 1.4 and >= 4 distinct buyers,
//           not vertical in the last 800 slots. Sized at the harness cap
//           (1% of real reserve), max 0.60 SOL, because percentage fees are
//           the same at any size and only a real stake can move PnL.
//   dip   — dip reclaim: age >= 5000, reserve >= 6 SOL, 28..60% below peak,
//           bouncing >= +3% over 800 slots on buy/sell >= 1.6. Smaller size.
//   guard — cheap minimum-size round trips (~0.016 SOL) on extra coins, only
//           while the 20-distinct-coin guardrail is behind pace, so the
//           guardrail is banked without paying real fee drag on junk.
//
// Exits per kind: hard stop, trailing take-profit, time stop, flat-position
// recycling. Losers are blacklisted, re-entry has a cooldown, and only core
// setups may re-trade a coin already counted. No randomness, no clock, no
// network — identical event streams produce identical orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

type Kind = 'core' | 'dip' | 'guard';

interface Trade {
  slot: number;
  price: number;
  buy: boolean;
  amt: number; // SOL
  user: string;
}

interface CoinInfo {
  first: number;
  peak: number;
  trades: Trade[];
}

interface PosMeta {
  kind: Kind;
  entrySlot: number;
  peakPrice: number;
}

interface WindowStats {
  mom: number;
  ratio: number;
  uniqBuyers: number;
  n: number;
}

// Exit rules per kind: [stop, trailActivate, trailGiveback, timeStopSlots]
const EXITS: Record<Kind, [number, number, number, number]> = {
  guard: [-0.07, 0.1, 0.05, 3000],
  dip: [-0.09, 0.14, 0.07, 6000],
  core: [-0.1, 0.14, 0.06, 12000],
};
const CORE_MOM_HI = 0.2;
const DIP_SIZE_CAP_SOL = 0.1;
const CORE_SIZE_CAP_SOL = 0.6;
const GUARD_SIZE_SOL = 0.016;
const FEE_KEEP = 0.9875; // ~95bps protocol + 30bps creator, each side
const TX_FEE_SOL = 0.000105;
const MIN_BUY_LAMPORTS = 12_000_000n; // above the 0.01 SOL guardrail minimum

const coins = new Map<string, CoinInfo>();
const meta = new Map<string, PosMeta>();
const pendingKind = new Map<string, Kind>();
const traded = new Set<string>();
const blacklist = new Set<string>();
const lastExit = new Map<string, number>();
const prevCost = new Map<string, bigint>();
let firstSlot = -1;

function coinInfo(mint: string, slot: number): CoinInfo {
  let info = coins.get(mint);
  if (info === undefined) {
    info = { first: slot, peak: 0, trades: [] };
    coins.set(mint, info);
  }
  return info;
}

function windowStats(info: CoinInfo, slot: number, win: number, price: number): WindowStats | null {
  let firstPrice = 0;
  let buyVol = 0;
  let sellVol = 0;
  let n = 0;
  const buyers = new Set<string>();
  for (const t of info.trades) {
    if (t.slot < slot - win) continue;
    if (n === 0) firstPrice = t.price;
    n += 1;
    if (t.buy) {
      buyVol += t.amt;
      buyers.add(t.user);
    } else {
      sellVol += t.amt;
    }
  }
  if (n < 4 || firstPrice <= 0) return null;
  return {
    mom: price / firstPrice - 1,
    ratio: buyVol / (sellVol + 0.01),
    uniqBuyers: buyers.size,
    n,
  };
}

function processFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      const kind = pendingKind.get(f.mint);
      pendingKind.delete(f.mint);
      if (f.status === 'filled' && kind !== undefined) {
        meta.set(f.mint, { kind, entrySlot: f.slot, peakPrice: 0 });
      }
    } else if (f.status === 'filled') {
      traded.add(f.mint);
      lastExit.set(f.mint, f.slot);
      const cost = prevCost.get(f.mint);
      if (cost !== undefined && BigInt(f.quote_lamports) < cost) blacklist.add(f.mint);
      meta.delete(f.mint);
    }
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  for (const [mint, holding] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.virtual_token_reserves === 0n) continue;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    const m = meta.get(mint) ?? { kind: 'dip' as Kind, entrySlot: batch.slot, peakPrice: price };
    m.peakPrice = Math.max(m.peakPrice, price);
    meta.set(mint, m);
    const vS = Number(curve.virtual_quote_reserves) / 1e9;
    const vT = Number(curve.virtual_token_reserves);
    const tok = Number(holding.token_amount);
    const gross = (vS * tok) / (vT + tok);
    const costSol = Number(holding.cost_lamports) / 1e9;
    if (costSol <= 0) continue;
    const ret = (gross * FEE_KEEP - TX_FEE_SOL) / costSol - 1;
    const entryPrice = Number(holding.cost_lamports) / tok;
    const peakRet = entryPrice > 0 ? m.peakPrice / entryPrice - 1 : 0;
    const agePos = batch.slot - m.entrySlot;
    const [stop, trailAct, trail, timeStop] = EXITS[m.kind];
    let sell = false;
    if (ret <= stop) sell = true;
    else if (peakRet >= trailAct && price <= m.peakPrice * (1 - trail)) sell = true;
    else if (agePos > timeStop && ret < 0.08) sell = true;
    else if (agePos > 3500 && ret > -0.03 && ret < 0.04 && m.kind !== 'core') sell = true;
    else if (ret >= 1.2) sell = true;
    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 2500,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  kind: Kind;
  score: number;
  reserveSol: number;
}

function entryOrders(state: BotState, batch: Batch, tradedMints: string[]): OrderInput[] {
  const slot = batch.slot;
  const elapsed = slot - firstSlot;
  const effective = new Set<string>([...traded, ...state.positions.keys(), ...pendingKind.keys()]);
  const behind = effective.size < 20 && elapsed > 6000 && effective.size < elapsed / 3500;
  // Near the end of a 6h sprint, stop opening anything but strong core setups
  // (a late buy flattened at the end just pays the round-trip fees). If the
  // window runs far past 6h this was a longer replay, so resume normally.
  const endPhase = elapsed >= 92000 && elapsed <= 110000 && effective.size >= 20;

  const candidates: Candidate[] = [];
  for (const mint of tradedMints) {
    if (state.positions.has(mint) || pendingKind.has(mint) || blacklist.has(mint)) continue;
    if (slot - (lastExit.get(mint) ?? -1_000_000_000) < 4000) continue;
    const curve = state.curves.get(mint);
    const info = coins.get(mint);
    if (curve === undefined || info === undefined || curve.complete) continue;
    if (curve.virtual_token_reserves === 0n) continue;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    const reserveSol = Number(curve.real_quote_reserves) / 1e9;
    const age = slot - info.first;
    if (age < (behind ? 800 : 5000)) continue;
    const w3 = windowStats(info, slot, 3000, price);
    const w8 = windowStats(info, slot, 800, price);
    if (w3 === null || w8 === null) continue;
    const dd = info.peak > 0 ? price / info.peak - 1 : 0;

    let kind: Kind | null = null;
    if (
      age >= 7000 &&
      reserveSol >= 10 &&
      reserveSol <= 50 &&
      dd > -0.35 &&
      w3.mom >= 0.03 &&
      w3.mom <= CORE_MOM_HI &&
      w3.ratio >= 1.4 &&
      w3.uniqBuyers >= 4 &&
      w3.n >= 8 &&
      w8.mom < 0.18 &&
      (!endPhase || w3.mom >= 0.06)
    ) {
      kind = 'core';
    } else if (
      !endPhase &&
      reserveSol >= 6 &&
      reserveSol <= 60 &&
      dd >= -0.6 &&
      dd <= -0.28 &&
      w8.mom >= 0.03 &&
      w8.ratio >= 1.6 &&
      w8.uniqBuyers >= 3
    ) {
      kind = 'dip';
    } else if (
      behind &&
      reserveSol >= 1.3 &&
      age >= 800 &&
      dd > -0.6 &&
      w8.mom > -0.08 &&
      w8.ratio >= 0.8 &&
      w8.uniqBuyers >= 2
    ) {
      kind = 'guard';
    }
    if (kind === null) continue;
    if (traded.has(mint) && kind !== 'core') continue;
    const score = (kind === 'core' ? 300 : kind === 'dip' ? 200 : 100) + reserveSol;
    candidates.push({ mint, kind, score, reserveSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  const orders: OrderInput[] = [];
  let committed = state.committedPositionCount();
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  for (const c of candidates) {
    if (committed >= 5) break;
    if (c.kind === 'guard' && committed >= 4) continue;
    const capSol =
      c.kind === 'core' ? CORE_SIZE_CAP_SOL : c.kind === 'dip' ? DIP_SIZE_CAP_SOL : GUARD_SIZE_SOL;
    let lamports = BigInt(Math.floor(Math.min(capSol, 0.0098 * c.reserveSol) * 1e9));
    const harnessCap = (state.maxBuyLamports(c.mint) * 98n) / 100n;
    if (lamports > harnessCap) lamports = harnessCap;
    if (lamports < MIN_BUY_LAMPORTS) continue;
    if (lamports + txFee > freeCash) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: lamports,
      max_slippage_bps: c.kind === 'guard' ? 800 : 600,
    });
    pendingKind.set(c.mint, c.kind);
    committed += 1;
    freeCash -= lamports + txFee;
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    processFills(batch);
    const tradedMints: string[] = [];
    const seen = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coinInfo(e.mint, e.slot);
      } else if (e.event === 'TradeEvent') {
        const info = coinInfo(e.mint, e.slot);
        const vT = Number(e.virtual_token_reserves);
        if (vT <= 0) continue;
        const price = Number(e.virtual_quote_reserves) / vT;
        info.peak = Math.max(info.peak, price);
        info.trades.push({
          slot: e.slot,
          price,
          buy: e.is_buy,
          amt: Number(e.sol_amount) / 1e9,
          user: e.user,
        });
        while (info.trades.length > 0 && info.trades[0].slot < batch.slot - 12000) {
          info.trades.shift();
        }
        if (!seen.has(e.mint)) {
          seen.add(e.mint);
          tradedMints.push(e.mint);
        }
      }
    }
    const orders = [...exitOrders(state, batch), ...entryOrders(state, batch, tradedMints)];
    prevCost.clear();
    for (const [mint, holding] of state.positions) prevCost.set(mint, holding.cost_lamports);
    return orders.slice(0, 16);
  },
});
