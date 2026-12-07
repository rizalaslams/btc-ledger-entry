// Local backtest for the BTC Ledger entry: replays the practice window (dataset/candles) the way the
// harness does — each asset's candle quoted in BTC against BTC's own candle for the same 15 minutes —
// drives the REAL entry/main.ts over the generated lines (one decision per line, in lockstep), and
// simulates the harness's exact integer fill math (0.3% fee, next-open fills, end-of-run forced sale)
// on the decisions it gets back. Validates every decision against the protocol schema, checks the two
// identical runs' transcripts match byte for byte, and prints score vs the hold bar.
//
//   node backtest.mjs [--fast 12 --slow 48 ...]   (params live in main.ts; this just replays)

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const KIT = new URL('../', import.meta.url).pathname; // the kit dir: dataset/ lives beside entry/
const SCALE = 10n ** 12n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const ASSETS = ['ETH', 'SOL', 'RAY'];

function loadCandles(name) {
  const raw = gunzipSync(readFileSync(`${KIT}dataset/candles/${name}.ndjson.gz`)).toString('utf8');
  return raw.split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l));
}

const btc = loadCandles('BTC');
const data = new Map(ASSETS.map((a) => [a, new Map(loadCandles(a).map((c) => [c.t, c]))]));

// Build the feed: one line per asset per BTC step, quoted in BTC (floor(asset x 1e12 / btc)).
const feed = [];
for (const b of btc) {
  for (const a of ASSETS) {
    const c = data.get(a).get(b.t);
    if (!c) continue;
    const bo = BigInt(b.o), bc = BigInt(b.c), bh = BigInt(b.h), bl = BigInt(b.l);
    const o = BigInt(c.o), h = BigInt(c.h), l = BigInt(c.l), cl = BigInt(c.c);
    feed.push({
      t: b.t, asset: a,
      open: (o * SCALE) / bo,
      high: (h * SCALE) / bl,
      low: (l * SCALE) / bh,
      close: (cl * SCALE) / bc,
    });
  }
}

function lineJson(c) {
  return JSON.stringify({ asset: c.asset, t: c.t, open: c.open.toString(), high: c.high.toString(), low: c.low.toString(), close: c.close.toString(), volume: '0' });
}

function runBot() {
  return new Promise((resolve, reject) => {
    const bot = spawn('node', [`${KIT}entry/main.ts`], { stdio: ['pipe', 'pipe', 'pipe'] });
    const decisions = [];
    let buf = '';
    let i = 0;
    let err = '';
    const send = () => {
      while (i < feed.length) {
        const ok = bot.stdin.write(lineJson(feed[i]) + '\n');
        i++;
        if (!ok) break; // line counted as sent either way; resume on the next decision
      }
      if (i >= feed.length) bot.stdin.end();
    };
    bot.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        decisions.push(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (i < feed.length) send();
      }
    });
    bot.stderr.on('data', (c) => { err += c.toString(); if (err.length > 1 << 20) reject(new Error('bot stderr over 1 MiB')); });
    bot.on('exit', (code) => (code === 0 && decisions.length === feed.length ? resolve(decisions) : reject(new Error(`bot exit ${code}, ${decisions.length}/${feed.length} decisions, stderr: ${err}`))));
    send();
  });
}

function validate(d, i) {
  let o;
  try { o = JSON.parse(d); } catch { throw new Error(`line ${i}: not JSON: ${d}`); }
  const keys = Object.keys(o);
  if (o.action === 'hold') {
    if (keys.length !== 1) throw new Error(`line ${i}: hold with extra keys: ${d}`);
    return { action: 'hold' };
  }
  if ((o.action === 'buy' || o.action === 'sell')) {
    if (keys.length !== 2 || !Number.isInteger(o.pct) || o.pct < 20 || o.pct > 100) throw new Error(`line ${i}: bad trade: ${d}`);
    return o;
  }
  throw new Error(`line ${i}: not a decision: ${d}`);
}

// Harness-exact simulation of one transcript of decisions over the feed.
function simulate(decisions) {
  const bal = { v: SCALE }; // pBTC
  const pos = new Map(ASSETS.map((a) => [a, { qty: 0n, close: 0n }]));
  const pend = new Map(ASSETS.map((a) => [a, null])); // {kind, spend | amount}
  const equity = [SCALE]; // e_0 = 1 BTC
  let trades = 0;
  const stepCloses = new Map();

  const holdings = () => {
    let e = bal.v;
    for (const p of pos.values()) if (p.qty > 0n && p.close > 0n) e += (p.qty * p.close) / SCALE;
    return e;
  };

  decisions.forEach((d, i) => {
    const c = feed[i];
    const p = pos.get(c.asset);
    // 1. Fills at this open, in decision order, before this step's lines are sent.
    const w = pend.get(c.asset);
    if (w && w.t !== c.t) {
      if (w.kind === 'buy') {
        const qty = (((w.spend * FEE_NUM) / FEE_DEN) * SCALE) / c.open;
        bal.v -= w.spend;
        if (qty > 0n) { p.qty += qty; trades++; }
      } else {
        let amt = w.amount > p.qty ? p.qty : w.amount;
        const proceeds = (((amt * c.open) / SCALE) * FEE_NUM) / FEE_DEN;
        bal.v += proceeds;
        p.qty -= amt;
        if (amt > 0n) trades++;
      }
      pend.set(c.asset, null);
    }
    p.close = c.close;
    stepCloses.set(c.asset, c.close);
    // 2. Decide the order from the bot's answer.
    const dec = validate(d, i);
    if (dec.action === 'buy') {
      const e = holdings();
      const spend = (e * BigInt(dec.pct)) / 100n;
      const other = [...pend.values()].reduce((s, x) => s + (x && x.kind === 'buy' ? x.spend : 0n), 0n);
      if (spend <= bal.v - other) pend.set(c.asset, { kind: 'buy', spend, t: c.t });
    } else if (dec.action === 'sell') {
      const e = holdings();
      const amount = ((e * BigInt(dec.pct)) / 100n * SCALE) / c.close;
      if (amount > 0n && p.qty > 0n) pend.set(c.asset, { kind: 'sell', amount, t: c.t });
    }
    // 3. Total holdings at this step's closes (end of step).
    const last = i === feed.length - 1 || feed[i + 1].t !== c.t;
    if (last) equity.push(holdings());
  });

  // End: every position sold at its latest close, fee applied, floored per position.
  let F = bal.v;
  for (const p of pos.values()) {
    if (p.qty > 0n && p.close > 0n) F += (((p.qty * p.close) / SCALE) * FEE_NUM) / FEE_DEN;
  }
  // Worst drawdown over e_0..e_n plus F: drop_t = (peak_t - e_t)/peak_t, kept as the reduced fraction
  // wNum/wDen. Current drop beats stored when e*wDen < (wDen - wNum)*peak.
  let peak = SCALE, wNum = 0n, wDen = SCALE;
  for (const e of [...equity, F]) {
    if (e > peak) peak = e;
    if (e * wDen < (wDen - wNum) * peak) { wNum = peak - e; wDen = peak; }
  }
  const D = Number(wNum) / Number(wDen);
  const score = (F * (wDen - wNum)) / wDen;
  return { F, D, score, trades, steps: equity.length - 1 };
}

const [r1, r2] = [await runBot(), await runBot()];
if (r1.join('\n') !== r2.join('\n')) throw new Error('the two runs differ: not deterministic');

const s = simulate(r1);
const buys = r1.filter((d) => JSON.parse(d).action === 'buy').length;
const sells = r1.filter((d) => JSON.parse(d).action === 'sell').length;
console.log(`feed lines      : ${feed.length}`);
console.log(`decisions       : ${r1.length} (hold ${r1.length - buys - sells}, buy ${buys}, sell ${sells})`);
console.log(`filled trades   : ${s.trades}`);
console.log(`final BTC F     : ${Number(s.F) / 1e12} (start 1)`);
console.log(`worst drawdown  : ${(s.D * 100).toFixed(4)}%`);
console.log(`score           : ${Number(s.score) / 1e12}`);
console.log(`hold bar        : 1.0 (score = 1 BTC, D = 0) -> ${s.score > SCALE ? 'BEATS hold' : 'does NOT beat hold'}`);
