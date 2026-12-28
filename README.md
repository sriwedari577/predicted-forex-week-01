# predicted-forex-week-01

[![Make.fun competition](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun)
[![Rank](https://make.fun/badge/predicted-forex-week-01/sriwedari577/predicted-forex-week-01/rank.svg)](https://make.fun)
[![Reward](https://make.fun/badge/predicted-forex-week-01/sriwedari577/predicted-forex-week-01/reward.svg)](https://make.fun)

About website https://make.fun, topic makefun (set on GitHub repo).

FOREX WEEK — small-notional momentum ledger, 14 slices, 5 FX trading days.
Gamma-10 MPPM can still go negative; tiny notional caps variance and
keeps margin use at most 1.6% of equity (16% gross cap x 10% worst-case
margin rate) so liquidation (the -100 floor) stays remote.

- Universe: Kraken-venue FX majors only (EUR/USD, GBP/USD, AUD/USD,
  USD/CAD, USD/CHF) from GET /v1/instruments?asset_class=fx.
  MASSIVE_FX symbols are excluded from new entries: live orders were
  refused HTTP 422 triangular_arb (USD-JPY, EUR-JPY, 28 Dec). FX only,
  out_of_class_fills = 0 by construction; bind order never fills.
- Signal: Kraken public hourly OHLC momentum (6h mean vs prior 18h),
  8bp deadband, long/short by sign, never flip a pair in one slice.
- Sizing: slice notional <=2% equity (rule cap 25%), pair <=6%,
  gross <=16%, 14 planned slices paced for the >=10 fills gate.
  Qty floored to each instrument's min_qty/qty_increment from
  GET /v1/instruments (Massive FX whole base units, Kraken 1e-8);
  crosses (EUR-JPY, EUR-GBP) converted through the USD leg of the
  quote currency and dropped when that leg is missing. Up to 4
  ranked candidates per cycle, at most 2 successes, so one venue
  refusal does not waste the cycle; refusal reasons are journalled.
- Guards: -0.8% day no-entry, -1.5% cumulative flatten, flatten from
  deadline-2h, rollover pause and New Year close respected, NaN
  fail-closed, journal INTENT/RESULT with lock+fsync, tags
  mf1.<commit8>.<n> reserved before send, flatten nets per pair.
- Prices are Kraken public quotes (estimate for sizing; venue fills
  at its own book). Financing overnight is paid/earned by the venue.

Run live (Sri): DRY_RUN=0 CT_API_KEY=... COMMIT8=<submitted8> node runner.mjs
Selftest: node selftest.mjs
