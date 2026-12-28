// FOREX WEEK — small-notional momentum ledger (predicted-forex-week-01)
// FX only. Margin is 5% majors / 10% others and one liquidation scores the
// -100 floor, so gross notional is capped far below the 25% order rule:
// slice 2% equity notional, gross 16% equity, margin used under 1%.
import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

export const CFG = Object.freeze({
  dryRun: process.env.DRY_RUN !== '0',
  sliceFrac: 0.02,          // per-order notional <=2% equity (rule: 25%)
  pairCapFrac: 0.06,        // per-pair notional <=6% equity
  grossCapFrac: 0.16,       // total notional <=16% equity
  plannedSlices: 14,        // >=10 fills gate with headroom
  dayStop: -0.008, cumStop: -0.015,
  momentumDeadband: 0.0008, // 8bp hourly-trend deadband, else flat/no entry
  deadlineMs: Date.parse('2027-01-04T22:00:00Z'),
  openMs: Date.parse('2026-12-27T18:38:00Z'),
});
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
// Predicted pair -> Kraken public ticker pair (price source only).
export const PAIRS = Object.freeze({
  'EUR-USD.KRAKEN': 'EURUSD', 'GBP-USD.KRAKEN': 'GBPUSD',
  'AUD-USD.KRAKEN': 'AUDUSD', 'USD-CAD.KRAKEN': 'USDCAD',
  'EUR-USD.MASSIVE_FX': 'EURUSD', 'GBP-USD.MASSIVE_FX': 'GBPUSD',
  'AUD-USD.MASSIVE_FX': 'AUDUSD', 'USD-CAD.MASSIVE_FX': 'USDCAD',
  'USD-CHF.MASSIVE_FX': 'USDCHF', 'USD-JPY.MASSIVE_FX': 'USDJPY',
  'EUR-JPY.MASSIVE_FX': 'EURJPY', 'EUR-GBP.MASSIVE_FX': 'EURGBP',
  // USD-MXN dropped: not a Kraken pair, its batch error zeroed all quotes.
});
export const FX_RE = /^[A-Z]{3}-[A-Z]{3}\.(KRAKEN|MASSIVE_FX)$/;
export const acceptSymbol = (s) => FX_RE.test(String(s || '').toUpperCase()) && String(s).toUpperCase() in PAIRS;
export function tag(commit8, n) { return `mf1.${commit8}.${n}`; }
// USD value of one base unit: quote USD -> price; base USD -> 1; cross -> via
// quote leg supplied by caller as usdPerQuote (default 1, labelled estimate).
export function usdPerBase(symbol, price, usdPerQuote = 1) {
  if (!fin(price) || price <= 0) return NaN;
  const [base, quote] = String(symbol).split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  return fin(usdPerQuote) && usdPerQuote > 0 ? price * usdPerQuote : NaN;
}
export function qtyForNotional(symbol, notionalUsd, price, minQty = 0, qtyStep = 0, usdPerQuote = 1) {
  const upb = usdPerBase(symbol, price, usdPerQuote);
  if (!fin(notionalUsd) || notionalUsd <= 0 || !fin(upb) || upb <= 0) return 0;
  let qty = notionalUsd / upb;
  if (fin(qtyStep) && qtyStep > 0) qty = Math.floor(qty / qtyStep + 1e-9) * qtyStep;
  if (fin(minQty) && minQty > 0 && qty < minQty) return 0;
  return qty > 0 ? Number(qty.toFixed(6)) : 0;
}
export function notionalUsd(symbol, qty, price, usdPerQuote = 1) {
  const upb = usdPerBase(symbol, price, usdPerQuote);
  return fin(qty) && fin(upb) ? Math.abs(qty) * upb : NaN;
}
export function momentum(closes) {
  const xs = (closes || []).filter((x) => fin(x) && x > 0);
  if (xs.length < 8) return NaN;
  const recent = xs.slice(-6), prior = xs.slice(-24, -6);
  if (prior.length < 6) return NaN;
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  return mean(recent) / mean(prior) - 1;
}
export function riskGate(dayRet, cumRet) {
  if (!fin(cumRet)) return 'latch';
  if (cumRet <= CFG.cumStop) return 'flatten';
  if (fin(dayRet) && dayRet <= CFG.dayStop) return 'no-entry';
  return 'ok';
}
// FX session: closed Thu 31 Dec 17:00 NY -> Sun 3 Jan 17:00 NY, daily
// rollover pause 16:55-17:15 NY, no orders from 16:55 NY on final day.
export function fxOpen(nowMs) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false, month: 'numeric', day: 'numeric' }).formatToParts(new Date(nowMs));
  const get = (t) => parts.find((x) => x.type === t)?.value;
  const wd = get('weekday'), mins = Number(get('hour')) * 60 + Number(get('minute'));
  const mo = Number(get('month')), dd = Number(get('day'));
  if (mins >= 1015 && mins < 1035) return false; // rollover pause
  if (mo === 12 && dd === 31 && mins >= 1020) return false;
  if (mo === 1 && dd === 1) return false;
  if (wd === 'Sat') return false;
  if (wd === 'Sun' && mins < 1020) return false;
  if (wd === 'Fri' && mins >= 1020) return false;
  return true;
}
export function exitPhase(nowMs) {
  if (nowMs >= CFG.deadlineMs - 2 * 3600000) return 'flatten';
  if (nowMs >= CFG.deadlineMs - 86400000) return 'derisk';
  return 'trade';
}
export function fillsPace(elapsedFrac) {
  return Math.min(CFG.plannedSlices, Math.floor(Math.max(0, Math.min(1, elapsedFrac || 0)) * CFG.plannedSlices) + 2);
}
export function extractResult(res) {
  const order = res?.order ?? res?.receipt ?? res ?? {};
  return { status: String(order.status ?? res?.status ?? ''), filledQty: Number(order.filled_qty ?? order.filledQty ?? NaN), id: order.id ?? res?.receipt?.order_id ?? null };
}
export function classifyResult(res, expectId) {
  const r = extractResult(res);
  const cid = res?.order?.client_order_id ?? res?.client_order_id;
  if (cid && expectId && cid !== expectId) return 'unknown';
  if (fin(r.filledQty) && r.filledQty > 0) return 'filled';
  if (['filled', 'partially_filled'].includes(r.status)) return 'filled';
  if (['accepted', 'new', 'pending', 'open', 'resting'].includes(r.status)) return 'ack';
  if (['rejected', 'canceled', 'cancelled', 'expired'].includes(r.status)) return 'rejected';
  return r.status ? 'unknown' : 'ack';
}
export async function fetchRetry(fn, label, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 500 * (i + 1))); }
  }
  throw new Error(`${label}: ${last?.message || last}`);
}
// ---- journal / tagger / lock (restart-safe, fail-closed) ----
export function journalAppend(path, line) {
  const fd = openSync(path, 'a');
  try { appendFileSync(fd, line + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}
export function acquireLock(journalPath) {
  const lock = journalPath + '.lock';
  try {
    const fd = openSync(lock, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd);
  } catch {
    let pid = NaN;
    try { pid = Number(readFileSync(lock, 'utf8')); } catch {}
    let alive = false;
    if (fin(pid) && pid > 0) { try { process.kill(pid, 0); alive = true; } catch {} }
    if (alive) throw new Error('journal locked by live pid');
    unlinkSync(lock);
    const fd = openSync(lock, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd);
  }
  return () => { try { unlinkSync(lock); } catch {} };
}
export function readJournal(path) {
  const out = { fills: new Set(), pending: new Set(), latched: false, torn: false, unknown: new Set(), baselineEquity: null, maxTag: 0, latchReasons: new Set() };
  if (!existsSync(path)) return out;
  const lines = readFileSync(path, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    const [kind, a, b] = line.split(' ');
    if (kind === 'INTENT' && a) { out.pending.add(a); const n = Number(a.split('.').pop()); if (fin(n)) out.maxTag = Math.max(out.maxTag, n); }
    else if (kind === 'RESULT' && a) { out.pending.delete(a); if (b === 'filled') out.fills.add(a); if (b === 'unknown') out.unknown.add(a); }
    else if (kind === 'FILL' && a) out.fills.add(a);
    else if (kind === 'LATCH') { out.latched = true; if (a) out.latchReasons.add(a); }
    else if (kind === 'UNLATCH') { out.latched = false; out.latchReasons.clear(); }
    else if (kind === 'EQUITY' && a === 'baseline') out.baselineEquity = Number(b);
    else if (i < lines.length - 1) out.torn = true;
  });
  return out;
}
export function watchdogOnlyLatch(prior) {
  return prior.latched && prior.latchReasons.size === 1 && prior.latchReasons.has('watchdog-stale') && !prior.pending.size && !prior.unknown.size && !prior.torn;
}
export function makeTagger(commit8, journalPath) {
  const prior = readJournal(journalPath);
  let n = prior.maxTag;
  return { next() { n += 1; const id = tag(commit8, n); journalAppend(journalPath, `INTENT ${id}`); return id; }, peek: () => n };
}
export function setLatch(ctx, why) {
  if (!ctx.latched) journalAppend(ctx.journalPath, `LATCH ${why}`);
  ctx.latched = true; ctx.latchWhy = why;
}
export function recordFill(ctx, id) { if (!ctx.fills.has(id)) { ctx.fills.add(id); journalAppend(ctx.journalPath, `FILL ${id}`); } }
export function flattenOrders(positions) {
  const net = new Map();
  for (const p of positions || []) {
    const symbol = String(p.symbol || '').toUpperCase();
    const qty = Number(p.qty ?? 0);
    if (!acceptSymbol(symbol) || !fin(qty) || qty === 0) continue;
    net.set(symbol, (net.get(symbol) ?? 0) + qty);
  }
  const out = [];
  for (const [symbol, qty] of net) {
    if (qty === 0) continue;
    out.push({ symbol, side: qty > 0 ? 'sell' : 'buy', qty: String(Math.abs(qty)), asset_class: 'fx', type: 'market', time_in_force: 'gtc', reduce: true });
  }
  return out;
}
// decide: inputs {quotes:[{symbol,price,momentum,minQty,qtyStep,usdPerQuote}],
// positions, equity, dayRet, cumRet, nowMs, fillsCount, elapsedFrac}
export function decide(inputs, ctx) {
  const nowMs = inputs.nowMs ?? Date.now();
  const phase = exitPhase(nowMs);
  const gate = riskGate(inputs.dayRet, inputs.cumRet);
  if (phase === 'flatten' || gate === 'flatten') return fxOpen(nowMs) ? flattenOrders(inputs.positions) : [];
  if (ctx.latched || gate !== 'ok' || !fxOpen(nowMs)) return [];
  if (!fin(inputs.equity) || inputs.equity <= 0) return [];
  const held = new Map();
  let gross = 0;
  for (const p of inputs.positions || []) {
    const symbol = String(p.symbol || '').toUpperCase();
    const qty = Number(p.qty ?? 0);
    if (!acceptSymbol(symbol) || !fin(qty)) continue;
    held.set(symbol, (held.get(symbol) ?? 0) + qty);
    const mark = Number(p.mark_price ?? p.avg_price ?? NaN);
    const n = notionalUsd(symbol, qty, mark);
    if (fin(n)) gross += n;
  }
  const pace = fillsPace(inputs.elapsedFrac ?? 0);
  if ((inputs.fillsCount ?? 0) >= pace && phase !== 'derisk') return [];
  const orders = [];
  let budget = Math.min(inputs.equity * CFG.grossCapFrac - gross, inputs.equity * CFG.sliceFrac * 2);
  const cands = [...(inputs.quotes || [])]
    .filter((q) => acceptSymbol(q.symbol) && fin(q.price) && q.price > 0 && fin(q.momentum) && Math.abs(q.momentum) >= CFG.momentumDeadband)
    .sort((a, b) => Math.abs(b.momentum) - Math.abs(a.momentum));
  for (const q of cands) {
    if (orders.length >= 2 || budget <= 0) break;
    const symbol = String(q.symbol).toUpperCase();
    const side = q.momentum > 0 ? 'buy' : 'sell';
    const heldQty = held.get(symbol) ?? 0;
    if (heldQty !== 0 && (heldQty > 0) !== (side === 'buy')) continue; // never flip in one slice
    const heldNotional = notionalUsd(symbol, heldQty, q.price, q.usdPerQuote);
    if (fin(heldNotional) && heldNotional >= inputs.equity * CFG.pairCapFrac) continue;
    const want = Math.min(inputs.equity * CFG.sliceFrac, budget);
    const qty = qtyForNotional(symbol, want, q.price, q.minQty, q.qtyStep, q.usdPerQuote);
    if (qty <= 0) continue;
    const notional = notionalUsd(symbol, qty, q.price, q.usdPerQuote);
    if (!fin(notional) || notional > inputs.equity * 0.25) continue; // hard rule cap
    orders.push({ symbol, side, qty: String(qty), asset_class: 'fx', type: 'market', time_in_force: 'gtc', notionalUsd: notional, momentum: q.momentum });
    budget -= notional;
  }
  return orders;
}
export async function runCycle(client, ctx, orders) {
  const results = [];
  for (const o of orders) {
    const id = ctx.tagger.next();
    const payload = { client_order_id: id, symbol: o.symbol, asset_class: 'fx', side: o.side, type: 'market', qty: o.qty, time_in_force: 'gtc' };
    try {
      const res = await client.postOrder(payload);
      const st = classifyResult(res, id);
      journalAppend(ctx.journalPath, `RESULT ${id} ${st} ${o.symbol} ${o.qty}`);
      if (st === 'filled') recordFill(ctx, id);
      if (st === 'unknown') setLatch(ctx, 'unknown-result');
      results.push({ ok: true, filled: st === 'filled', client_order_id: id, why: st });
    } catch (e) {
      journalAppend(ctx.journalPath, `RESULT ${id} error ${o.symbol} ${o.qty}`);
      results.push({ ok: false, filled: false, client_order_id: id, why: 'send-error' });
    }
  }
  return results;
}
