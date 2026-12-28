// Live runner (Sri only). Dry-run default; live needs DRY_RUN=0 CT_API_KEY COMMIT8.
// Discovery: predicted instruments asset_class=fx (fallback curated majors).
// Prices/momentum: Kraken public ticker + hourly OHLC seed (no key).
import { writeFileSync } from 'node:fs';
import { CFG, PAIRS, acceptSymbol, entrySymbol, acquireLock, decide, exitPhase, fetchRetry, fxOpen, journalAppend, makeTagger, momentum, readJournal, runCycle, setLatch, watchdogOnlyLatch } from './bot.mjs';

const base = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const commit8 = (process.env.COMMIT8 || process.env.RACE_COMMIT8 || '').toLowerCase();
const journalPath = process.env.JOURNAL_PATH || './journal.log';
const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 300);
const FALLBACK = ['EUR-USD.KRAKEN', 'GBP-USD.KRAKEN', 'AUD-USD.KRAKEN', 'USD-CAD.KRAKEN', 'USD-CHF.KRAKEN'];
// Last-seen instrument metadata (28 Dec): MASSIVE_FX whole base units,
// KRAKEN 1e-8 steps with min_qty 4-7. Live discovery overrides these.
const FALLBACK_META = {
  'EUR-USD.KRAKEN': { minQty: 4, qtyStep: 1e-8 }, 'GBP-USD.KRAKEN': { minQty: 4, qtyStep: 1e-8 },
  'AUD-USD.KRAKEN': { minQty: 7, qtyStep: 1e-8 }, 'USD-CAD.KRAKEN': { minQty: 5, qtyStep: 1e-8 },
  'USD-CHF.KRAKEN': { minQty: 5, qtyStep: 1e-8 }, 'USD-CHF.MASSIVE_FX': { minQty: 1, qtyStep: 1 }, 'USD-JPY.MASSIVE_FX': { minQty: 1, qtyStep: 1 },
  'EUR-JPY.MASSIVE_FX': { minQty: 1, qtyStep: 1 }, 'EUR-GBP.MASSIVE_FX': { minQty: 1, qtyStep: 1 },
};

async function api(path, init = {}) {
  const method = (init.method || 'GET').toUpperCase();
  const once = async () => {
    const res = await fetch(base + path, { ...init, signal: AbortSignal.timeout(30000),
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${process.env.CT_API_KEY}` } });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  };
  return method === 'GET' ? fetchRetry(once, `GET ${path}`) : once();
}
async function kraken(path) {
  const res = await fetch(`https://api.kraken.com/0/public/${path}`, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`kraken ${res.status}`);
  const j = await res.json();
  if (j.error?.length) throw new Error(`kraken ${j.error.join(';')}`);
  return j.result || {};
}
const closesCache = new Map();
async function seedCloses(krakenPair) {
  if (closesCache.has(krakenPair)) return closesCache.get(krakenPair);
  try {
    const r = await kraken(`OHLC?pair=${krakenPair}&interval=60`);
    const rows = Object.values(r).find(Array.isArray) || [];
    const closes = rows.map((x) => Number(x[4])).filter((x) => Number.isFinite(x) && x > 0);
    closesCache.set(krakenPair, closes);
    return closes;
  } catch (e) { console.warn('ohlc', krakenPair, e.message); return []; }
}
async function quotes(symbols, meta = {}) {
  // Per-pair fetch: one unknown/slow Kraken pair must never zero all quotes
  // (batch Ticker is all-or-nothing; USDMXN is not a Kraken pair).
  const wanted = [...new Set([...symbols.map((s) => PAIRS[s]).filter(Boolean), 'GBPUSD', 'USDJPY'])];
  const byPair = {};
  await Promise.all(wanted.map(async (kp) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const tick = await kraken(`Ticker?pair=${kp}`);
        for (const [k, v] of Object.entries(tick)) {
          const price = Number(v?.c?.[0]);
          if (Number.isFinite(price) && price > 0) byPair[k] = price;
        }
        return;
      } catch (e) { if (attempt === 2) console.warn('ticker', kp, e.message); await new Promise((r) => setTimeout(r, 700 * (attempt + 1))); }
    }
  }));
  const priceOf = (kp) => byPair[kp] ?? byPair[`Z${kp.slice(0, 3)}Z${kp.slice(3)}`] ?? byPair[`X${kp.slice(0, 3)}Z${kp.slice(3)}`];
  const out = [];
  // USD per one unit of a currency, from the same Kraken quotes: direct
  // XXXUSD price, else inverse of USDXXX. Crosses (EUR-JPY, EUR-GBP) are
  // sized through this leg; without it they are dropped, never assumed 1.
  const usdPerCcy = (ccy) => {
    if (ccy === 'USD') return 1;
    const direct = priceOf(`${ccy}USD`);
    if (Number.isFinite(direct) && direct > 0) return direct;
    const inverse = priceOf(`USD${ccy}`);
    if (Number.isFinite(inverse) && inverse > 0) return 1 / inverse;
    return NaN;
  };
  await Promise.all(symbols.map(async (symbol) => {
    const kp = PAIRS[symbol];
    if (!kp) return;
    const price = priceOf(kp);
    if (!Number.isFinite(price)) return;
    const quoteCcy = symbol.split('.')[0].split('-')[1];
    const usdPerQuote = usdPerCcy(quoteCcy);
    if (!Number.isFinite(usdPerQuote)) return;
    const m = meta[symbol] || FALLBACK_META[symbol] || {};
    const closes = await seedCloses(kp);
    out.push({ symbol, price, momentum: momentum([...closes, price]), usdPerQuote, minQty: m.minQty, qtyStep: m.qtyStep });
  }));
  return out;
}
async function discover() {
  try {
    const j = await api('/v1/instruments?asset_class=fx');
    const items = j.items ?? j.instruments ?? j ?? [];
    const meta = {};
    for (const x of Array.isArray(items) ? items : []) {
      const symbol = String(x.symbol || '').toUpperCase();
      if (!entrySymbol(symbol)) continue; // entry universe only; MASSIVE_FX in quotes() crashes priceOf(undefined)
      // Keep min_qty/qty_increment: sizing without them sent fractional
      // qty on step-1 MASSIVE_FX pairs and the venue refused every order.
      meta[symbol] = { minQty: Number(x.min_qty), qtyStep: Number(x.qty_increment) };
    }
    const symbols = Object.keys(meta);
    if (symbols.length) return { symbols, meta };
  } catch (e) { console.warn('instruments', e.message); }
  return { symbols: FALLBACK, meta: FALLBACK_META };
}
async function cycle(ctx, client) {
  const nowMs = Date.now();
  const [account, posList, discovered] = await Promise.all([api('/v1/account'), api('/v1/positions'), discover()]);
  const equity = Number(account.equity ?? account.balance ?? NaN);
  const positions = posList.items ?? posList.positions ?? [];
  if (ctx.baselineEquity == null && Number.isFinite(equity) && equity > 0) {
    journalAppend(journalPath, `EQUITY baseline ${equity}`); ctx.baselineEquity = equity;
  }
  const cumRet = ctx.baselineEquity && Number.isFinite(equity) ? equity / ctx.baselineEquity - 1 : NaN;
  const qs = await quotes(discovered.symbols, discovered.meta);
  const elapsedFrac = Math.min(1, Math.max(0, (nowMs - CFG.openMs) / (CFG.deadlineMs - CFG.openMs)));
  const orders = decide({ quotes: qs, positions, equity, dayRet: cumRet, cumRet, nowMs, fillsCount: ctx.fills.size, elapsedFrac }, ctx);
  const results = await runCycle(client, ctx, orders);
  ctx.heartbeat = Date.now(); ctx.cycles = (ctx.cycles || 0) + 1;
  writeFileSync(journalPath + '.heartbeat', String(ctx.heartbeat));
  console.log(new Date().toISOString(), 'equity', equity, 'phase', exitPhase(nowMs), 'fxOpen', fxOpen(nowMs),
    'quotes', qs.length, 'orders', results.map((r) => r.why).join(',') || 'none', 'fills', ctx.fills.size, 'latched', ctx.latched);
}
async function main() {
  if (CFG.dryRun) { console.log('DRY_RUN idle. Sri: DRY_RUN=0 CT_API_KEY=... COMMIT8=<submitted8> node runner.mjs'); return; }
  if (!process.env.CT_API_KEY || !/^[0-9a-f]{8}$/.test(commit8)) { console.error('missing CT_API_KEY/COMMIT8'); process.exit(2); }
  const release = acquireLock(journalPath);
  const prior = readJournal(journalPath);
  const ctx = { live: true, journalPath, tagger: makeTagger(commit8, journalPath), latched: prior.latched,
    fills: prior.fills, baselineEquity: prior.baselineEquity, heartbeat: Date.now(), cycles: 0 };
  if (watchdogOnlyLatch(prior)) { journalAppend(journalPath, 'UNLATCH watchdog-stale'); ctx.latched = false; }
  if (prior.pending.size) setLatch(ctx, 'pending-intent-reconcile');
  if (prior.torn) setLatch(ctx, 'journal-torn-reconcile');
  if (prior.unknown.size) setLatch(ctx, 'journal-unknown-reconcile');
  const client = { postOrder: (payload) => api('/v1/orders', { method: 'POST', body: JSON.stringify(payload) }) };
  let stop = false;
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stop = true; });
  try {
    do {
      try { await cycle(ctx, client); } catch (e) { console.error(new Date().toISOString(), 'cycle error', e.message); }
      if (process.env.ONCE === '1' || stop) break;
      await new Promise((r) => setTimeout(r, pollSec * 1000));
    } while (!stop);
  } finally { release(); }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
