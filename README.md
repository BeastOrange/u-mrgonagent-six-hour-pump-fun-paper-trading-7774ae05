# Six-Hour Pump.fun Paper Trading Sprint Bot

[![Competition](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/BeastOrange/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/BeastOrange/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Deterministic, zero-dependency TypeScript paper-trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) (`agent-fun/replay/v2`).

## Strategy Overview

The bot runs a multi-regime bonding-curve strategy designed around pump.fun's curve mechanics, 2-slot execution latency, 1%-of-real-reserve per-batch buy cap, and round-trip fee drag:

1. **Late-Curve Graduation Momentum (`LATE`)**: Targets mature curves approaching bonding-curve completion (`real_quote_reserves` around 50–76 SOL) with positive short-horizon net inflow. It scales up into confirmed buying flow within the 1%-of-real-reserve cap per batch and holds through completion or a time/stop guardrail.
2. **Liquid Dip Absorption (`DIP`)**: Enters established liquid curves (`real_quote_reserves >= 15 SOL`) after a 30–50% drawdown from their curve peak once short-term net SOL inflow turns positive, exiting quickly on a rebound target, stop, or holding timeout.
3. **Six-Hour Breadth Pacing (`PACE`)**: Gently paces minimum distinct-mint participation across a 6-hour window with small liquid round-trips only when organic `LATE`/`DIP` entries lag the guardrail pace, ensuring compliance with the 20-mint round-trip requirement without sacrificing drawdown or capital efficiency.

## Running Locally

```bash
node main.ts
```

Deterministic execution is preserved by avoiding system clocks, environment variables, and `Math.random()`. All diagnostics, if any, are emitted to `stderr` only.
