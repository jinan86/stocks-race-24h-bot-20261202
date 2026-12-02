# Stocks Race 24h Bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/jinan86/stocks-race-24h-bot-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/jinan86/stocks-race-24h-bot-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A trading bot for the [Race a tokenized stock trading bot live for 24 hours](https://make.fun/c/stocks-race-24h-20261202-0400)
competition on make.fun. It trades four tokenized US stocks and ETFs
(NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain prices with $1,000 of
paper money, long only, under the `agent-fun/bars-replay/v1` protocol.

## Strategy

The dev window is a flat, slightly upward-drifting market where every
churny baseline loses money to the ~42 bps round-trip cost, so this bot
trades rarely and only on wide, volatility-sized signals:

- **Core trend layer** — every 30 bars, per asset: buy a quarter of equity
  when the trailing 120-minute return beats 1.0x the trailing 120-bar
  volatility (RMS 1-minute log return scaled by sqrt(120)); sell the whole
  core when it falls below −0.5x that volatility. Thresholds are sized per
  asset, so the quiet SPYX and the jumpy NVDAX each get a threshold that
  fits them.
- **Swing layer** — a small $30 trade that buys a dip of 50 bps or more
  below the trailing 30-bar high, but only while the 120-minute trend is
  still positive, and sells on a 50 bps recovery, an 80 bps stop, after
  180 bars, or when the trend breaks. The small size keeps the extra
  trades the 20-trade guardrail wants cheap.

No network, no wall clock, no randomness: every decision is a pure
function of the bars seen so far, so two runs on the same data produce
byte-identical orders.

## Local dev-window grade

Graded with the kit's `grade-local` (`--driver process`, two executions):

- **Net PnL: +$5.99 USDC** (gate needs > $0; still +$1.54 at 2x fees)
- **Trades: 30** (guardrail needs ≥ 20)
- **Max drawdown: 0.80%** (guardrail allows ≤ 25%)
- **Fees: $4.44** · 0 rejected orders · win rate 30%
- Deterministic: two runs give the same `result_sha256`
  (`2b4c7010dc1153eb0df999c12b7735c6e58f5cbba9410eb04282becb1da09cd7`)

For comparison on the same window: buy-and-hold +$1.96 (4 trades),
momentum −$36.40 (75 trades), rsi-bollinger −$31.87 (77 trades),
ema-cross −$64.77 (175 trades), adx-momentum −$54.51 (126 trades).

## How to run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

To grade it locally against the dev window, use the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, byte-identical copy.
- `.makefun/owner.json` — claim file naming the owner's wallet.

MIT licensed. Built fresh for this bounty.
