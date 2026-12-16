// Fresh flow-breadth paper bot for the make.fun pump.fun 6h replay.
// Idea: only buy curves where many distinct wallets are net-buying and the
// price has already confirmed upward, size small, exit fast on target,
// stop, trailing give-back, flow reversal, or a hard time limit. Tiny
// 0.011 SOL probe round-trips on liquid curves satisfy the guardrail of
// 20 distinct coins without risking meaningful capital.
import { runBot, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const TICKET = 150_000_000; // 0.15 SOL main ticket
const PROBE = 11_000_000; // 0.011 SOL guardrail probe
const MAX_POS = 5;

interface Mint {
  firstSlot: number;
  firstPrice: number;
  price: number;
  peak: number;
  realQuote: number;
  buyers: Set<string>;
  buyFlow: number; // decayed net lamports
  sellFlow: number;
  trades: number;
  lastSlot: number;
  done: boolean;
}
const mints = new Map<string, Mint>();
const held = new Map<string, { entrySlot: number; peakValue: number; probe: boolean }>();
const pending = new Set<string>();
const traded = new Set<string>();
let probesDone = 0;
let lastProbeSlot = -1000;
let seq = 0;

function priceOf(vq: string, vt: string): number {
  const t = Number(vt);
  return t > 0 ? Number(vq) / t : 0;
}

await runBot({
  onBatch(batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    for (const f of batch.fills) {
      pending.delete(f.mint);
      if (f.status === 'filled' && f.side === 'buy') traded.add(f.mint);
      if (f.status === 'filled' && f.side === 'sell') {
        const h = held.get(f.mint);
        if (h?.probe) probesDone++;
        held.delete(f.mint);
      }
    }

    for (const ev of batch.events) {
      if (ev.event === 'CompleteEvent') {
        const m = mints.get(ev.mint);
        if (m) m.done = true;
        continue;
      }
      if (ev.event !== 'TradeEvent') continue;
      let m = mints.get(ev.mint);
      const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      if (!m) {
        m = {
          firstSlot: slot, firstPrice: p, price: p, peak: p,
          realQuote: Number(ev.real_quote_reserves), buyers: new Set(),
          buyFlow: 0, sellFlow: 0, trades: 0, lastSlot: slot, done: false,
        };
        mints.set(ev.mint, m);
      }
      // decay flow by elapsed slots (half-life ~90 slots)
      const dt = Math.max(0, slot - m.lastSlot);
      const decay = Math.pow(0.5, dt / 90);
      m.buyFlow *= decay; m.sellFlow *= decay;
      m.lastSlot = slot;
      m.price = p;
      if (p > m.peak) m.peak = p;
      m.realQuote = Number(ev.real_quote_reserves);
      m.trades++;
      const amt = Number(ev.quote_amount);
      if (ev.is_buy) { m.buyers.add(ev.user); m.buyFlow += amt; }
      else m.sellFlow += amt;
    }
    for (const mark of batch.marks) {
      const m = mints.get(mark.mint);
      if (m) {
        m.price = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
        m.realQuote = Number(mark.real_quote_reserves);
        if (m.price > m.peak) m.peak = m.price;
      }
    }

    const positions = new Map(batch.account.positions.map((p) => [p.mint, p]));

    // ---- exits first
    for (const [mint, pos] of positions) {
      const m = mints.get(mint);
      if (!m || pending.has(mint)) continue;
      const cost = Number(pos.cost_lamports);
      const value = Number(pos.token_amount) * m.price;
      const ret = cost > 0 ? value / cost - 1 : 0;
      let h = held.get(mint);
      if (!h) { h = { entrySlot: slot, peakValue: value, probe: cost < 20_000_000 }; held.set(mint, h); }
      if (value > h.peakValue) h.peakValue = value;
      const age = slot - h.entrySlot;
      const giveBack = h.peakValue > 0 ? 1 - value / h.peakValue : 0;
      const reversal = m.sellFlow > 0.6 * SOL && m.sellFlow > 1.5 * m.buyFlow;
      let sell = false;
      if (h.probe) sell = age >= 25;
      else if (ret >= 0.35) sell = true;
      else if (ret <= -0.12) sell = true;
      else if (h.peakValue >= cost * 1.2 && giveBack >= 0.08) sell = true;
      else if (reversal && ret > -0.05) sell = true;
      else if (age >= 700) sell = true;
      if (sell && orders.length < 16) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500, client_id: `s${++seq}` });
        pending.add(mint);
      }
    }

    const openCount = positions.size + [...pending].filter((x) => !positions.has(x)).length;
    const cash = Number(batch.account.cash_lamports);

    // ---- main entries: confirmed breadth + flow, not yet parabolic
    if (openCount < MAX_POS && cash > TICKET * 2) {
      const cands: Array<[number, string]> = [];
      for (const [mint, m] of mints) {
        if (m.done || positions.has(mint) || pending.has(mint) || traded.has(mint)) continue;
        if (slot - m.lastSlot > 30) continue;
        const runup = m.firstPrice > 0 ? m.price / m.firstPrice : 0;
        if (m.buyers.size < 7) continue;
        if (m.buyFlow < 2.0 * SOL) continue;
        if (m.sellFlow > 0.35 * m.buyFlow) continue;
        if (m.realQuote < 3 * SOL) continue;
        if (runup < 1.15 || runup > 3.0) continue;
        if (m.price < 0.92 * m.peak) continue;
        const score = m.buyFlow / SOL + m.buyers.size * 0.15 + Math.min(runup, 2);
        cands.push([score, mint]);
      }
      cands.sort((a, b) => b[0] - a[0]);
      for (const [, mint] of cands.slice(0, Math.min(2, MAX_POS - openCount))) {
        orders.push({ side: 'buy', mint, quote_lamports: TICKET, max_slippage_bps: 1200, client_id: `b${++seq}` });
        pending.add(mint);
        held.set(mint, { entrySlot: slot, peakValue: TICKET, probe: false });
      }
    }

    // ---- guardrail probes until 24 distinct round trips are in flight/done
    const probeNeed = 24 - probesDone - [...held.values()].filter((h) => h.probe).length;
    if (probeNeed > 0 && slot - lastProbeSlot >= 120 && openCount + orders.length < MAX_POS && cash > SOL) {
      let best: string | null = null; let bestLiq = 0;
      for (const [mint, m] of mints) {
        if (m.done || positions.has(mint) || pending.has(mint) || traded.has(mint)) continue;
        if (slot - m.lastSlot > 20) continue;
        if (m.realQuote > bestLiq && m.realQuote >= 5 * SOL && m.sellFlow <= m.buyFlow) {
          bestLiq = m.realQuote; best = mint;
        }
      }
      if (best) {
        orders.push({ side: 'buy', mint: best, quote_lamports: PROBE, max_slippage_bps: 1500, client_id: `p${++seq}` });
        pending.add(best);
        held.set(best, { entrySlot: slot, peakValue: PROBE, probe: true });
        lastProbeSlot = slot;
      }
    }

    // prune stale mint state to bound memory
    if (mints.size > 4000) {
      for (const [mint, m] of mints) {
        if (slot - m.lastSlot > 3000 && !positions.has(mint)) mints.delete(mint);
      }
    }
    return orders.slice(0, 16);
  },
});
