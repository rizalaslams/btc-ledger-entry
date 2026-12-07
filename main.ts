// BTC Ledger entry: dual moving-average trend following on each tradable asset's BTC-quoted closes
// (ETH, SOL, RAY — the harness never sends BTC's own line, it is the quote currency and always 1).
// Fast SMA(8) vs slow SMA(32); entries only when the gap is a real trend (at least 1% of slow, and past
// the asset's own noise floor, with the slow average rising over the last 5 steps) — worth many times the
// 0.3% fee, which is the fee-awareness. Strength sizes 50% only for a 2% gap on a calm asset, 25%
// otherwise, and never more than 3/4 of total holdings sit in the market at once. Exits are conservative:
// a confirmed trend flip while the position is losing, or a −2% stop from the fill price — a winning
// position is never sold on noise, it rides. Deterministic: no randomness, integer money math (BigInt)
// mirroring the harness's own fill formulas, one decision per line, nothing else.
//
// Protocol (agent-fun/btc-ledger/v1), one JSON object per line each way, nothing else on either stream:
//   - In: one closed 15-minute candle per line, quoted in BTC, keys in this order and no spaces:
//       {"asset":"ETH","t":<close, ms since the epoch>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit. Each 15-minute step sends one line
//     per asset in the order ETH, SOL, RAY; an asset with no candle at a step gets no line that step.
//   - Out: exactly one decision per input line, for that line's asset, written before the next line is sent:
//       {"action":"hold"}  |  {"action":"buy","pct":N}  |  {"action":"sell","pct":N}   (N a whole number 20 to 100)
//     Any other answer counts as a hold. No hello comes first and nothing comes after the last line: stdin ends.
//   - Read lines until end of input, then exit. A second line for one candle, a line over 64 KiB, writing after
//     the last line, exiting before the last line is answered or over 1 MiB of stderr fails the run.
//
// One file, no import, erasable TypeScript (node 22 runs it as it is). Lines split on "\n" alone; every line read
// is answered, an empty one or one it cannot read with a hold.

const FAST = 8;
const SLOW = 32;
const TREND = 5;
const NOISE_N = 30;
const GATE_MIN = 0.0004; // 4 bp below which a gap is never a trend, however calm the tape
const ENTRY_MIN = 0.01; // enter only on a fast/slow gap of at least 1%: a real trend, twice the fee round trip
const STRONG = 0.02; // a gap of 2% on a calm asset sizes 50%; otherwise entries are 25%
const VOL_CAP = 0.003; // an asset noisier than 30 bp per step never gets the 50% size
const DEPLOY_Q = 3n; // at most 3 quarters of total holdings in the market at once
const STOP = 0.02; // exit a position down 2% from its fill price: caps the drawdown the score multiplies by
const COOLDOWN = 4; // steps to wait after an exit before re-entering the same asset (no fee-paying churn)
const START = 10n ** 12n; // 1 BTC in pBTC
const SCALE = 10n ** 12n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const HOLD = '{"action":"hold"}\n';
const ASSETS = ['ETH', 'SOL', 'RAY'];

interface AssetState {
  closes: number[];
  exact: bigint[];
  deltas: number[];
  deltaSum: number;
  slows: number[];
  gapPrev: number;
  qty: bigint;
  entryPrice: bigint;
  cooldown: number;
  lastClose: bigint;
  pendingBuy: bigint | null;
  pendingSell: { whole: boolean; amount: bigint } | null;
  seen: number;
}

const book = new Map<string, AssetState>();
for (const a of ASSETS) {
  book.set(a, {
    closes: [], exact: [], deltas: [], deltaSum: 0, slows: [], gapPrev: 0,
    qty: 0n, entryPrice: 0n, cooldown: 0, lastClose: 0n, pendingBuy: null, pendingSell: null, seen: 0,
  });
}
let balance = START;
let pendingSpend = 0n;

function sma(v: number[], n: number, end: number): number {
  let s = 0;
  for (let i = end - n; i < end; i++) s += v[i];
  return s / n;
}

function totalHoldings(): bigint {
  let e = balance;
  for (const st of book.values()) {
    if (st.qty > 0n && st.lastClose > 0n) e += (st.qty * st.lastClose) / SCALE;
  }
  return e;
}

/** BTC now deployed in positions (pending buys included via reserved spend is handled by the caller). */
function deployed(): bigint {
  let d = 0n;
  for (const st of book.values()) {
    if (st.qty > 0n && st.lastClose > 0n) d += (st.qty * st.lastClose) / SCALE;
  }
  return d;
}

function mean(v: number[]): number {
  let s = 0;
  for (const x of v) s += x;
  return s / v.length;
}

/** Fill any order waiting on this asset at its fresh open, exactly as the harness fills: before deciding. */
function fill(st: AssetState, open: bigint): void {
  if (st.pendingBuy !== null) {
    const net = (st.pendingBuy * FEE_NUM) / FEE_DEN;
    const qty = (net * SCALE) / open;
    balance -= st.pendingBuy;
    pendingSpend -= st.pendingBuy;
    if (qty > 0n) {
      st.qty += qty;
      st.entryPrice = open;
    }
    st.pendingBuy = null;
  }
  if (st.pendingSell !== null) {
    let amt = st.pendingSell.whole || st.pendingSell.amount > st.qty ? st.qty : st.pendingSell.amount;
    const proceeds = (((amt * open) / SCALE) * FEE_NUM) / FEE_DEN;
    balance += proceeds;
    st.qty -= amt;
    if (st.qty === 0n) st.cooldown = COOLDOWN;
    st.pendingSell = null;
  }
}

function decide(st: AssetState, line: { open: bigint; close: bigint }): string {
  const prev = st.closes.length > 0 ? st.closes[st.closes.length - 1] : 0;
  if (prev > 0) {
    const d = Math.abs(Number(line.close) / Number(st.lastClose) - 1);
    st.deltas.push(d);
    st.deltaSum += d;
    if (st.deltas.length > NOISE_N) st.deltaSum -= st.deltas.shift() as number;
  }
  st.closes.push(Number(line.close) / 1e12);
  st.exact.push(line.close);
  st.lastClose = line.close;
  if (st.cooldown > 0) st.cooldown--;
  st.seen++;

  if (st.pendingBuy !== null || st.pendingSell !== null) return HOLD; // wait for the working order to fill
  if (st.closes.length < SLOW + 1) return HOLD; // no average yet

  const end = st.closes.length;
  const fast = sma(st.closes, FAST, end);
  const slow = sma(st.closes, SLOW, end);
  st.slows.push(slow);
  const gap = (fast - slow) / slow;
  const noise = st.deltaSum / Math.max(1, st.deltas.length);
  const gate = Math.max(noise, GATE_MIN);
  const slowPast = st.slows.length > TREND ? st.slows[st.slows.length - 1 - TREND] : slow;
  const rising = slow > slowPast;
  const falling = slow < slowPast;
  const up = gap > 0 && gap >= gate && gap >= ENTRY_MIN && rising;
  const down = -gap >= gate && falling;
  st.gapPrev = gap;

  // Exits: a confirmed trend flip while the position is losing, or the −2% stop. A winner is never
  // exited on noise — it rides until the trend call turns against it or the harness closes it out.
  if (st.qty > 0n) {
    const pnl = Number((line.close * SCALE) / st.entryPrice) / 1e12 - 1;
    if ((down && pnl < 0) || pnl <= -STOP) {
      st.pendingSell = { whole: true, amount: 0n };
      return '{"action":"sell","pct":100}\n';
    }
  } else if (up && st.cooldown === 0) {
    // Fee-aware entry: the gap has cleared both the asset's noise floor and ENTRY_MIN (a real trend,
    // worth many times the 0.3% fee), and the slow average confirms it. 50% only for a strong gap on a
    // calm asset; never more than three quarters of E deployed at once.
    const e = totalHoldings();
    const pct = gap >= STRONG && noise < VOL_CAP ? 50 : 25;
    const spend = (e * BigInt(pct)) / 100n;
    if (spend <= balance - pendingSpend && deployed() + pendingSpend + spend <= (e * DEPLOY_Q) / 4n) {
      st.pendingBuy = spend;
      pendingSpend += spend;
      return `{"action":"buy","pct":${pct}}\n`;
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

// Backpressure gate, armed only when a write actually blocks: a stale 'drain' listener would pile up
// (and its MaxListeners warning would land on stderr, which the run caps at 1 MiB).
let gate: { promise: Promise<void>; resolve: () => void } | null = null;

for await (const line of stdinLines()) {
  let out = HOLD;
  if (line.length > 0) {
    try {
      const c = JSON.parse(line) as { asset?: string; open?: string; close?: string };
      const st = typeof c.asset === 'string' ? book.get(c.asset) : undefined;
      if (st && typeof c.open === 'string' && typeof c.close === 'string') {
        const open = BigInt(c.open);
        const close = BigInt(c.close);
        fill(st, open);
        out = decide(st, { open, close });
      }
    } catch {
      out = HOLD;
    }
  }
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(out)) {
    gate ??= Promise.withResolvers<void>();
    process.stdout.once('drain', gate.resolve);
    await gate.promise;
    gate = null;
  }
}
