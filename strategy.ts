// Pump.fun Replay Sprint — selective breakout rider.
//
// Idea: most pump.fun curves bleed out, so the bot does nothing most of the
// time. It buys only a curve that is already several minutes old, has real
// reserves, and is breaking out on broad, accelerating buy flow — several
// distinct wallets buying, price up over a six-minute window and sitting near
// its window high, with no single wallet dominating the flow. One fixed small
// stake per coin (0.12 SOL), at most four positions at once, and every
// position is sold whole on the first of a take-profit, a tight stop-loss, a
// trailing stop once it is up, a fade exit when sell flow takes over, a
// big-sell exit, or a time limit. No pyramiding into losers: a coin that
// stops qualifying is never chased, and a coin is entered at most twice.
//
// The guardrail (a round trip of at least 0.01 SOL on each of at least 20
// coins, max drawdown 50%) is met by the main strategy's own rotation; tiny
// probe round trips (0.012 SOL) only fill in if the fill/coin pace ever lags.
//
// Deterministic by construction: no clock, no environment, no randomness.
// Every decision uses only trades, marks and fills from batches already
// received; iteration is over insertion-ordered maps fed by the batch stream.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from "./vendor/makefun-bot.ts";

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS = 10_000n;
// Curve fees on a trade: protocol 95 bps + creator 30 bps.
const CURVE_FEE_BPS = 125n;

const P = {
  /** Entry lookback window, in slots (~0.4 s each, so 900 ~= 6 minutes). */
  windowSlots: 900,
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: 1.5,
  /** Buy trades in the window. */
  minBuys: 8,
  /** Distinct buying wallets in the window. */
  minBuyers: 8,
  /** Buys must be at least this share of window volume (SOL). */
  minBuyShare: 0.6,
  /** Price rise over the window, as a fraction: buy only 8%..60%. */
  minRise: 0.08,
  maxRise: 0.6,
  /** Price now must be at least this share of the window high. */
  nearHigh: 0.93,
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: 0.4,
  /** Largest three wallets' combined share of the window's buy SOL. */
  maxTop3Share: 0.6,
  /** Largest single buy trade's share of the window's buy SOL. */
  maxSingleTradeShare: 0.3,
  /** Curve age at entry, in slots: 600 (~4 min) to 7200 (~48 min). */
  minAgeSlots: 600,
  maxAgeSlots: 7200,
  /** Real SOL reserves at entry must sit inside this band. */
  minRealSol: 8,
  maxRealSol: 60,
  /** SOL staked per position (one buy, no adds). */
  stakeSol: 0.12,
  /** Slippage allowed on buys (bps). Sells always go out at 10000. */
  buySlipBps: 1000,
  /** Exits, as fractions of cost / peak value. */
  takeProfit: 0.25,
  stopLoss: 0.04,
  trailArm: 0.1,
  trailGiveback: 0.08,
  /** Exit after this many slots held (~6 minutes). */
  maxHoldSlots: 900,
  /** Fresh-momentum window (slots) and what it must show: the breakout must
   * still be running right now, not 400 slots ago. */
  freshWindowSlots: 150,
  minFreshNetSol: 0.25,
  minFreshRise: 0.02,

  /** Fade exit: sell when underwater and net SOL over this window is below -fadeNetSol. */
  fadeWindowSlots: 300,
  fadeNetSol: 0.5,
  /** Exit at once on any single recorded sell of at least this many SOL. */
  bigSellSol: 2.0,
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: 1200,
  /** Most entries per curve over the whole run: one — a coin that already
   * stopped the bot out once is not re-chased. */
  maxEntriesPerCurve: 1,
  /** Most main positions open at once (the 5th slot is kept for probes). */
  maxMain: 4,
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: 2.5,
  /** Guardrail pacing targets over the 24 h window. */
  targetCoins: 30,
  targetFills: 200,
  paceSecs: 86400,
  probeSol: 0.012,
  maxProbes: 1,
};

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  /** SOL moved, as a float (signal math only). */
  sol: number;
  user: string;
  /** Price (virtual SOL per token) right after this trade. */
  price: number;
}

interface Tape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  /** Best close value seen (lamports), for the trailing stop. */
  peakValue: bigint;
  exiting: boolean;
}

/** What selling `tokens` against (vq, vt) would pay, curve fee deducted. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** Mints ever probed: a probe is a one-off fee, never repeated on a loser. */
  const probedEver = new Set<Pubkey>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keepSlots = Math.max(P.windowSlots, P.fadeWindowSlots) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.isBuy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, realSol: number): boolean => {
    if (realSol < P.minRealSol || realSol > P.maxRealSol) return false;
    if (t.createdSlot === null) return false;
    const age = now - t.createdSlot;
    if (age < P.minAgeSlots || age > P.maxAgeSlots) return false;
    const from = now - P.windowSlots;
    const mid = now - P.windowSlots / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    let maxBuyTrade = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.isBuy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.isBuy) {
        buySol += tr.sol;
        buys++;
        if (tr.sol > maxBuyTrade) maxBuyTrade = tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < P.minBuys || byUser.size < P.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < P.minNetSol) return false;
    // Fresh momentum: the breakout must still be running in the last
    // freshWindowSlots — net inflow and a rising price right now.
    {
      const freshFrom = now - P.freshWindowSlots;
      let freshNet = 0;
      let freshStart = -1;
      let freshLast = 0;
      for (const tr of t.trades) {
        if (tr.slot <= freshFrom) {
          freshStart = tr.price;
          continue;
        }
        if (freshStart < 0) freshStart = tr.price;
        freshNet += tr.isBuy ? tr.sol : -tr.sol;
        freshLast = tr.price;
      }
      if (freshNet < P.minFreshNetSol) return false;
      if (freshStart <= 0 || freshLast / freshStart - 1 < P.minFreshRise) return false;
    }
    // Acceleration: the newer half of the window must inflow at least as much
    // as the older half, and be positive on its own.
    if (netNew <= 0 || netNew < netOld) return false;
    if (buySol / (buySol + sellSol) < P.minBuyShare) return false;
    if (startPrice <= 0) return false;
    const rise = last / startPrice - 1;
    if (rise < P.minRise || rise > P.maxRise) return false;
    if (last < high * P.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > P.maxBuyerShare * buySol) return false;
    // Anti-rug: a curve whose flow is concentrated in a few wallets (or one
    // whale trade) can be dumped in a single trade — the whole real reserve
    // can vanish before any stop-loss can fire. Skip those.
    const ranked = [...byUser.values()].sort((a, b) => b - a);
    const top3 = (ranked[0] ?? 0) + (ranked[1] ?? 0) + (ranked[2] ?? 0);
    if (top3 > P.maxTop3Share * buySol) return false;
    if (maxBuyTrade > P.maxSingleTradeShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === "filled" && !f.client_id.startsWith("_")) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === "CreateEvent") {
          tapeOf(e.mint).createdSlot = e.slot;
        } else if (e.event === "TradeEvent") {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / 1e9;
          t.trades.push({
            slot: e.slot,
            isBuy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= P.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();

      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
        const mk = marks.get(mint);
        if (mk) return { vq: BigInt(mk.virtual_quote_reserves), vt: BigInt(mk.virtual_token_reserves) };
        const curve = state.curves.get(mint);
        if (!curve) return null;
        return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            tapeOf(mint).lastExitSlot = now;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const r = reservesOf(mint);
        if (r === null) continue;
        const cost = pos.cost_lamports;
        const value = sellValue(pos.token_amount, r.vq, r.vt) - txFee;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value >= (cost * BigInt(Math.round((1 + P.takeProfit) * 100))) / 100n) exit = true;
        if (!exit && value <= (cost * BigInt(Math.round((1 - P.stopLoss) * 100))) / 100n) exit = true;
        if (
          !exit &&
          h.peakValue >= (cost * BigInt(Math.round((1 + P.trailArm) * 100))) / 100n &&
          value <= (h.peakValue * BigInt(Math.round((1 - P.trailGiveback) * 100))) / 100n
        ) {
          exit = true;
        }
        if (!exit && value < cost && flow(tapeOf(mint), now, P.fadeWindowSlots) < -P.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.openedSlot >= P.maxHoldSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === "sell") sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Then entries.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0n;
      for (const [mint, h] of held) {
        const c = state.positions.get(mint)?.cost_lamports ?? 0n;
        void h;
        exposure += c;
      }
      const maxExposure = BigInt(Math.floor(P.maxExposureSol * 1e9));
      const stake = BigInt(Math.floor(P.stakeSol * 1e9));
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || held.size >= P.maxMain) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= P.maxEntriesPerCurve || now - t.lastExitSlot < P.cooldownSlots) continue;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (!entrySignal(t, now, realSol)) continue;
        const capLamports = state.maxBuyLamports(mint);
        let amount = stake;
        if (amount > capLamports) amount = capLamports;
        if (amount > maxExposure - exposure) amount = maxExposure - exposure;
        if (amount > free - txFee) amount = free - txFee;
        if (amount < 10_000_000n) continue;
        orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
        free -= amount + txFee;
        exposure += amount;
        held.set(mint, { openedSlot: now, peakValue: 0n, exiting: false });
        t.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < P.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
        const needCoins = myCoins.size < Math.ceil(P.targetCoins * pace);
        const needFills = myFills < Math.ceil(P.targetFills * pace);
        if (needCoins || needFills) {
          const probe = BigInt(Math.floor(P.probeSol * 1e9));
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= P.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || probedEver.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            // The 1%-of-reserve cap must admit the probe with room to spare.
            if (state.maxBuyLamports(mint) < (probe * 3n) / 2n) continue;
            if (free < probe + 2n * txFee) break;
            orders.push({ side: "buy", mint, quote_lamports: probe, max_slippage_bps: P.buySlipBps });
            probes.add(mint);
            probedEver.add(mint);
            free -= probe + txFee;
          }
        }
      }
      return orders;
    },
  };
}
