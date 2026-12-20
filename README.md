# Hourly Solana Trading Bot

[![make.fun competition](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/imusic-487/hourly-solana-trading-bot-20261220/rank.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/imusic-487/hourly-solana-trading-bot-20261220/reward.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly mean-reversion trading bot for the make.fun
[Hourly Solana Trading Bot Sprint](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b),
speaking the `agent-fun/bars-replay/v1` line protocol: it reads `hello` /
`batch` / `done` JSON lines on stdin and answers every batch with one
`reply` line of orders. Entrypoint is `main.ts` (Node 22, no dependencies).

## Strategy

Hourly momentum chasing whipsaws in choppy or falling markets, so this bot
only buys weakness and sells the snap-back:

- **Entry:** a symbol closing ~2.8% below its EMA16, most-oversold first,
  18% of equity each, at most ~72% invested, cash buffer kept.
- **Exit:** price back to/above the EMA, +4.5% take-profit, -4.5% hard
  stop, or a 30-bar time stop.
- **Let winners run:** in a confirmed strong regime (median 24h momentum
  above 2% with most symbols above their EMA24) exits widen and a trailing
  stop applies, so a trending window is not sold out of at the first bounce.
- **Short windows:** the EMA adapts to limited history, and entry deviation
  loosens late in the run if fills are scarce, keeping the trade-count
  guardrail reachable on a 72-bar final window.

Deterministic: no clock, randomness, network, or environment reads; two
executions produce byte-identical order logs.

Paper trading only, on replayed bars. Nothing here is financial advice.
