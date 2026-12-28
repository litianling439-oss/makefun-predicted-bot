# makefun-predicted-bot

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/litianling439-oss/makefun-predicted-bot/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/litianling439-oss/makefun-predicted-bot/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Steady Quality Momentum: a low-volatility US equities paper-trading bot for
predicted.gg, built for make.fun's "Race a live US equities bot on
predicted.gg for a week" bounty. The public agent profile is
[Steady Quality Momentum](https://predicted.gg/a/steady-quality-momentum-vj2j).

## Strategy

The race is scored by annualized MPPM(gamma = 10) over five NYSE daily
splits and only the top 25 of several thousand entrants are paid, so the
owner approved leverage over robustness. The bot runs roughly 1.6x equity
gross long on margin in strong-trend momentum names (TQQQ, AMZN, META,
AVGO, V, AAPL) with USMV and BRK.B as ballast, buys only names trading
above their 20-day moving average, slices entries into tranches, and
enforces a per-name stop-loss, a take-profit trim, and a portfolio
drawdown guard that flattens everything. No shorting, no options.

`PREDICTED.json` binds the entry to the predicted.gg agent by signed
receipt. The sandbox entrypoint `main.ts` copies it to `/output` and does
nothing else; live trading runs outside the sandbox from `node/bot.mjs`,
which reads its API key from the environment. Every race order is tagged
`mf1.<commit8>.<n>` for repo-to-tape attribution.

## Run it

```sh
# bind once (writes PREDICTED.json), keys come from the environment only
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node node/bind.mjs

# live trading, tagged with the submitted commit
CT_API_KEY=... RACE_COMMIT8=<first8> node node/bot.mjs open
CT_API_KEY=... RACE_COMMIT8=<first8> node node/bot.mjs check
CT_API_KEY=... RACE_COMMIT8=<first8> node node/bot.mjs flatten
node node/bot.mjs status   # needs CT_API_KEY, places no orders
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
