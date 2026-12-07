// BTC Ledger bot — "Trade 14 Assets, Keep the Most BTC" (make.fun, btc-ledger/v1).
//
// Reads one JSON candle line per 15-minute step from stdin (ETH, SOL, RAY quoted
// in pBTC) and answers each line with exactly one JSON decision before the next
// line arrives: {"action":"hold"} or {"action":"buy"|"sell","pct":N} with N a
// whole number 20..100 (% of total holdings). Deterministic: no randomness, no
// clock, every decision a pure function of the candles seen so far, so the two
// grading runs agree line for line.
//
// Strategy in one paragraph: trend-following longs only (there is no shorting in
// this market — the only alternative to holding an asset is holding BTC). Per
// asset, a fast EMA (span 24) above a slow EMA (span 96) with positive 48-step
// momentum opens a long; the position is closed on a fast-below-slow cross, a
// 10% trailing stop from its peak, or a 20% take-profit. A 5% portfolio drawdown
// guard liquidates everything and resets the peak. See STRATEGY.md.
//
// The bot mirrors the grader's exact ledger (RULES.txt / ledger.ts) with BigInt
// arithmetic so its view of total holdings E, balances and pending orders matches
// the engine: buys fill at the next candle's open with a 0.3% fee, sells the same,
// orders whose asset has no candle at the next step are rejected, and an order
// decided on the last step never fills.

import * as readline from 'node:readline';

// ---------------------------------------------------------------- constants

const PBTC = 10n ** 12n; // pBTC per BTC, and 10^-12 units per whole asset unit
const START_BTC = PBTC; // the bot starts with 1 BTC of paper money
const FEE_NUM = 9970n; // 0.3% fee: afterFee(x) = floor(x * 9970 / 10000)
const FEE_DEN = 10000n;
const STEP_MS = 15 * 60 * 1000;
const LAST_STEP = 287; // the window has 288 steps; an order on the last never fills

// Strategy parameters (tuned on the practice window, kept robust, not maxed).
const FAST_SPAN = 24;
const SLOW_SPAN = 96;
const MOM_LOOKBACK = 48; // steps (12 hours)
const MOM_MIN = 0.01; // +1% over the lookback to enter
const MOM_STRONG = 0.02; // +2% over the lookback: strong trend, bigger size
const BUY_PCT = 50; // % of total holdings on a fresh entry
const BUY_PCT_STRONG = 60;
const ADD_PCT = 30; // % on a pyramid add
const MAX_ASSET_SHARE = 60; // % of E in any one asset
const MAX_INVESTED_SHARE = 85; // % of E invested across all assets
const STOP_PCT = 0.10; // trailing stop: sell if close < peak * (1 - 10%)
const TAKE_PROFIT = 0.20; // sell if close >= entry * (1 + 20%)
const GUARD_DD = 0.05; // portfolio drawdown guard: liquidate below peak * 95%
const GUARD_RECOVER = 0.99; // re-arm buys once E is back above peak * 99%
const COOLDOWN_STEPS = 8; // steps after a sell before re-buying the same asset
const HISTORY_MIN = 97; // closes needed before any entry (slow EMA settled)

// ---------------------------------------------------------------- exact ledger

/** value(q, p) = floor(q * p / 10^12): the pBTC q units are worth at price p. */
function value(qty: bigint, price: bigint): bigint {
  return (qty * price) / PBTC;
}

/** afterFee(x) = floor(x * 9970 / 10000): what remains after the 0.3% fee. */
function afterFee(x: bigint): bigint {
  return (x * FEE_NUM) / FEE_DEN;
}

interface PendingOrder {
  side: 'buy' | 'sell';
  amount: bigint; // a buy's spend (pBTC), or a sell's quantity (10^-12 units)
  decidedStep: number;
}

interface AssetState {
  closes: number[]; // close prices as floats, for indicators
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // position, in 10^-12 units
  entryPrice: bigint; // volume-weighted fill price of the current position
  peakClose: bigint; // highest close since the position opened
  pending: PendingOrder | null;
  cooldownUntil: number; // step index; no buys before this
}

// The bot's own books, mirroring the grader's engine exactly.
const balance = { btc: START_BTC };
const latestClose = new Map<string, bigint>();
const assets = new Map<string, AssetState>();
let currentStep = -1;
let firstT = -1;
let peakEquity = START_BTC; // highest total holdings seen (for the drawdown guard)
let guardTripped = false;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (!s) {
    s = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      qty: 0n,
      entryPrice: 0n,
      peakClose: 0n,
      pending: null,
      cooldownUntil: 0,
    };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = balance.btc;
  for (const [asset, s] of assets) {
    if (s.qty > 0n) e += value(s.qty, latestClose.get(asset)!);
  }
  return e;
}

/** Spend of buys still waiting to fill (their BTC is still in the balance). */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const a of assets.values()) {
    if (a.pending && a.pending.side === 'buy') s += a.pending.amount;
  }
  return s;
}

/**
 * Apply the pending order of `asset` at this line's open, exactly as the
 * engine fills it at the start of the step: a buy takes the spend out of the
 * balance and adds the quantity (fee first, then divided by the open); a sell
 * adds the proceeds (fee on the gross at the open) and removes the quantity.
 * A buy whose quantity floors to 0 is rejected and takes no BTC.
 */
function processFill(asset: string, open: bigint): void {
  const s = stateFor(asset);
  const p = s.pending;
  if (!p) return;
  s.pending = null;
  if (p.side === 'buy') {
    const qty = (afterFee(p.amount) * PBTC) / open;
    if (qty === 0n) return; // rejected: zero_qty, takes no BTC
    balance.btc -= p.amount;
    const oldQty = s.qty;
    s.entryPrice =
      oldQty === 0n
        ? open
        : (oldQty * s.entryPrice + qty * open) / (oldQty + qty);
    s.qty = oldQty + qty;
    s.peakClose = open;
  } else {
    const gross = value(p.amount, open);
    balance.btc += afterFee(gross);
    s.qty -= p.amount;
    if (s.qty === 0n) {
      s.entryPrice = 0n;
      s.peakClose = 0n;
    }
  }
}

/**
 * Drop pending orders whose fill step has already passed without a candle for
 * their asset: the engine rejects those (no_candle), so they never fill.
 * Called when a line of a later step arrives.
 */
function cancelStalePending(step: number): void {
  for (const s of assets.values()) {
    if (s.pending && s.pending.decidedStep < step - 1) s.pending = null;
  }
}

// ---------------------------------------------------------------- indicators

function emaUpdate(prev: number | null, price: number, span: number): number {
  if (prev === null) return price;
  const k = 2 / (span + 1);
  return price * k + prev * (1 - k);
}

/** 12-step momentum: close now vs 12 closes ago, as a fraction. */
function momentum(s: AssetState): number {
  const n = s.closes.length;
  if (n <= MOM_LOOKBACK) return 0;
  const then = s.closes[n - 1 - MOM_LOOKBACK]!;
  return s.closes[n - 1]! / then - 1;
}

/** Value of all positions at their latest closes (for the invested cap). */
function investedValue(): bigint {
  let v = 0n;
  for (const [asset, s] of assets) {
    if (s.qty > 0n) v += value(s.qty, latestClose.get(asset)!);
  }
  return v;
}

// ---------------------------------------------------------------- decisions

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

function decide(asset: string, close: bigint, step: number): Decision {
  const s = stateFor(asset);
  const e = totalHoldings();
  if (e > peakEquity) peakEquity = e;

  // Portfolio drawdown guard: below 95% of the peak, liquidate and reset the
  // peak to the post-sale level so the guard can arm again later.
  if (!guardTripped && e < (peakEquity * BigInt(Math.round((1 - GUARD_DD) * 100))) / 100n) {
    guardTripped = true;
  }
  if (guardTripped) {
    if (s.qty > 0n) {
      s.cooldownUntil = step + COOLDOWN_STEPS;
      return { action: 'sell', pct: 100 };
    }
    // Once every position is closed the equity is frozen at the post-sale
    // level: reset the peak there so the guard can arm again on a fresh episode.
    if (investedValue() === 0n) {
      peakEquity = e;
      guardTripped = false;
    } else if (e >= (peakEquity * BigInt(Math.round(GUARD_RECOVER * 100))) / 100n) {
      guardTripped = false;
      peakEquity = e;
    }
    return { action: 'hold' };
  }

  const price = Number(close);
  const fast = s.emaFast!;
  const slow = s.emaSlow!;
  const mom = momentum(s);

  if (s.qty > 0n) {
    // Holding: update the trailing-stop peak, then check the exits.
    if (close > s.peakClose) s.peakClose = close;
    const stopLine = (s.peakClose * BigInt(Math.round((1 - STOP_PCT) * 100))) / 100n;
    const profitLine = (s.entryPrice * BigInt(Math.round((1 + TAKE_PROFIT) * 100))) / 100n;
    if (close < stopLine || close >= profitLine || fast < slow) {
      s.cooldownUntil = step + COOLDOWN_STEPS;
      return { action: 'sell', pct: 100 };
    }
    // Pyramid once: trend still strong, position still small.
    const posValue = value(s.qty, close);
    if (
      step >= s.cooldownUntil &&
      fast > slow &&
      mom > 0.01 &&
      posValue < (e * 40n) / 100n
    ) {
      return sizedBuy(s, e, ADD_PCT);
    }
    return { action: 'hold' };
  }

  // Flat: only enter on a confirmed uptrend with enough history.
  if (
    s.closes.length < HISTORY_MIN ||
    step >= LAST_STEP ||
    step < s.cooldownUntil ||
    fast <= slow ||
    mom <= MOM_MIN
  ) {
    return { action: 'hold' };
  }
  return sizedBuy(s, e, mom > MOM_STRONG ? BUY_PCT_STRONG : BUY_PCT);
}

/**
 * A buy of `pct`% of total holdings, shrunk to respect the per-asset cap, the
 * total-invested cap, and the BTC actually available (balance less the spend of
 * buys still waiting to fill — the engine's own rejection rule). Below 20% the
 * engine would reject the order, so hold instead.
 */
function sizedBuy(s: AssetState, e: bigint, pct: number): Decision {
  let want = (e * BigInt(pct)) / 100n;
  const assetCap = (e * BigInt(MAX_ASSET_SHARE)) / 100n;
  const posValue = s.qty > 0n ? value(s.qty, latestClose.get(currentAsset)!) : 0n;
  if (posValue + want > assetCap) want = assetCap - posValue;
  const totalCap = (e * BigInt(MAX_INVESTED_SHARE)) / 100n;
  const invested = investedValue();
  if (invested + want > totalCap) want = totalCap - invested;
  const available = balance.btc - pendingBuySpend();
  if (want > available) want = available;
  if (want <= 0n) return { action: 'hold' };
  const pctOut = Number((want * 100n) / e);
  if (pctOut < 20) return { action: 'hold' };
  return { action: 'buy', pct: Math.min(100, pctOut) };
}

// The asset of the line currently being answered (for sizedBuy's position cap).
let currentAsset = '';

// ---------------------------------------------------------------- main loop

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line: string) => {
  let out: Decision = { action: 'hold' };
  try {
    const c = JSON.parse(line) as {
      asset: string;
      t: number;
      open: string;
      high: string;
      low: string;
      close: string;
      volume: string;
    };
    if (
      typeof c.asset === 'string' &&
      typeof c.t === 'number' &&
      typeof c.open === 'string' &&
      typeof c.close === 'string'
    ) {
      if (firstT === -1) firstT = c.t;
      const step = Math.round((c.t - firstT) / STEP_MS);
      if (step !== currentStep) {
        cancelStalePending(step);
        currentStep = step;
      }
      const open = BigInt(c.open);
      const close = BigInt(c.close);
      const s = stateFor(c.asset);
      currentAsset = c.asset;
      latestClose.set(c.asset, close);
      processFill(c.asset, open);
      s.closes.push(Number(close));
      if (s.closes.length > 128) s.closes.shift();
      s.emaFast = emaUpdate(s.emaFast, Number(close), FAST_SPAN);
      s.emaSlow = emaUpdate(s.emaSlow, Number(close), SLOW_SPAN);
      out = decide(c.asset, close, step);
      if (out.action === 'buy') {
        const e = totalHoldings();
        const spend = (e * BigInt(out.pct)) / 100n;
        s.pending = { side: 'buy', amount: spend, decidedStep: step };
      } else if (out.action === 'sell') {
        const e = totalHoldings();
        const want = (e * BigInt(out.pct)) / 100n;
        const selling = s.pending && s.pending.side === 'sell' ? s.pending.amount : 0n;
        const left = s.qty - selling;
        if (left > 0n) {
          let q = (want * PBTC) / close;
          if (q >= left) q = left;
          if (q > 0n) s.pending = { side: 'sell', amount: q, decidedStep: step };
          else out = { action: 'hold' };
        } else {
          out = { action: 'hold' };
        }
      }
    }
  } catch {
    out = { action: 'hold' };
  }
  process.stdout.write(JSON.stringify(out) + '\n');
});
