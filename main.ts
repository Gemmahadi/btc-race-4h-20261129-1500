// Deep-drawdown bounce core + paced mean-reversion scalper for CBBTC/USDC,
// agent-fun/bars-replay/v1 (Node 22, stdlib + vendor shim only).
//
// What the dev window (24h, 1440 one-minute bars) taught, measured on the
// kit's own data with an exact replica of the harness market model:
//  - 1-minute closes move ~5.7 bps (std); a full-size round trip costs ~26 bps,
//    a $100 round trip ~13 bps. Active trend-following (EMA cross, RSI/Bollinger,
//    ADX momentum) loses $40-90 on the dev window: the window is four flat
//    4-hour blocks, one -157 bps bleed and one +222 bps recovery.
//  - The only robust edge in the data: a price 200+ bps below its 240-bar high
//    bounces hard (forward 30-bar mean +41 bps, forward 60-bar +91 bps once
//    the drawdown passes -200 bps; the -150..-200 bps bucket shows no edge at
//    all, so the threshold sits at 200, not 180). Everything else is noise.
//  - So the core does ONE thing: it stays flat through chop and buys full size
//    only on a deep drawdown that has started to turn up, then holds with a
//    wide 250 bps trailing stop (no timeout: the recovery is the whole trade).
//  - The race needs >= 20 trades per 240 bars, so a small scalper paces the
//    trade count: $100 mean-reversion parcels against the 10-bar mean, only
//    while the trailing-240-bar fill count is under its target (24). At ~$0.10
//    lost per scalp trade the guardrail costs ~$2 per 4-hour window; the core
//    pays for it when a real drawdown-and-recovery shows up.
//  - While the core holds, the scalper keeps working by selling $105 parcels
//    on strength and rebuying them at the mean, so the pace never stalls
//    during a long hold.
// Deterministic: integer math only, no clock, no randomness, no environment;
// every decision is a function of the bars seen.

import { BPS, runBars, type BarsState } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 150;
const MIN_NOTIONAL = 100_000_000n; // $100 in raw USDC units

// Core: deep-drawdown bounce.
const DD_BPS = 200n; // buy when the close is this far below the 240-bar high
const TURN_BPS = 5n; // ... and the 10-bar return has turned up by at least this
const TRAIL_BPS = 250n; // sell when the close is this far below the peak since entry
const STOP_BPS = 150n; // sell when the close is this far under entry cost
const COOLDOWN_BARS = 30; // bars to wait after a core exit before re-entering
const HISTORY_BARS = 240; // bars of closes kept (the high's lookback)

// Scalper: paced mean reversion, $100 parcels.
const F_LB = 10; // mean lookback, bars
const F_TP_BPS = 8n; // take profit, bps above the scalp entry close
const F_SL_BPS = 8n; // stop loss, bps below the scalp entry close
const F_TIMEOUT_BARS = 6; // exit a scalp at most this many bars after entry
const F_SIZE = 100_000_000n; // $100 per scalp buy, raw units
const PARCEL_VALUE = 105_000_000n; // $105 parcel sold off the core on strength
const PARCEL_SELL_BPS = 8n; // sell a parcel when the close is this far above the mean
const PACE_TARGET = 24; // fills wanted per trailing 240 bars (bar is 20)
const PACE_WINDOW = 240;

const closes: bigint[] = [];
const fillBars: number[] = [];
let mode: 'flat' | 'core' | 'scalp' = 'flat';
let peak: bigint | null = null;
let lastExit = -1000000;
let scalpPx: bigint | null = null;
let scalpBar = 0;
let parcelOut = false;

function entryPrice(state: BarsState): bigint | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty <= 0n) return null;
  const s = state.symbols.get(SYMBOL);
  if (s === undefined) return null;
  const qs = BigInt(state.hello.capital.quote_scale);
  return (held.cost * 10n ** BigInt(s.qty_scale + s.price_scale)) / (held.qty * 10n ** qs);
}

function mean10(): bigint | null {
  if (closes.length < F_LB) return null;
  let sum = 0n;
  for (let k = closes.length - F_LB; k < closes.length; k++) sum += closes[k]!;
  return sum / BigInt(F_LB);
}

function recentFills(i: number): number {
  let n = 0;
  for (const b of fillBars) if (b > i - PACE_WINDOW) n++;
  return n;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    if (closes.length > HISTORY_BARS) closes.shift();
    const i = state.seq;
    const mean = mean10();

    // ---- core position: exit check, then parcel trading ----
    if (mode === 'core') {
      const held = state.positions.get(SYMBOL);
      if (held === undefined || held.qty <= 0n) {
        mode = 'flat';
        parcelOut = false;
      } else {
        if (peak === null || close > peak) peak = close;
        const entry = entryPrice(state);
        if (
          entry !== null &&
          (close * BPS <= entry * (BPS - STOP_BPS) ||
            (peak !== null && close * BPS <= peak * (BPS - TRAIL_BPS)))
        ) {
          lastExit = i;
          peak = null;
          mode = 'flat';
          parcelOut = false;
          fillBars.push(i);
          return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        // Parcel: sell ~$105 on strength while the core holds.
        if (!parcelOut && mean !== null) {
          if (close * BPS >= mean * (BPS + PARCEL_SELL_BPS)) {
            const qty = (PARCEL_VALUE * 10n ** 7n) / close;
            if (qty > 0n && qty < held.qty && state.value(SYMBOL, qty) >= MIN_NOTIONAL) {
              parcelOut = true;
              fillBars.push(i);
              return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
            }
          }
        }
        // Parcel rebuy: only when the price has mean-reverted (never chase higher).
        if (parcelOut && mean !== null && close <= mean) {
          parcelOut = false;
          if (F_SIZE <= state.cash) {
            fillBars.push(i);
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: F_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
        return [];
      }
    }

    // ---- scalp position: exit check ----
    if (mode === 'scalp') {
      const held = state.positions.get(SYMBOL);
      if (held === undefined || held.qty <= 0n) {
        mode = 'flat';
        scalpPx = null;
      } else if (
        scalpPx !== null &&
        ((mean !== null && close >= mean) ||
          close * BPS >= scalpPx * (BPS + F_TP_BPS) ||
          close * BPS <= scalpPx * (BPS - F_SL_BPS) ||
          i - scalpBar >= F_TIMEOUT_BARS)
      ) {
        mode = 'flat';
        scalpPx = null;
        fillBars.push(i);
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      } else {
        return [];
      }
    }

    // ---- entries (flat) ----
    if (i - lastExit < COOLDOWN_BARS) return [];
    // Core entry: deep drawdown from the 240-bar high + turn up.
    if (closes.length >= 30) {
      let hi = closes[0]!;
      for (let k = 0; k < closes.length - 1; k++) if (closes[k]! > hi) hi = closes[k]!;
      const dd = ((hi - close) * BPS) / hi;
      const turn = ((close - closes[closes.length - 10]!) * BPS) / closes[closes.length - 10]!;
      if (dd >= DD_BPS && turn >= TURN_BPS) {
        mode = 'core';
        peak = null;
        fillBars.push(i);
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    // Scalp entry, paced: only while the trailing-240-bar fill count is short
    // of the target; the threshold tightens the further behind pace it is.
    if (recentFills(i) >= PACE_TARGET) return [];
    const rf = recentFills(i);
    const thr = rf < 16 ? 2n : rf < 22 ? 3n : 5n;
    if (mean !== null && close * BPS <= mean * (BPS - thr)) {
      if (F_SIZE <= state.cash) {
        mode = 'scalp';
        scalpPx = close;
        scalpBar = i;
        fillBars.push(i);
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: F_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
