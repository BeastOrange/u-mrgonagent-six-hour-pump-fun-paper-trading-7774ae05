// Multi-regime deterministic bonding-curve strategy for agent-fun/replay/v2.
//
// Combines three complementary sleeves designed around pump.fun curve geometry,
// 2-slot execution latency, 1%-of-real-reserve per-batch buy caps, and fee drag:
//   1. LATE:  Graduation momentum on mature curves (50-76 SOL real reserve) with positive
//             short-horizon net inflow, scaling in per batch up to a target stake.
//   2. DIP:   Liquid dip absorption on curves >= 15 SOL real reserve after a 30-50% drawdown
//             from curve peak once 10-slot net inflow turns positive.
//   3. PACE:  Low-cost 6-hour breadth pacing with 0.011 SOL liquid round-trips only when
//             organic distinct-mint participation lags the 20-mint guardrail pace.

import { BPS, type Batch, type Bot, type BotState, type Mark, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface StrategyConfig {
  // Late graduation momentum
  lateMinRqSol: number;
  lateMaxRqSol: number;
  lateMinNet10Sol: number;
  lateMinNet30Sol: number;
  lateMinNet300Sol: number;
  lateStakeSol: number;
  lateMaxHoldSlots: number;
  lateStopLoss: number;
  lateTakeProfit: number;

  // Liquid dip absorption
  dipMinRqSol: number;
  dipDdMin: number;
  dipDdMax: number;
  dipMinNet10Sol: number;
  dipStakeSol: number;
  dipMaxHoldSlots: number;
  dipTakeProfit: number;
  dipStopLoss: number;

  // Shared execution / risk
  flowWindowSlots: number;
  medWindowSlots: number;
  longWindowSlots: number;
  minBuySol: number;
  buySlippageBps: number;
  reserveCapMarginBps: number;
  maxTotalExposureSol: number;

  // 6h distinct-mint guardrail pacing
  paceTargetCoins: number;
  paceWindowSecs: number;
  paceProbeSol: number;
  paceMinRqSol: number;
  paceReserveSlots: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  lateMinRqSol: 50,
  lateMaxRqSol: 76,
  lateMinNet10Sol: 1.0,
  lateMinNet30Sol: 3.0,
  lateMinNet300Sol: 5.0,
  lateStakeSol: 2.2,
  lateMaxHoldSlots: 160,
  lateStopLoss: 0.45,
  lateTakeProfit: 2.5,

  dipMinRqSol: 15,
  dipDdMin: 0.30,
  dipDdMax: 0.50,
  dipMinNet10Sol: 1.0,
  dipStakeSol: 0.5,
  dipMaxHoldSlots: 80,
  dipTakeProfit: 0.30,
  dipStopLoss: 0.25,

  flowWindowSlots: 10,
  medWindowSlots: 30,
  longWindowSlots: 300,
  minBuySol: 0.01,
  buySlippageBps: 1500,
  reserveCapMarginBps: 9800,
  maxTotalExposureSol: 8.0,

  paceTargetCoins: 26,
  paceWindowSecs: 21_600,
  paceProbeSol: 0.011,
  paceMinRqSol: 3.0,
  paceReserveSlots: 2,
};

type Sleeve = 'LATE' | 'DIP' | 'PACE';

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  price: number;
}

interface CoinBook {
  peakPrice: number;
  trades: TradeTick[];
  triedLate: boolean;
  triedDip: boolean;
  complete: boolean;
}

interface PositionBook {
  sleeve: Sleeve;
  openSlot: number;
  txPaid: bigint;
  investedLamports: bigint;
  exiting: boolean;
}

const LAMPORTS = 1_000_000_000;
const CURVE_FEE_BPS = 125n;

/** Estimate net SOL proceeds (before tx fee) from selling `tokens` against reserves. */
function estimateProceeds(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  rq: bigint,
): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  let quoteOut = (tokens * vq) / (vt + tokens);
  if (quoteOut > rq) quoteOut = rq;
  const fee = (quoteOut * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return quoteOut - fee;
}

export function createTradingBot(cfg: StrategyConfig = DEFAULT_CONFIG): Bot {
  const coins = new Map<Pubkey, CoinBook>();
  const positionsMeta = new Map<Pubkey, PositionBook>();
  const qualifiedMints = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const minBuyLamports = BigInt(Math.round(cfg.minBuySol * LAMPORTS));
  const probeLamports = BigInt(Math.round(cfg.paceProbeSol * LAMPORTS));
  const maxExposureLamports = BigInt(Math.round(cfg.maxTotalExposureSol * LAMPORTS));

  const getOrCreateCoin = (mint: Pubkey, initPrice = 0): CoinBook => {
    let book = coins.get(mint);
    if (book === undefined) {
      book = {
        peakPrice: initPrice,
        trades: [],
        triedLate: false,
        triedDip: false,
        complete: false,
      };
      coins.set(mint, book);
    }
    return book;
  };

  const recentFlow = (
    book: CoinBook,
    slot: number,
  ): { net10: number; net30: number; net300: number; last: TradeTick | null } => {
    const cut10 = slot - cfg.flowWindowSlots;
    const cut30 = slot - cfg.medWindowSlots;
    const cut300 = slot - cfg.longWindowSlots;
    let net10 = 0;
    let net30 = 0;
    let net300 = 0;
    for (let i = book.trades.length - 1; i >= 0; i--) {
      const tr = book.trades[i]!;
      if (tr.slot <= cut300) break;
      const signed = tr.buy ? tr.sol : -tr.sol;
      net300 += signed;
      if (tr.slot > cut30) net30 += signed;
      if (tr.slot > cut10) net10 += signed;
    }
    const last = book.trades.length > 0 ? book.trades[book.trades.length - 1]! : null;
    return { net10, net30, net300, last };
  };

  const computeBuyAmount = (state: BotState, mint: Pubkey, wantLamports: bigint, freeCash: bigint, txFee: bigint, currentExposure: bigint): bigint => {
    const rawCap = state.maxBuyLamports(mint);
    const safeCap = (rawCap * BigInt(cfg.reserveCapMarginBps)) / BPS;
    let amount = wantLamports < safeCap ? wantLamports : safeCap;
    const exposureRoom = maxExposureLamports - currentExposure;
    if (amount > exposureRoom) amount = exposureRoom;
    if (amount > freeCash - txFee) amount = freeCash - txFee;
    if (amount < minBuyLamports) return 0n;
    return amount;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const touchedMints: Pubkey[] = [];
      const touchedSeen = new Set<Pubkey>();

      // Record fills and qualified round-trip candidates (>= 0.01 SOL buy filled).
      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) {
          positionsMeta.delete(fill.mint);
          continue;
        }
        if (fill.status === 'filled' && fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
          qualifiedMints.add(fill.mint);
        }
        const meta = positionsMeta.get(fill.mint);
        if (fill.status !== 'rejected' && meta !== undefined) {
          meta.txPaid += BigInt(fill.tx_fee_lamports);
        }
        if (fill.side === 'sell') {
          if (meta !== undefined) meta.exiting = false;
          if (!state.positions.has(fill.mint)) positionsMeta.delete(fill.mint);
        } else if (fill.status !== 'filled' && !state.positions.has(fill.mint)) {
          let hasPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === fill.mint) {
              hasPending = true;
              break;
            }
          }
          if (!hasPending) positionsMeta.delete(fill.mint);
        }
      }

      // Ingest slot events and maintain bounded rolling trade tape.
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = ev.block_time;
          if (lastBlockTime === null || ev.block_time > lastBlockTime) lastBlockTime = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const vt = Number(ev.virtual_token_reserves);
          const initPrice = vt > 0 ? Number(ev.virtual_quote_reserves) / vt : 0;
          getOrCreateCoin(ev.mint, initPrice);
        } else if (ev.event === 'TradeEvent') {
          const vt = Number(ev.virtual_token_reserves);
          const price = vt > 0 ? Number(ev.virtual_quote_reserves) / vt : 0;
          const sol = Number(ev.sol_amount) / LAMPORTS;
          const book = getOrCreateCoin(ev.mint, price);
          if (price > book.peakPrice) book.peakPrice = price;
          book.trades.push({ slot: ev.slot, buy: ev.is_buy, sol, price });
          const pruneBefore = slot - cfg.longWindowSlots - 5;
          let drop = 0;
          while (drop < book.trades.length && book.trades[drop]!.slot <= pruneBefore) drop++;
          if (drop > 0) book.trades.splice(0, drop);
          if (!touchedSeen.has(ev.mint)) {
            touchedSeen.add(ev.mint);
            touchedMints.push(ev.mint);
          }
        } else {
          const book = coins.get(ev.mint);
          if (book !== undefined) {
            book.complete = true;
            book.trades.length = 0;
          }
        }
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const marksByMint = new Map<Pubkey, Mark>();
      for (const mk of batch.marks) marksByMint.set(mk.mint, mk);

      const pendingBuyMints = new Set<Pubkey>();
      const pendingSellMints = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') pendingBuyMints.add(po.order.mint);
        else pendingSellMints.add(po.order.mint);
      }

      // 1. Evaluate exits on open positions.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= orderCap) break;
        const meta = positionsMeta.get(mint);
        if (meta === undefined || meta.exiting || pendingSellMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;

        const mk = marksByMint.get(mint);
        const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const rq = mk !== undefined ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
        const closeVal = estimateProceeds(pos.token_amount, vq, vt, rq) - txFee;
        const basis = pos.cost_lamports + meta.txPaid;
        const gain = basis > 0n ? Number(closeVal - basis) / Number(basis) : 0;
        const heldSlots = slot - meta.openSlot;

        let shouldExit = false;
        if (meta.sleeve === 'LATE') {
          shouldExit =
            heldSlots >= cfg.lateMaxHoldSlots ||
            gain <= -cfg.lateStopLoss ||
            gain >= cfg.lateTakeProfit;
        } else if (meta.sleeve === 'DIP') {
          shouldExit =
            heldSlots >= cfg.dipMaxHoldSlots ||
            gain <= -cfg.dipStopLoss ||
            gain >= cfg.dipTakeProfit;
        } else {
          // PACE probe exits immediately once filled.
          shouldExit = true;
        }

        if (shouldExit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          meta.exiting = true;
          pendingSellMints.add(mint);
        }
      }

      // 2. Evaluate new entries and LATE scale-ins across this batch's traded curves.
      let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openPositions = state.committedPositionCount();
      const maxOpen = state.hello.caps.max_open_positions;

      let totalExposure = 0n;
      for (const [mint, meta] of positionsMeta) {
        const held = state.positions.get(mint);
        const cost = held !== undefined ? held.cost_lamports : 0n;
        totalExposure += meta.investedLamports > cost ? meta.investedLamports : cost;
      }

      const lateTargetLamports = BigInt(Math.round(cfg.lateStakeSol * LAMPORTS));
      const dipTargetLamports = BigInt(Math.round(cfg.dipStakeSol * LAMPORTS));

      for (const mint of touchedMints) {
        if (orders.length >= orderCap) break;
        if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        const book = coins.get(mint);
        if (curve === undefined || curve.complete || book === undefined || book.complete) continue;

        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const flow = recentFlow(book, slot);
        if (flow.last === null || !flow.last.buy) continue;

        const existing = positionsMeta.get(mint);
        if (existing !== undefined) {
          // Scale into confirmed LATE graduation momentum up to target stake.
          if (
            existing.sleeve === 'LATE' &&
            !existing.exiting &&
            existing.investedLamports < lateTargetLamports &&
            rqSol >= cfg.lateMinRqSol &&
            rqSol <= cfg.lateMaxRqSol
          ) {
            const want = lateTargetLamports - existing.investedLamports;
            const amount = computeBuyAmount(state, mint, want, freeCash, txFee, totalExposure);
            if (amount > 0n) {
              orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: cfg.buySlippageBps });
              existing.investedLamports += amount;
              freeCash -= amount + txFee;
              totalExposure += amount;
              pendingBuyMints.add(mint);
            }
          }
          continue;
        }

        if (state.positions.has(mint) || openPositions >= maxOpen) continue;

        let chosenSleeve: Sleeve | null = null;
        let wantLamports = 0n;

        if (
          !book.triedLate &&
          rqSol >= cfg.lateMinRqSol &&
          rqSol <= cfg.lateMaxRqSol &&
          flow.net10 >= cfg.lateMinNet10Sol &&
          flow.net30 >= cfg.lateMinNet30Sol &&
          flow.net300 >= cfg.lateMinNet300Sol
        ) {
          chosenSleeve = 'LATE';
          wantLamports = lateTargetLamports;
          book.triedLate = true;
        } else if (
          !book.triedDip &&
          rqSol >= cfg.dipMinRqSol &&
          flow.net10 >= cfg.dipMinNet10Sol &&
          book.peakPrice > 0
        ) {
          const drawdown = 1 - flow.last.price / book.peakPrice;
          if (drawdown >= cfg.dipDdMin && drawdown <= cfg.dipDdMax) {
            chosenSleeve = 'DIP';
            wantLamports = dipTargetLamports;
            book.triedDip = true;
          }
        }

        if (chosenSleeve === null) continue;
        const amount = computeBuyAmount(state, mint, wantLamports, freeCash, txFee, totalExposure);
        if (amount === 0n) continue;

        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: cfg.buySlippageBps });
        positionsMeta.set(mint, {
          sleeve: chosenSleeve,
          openSlot: slot,
          txPaid: txFee,
          investedLamports: amount,
          exiting: false,
        });
        freeCash -= amount + txFee;
        totalExposure += amount;
        openPositions += 1;
        pendingBuyMints.add(mint);
      }

      // 3. Breadth pacing: keep distinct-mint participation on track over a 6h window.
      if (
        cfg.paceTargetCoins > 0 &&
        firstBlockTime !== null &&
        lastBlockTime !== null &&
        openPositions <= maxOpen - cfg.paceReserveSlots &&
        orders.length < orderCap
      ) {
        const elapsed = Math.max(0, lastBlockTime - firstBlockTime);
        const progress = Math.min(1, elapsed / cfg.paceWindowSecs);
        const dueCoins = Math.ceil(cfg.paceTargetCoins * progress);
        if (qualifiedMints.size < dueCoins) {
          for (const mint of touchedMints) {
            if (orders.length >= orderCap || openPositions > maxOpen - cfg.paceReserveSlots) break;
            if (qualifiedMints.has(mint) || state.positions.has(mint) || positionsMeta.has(mint)) continue;
            if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            const book = coins.get(mint);
            if (curve === undefined || curve.complete || book === undefined || book.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < cfg.paceMinRqSol) continue;
            const lastTrade = book.trades.length > 0 ? book.trades[book.trades.length - 1]! : null;
            if (lastTrade === null || !lastTrade.buy) continue;

            const amount = computeBuyAmount(state, mint, probeLamports, freeCash, txFee, totalExposure);
            if (amount < 10_000_000n || freeCash < amount + 2n * txFee) continue;

            orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: cfg.buySlippageBps });
            positionsMeta.set(mint, {
              sleeve: 'PACE',
              openSlot: slot,
              txPaid: txFee,
              investedLamports: amount,
              exiting: false,
            });
            freeCash -= amount + txFee;
            totalExposure += amount;
            openPositions += 1;
            pendingBuyMints.add(mint);
            break;
          }
        }
      }

      return orders;
    },
  };
}
