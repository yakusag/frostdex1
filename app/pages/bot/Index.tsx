import {
  useState,
  useCallback,
  useEffect,
  useRef,
  lazy,
  Suspense,
} from "react";
import { useNavigate } from "react-router-dom";
import {
  useAccount,
  useCollateral,
  useLeverageBySymbol,
  useMaxLeverage,
  useMarkPrice,
  useOrderEntry,
  useSymbolInfo,
  useSymbolLeverage,
  useSymbolsInfo,
} from "@orderly.network/hooks";
import { OrderSide, OrderType } from "@orderly.network/types";
import type { Candle } from "@/components/BotChart";
import {
  BOT_MAINTENANCE_MARGIN_RATE,
  BOT_TAKER_FEE_RATE,
  computeATR,
  getDcaIntervalMs,
  getBasePrecisionFromTick,
  getLongLiquidationPrice,
  getRemainingBotBudget,
  getGridDecision,
  getDcaDecision,
  getRotationDecision,
  getTrendDecision,
  getSniperAlert,
  getSignalDecision,
  normalizeSimulationLeverage,
} from "@/utils/bot-strategy";
import {
  costAwareStopDistance,
  parseFramePreference,
  resolveFrame,
  type FramePreference,
} from "@/utils/frames";
import {
  computeRiskSizedNotional,
  getDcaExecutionMarginBudget,
  getEffectiveLeverage,
  getOrderQuantityForNotional,
} from "@/utils/sizing";
import type { SniperAlert } from "@/utils/bot-strategy";
import {
  getLastClosedTrendCandleIndex,
  normalizeTrendParameter,
} from "@/utils/trend-strategy";

const BotBacktest = lazy(() => import("@/components/BotBacktest"));

type BotStrategy = "rotation" | "grid" | "dca" | "signal" | "trend" | "sniper";
type BotStatus = "running" | "stopped" | "paused";

interface SniperMarketSnapshot {
  alerts: SniperAlert[];
  marketsScanned: number;
  candleTime: number;
}

interface BotConfig {
  id: string;
  name: string;
  strategy: BotStrategy;
  symbol: string;
  investment: number;
  status: BotStatus;
  pnl: number;
  pnlPct: number;
  trades: number;
  createdAt: number;
  params: Record<string, string | number>;
  liveMode: boolean;
  realizedPnl?: number;
  position?: BotPosition | null;
  dcaLastBuyAt?: number;
  markPrice?: number;
  paperPosition?: ManagedPosition | null;
  paperRealizedPnl?: number;
  paperLastCandle?: number;
  marketDataStatus?: "ready" | "unavailable";
  sniperAlert?: SniperAlert | null;
  sniperLastCandle?: number;
  sniperMarketCount?: number;
  rotationScore?: number;
}

interface BotPosition {
  entryPrice: number;
  quantity: number;
}

interface BotPerformance {
  pnl: number;
  realizedPnl: number;
  position: BotPosition | null;
  markPrice: number;
}

interface TradeLog {
  id: string;
  botId: string;
  side: "BUY" | "SELL";
  symbol: string;
  qty: number;
  price: number;
  ts: number;
  live?: boolean;
  orderId?: string;
}

interface PendingOrder {
  botId: string;
  symbol: string;
  side: "BUY" | "SELL";
  qty: string;
  triggerPrice: number;
  leverage: number;
  position?: ManagedPosition;
}

// 5-minute history is fetched and aggregated into the entry frame (5m / 15m / 1h); 80h covers 60+ closed 1h candles.
const FRAME_HISTORY_SECONDS = 80 * 60 * 60;

interface SymbolOrderRules {
  base_dp: number;
  base_tick: number;
  base_min: number;
  min_notional: number;
}

interface ManagedPosition {
  qty: number;
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
}

function isValidSymbolOrderRules(value: unknown): value is SymbolOrderRules {
  if (!value || typeof value !== "object") return false;
  const rules = value as Record<string, unknown>;
  return Number.isFinite(Number(rules.base_dp)) &&
    Number.isFinite(Number(rules.base_tick)) && Number(rules.base_tick) > 0 &&
    Number.isFinite(Number(rules.base_min)) && Number(rules.base_min) >= 0 &&
    Number.isFinite(Number(rules.min_notional)) && Number(rules.min_notional) >= 0;
}

function normalizeSymbolOrderRules(value: unknown): SymbolOrderRules | undefined {
  if (!value || typeof value !== "object") return undefined;
  const rules = value as Record<string, unknown>;
  const baseTick = Number(rules.base_tick);
  const suppliedPrecision = Number(rules.base_dp);
  const baseDp = Number.isFinite(suppliedPrecision) && suppliedPrecision >= 0
    ? suppliedPrecision
    : getBasePrecisionFromTick(baseTick);
  const normalized = {
    base_dp: baseDp,
    base_tick: baseTick,
    base_min: Number(rules.base_min),
    min_notional: Number(rules.min_notional),
  };
  return isValidSymbolOrderRules(normalized) ? normalized : undefined;
}

function useOrderlySymbolRules(
  symbol: string,
  sdkRules?: Partial<SymbolOrderRules>,
): SymbolOrderRules | undefined {
  const [apiRules, setApiRules] = useState<SymbolOrderRules | undefined>();
  const normalizedSdkRules = normalizeSymbolOrderRules(sdkRules);

  useEffect(() => {
    if (normalizedSdkRules) {
      setApiRules(undefined);
      return;
    }

    let active = true;
    let fetching = false;
    const loadRules = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const response = await fetch(
          `https://api.orderly.org/v1/public/info/${encodeURIComponent(symbol)}`,
          { cache: "no-store" },
        );
        if (!response.ok) {
          throw new Error(`Orderly rules unavailable (${response.status})`);
        }
        const body = (await response.json()) as {
          data?: unknown;
          success?: boolean;
        };
        const data = body.data ?? body;
        const record = data && typeof data === "object"
          ? data as Record<string, unknown>
          : {};
        const candidate = Array.isArray(record.rows)
          ? record.rows[0]
          : record.info && typeof record.info === "object"
            ? record.info
            : record;
        const normalizedRules = normalizeSymbolOrderRules(candidate);
        if (!normalizedRules) {
          throw new Error("Orderly returned incomplete order rules");
        }
        if (active) setApiRules(normalizedRules);
      } catch (error) {
        if (active) {
          console.warn(`FrostDex could not load order rules for ${symbol}:`, error);
        }
      } finally {
        fetching = false;
      }
    };

    setApiRules(undefined);
    void loadRules();
    const interval = window.setInterval(() => void loadRules(), 60_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [
    symbol,
    sdkRules?.base_dp,
    sdkRules?.base_tick,
    sdkRules?.base_min,
    sdkRules?.min_notional,
  ]);

  return normalizedSdkRules ?? apiRules;
}

type PaperBotUpdate = Partial<
  Pick<
    BotConfig,
    | "paperPosition"
    | "paperRealizedPnl"
    | "paperLastCandle"
    | "marketDataStatus"
    | "pnl"
    | "pnlPct"
  >
>;

const STORAGE_KEY = "frostdex_bots_v1";
const LOGS_KEY = "frostdex_bot_logs_v1";

const POPULAR_SYMBOLS = [
  "PERP_BTC_USDC",
  "PERP_ETH_USDC",
  "PERP_SOL_USDC",
  "PERP_ARB_USDC",
  "PERP_BNB_USDC",
  "PERP_MATIC_USDC",
  "PERP_AVAX_USDC",
  "PERP_DOGE_USDC",
  "PERP_LINK_USDC",
  "PERP_OP_USDC",
  "PERP_XAU_USDC",
  "PERP_XAG_USDC",
  "PERP_CL_USDC",
  "PERP_NATGAS_USDC_arthur",
];

const SYMBOL_DISPLAY_MAP: Record<string, string> = {
  PERP_XAU_USDC: "XAU/USDC",
  PERP_XAG_USDC: "XAG/USDC",
  PERP_CL_USDC: "OIL/USDC",
  PERP_NATGAS_USDC_arthur: "GAS/USDC",
};

function symbolDisplay(s: string) {
  if (SYMBOL_DISPLAY_MAP[s]) return SYMBOL_DISPLAY_MAP[s];
  const m = s.match(/^PERP_(.+?)_(USDC|USDT)(?:_|$)/);
  return m ? `${m[1]}/${m[2]}` : s;
}

function sortMarketSymbols(symbols: string[]) {
  const priority = [
    "PERP_BTC_USDT",
    "PERP_BTC_USDC",
    "PERP_ETH_USDT",
    "PERP_ETH_USDC",
    "PERP_SOL_USDT",
    "PERP_SOL_USDC",
    "PERP_ARB_USDT",
    "PERP_ARB_USDC",
    "PERP_BNB_USDT",
    "PERP_BNB_USDC",
  ];

  return [...new Set(symbols)].sort((a, b) => {
    const ai = priority.indexOf(a);
    const bi = priority.indexOf(b);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.localeCompare(b);
  });
}

function generateId() {
  return Math.random().toString(36).slice(2, 10).toUpperCase();
}

function hasOpenBotPosition(bot: BotConfig) {
  return Boolean(bot.position?.quantity || bot.paperPosition?.qty);
}

function getConfiguredGridBound(value: string | number | undefined) {
  if (value === undefined || value === "" || value === "auto") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// The leverage a bot really trades with: the user's choice, raised when the allocation is too small to
// afford the exchange minimum order at that leverage (a 10 USDT allocation needs >1x for a 10 USDT order).
function getBotLeverage(bot: BotConfig) {
  return getEffectiveLeverage(
    bot.params.leverage ?? (!bot.liveMode ? bot.params.simLeverage : undefined),
    bot.investment,
  );
}

function getBotConfigKey(
  strategy: BotStrategy,
  symbol: string,
  investment: number,
  params: Record<string, string | number>,
) {
  const autoScan = (strategy === "sniper" || strategy === "rotation") && Number(params.autoScan) !== 0;
  const strategyParams = Object.fromEntries(
    Object.entries(params)
      .filter(([key]) => key !== "leverage" && key !== "simLeverage")
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  return JSON.stringify({
    strategy,
    symbol: autoScan ? "auto" : symbol,
    investment,
    leverage: normalizeSimulationLeverage(
      params.leverage ?? params.simLeverage,
    ),
    params: strategyParams,
  });
}

function getOrderQuantityDown(quantity: number, rules: SymbolOrderRules) {
  if (!Number.isFinite(quantity) || quantity <= 0) return 0;
  const step = rules.base_tick || 10 ** -rules.base_dp;
  return Number((Math.floor(quantity / step) * step).toFixed(rules.base_dp));
}

function getHistoricalPerformance(trades: TradeLog[]) {
  let realizedPnl = 0;
  let positionEntryPrice = 0;
  let positionQuantity = 0;

  for (const trade of [...trades]
    .filter((item) => item.live)
    .sort((a, b) => a.ts - b.ts)) {
    if (trade.side === "BUY") {
      const quantity = positionQuantity + trade.qty;
      positionEntryPrice =
        (positionEntryPrice * positionQuantity + trade.price * trade.qty) /
        quantity;
      positionQuantity = quantity;
      realizedPnl -= trade.price * trade.qty * BOT_TAKER_FEE_RATE;
      continue;
    }

    if (positionQuantity <= 0) continue;

    const closedQty = Math.min(positionQuantity, trade.qty);
    realizedPnl +=
      (trade.price - positionEntryPrice) * closedQty -
      trade.price * closedQty * BOT_TAKER_FEE_RATE;
    positionQuantity -= closedQty;
  }

  return {
    realizedPnl,
    position:
      positionQuantity > 0
        ? { entryPrice: positionEntryPrice, quantity: positionQuantity }
        : null,
  };
}

interface OrderlyHistory {
  s?: string;
  t?: number[];
  o?: number[];
  h?: number[];
  l?: number[];
  c?: number[];
  v?: number[];
}

function useOrderlyFeed(
  symbol: string,
  enabled = true,
  framePreference: FramePreference = "auto",
) {
  const [candles, setCandles] = useState<Candle[]>([]);
  const [latestPrice, setLatestPrice] = useState<number | null>(null);
  const [frameMinutes, setFrameMinutes] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let fetching = false;

    if (!enabled) {
      setCandles([]);
      setLatestPrice(null);
      setError(null);
      setLoading(false);
      return () => {
        active = false;
      };
    }

    const load = async () => {
      if (fetching) return;
      fetching = true;
      const to = Math.floor(Date.now() / 1000);
      const from = to - FRAME_HISTORY_SECONDS;

      try {
        const response = await fetch(
          `https://api.orderly.org/v1/tv/history?symbol=${encodeURIComponent(symbol)}&resolution=5&from=${from}&to=${to}`,
          { cache: "no-store" },
        );
        if (!response.ok)
          throw new Error(`Market data unavailable (${response.status})`);

        const data = (await response.json()) as OrderlyHistory;
        const length = Math.min(
          data.t?.length ?? 0,
          data.o?.length ?? 0,
          data.h?.length ?? 0,
          data.l?.length ?? 0,
          data.c?.length ?? 0,
          data.v?.length ?? 0,
        );
        if (data.s !== "ok" || length === 0) {
          throw new Error("No market data available for this symbol");
        }

        const rows: Candle[] = Array.from({ length }, (_, index) => ({
          t: (data.t![index] ?? 0) * 1000,
          o: data.o![index] ?? 0,
          h: data.h![index] ?? 0,
          l: data.l![index] ?? 0,
          c: data.c![index] ?? 0,
          v: data.v![index] ?? 0,
        })).filter((candle) => candle.t > 0 && candle.c > 0);

        if (!active) return;
        const framed = resolveFrame(rows, framePreference, 2);
        setCandles(framed.candles);
        setFrameMinutes(framed.frameMinutes);
        setLatestPrice(rows.at(-1)?.c ?? null);
        setError(
          framed.candles.length < 22
            ? "Insufficient candle history for this symbol"
            : null,
        );
      } catch (cause) {
        if (!active) return;
        setCandles([]);
        setLatestPrice(null);
        setError(
          cause instanceof Error ? cause.message : "Market data unavailable",
        );
      } finally {
        fetching = false;
        if (active) setLoading(false);
      }
    };

    setLoading(true);
    setCandles([]);
    setLatestPrice(null);
    void load();
    const interval = window.setInterval(() => void load(), 20_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [symbol, enabled, framePreference]);

  return { candles, latestPrice, loading, error, frameMinutes };
}

const STRATEGY_INFO: Record<
  BotStrategy,
  { label: string; desc: string; icon: string; color: string }
> = {
  rotation: {
    label: "AI Capital Rotation Desk",
    desc: "Scans active perpetual markets, ranks trend and momentum, and rotates into the strongest confirmed setup with ATR risk controls.",
    icon: "◉",
    color: "#38e0f8",
  },
  grid: {
    label: "Grid Bot",
    desc: "Range-aware grid entries with RSI recovery and a trend-strength filter.",
    icon: "⊞",
    color: "#38e0f8",
  },
  dca: {
    label: "DCA Bot",
    desc: "Adds on scheduled pullbacks only when the broader trend is healthy; exits on target or trend failure.",
    icon: "↻",
    color: "#0ecb81",
  },
  signal: {
    label: "Signal Bot",
    desc: "Waits for RSI momentum to turn up inside a rising EMA trend; exits on momentum or trend failure.",
    icon: "◈",
    color: "#f0b90b",
  },
  trend: {
    label: "Risk-Managed Trend",
    desc: "Uses trend-confirmed RSI/EMA entries, ATR-based position sizing, a protective stop, and a reward target.",
    icon: "↗",
    color: "#ff8a65",
  },
  sniper: {
    label: "FrostDex Sniper",
    desc: "Scans for volume-confirmed momentum with EMA alignment and candle-close confirmation; avoids weak pump wicks.",
    icon: "◎",
    color: "#ff5b73",
  },
};

const SNIPER_CANDLE_INTERVAL_MS = 15 * 60 * 1000;
const SNIPER_SCAN_CACHE_MS = 60 * 1000;
let sniperMarketSnapshotCache:
  | { snapshot: SniperMarketSnapshot; expiresAt: number }
  | undefined;
let sniperMarketScanInFlight: Promise<SniperMarketSnapshot> | undefined;

function getCurrentSniperAlert(
  bot: BotConfig,
  candles: Candle[],
  index: number,
) {
  const alert = bot.sniperAlert;
  return alert &&
    alert.symbol === bot.symbol &&
    alert.candleTime === candles[index]?.t
    ? alert
    : null;
}

interface RotationMarketSnapshot {
  symbol: string | null;
  score: number;
  marketsScanned: number;
  candleTime: number;
}

const ROTATION_SCAN_CACHE_MS = 2 * 60 * 1000;
let rotationMarketSnapshotCache:
  | { snapshot: RotationMarketSnapshot; expiresAt: number }
  | undefined;
let rotationMarketScanInFlight: Promise<RotationMarketSnapshot> | undefined;

async function scanOrderlyRotationMarkets(): Promise<RotationMarketSnapshot> {
  const cached = rotationMarketSnapshotCache;
  if (cached && cached.expiresAt > Date.now()) return cached.snapshot;
  if (rotationMarketScanInFlight) return rotationMarketScanInFlight;

  const scan = (async () => {
    const marketsResponse = await fetch("https://api.orderly.org/v1/public/futures", { cache: "no-store" });
    if (!marketsResponse.ok) throw new Error(`Unable to load Orderly markets (${marketsResponse.status})`);
    const marketBody = (await marketsResponse.json()) as { data?: { rows?: unknown[] } };
    const symbols = [...new Set((marketBody.data?.rows ?? [])
      .filter((row): row is Record<string, unknown> =>
        !!row && typeof row === "object" &&
        typeof (row as Record<string, unknown>).symbol === "string" &&
        /^PERP_.+_(USDC|USDT)(?:_|$)/.test(String((row as Record<string, unknown>).symbol)) &&
        (row as Record<string, unknown>).status !== "DELISTING")
      .map((row) => String(row.symbol)))].slice(0, 40);
    if (!symbols.length) throw new Error("No active Orderly USDC/USDT perpetual markets found");

    const to = Math.floor(Date.now() / 1000);
    const from = to - FRAME_HISTORY_SECONDS;
    let nextIndex = 0;
    let marketsScanned = 0;
    let candleTime = 0;
    const candidates: { symbol: string; score: number }[] = [];
    const worker = async () => {
      while (nextIndex < symbols.length) {
        const market = symbols[nextIndex++];
        try {
          const response = await fetch(
            `https://api.orderly.org/v1/tv/history?symbol=${encodeURIComponent(market)}&resolution=5&from=${from}&to=${to}`,
            { cache: "no-store" },
          );
          if (!response.ok) continue;
          const data = (await response.json()) as OrderlyHistory;
          const length = Math.min(data.t?.length ?? 0, data.o?.length ?? 0, data.h?.length ?? 0,
            data.l?.length ?? 0, data.c?.length ?? 0, data.v?.length ?? 0);
          if (data.s !== "ok" || length < 55) continue;
          const rawCandles: Candle[] = Array.from({ length }, (_, index) => ({
            t: (data.t![index] ?? 0) * 1000, o: data.o![index] ?? 0,
            h: data.h![index] ?? 0, l: data.l![index] ?? 0,
            c: data.c![index] ?? 0, v: data.v![index] ?? 0,
          })).filter((candle) => candle.t > 0 && candle.c > 0);
          const candles = resolveFrame(rawCandles, "auto", 2).candles;
          const last = getLastClosedTrendCandleIndex(candles);
          if (last < 50) continue;
          marketsScanned++;
          candleTime = Math.max(candleTime, candles[last].t);
          const decision = getRotationDecision(candles, last, false);
          if (!decision.buy) continue;
          const close = candles[last].c;
          const momentum = ((close / candles[last - 4].c) - 1) * 100;
          const averageVolume = candles.slice(last - 20, last)
            .reduce((sum, candle) => sum + Math.max(0, candle.v), 0) / 20;
          const volumeRatio = averageVolume > 0 ? candles[last].v / averageVolume : 0;
          const atr = computeATR(candles, 14)[last];
          const volatilityPct = close > 0 && atr > 0 ? (atr / close) * 100 : 0;
          const riskAdjustedMomentum = volatilityPct > 0 ? momentum / volatilityPct : 0;
          if (!Number.isFinite(momentum) || momentum <= 0.05 || momentum > 4 ||
              !Number.isFinite(riskAdjustedMomentum) || riskAdjustedMomentum < 0.35 || volumeRatio < 0.8) continue;
          candidates.push({ symbol: market, score: riskAdjustedMomentum * 3 + Math.min(volumeRatio, 3) * 1.5 });
        } catch (error) {
          console.warn(`AI Capital Rotation could not scan ${market}:`, error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, symbols.length) }, worker));
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    const snapshot: RotationMarketSnapshot = {
      symbol: best?.symbol ?? null,
      score: best?.score ?? 0,
      marketsScanned,
      candleTime,
    };
    rotationMarketSnapshotCache = { snapshot, expiresAt: Date.now() + ROTATION_SCAN_CACHE_MS };
    return snapshot;
  })();

  rotationMarketScanInFlight = scan;
  try { return await scan; } finally { rotationMarketScanInFlight = undefined; }
}

function BotRotationEngine({
  bot,
  onUpdate,
}: {
  bot: BotConfig;
  onUpdate: (
    botId: string,
    update: Partial<Pick<BotConfig, "symbol" | "marketDataStatus" | "sniperLastCandle" | "sniperMarketCount" | "rotationScore">>,
  ) => void;
}) {
  const hasPosition = bot.liveMode
    ? !!bot.position?.quantity
    : !!bot.paperPosition;
  useEffect(() => {
    if (bot.status !== "running" || hasPosition) return;
    let active = true;
    const scan = async () => {
      try {
        const snapshot = await scanOrderlyRotationMarkets();
        if (!active) return;
        onUpdate(bot.id, {
          symbol: snapshot.symbol ?? bot.symbol,
          marketDataStatus: snapshot.marketsScanned > 0 ? "ready" : "unavailable",
          sniperLastCandle: snapshot.candleTime,
          sniperMarketCount: snapshot.marketsScanned,
          rotationScore: snapshot.score,
        });
      } catch (error) {
        if (!active) return;
        console.error("AI Capital Rotation scan failed:", error);
        onUpdate(bot.id, { marketDataStatus: "unavailable" });
      }
    };
    void scan();
    const interval = window.setInterval(() => void scan(), ROTATION_SCAN_CACHE_MS);
    return () => { active = false; window.clearInterval(interval); };
  }, [bot.id, bot.status, bot.symbol, hasPosition, onUpdate]);
  return null;
}

async function scanOrderlyMarkets(): Promise<SniperMarketSnapshot> {
  const cachedSnapshot = sniperMarketSnapshotCache;
  if (cachedSnapshot && cachedSnapshot.expiresAt > Date.now()) {
    return cachedSnapshot.snapshot;
  }
  if (sniperMarketScanInFlight) return sniperMarketScanInFlight;

  const scan = (async () => {
    const marketsResponse = await fetch(
      "https://api.orderly.org/v1/public/futures",
      { cache: "no-store" },
    );
    if (!marketsResponse.ok) {
      throw new Error(
        `Unable to load Orderly markets (${marketsResponse.status})`,
      );
    }

    const marketBody = (await marketsResponse.json()) as {
      data?: { rows?: unknown[] };
    };
    const rows = marketBody.data?.rows ?? [];
    const symbols = [
      ...new Set(
        rows
          .filter(
            (row): row is Record<string, unknown> =>
              !!row &&
              typeof row === "object" &&
              typeof (row as Record<string, unknown>).symbol === "string" &&
              /^PERP_.+_(USDC|USDT)(?:_|$)/.test(
                String((row as Record<string, unknown>).symbol),
              ) &&
              (row as Record<string, unknown>).status !== "DELISTING",
          )
          .map((row) => String(row.symbol)),
      ),
    ];
    if (symbols.length === 0) {
      throw new Error("Orderly returned no active USDC/USDT perpetual markets");
    }

    const to = Math.floor(Date.now() / 1000);
    const from = to - FRAME_HISTORY_SECONDS;
    let failedMarkets = 0;
    let candleTime = 0;
    let nextIndex = 0;
    const alerts: SniperAlert[] = [];
    const worker = async () => {
      while (nextIndex < symbols.length) {
        const symbol = symbols[nextIndex++];
        try {
          const response = await fetch(
            `https://api.orderly.org/v1/tv/history?symbol=${encodeURIComponent(symbol)}&resolution=5&from=${from}&to=${to}`,
            { cache: "no-store" },
          );
          if (!response.ok) {
            throw new Error(`Market history unavailable (${response.status})`);
          }

          const data = (await response.json()) as OrderlyHistory;
          const length = Math.min(
            data.t?.length ?? 0,
            data.o?.length ?? 0,
            data.h?.length ?? 0,
            data.l?.length ?? 0,
            data.c?.length ?? 0,
            data.v?.length ?? 0,
          );
          if (data.s !== "ok" || length < 22) {
            throw new Error("Insufficient market history");
          }

          const rawCandles: Candle[] = Array.from({ length }, (_, index) => ({
            t: (data.t![index] ?? 0) * 1000,
            o: data.o![index] ?? 0,
            h: data.h![index] ?? 0,
            l: data.l![index] ?? 0,
            c: data.c![index] ?? 0,
            v: data.v![index] ?? 0,
          })).filter((candle) => candle.t > 0 && candle.c > 0);
          const candles = resolveFrame(rawCandles, "auto", 2).candles;
          const lastClosed = getLastClosedTrendCandleIndex(candles);
          if (lastClosed < 20) throw new Error("No closed candles available");

          candleTime = Math.max(candleTime, candles[lastClosed].t);
          const alert = getSniperAlert(symbol, candles, lastClosed);
          if (alert) alerts.push(alert);
        } catch (error) {
          failedMarkets++;
          console.warn(`FrostDex Sniper could not scan ${symbol}:`, error);
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(6, symbols.length) }, worker),
    );
    if (candleTime === 0) {
      throw new Error("FrostDex Sniper could not load candles for any market");
    }
    if (failedMarkets > 0) {
      console.warn(
        `FrostDex Sniper scanned ${symbols.length - failedMarkets}/${symbols.length} markets; ${failedMarkets} market histories were unavailable.`,
      );
    }
    alerts.sort(
      (a, b) =>
        Math.abs(b.changePct) * b.volumeRatio -
        Math.abs(a.changePct) * a.volumeRatio,
    );
    const snapshot = {
      alerts,
      marketsScanned: symbols.length - failedMarkets,
      candleTime,
    };
    sniperMarketSnapshotCache = {
      snapshot,
      expiresAt:
        Math.floor(Date.now() / SNIPER_CANDLE_INTERVAL_MS) *
          SNIPER_CANDLE_INTERVAL_MS +
        SNIPER_CANDLE_INTERVAL_MS +
        SNIPER_SCAN_CACHE_MS,
    };
    return snapshot;
  })();

  sniperMarketScanInFlight = scan;
  try {
    return await scan;
  } finally {
    sniperMarketScanInFlight = undefined;
  }
}

function BotSniperEngine({
  bot,
  onUpdate,
}: {
  bot: BotConfig;
  onUpdate: (
    botId: string,
    update: Partial<
      Pick<
        BotConfig,
        | "symbol"
        | "marketDataStatus"
        | "sniperAlert"
        | "sniperLastCandle"
        | "sniperMarketCount"
      >
    >,
  ) => void;
}) {
  const hasPosition = !!bot.position;
  const autoScan = bot.params.autoScan !== 0 && bot.params.autoScan !== "0";
  const feed = useOrderlyFeed(
    bot.symbol,
    !autoScan,
    parseFramePreference(bot.params.frame),
  );

  useEffect(() => {
    if (bot.status !== "running" && !hasPosition) return;
    if (!autoScan) {
      if (feed.loading) return;
      if (feed.error || feed.candles.length < 22) {
        onUpdate(bot.id, {
          marketDataStatus: "unavailable",
          sniperAlert: null,
        });
        return;
      }

      const lastClosed = getLastClosedTrendCandleIndex(feed.candles);
      if (lastClosed < 20) {
        onUpdate(bot.id, {
          marketDataStatus: "unavailable",
          sniperAlert: null,
        });
        return;
      }

      const candidate = getSniperAlert(bot.symbol, feed.candles, lastClosed);
      const alert =
        hasPosition && candidate?.kind !== "DUMP"
          ? null
          : !hasPosition && candidate?.kind !== "PUMP"
            ? null
            : candidate;
      onUpdate(bot.id, {
        symbol: bot.symbol,
        marketDataStatus: "ready",
        sniperAlert: alert,
        sniperLastCandle: feed.candles[lastClosed].t,
        sniperMarketCount: 1,
      });
      return;
    }

    let active = true;
    const scan = async () => {
      try {
        const snapshot = await scanOrderlyMarkets();
        if (!active) return;
        const alert = hasPosition
          ? (snapshot.alerts.find(
              (candidate) =>
                candidate.symbol === bot.symbol && candidate.kind === "DUMP",
            ) ?? null)
          : (snapshot.alerts.find((candidate) => candidate.kind === "PUMP") ??
            null);
        onUpdate(bot.id, {
          symbol: hasPosition ? bot.symbol : (alert?.symbol ?? bot.symbol),
          marketDataStatus: "ready",
          sniperAlert: alert,
          sniperLastCandle: snapshot.candleTime,
          sniperMarketCount: snapshot.marketsScanned,
        });
      } catch (error) {
        if (!active) return;
        console.error("FrostDex Sniper market scan failed:", error);
        onUpdate(bot.id, {
          marketDataStatus: "unavailable",
          sniperAlert: null,
        });
      }
    };

    void scan();
    const interval = window.setInterval(
      () => void scan(),
      SNIPER_SCAN_CACHE_MS,
    );
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [
    autoScan,
    bot.id,
    bot.status,
    bot.symbol,
    feed.candles,
    feed.error,
    feed.loading,
    hasPosition,
    onUpdate,
  ]);

  return null;
}

// ── Live Order Submitter ──────────────────────────────────────────────────────
function OrderSubmitter({
  pending,
  onDone,
  onInsufficientBalance,
}: {
  pending: PendingOrder;
  onDone: (result: { success: boolean; orderId?: string }) => void;
  onInsufficientBalance: (message?: string) => void;
}) {
  const { state: accountState } = useAccount();
  const { freeCollateral } = useCollateral();
  const {
    maxLeverage,
    update,
    isLoading: leverageLoading,
  } = useSymbolLeverage(pending.symbol);
  const currentLeverage = useLeverageBySymbol(pending.symbol);
  const { submit } = useOrderEntry(pending.symbol, {
    initialOrder: {
      side: pending.side === "BUY" ? OrderSide.BUY : OrderSide.SELL,
      order_type: OrderType.MARKET,
      order_quantity: pending.qty,
    },
  });

  const submitted = useRef(false);
  const accountIdRef = useRef(accountState?.accountId);
  const freeCollateralRef = useRef(freeCollateral);
  accountIdRef.current = accountState?.accountId;
  freeCollateralRef.current = freeCollateral;

  useEffect(() => {
    if (submitted.current) return;
    const orderNotional = Number(pending.qty) * pending.triggerPrice;
    const requiredCollateral =
      orderNotional * (1 / pending.leverage + BOT_TAKER_FEE_RATE);
    const reject = (message: string) => {
      submitted.current = true;
      onInsufficientBalance(message);
      onDone({ success: false });
    };

    if (!accountState?.accountId) {
      reject("Connect your Orderly wallet before placing a live bot order.");
      return;
    }
    if (
      pending.side === "BUY" &&
      (!Number.isFinite(freeCollateral) || freeCollateral <= 0)
    ) {
      reject(
        "Live bot entries are blocked because your Orderly account has no available collateral. Deposit supported collateral first.",
      );
      return;
    }
    if (!submit || leverageLoading) return;
    if (
      pending.side === "BUY" &&
      (!Number.isFinite(maxLeverage) ||
        maxLeverage < 1 ||
        pending.leverage > maxLeverage)
    ) {
      reject(
        `The selected ${pending.leverage}x leverage is unavailable for ${symbolDisplay(pending.symbol)}. The market maximum is ${Number.isFinite(maxLeverage) ? `${maxLeverage}x` : "not available"}.`,
      );
      return;
    }
    if (
      pending.side === "BUY" &&
      (!Number.isFinite(requiredCollateral) ||
        requiredCollateral <= 0 ||
        requiredCollateral > freeCollateral)
    ) {
      reject(
        `This ${pending.leverage}x order requires about $${requiredCollateral.toFixed(2)} in collateral and fees, but only $${freeCollateral.toFixed(2)} is available.`,
      );
      return;
    }

    submitted.current = true;
    const execute = async () => {
      try {
        if (pending.side === "BUY" && currentLeverage !== pending.leverage) {
          await update({
            leverage: pending.leverage,
            symbol: pending.symbol,
          });
        }

        const latestCollateral = freeCollateralRef.current;
        if (!accountIdRef.current) {
          onInsufficientBalance(
            "The Orderly wallet disconnected before the live order could be sent.",
          );
          onDone({ success: false });
          return;
        }
        if (
          pending.side === "BUY" &&
          (!Number.isFinite(latestCollateral) ||
            latestCollateral <= 0 ||
            requiredCollateral > latestCollateral)
        ) {
          onInsufficientBalance(
            "The live order was blocked because available Orderly collateral changed before submission.",
          );
          onDone({ success: false });
          return;
        }

        const result = await submit();
        if (!result.success) {
          onInsufficientBalance(
            "Orderly rejected the live bot order. No successful fill was confirmed.",
          );
          onDone({ success: false });
          return;
        }

        const data: unknown = result.data;
        const response =
          data && typeof data === "object"
            ? (data as Record<string, unknown>)
            : null;
        const nestedData = response?.data;
        const nestedResponse =
          nestedData && typeof nestedData === "object"
            ? (nestedData as Record<string, unknown>)
            : null;
        const orderId =
          typeof response?.order_id === "string"
            ? response.order_id
            : typeof nestedResponse?.order_id === "string"
              ? nestedResponse.order_id
              : undefined;
        onDone({ success: true, orderId });
      } catch (error) {
        console.error("FrostDex live order submission failed:", error);
        onInsufficientBalance(
          "The live bot order failed before a successful fill was confirmed.",
        );
        onDone({ success: false });
      }
    };
    void execute();
  }, [
    submit,
    onDone,
    onInsufficientBalance,
    accountState?.accountId,
    freeCollateral,
    maxLeverage,
    leverageLoading,
    currentLeverage,
    update,
    pending.qty,
    pending.side,
    pending.triggerPrice,
    pending.leverage,
    pending.symbol,
  ]);

  return null;
}

// ── Bot Live Engine ───────────────────────────────────────────────────────────
function BotLiveEngine({
  bot,
  tradeLogs,
  onTradeExecuted,
  onPnlUpdate,
  onMarketDataStatus,
  onInsufficientBalance,
}: {
  bot: BotConfig;
  tradeLogs: TradeLog[];
  onTradeExecuted: (log: Omit<TradeLog, "id">) => void;
  onPnlUpdate: (botId: string, performance: BotPerformance) => void;
  onMarketDataStatus: (botId: string, status: "ready" | "unavailable") => void;
  onInsufficientBalance: (message?: string) => void;
}) {
  const { state: accountState } = useAccount();
  const { freeCollateral } = useCollateral();
  const symbolInfo = useSymbolInfo(bot.symbol);
  const symbolRules = useOrderlySymbolRules(bot.symbol, symbolInfo?.());
  const feed = useOrderlyFeed(
    bot.symbol,
    true,
    parseFramePreference(bot.params.frame),
  );

  useEffect(() => {
    if (feed.loading) return;
    const status =
      feed.error || !feed.latestPrice || feed.candles.length < 22
        ? "unavailable"
        : "ready";
    if (bot.marketDataStatus !== status) onMarketDataStatus(bot.id, status);
  }, [
    bot.id,
    bot.marketDataStatus,
    feed.loading,
    feed.error,
    feed.latestPrice,
    feed.candles.length,
    onMarketDataStatus,
  ]);

  const [managedPosition, setManagedPosition] =
    useState<ManagedPosition | null>(() => {
      try {
        return JSON.parse(
          localStorage.getItem(`frostdex_bot_position_${bot.id}`) || "null",
        );
      } catch {
        return null;
      }
    });
  const historicalPerformance = getHistoricalPerformance(tradeLogs);
  const initialPosition =
    (bot.strategy === "trend" || bot.strategy === "rotation") && managedPosition
      ? {
          entryPrice: managedPosition.entryPrice,
          quantity: managedPosition.qty,
        }
      : bot.position !== undefined
        ? bot.position
        : historicalPerformance.position;
  const initialRealizedPnl =
    bot.realizedPnl ?? historicalPerformance.realizedPnl;
  const positionRef = useRef<BotPosition | null>(initialPosition);
  const realizedPnlRef = useRef(initialRealizedPnl);
  const lastEvalRef = useRef(0);
  const lastEntryCandleRef = useRef<number | null>(null);
  const [pendingOrder, setPendingOrder] = useState<PendingOrder | null>(null);
  const balanceAlertedRef = useRef(false);
  const lastDcaBuyRef = useRef(bot.dcaLastBuyAt ?? 0);

  useEffect(() => {
    if (!feed.latestPrice) return;

    const position =
      (bot.strategy === "trend" || bot.strategy === "rotation") && managedPosition
        ? {
            entryPrice: managedPosition.entryPrice,
            quantity: managedPosition.qty,
          }
        : positionRef.current;
    onPnlUpdate(bot.id, {
      pnl:
        realizedPnlRef.current +
        (position
          ? (feed.latestPrice - position.entryPrice) * position.quantity
          : 0),
      realizedPnl: realizedPnlRef.current,
      position,
      markPrice: feed.latestPrice,
    });
  }, [bot.id, bot.strategy, feed.latestPrice, managedPosition, onPnlUpdate]);

  useEffect(() => {
    if (bot.status !== "running" && !positionRef.current) return;
    if (!accountState?.accountId) return;
    if (!feed.latestPrice || feed.candles.length < 22) return;

    const now = Date.now();
    if (now - lastEvalRef.current < 20_000) return;
    lastEvalRef.current = now;

    const price = feed.latestPrice;
    const candles = feed.candles;
    const lastClosed = getLastClosedTrendCandleIndex(candles);
    if (lastClosed < 21) return;
    const investment = bot.investment;
    const leverage = getBotLeverage(bot);

    if (!symbolRules) return;

    const currentPosition = positionRef.current;
    const unrealizedPnl = currentPosition
      ? (price - currentPosition.entryPrice) * currentPosition.quantity
      : 0;
    const remainingBudget = getRemainingBotBudget(
      investment,
      realizedPnlRef.current,
      unrealizedPnl,
    );
    const availableBudget = Math.min(
      remainingBudget,
      Number.isFinite(freeCollateral) ? freeCollateral : 0,
    );
    const dcaRemainingBudget =
      bot.strategy === "dca"
        ? Math.max(
            0,
            remainingBudget -
              (currentPosition
                ? currentPosition.entryPrice *
                  currentPosition.quantity *
                  (1 / leverage + BOT_TAKER_FEE_RATE)
                : 0),
          )
        : availableBudget;
    const strategyBudget = Math.min(availableBudget, dcaRemainingBudget);
    const marginPerNotional = 1 / leverage + BOT_TAKER_FEE_RATE;
    const minimumOrderNotional = Math.max(
      symbolRules.min_notional,
      symbolRules.base_min * price,
    );
    const requestedOrderMargin =
      bot.strategy === "dca"
        ? Math.min(
            Number(bot.params.amount) || investment * 0.5,
            strategyBudget,
          )
        : bot.strategy === "sniper"
          ? Math.min(remainingBudget * 0.1, strategyBudget)
          : Math.min(remainingBudget * 0.15, strategyBudget);
    const buyMarginBudget = Math.min(requestedOrderMargin, strategyBudget);
    const quantityStep =
      symbolRules.base_tick || 10 ** -symbolRules.base_dp;
    const executionMarginBudget =
      bot.strategy === "dca"
        ? getDcaExecutionMarginBudget({
            buyMarginBudget,
            strategyBudget,
            minimumOrderNotional,
            price,
            marginPerNotional,
            quantityStep,
          })
        : buyMarginBudget;
    const maxAffordableNotional = strategyBudget / marginPerNotional;
    const buyNotional = Math.min(
      maxAffordableNotional,
      Math.max(minimumOrderNotional, buyMarginBudget / marginPerNotional),
    );

    const queueOrder = (
      order: PendingOrder,
      maxOrderMargin = executionMarginBudget,
    ) => {
      order.leverage = leverage;
      if (order.side === "BUY") {
        const quantity = getOrderQuantityForNotional(
          Number(order.qty) * order.triggerPrice,
          order.triggerPrice,
          symbolRules,
        );
        if (quantity === null) return;
        const orderNotional = quantity * order.triggerPrice;
        const orderCost = orderNotional * (1 / leverage + BOT_TAKER_FEE_RATE);
        if (
          !Number.isFinite(freeCollateral) ||
          freeCollateral <= 0 ||
          orderCost > freeCollateral ||
          orderCost > maxOrderMargin
        ) {
          if (!balanceAlertedRef.current) {
            balanceAlertedRef.current = true;
            onInsufficientBalance(
              `This ${leverage}x ${symbolDisplay(
                bot.symbol,
              )} order requires about $${orderCost.toFixed(2)} collateral and fees, but your available balance or bot allocation is too low.`,
            );
          }
          return;
        }
        balanceAlertedRef.current = false;
        order.qty = quantity.toFixed(symbolRules.base_dp);
        if (order.position) order.position.qty = quantity;
      }
      lastEntryCandleRef.current =
        feed.candles[getLastClosedTrendCandleIndex(feed.candles)]?.t ?? null;
      setPendingOrder(order);
    };

    let shouldBuy = false;
    let shouldSell = false;

    if (bot.strategy === "signal") {
      const rsiPeriod = Number(bot.params.rsi) || 14;
      const decision = getSignalDecision(
        candles,
        lastClosed,
        {
          rsiPeriod,
          rsiOversold: Number(bot.params.rsiOversold) || 35,
          rsiOverbought: Number(bot.params.rsiOverbought) || 68,
          emaFast: Number(bot.params.emaFast) || 9,
          emaSlow: Number(bot.params.ema) || 21,
        },
        !!positionRef.current,
      );
      shouldBuy = decision.buy;
      shouldSell = decision.sell;
    } else if (bot.strategy === "grid") {
      const grids = Number(bot.params.grids) || 10;
      const decision = getGridDecision(
        candles,
        lastClosed,
        grids,
        !!positionRef.current,
        getConfiguredGridBound(bot.params.lower),
        getConfiguredGridBound(bot.params.upper),
        positionRef.current?.entryPrice ?? 0,
      );
      shouldBuy = decision.buy;
      shouldSell = decision.sell;
    } else if (bot.strategy === "dca") {
      const decision = getDcaDecision(
        candles,
        lastClosed,
        Date.now() - lastDcaBuyRef.current >= getDcaIntervalMs(bot.params.interval),
        !!positionRef.current,
        positionRef.current?.entryPrice ?? 0,
      );
      shouldBuy =
        bot.status === "running" &&
        decision.buy &&
        buyNotional >= minimumOrderNotional;
      shouldSell = decision.sell;
    } else if (bot.strategy === "trend" || bot.strategy === "rotation") {
      const atr = computeATR(candles, 14);
      const atrValue = atr[lastClosed];
      const stopAtr = normalizeTrendParameter(bot.params.stopAtr, 2);
      const rewardRisk = normalizeTrendParameter(bot.params.rewardRisk, 2.5);
      const position = managedPosition;
      const decision = bot.strategy === "rotation"
        ? getRotationDecision(candles, lastClosed, !!position)
        : getTrendDecision(candles, lastClosed, !!position);
      const riskExit =
        !!position &&
        (price <= position.stopPrice || price >= position.targetPrice);
      shouldBuy =
        bot.status === "running" &&
        decision.buy &&
        buyNotional >= minimumOrderNotional;
      shouldSell = riskExit || decision.sell;

      const stopDistance = costAwareStopDistance(price, atrValue, stopAtr);

      if (!pendingOrder && shouldBuy) {
        const sized = computeRiskSizedNotional({
          budget: remainingBudget,
          available: availableBudget,
          riskFraction: bot.strategy === "rotation" ? 0.005 : 0.01,
          marginShare: bot.strategy === "rotation" ? 0.15 : 0.25,
          stopFrac: stopDistance / price,
          leverage,
          minNotional: minimumOrderNotional,
        });
        const qty = getOrderQuantityDown(sized.notional / price, symbolRules);
        // margin really needed by this order (a minimum-size order can exceed the usual share)
        const trendMarginBudget = Math.min(
          availableBudget,
          qty * price * marginPerNotional,
        );
        if (qty > 0 && qty * price >= minimumOrderNotional) {
          queueOrder(
            {
              botId: bot.id,
              symbol: bot.symbol,
              side: "BUY",
              qty: qty.toFixed(symbolRules.base_dp),
              triggerPrice: price,
              leverage,
              position: {
                qty,
                entryPrice: price,
                stopPrice: price - stopDistance,
                targetPrice: price + stopDistance * rewardRisk,
              },
            },
            trendMarginBudget,
          );
        }
      } else if (!pendingOrder && shouldSell && position) {
        queueOrder({
          botId: bot.id,
          symbol: bot.symbol,
          side: "SELL",
          qty: position.qty.toFixed(symbolRules.base_dp),
          triggerPrice: price,
          leverage,
        });
      }
      return;
    } else if (bot.strategy === "sniper") {
      const alert = getCurrentSniperAlert(bot, candles, lastClosed);
      shouldBuy = !positionRef.current && alert?.kind === "PUMP";
      shouldSell = !!positionRef.current && alert?.kind === "DUMP";
    }

    if (bot.status !== "running") shouldBuy = false;

    if (positionRef.current) {
      const protectiveStopDistance = computeATR(candles, 14)[lastClosed] * 2;
      if (
        Number.isFinite(protectiveStopDistance) &&
        protectiveStopDistance > 0 &&
        price <= positionRef.current.entryPrice - protectiveStopDistance
      ) {
        shouldSell = true;
        shouldBuy = false;
      }
    }

    if (shouldBuy && !pendingOrder) {
      queueOrder(
        {
          botId: bot.id,
          symbol: bot.symbol,
          side: "BUY",
          qty: String(buyNotional / price),
          triggerPrice: price,
          leverage,
        },
        Math.min(
          strategyBudget,
          Math.max(
            bot.strategy === "sniper"
              ? Math.min(remainingBudget * 0.25, strategyBudget)
              : executionMarginBudget,
            buyNotional * marginPerNotional,
          ),
        ),
      );
    } else if (shouldSell && !pendingOrder && positionRef.current) {
      const position = positionRef.current;
      queueOrder({
        botId: bot.id,
        symbol: bot.symbol,
        side: "SELL",
        qty: position.quantity.toFixed(symbolRules.base_dp),
        triggerPrice: price,
        leverage,
      });
    }
  }, [
    feed.latestPrice,
    feed.candles,
    bot,
    accountState,
    freeCollateral,
    symbolRules,
    managedPosition,
    pendingOrder,
    onInsufficientBalance,
  ]);

  if (pendingOrder) {
    return (
      <OrderSubmitter
        pending={pendingOrder}
        onInsufficientBalance={onInsufficientBalance}
        onDone={(result) => {
          if (result.success) {
            const quantity = parseFloat(pendingOrder.qty);
            if (pendingOrder.side === "BUY") {
              const previous = positionRef.current;
              positionRef.current = {
                entryPrice:
                  bot.strategy === "dca" && previous
                    ? (previous.entryPrice * previous.quantity +
                        pendingOrder.triggerPrice * quantity) /
                      (previous.quantity + quantity)
                    : pendingOrder.triggerPrice,
                quantity:
                  bot.strategy === "dca" && previous
                    ? previous.quantity + quantity
                    : quantity,
              };
              realizedPnlRef.current -=
                pendingOrder.triggerPrice * quantity * BOT_TAKER_FEE_RATE;
              if (bot.strategy === "dca") {
                lastDcaBuyRef.current = Date.now();
              }
              if (bot.strategy === "trend" || bot.strategy === "rotation") {
                const nextPosition = pendingOrder.position ?? null;
                setManagedPosition(nextPosition);
                if (nextPosition) {
                  localStorage.setItem(
                    `frostdex_bot_position_${bot.id}`,
                    JSON.stringify(nextPosition),
                  );
                }
              }
            } else if (positionRef.current) {
              const position = positionRef.current;
              const closedQty = Math.min(position.quantity, quantity);
              realizedPnlRef.current +=
                (pendingOrder.triggerPrice - position.entryPrice) * closedQty -
                pendingOrder.triggerPrice * closedQty * BOT_TAKER_FEE_RATE;
              const remainingQty: number = position.quantity - closedQty;
              positionRef.current =
                remainingQty > 0
                  ? { ...position, quantity: remainingQty }
                  : null;
              if ((bot.strategy === "trend" || bot.strategy === "rotation") && !positionRef.current) {
                setManagedPosition(null);
                localStorage.removeItem(`frostdex_bot_position_${bot.id}`);
              }
            }

            const position = positionRef.current;
            onPnlUpdate(bot.id, {
              pnl:
                realizedPnlRef.current +
                (position
                  ? (pendingOrder.triggerPrice - position.entryPrice) *
                    position.quantity
                  : 0),
              realizedPnl: realizedPnlRef.current,
              position,
              markPrice: pendingOrder.triggerPrice,
            });
            onTradeExecuted({
              botId: bot.id,
              side: pendingOrder.side,
              symbol: bot.symbol,
              qty: quantity,
              price: pendingOrder.triggerPrice,
              ts: Date.now(),
              live: true,
              orderId: result.orderId,
            });
          }
          setPendingOrder(null);
        }}
      />
    );
  }

  return null;
}

function BotPaperEngine({
  bot,
  onPaperUpdate,
}: {
  bot: BotConfig;
  onPaperUpdate: (
    botId: string,
    update: PaperBotUpdate,
    trade?: Omit<TradeLog, "id">,
  ) => void;
}) {
  const feed = useOrderlyFeed(
    bot.symbol,
    true,
    parseFramePreference(bot.params.frame),
  );
  const symbolInfo = useSymbolInfo(bot.symbol);
  const symbolRules = useOrderlySymbolRules(bot.symbol, symbolInfo?.());
  const simulationLeverage = getBotLeverage(bot);

  useEffect(() => {
    if ((bot.status !== "running" && !bot.paperPosition) || feed.loading) return;
    if (
      feed.error ||
      !feed.latestPrice ||
      feed.candles.length < 22 ||
      !symbolRules
    ) {
      if (bot.marketDataStatus !== "unavailable") {
        onPaperUpdate(bot.id, { marketDataStatus: "unavailable" });
      }
      return;
    }

    const price = feed.latestPrice;
    const candles = feed.candles;
    const last = getLastClosedTrendCandleIndex(candles);
    if (last < 21) {
      onPaperUpdate(bot.id, { marketDataStatus: "ready" });
      return;
    }
    const candleTime = candles[last].t;
    const closedCandle = candles[last];
    const newClosedCandle = candleTime !== bot.paperLastCandle;
    let position = bot.paperPosition ?? null;
    let realizedPnl = bot.paperRealizedPnl ?? 0;
    const remainingBudget = getRemainingBotBudget(bot.investment, realizedPnl);
    let trade: Omit<TradeLog, "id"> | undefined;

    if (position) {
      let exitPrice: number | null = null;
      let wasLiquidated = false;
      const liquidationPrice = getLongLiquidationPrice(
        position.entryPrice,
        simulationLeverage,
      );
      if (
        liquidationPrice > 0 &&
        (price <= liquidationPrice ||
          (newClosedCandle && closedCandle.l <= liquidationPrice))
      ) {
        exitPrice = liquidationPrice;
        wasLiquidated = true;
      } else if (
        price <= position.stopPrice ||
        (newClosedCandle && closedCandle.l <= position.stopPrice)
      ) {
        exitPrice = position.stopPrice;
      } else if (
        price >= position.targetPrice ||
        (newClosedCandle && closedCandle.h >= position.targetPrice)
      ) {
        exitPrice = position.targetPrice;
      } else if (newClosedCandle) {
        const decision = bot.strategy === "rotation"
          ? getRotationDecision(candles, last, true)
          : getTrendDecision(candles, last, true);
        if (decision.sell) exitPrice = price;
      }

      if (exitPrice !== null) {
        realizedPnl +=
          position.qty * (exitPrice - position.entryPrice) -
          position.qty *
            exitPrice *
            (BOT_TAKER_FEE_RATE +
              (wasLiquidated ? BOT_MAINTENANCE_MARGIN_RATE : 0));
        trade = {
          botId: bot.id,
          side: "SELL",
          symbol: bot.symbol,
          qty: position.qty,
          price: exitPrice,
          ts: Date.now(),
          live: false,
        };
        position = null;
      }
    } else {
      const atr = computeATR(candles, 14);
      const decision = bot.strategy === "rotation"
        ? getRotationDecision(candles, last, false)
        : getTrendDecision(candles, last, false);

      if (newClosedCandle && decision.buy) {
        const entryPrice = price;
        // Stop never tighter than what keeps round-trip costs within the budgeted share of one R.
        const stopDistance = costAwareStopDistance(
          entryPrice,
          atr[last],
          normalizeTrendParameter(bot.params.stopAtr, 2),
        );
        const minimumOrderNotional = Math.max(
          symbolRules.min_notional,
          symbolRules.base_min * entryPrice,
        );
        const sized = computeRiskSizedNotional({
          budget: remainingBudget,
          available: remainingBudget,
          riskFraction: bot.strategy === "rotation" ? 0.005 : 0.01,
          marginShare: bot.strategy === "rotation" ? 0.15 : 0.25,
          stopFrac: stopDistance / entryPrice,
          leverage: simulationLeverage,
          minNotional: minimumOrderNotional,
        });
        const qty = getOrderQuantityDown(sized.notional / entryPrice, symbolRules);

        if (qty > 0 && qty * entryPrice >= minimumOrderNotional) {
          position = {
            qty,
            entryPrice,
            stopPrice: entryPrice - stopDistance,
            targetPrice:
              entryPrice +
              stopDistance *
                normalizeTrendParameter(bot.params.rewardRisk, 2.5),
          };
          realizedPnl -= entryPrice * qty * BOT_TAKER_FEE_RATE;
          trade = {
            botId: bot.id,
            side: "BUY",
            symbol: bot.symbol,
            qty,
            price: entryPrice,
            ts: Date.now(),
            live: false,
          };
        }
      }
    }

    const pnl =
      realizedPnl +
      (position ? position.qty * (price - position.entryPrice) : 0);
    onPaperUpdate(
      bot.id,
      {
        paperPosition: position,
        paperRealizedPnl: realizedPnl,
        paperLastCandle: candleTime,
        marketDataStatus: "ready",
        pnl,
        pnlPct: (pnl / bot.investment) * 100,
      },
      trade,
    );
  }, [
    bot.id,
    bot.status,
    bot.strategy,
    bot.investment,
    bot.symbol,
    bot.params.stopAtr,
    bot.params.rewardRisk,
    bot.params.rsi,
    bot.params.rsiOversold,
    bot.params.rsiOverbought,
    bot.params.emaFast,
    bot.params.ema,
    simulationLeverage,
    symbolRules,
    bot.paperPosition,
    bot.paperRealizedPnl,
    bot.paperLastCandle,
    bot.marketDataStatus,
    feed.loading,
    feed.error,
    feed.latestPrice,
    feed.candles,
    onPaperUpdate,
  ]);

  return null;
}

function BotSimulationEngine({
  bot,
  onTradeExecuted,
  onPnlUpdate,
  onMarketDataStatus,
}: {
  bot: BotConfig;
  onTradeExecuted: (log: Omit<TradeLog, "id">) => void;
  onPnlUpdate: (botId: string, performance: BotPerformance) => void;
  onMarketDataStatus: (botId: string, status: "ready" | "unavailable") => void;
}) {
  const feed = useOrderlyFeed(
    bot.symbol,
    true,
    parseFramePreference(bot.params.frame),
  );
  const symbolInfo = useSymbolInfo(bot.symbol);
  const symbolRules = useOrderlySymbolRules(bot.symbol, symbolInfo?.());
  const positionRef = useRef<BotPosition | null>(bot.position ?? null);
  const realizedPnlRef = useRef(bot.realizedPnl ?? 0);
  const lastEvaluationRef = useRef(0);
  const lastEntryCandleRef = useRef<number | null>(null);
  const lastDcaBuyRef = useRef(bot.dcaLastBuyAt ?? 0);

  useEffect(() => {
    if ((bot.status !== "running" && !positionRef.current) || feed.loading) return;
    if (
      feed.error ||
      !feed.latestPrice ||
      feed.candles.length < 22 ||
      !symbolRules
    ) {
      if (bot.marketDataStatus !== "unavailable") {
        onMarketDataStatus(bot.id, "unavailable");
      }
      return;
    }
    if (bot.marketDataStatus !== "ready") {
      onMarketDataStatus(bot.id, "ready");
    }

    const candles = feed.candles;
    const lastClosed = getLastClosedTrendCandleIndex(candles);
    if (lastClosed < 21) return;
    const price = feed.latestPrice;
    const now = Date.now();
    if (now - lastEvaluationRef.current < 20_000) return;
    const position = positionRef.current;
    const simulationLeverage = getBotLeverage(bot);
    const unrealizedPnl = position
      ? (price - position.entryPrice) * position.quantity
      : 0;
    const remainingBudget = getRemainingBotBudget(
      bot.investment,
      realizedPnlRef.current,
      unrealizedPnl,
    );
    lastEvaluationRef.current = now;
    const marginPerNotional = 1 / simulationLeverage + BOT_TAKER_FEE_RATE;
    const minimumOrderNotional = Math.max(
      symbolRules.min_notional,
      symbolRules.base_min * price,
    );
    const currentPosition = positionRef.current;
    const committedDcaBudget =
      bot.strategy === "dca" && currentPosition
        ? currentPosition.entryPrice *
          currentPosition.quantity *
          marginPerNotional
        : 0;
    const strategyBudget = Math.max(0, remainingBudget - committedDcaBudget);
    const requestedOrderMargin =
      bot.strategy === "dca"
        ? Math.min(
            Number(bot.params.amount) || bot.investment * 0.5,
            strategyBudget,
          )
        : bot.strategy === "sniper"
          ? Math.min(remainingBudget * 0.1, strategyBudget)
          : Math.min(remainingBudget * 0.15, strategyBudget);
    const buyMarginBudget = Math.min(requestedOrderMargin, strategyBudget);
    const quantityStep =
      symbolRules.base_tick || 10 ** -symbolRules.base_dp;
    const executionMarginBudget =
      bot.strategy === "dca"
        ? getDcaExecutionMarginBudget({
            buyMarginBudget,
            strategyBudget,
            minimumOrderNotional,
            price,
            marginPerNotional,
            quantityStep,
          })
        : buyMarginBudget;
    const buyNotional = Math.min(
      strategyBudget / marginPerNotional,
      Math.max(minimumOrderNotional, buyMarginBudget / marginPerNotional),
    );
    let shouldBuy = false;
    let shouldSell = false;
    let exitPrice = price;
    let wasLiquidated = false;

    if (bot.strategy === "signal") {
      const rsiPeriod = Number(bot.params.rsi) || 14;
      const decision = getSignalDecision(
        candles,
        lastClosed,
        {
          rsiPeriod,
          rsiOversold: Number(bot.params.rsiOversold) || 35,
          rsiOverbought: Number(bot.params.rsiOverbought) || 68,
          emaFast: Number(bot.params.emaFast) || 9,
          emaSlow: Number(bot.params.ema) || 21,
        },
        !!position,
      );
      shouldBuy = decision.buy;
      shouldSell = decision.sell;
    } else if (bot.strategy === "grid") {
      const decision = getGridDecision(
        candles,
        lastClosed,
        Math.max(1, Number(bot.params.grids) || 10),
        !!position,
        getConfiguredGridBound(bot.params.lower),
        getConfiguredGridBound(bot.params.upper),
        position?.entryPrice ?? 0,
      );
      shouldBuy = decision.buy;
      shouldSell = decision.sell;
    } else if (bot.strategy === "dca") {
      const decision = getDcaDecision(
        candles,
        lastClosed,
        now - lastDcaBuyRef.current >= getDcaIntervalMs(bot.params.interval),
        !!position,
        position?.entryPrice ?? 0,
      );
      shouldBuy = decision.buy && buyNotional >= minimumOrderNotional;
      shouldSell = decision.sell;
    } else if (bot.strategy === "sniper") {
      const alert = getCurrentSniperAlert(bot, candles, lastClosed);
      shouldBuy = !position && alert?.kind === "PUMP";
      shouldSell = !!position && alert?.kind === "DUMP";
    } else {
      return;
    }

    if (bot.status !== "running") shouldBuy = false;

    if (position) {
      const protectiveStopDistance = computeATR(candles, 14)[lastClosed] * 2;
      if (
        Number.isFinite(protectiveStopDistance) &&
        protectiveStopDistance > 0 &&
        price <= position.entryPrice - protectiveStopDistance
      ) {
        shouldSell = true;
        shouldBuy = false;
      }
    }

    if (position && simulationLeverage > 1) {
      const liquidationPrice = getLongLiquidationPrice(
        position.entryPrice,
        simulationLeverage,
      );
      if (
        price <= liquidationPrice ||
        candles[lastClosed].l <= liquidationPrice
      ) {
        shouldSell = true;
        shouldBuy = false;
        exitPrice = liquidationPrice;
        wasLiquidated = true;
      }
    }

    let nextPosition = position;
    const entryCandleTime = candles[lastClosed].t;
    if (
      shouldBuy &&
      buyMarginBudget > 0 &&
      lastEntryCandleRef.current !== entryCandleTime
    ) {
      const quantity = getOrderQuantityForNotional(
        buyNotional,
        price,
        symbolRules,
      );
      if (
        quantity === null ||
        quantity * price * marginPerNotional > executionMarginBudget
      ) {
        onPnlUpdate(bot.id, {
          pnl:
            realizedPnlRef.current +
            (position ? (price - position.entryPrice) * position.quantity : 0),
          realizedPnl: realizedPnlRef.current,
          position,
          markPrice: price,
        });
        return;
      }
      nextPosition =
        bot.strategy === "dca" && position
          ? {
              entryPrice:
                (position.entryPrice * position.quantity + price * quantity) /
                (position.quantity + quantity),
              quantity: position.quantity + quantity,
            }
          : { entryPrice: price, quantity };
      positionRef.current = nextPosition;
      lastEntryCandleRef.current = entryCandleTime;
      realizedPnlRef.current -= quantity * price * BOT_TAKER_FEE_RATE;
      if (bot.strategy === "dca") lastDcaBuyRef.current = now;
      onTradeExecuted({
        botId: bot.id,
        side: "BUY",
        symbol: bot.symbol,
        qty: quantity,
        price,
        ts: Date.now(),
        live: false,
      });
    } else if (shouldSell && position) {
      lastEntryCandleRef.current = entryCandleTime;
      realizedPnlRef.current +=
        (exitPrice - position.entryPrice) * position.quantity -
        exitPrice *
          position.quantity *
          (BOT_TAKER_FEE_RATE +
            (wasLiquidated ? BOT_MAINTENANCE_MARGIN_RATE : 0));
      nextPosition = null;
      positionRef.current = null;
      onTradeExecuted({
        botId: bot.id,
        side: "SELL",
        symbol: bot.symbol,
        qty: position.quantity,
        price: exitPrice,
        ts: Date.now(),
        live: false,
      });
    }

    onPnlUpdate(bot.id, {
      pnl:
        realizedPnlRef.current +
        (nextPosition
          ? (price - nextPosition.entryPrice) * nextPosition.quantity
          : 0),
      realizedPnl: realizedPnlRef.current,
      position: nextPosition,
      markPrice: price,
    });
  }, [
    bot,
    symbolRules,
    feed.candles,
    feed.latestPrice,
    feed.loading,
    feed.error,
    bot.marketDataStatus,
    onMarketDataStatus,
    onPnlUpdate,
    onTradeExecuted,
  ]);

  return null;
}

// ── Main Bot Page ─────────────────────────────────────────────────────────────
export default function BotPage() {
  const { state: accountState } = useAccount();
  const { freeCollateral } = useCollateral();
  const navigate = useNavigate();
  const [balanceMessage, setBalanceMessage] = useState("");

  const [bots, setBots] = useState<BotConfig[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    } catch {
      return [];
    }
  });
  const [logs, setLogs] = useState<TradeLog[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(LOGS_KEY) || "[]");
    } catch {
      return [];
    }
  });
  const [tab, setTab] = useState<"bots" | "create" | "logs" | "backtest">(
    "bots",
  );
  const [allSymbols, setAllSymbols] = useState<string[]>(POPULAR_SYMBOLS);
  const [strategy, setStrategy] = useState<BotStrategy>("rotation");
  const [liveAcknowledgedConfig, setLiveAcknowledgedConfig] = useState<
    string | null
  >(null);
  const [symbol, setSymbol] = useState("PERP_BTC_USDC");
  const selectedSymbolInfo = useSymbolInfo(symbol);
  const selectedSymbolRules = selectedSymbolInfo?.();
  const maxSymbolLeverage = useMaxLeverage(symbol);
  const { data: selectedMarkPrice } = useMarkPrice(symbol);
  const minimumOrderNotional = Math.max(
    Number(selectedSymbolRules?.min_notional ?? 0),
    Number(selectedSymbolRules?.base_min ?? 0) * Number(selectedMarkPrice ?? 0),
  );
  const symbolsInfo = useSymbolsInfo();
  const [investment, setInvestment] = useState("100");
  const [botName, setBotName] = useState("");
  const [liveMode, setLiveMode] = useState(false);
  const [creating, setCreating] = useState(false);

  const [gridUpper, setGridUpper] = useState("");
  const [gridLower, setGridLower] = useState("");
  const [gridCount, setGridCount] = useState("10");
  const [dcaInterval, setDcaInterval] = useState("15m");
  const [dcaAmount, setDcaAmount] = useState("10");
  const [sigRsi, setSigRsi] = useState("14");
  const [sigEma, setSigEma] = useState("21");
  const [trendStopAtr, setTrendStopAtr] = useState("2");
  const [entryFrame, setEntryFrame] = useState("auto");
  const [trendRewardRisk, setTrendRewardRisk] = useState("2.5");
  const [simulationLeverage, setSimulationLeverage] = useState("1");
  const [sniperAutoScan, setSniperAutoScan] = useState(true);
  const [sigRsiOversold, setSigRsiOversold] = useState("35");
  const [sigRsiOverbought, setSigRsiOverbought] = useState("68");
  const [sigEmaFast, setSigEmaFast] = useState("9");
  const isConnected = !!accountState?.accountId;
  const availableBalance = Number.isFinite(freeCollateral) ? freeCollateral : 0;
  const selectedLeverage = normalizeSimulationLeverage(simulationLeverage);
  const baseBotParams: Record<string, string | number> =
    strategy === "rotation"
      ? {
          autoScan: 1,
          stopAtr: normalizeTrendParameter(trendStopAtr, 2),
          rewardRisk: normalizeTrendParameter(trendRewardRisk, 2.5),
          rsi: Number(sigRsi) || 14,
          rsiOversold: Number(sigRsiOversold) || 42,
          rsiOverbought: Number(sigRsiOverbought) || 68,
          emaFast: Number(sigEmaFast) || 9,
          ema: Number(sigEma) || 21,
          leverage: selectedLeverage,
        }
      : strategy === "grid"
      ? {
          upper: gridUpper || "auto",
          lower: gridLower || "auto",
          grids: Number(gridCount),
          leverage: selectedLeverage,
        }
      : strategy === "dca"
        ? {
            interval: dcaInterval,
            amount: Number(dcaAmount),
            leverage: selectedLeverage,
          }
        : strategy === "signal"
          ? {
              rsi: Number(sigRsi),
              rsiOversold: Number(sigRsiOversold),
              rsiOverbought: Number(sigRsiOverbought),
              emaFast: Number(sigEmaFast),
              ema: Number(sigEma),
              leverage: selectedLeverage,
            }
          : strategy === "trend"
            ? {
                stopAtr: normalizeTrendParameter(trendStopAtr, 2),
                rewardRisk: normalizeTrendParameter(trendRewardRisk, 2.5),
                rsi: Number(sigRsi) || 14,
                rsiOversold: Number(sigRsiOversold) || 35,
                rsiOverbought: Number(sigRsiOverbought) || 68,
                emaFast: Number(sigEmaFast) || 9,
                ema: Number(sigEma) || 21,
                leverage: selectedLeverage,
              }
            : {
                autoScan: sniperAutoScan ? 1 : 0,
                leverage: selectedLeverage,
              };
  const currentBotParams: Record<string, string | number> = {
    ...baseBotParams,
    frame: parseFramePreference(entryFrame),
  };
  const simulationTradeCount = logs.filter(
    (log) =>
      !log.live &&
      bots.some(
        (bot) =>
          bot.id === log.botId &&
          !bot.liveMode &&
          getBotConfigKey(
            bot.strategy,
            bot.symbol,
            bot.investment,
            bot.params,
          ) ===
            getBotConfigKey(
              strategy,
              symbol,
              Number(investment),
              currentBotParams,
            ),
      ),
  ).length;
  const hasSimulationExperience = simulationTradeCount > 0;
  const liveConfigKey = getBotConfigKey(
    strategy,
    symbol,
    Number(investment),
    currentBotParams,
  );
  const hasLiveAcknowledgment = liveAcknowledgedConfig === liveConfigKey;
  const quoteAsset =
    selectedSymbolInfo?.("quote") ??
    symbol.match(/_(USDC|USDT)(?:_|$)/)?.[1] ??
    "USD";

  const handleInsufficientBalance = useCallback((message?: string) => {
    setBalanceMessage(
      message ??
        "Your available Orderly collateral is too low for this live order. Deposit supported collateral to continue.",
    );
  }, []);

  const saveBots = useCallback((updated: BotConfig[]) => {
    setBots(updated);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
  }, []);

  useEffect(() => {
    fetch("https://api.orderly.org/v1/public/futures")
      .then((response) => {
        if (!response.ok) {
          throw new Error(
            `Unable to load Orderly markets (${response.status})`,
          );
        }
        return response.json();
      })
      .then((data) => {
        const syms: string[] = (data?.data?.rows ?? [])
          .map((market: { symbol?: string }) => market.symbol)
          .filter(
            (marketSymbol: string | undefined): marketSymbol is string =>
              !!marketSymbol &&
              /^PERP_.+_(USDC|USDT)(?:_|$)/.test(marketSymbol),
          );
        if (syms.length > 0) {
          setAllSymbols((current) => sortMarketSymbols([...current, ...syms]));
        }
      })
      .catch((error: unknown) => {
        console.error("Failed to load Orderly USDC/USDT markets:", error);
      });
  }, []);

  useEffect(() => {
    const supportedSymbols = Object.keys(symbolsInfo).filter((marketSymbol) =>
      /^PERP_.+_(USDC|USDT)(?:_|$)/.test(marketSymbol),
    );

    if (supportedSymbols.length > 0) {
      setAllSymbols((current) => {
        const mergedSymbols = sortMarketSymbols([
          ...current,
          ...supportedSymbols,
        ]);
        return current.join(",") === mergedSymbols.join(",")
          ? current
          : mergedSymbols;
      });
    }
  }, [symbolsInfo]);

  const handleTradeExecuted = useCallback((log: Omit<TradeLog, "id">) => {
    const entry: TradeLog = { ...log, id: generateId() };
    setLogs((prev) => {
      const updated = [entry, ...prev.slice(0, 199)];
      localStorage.setItem(LOGS_KEY, JSON.stringify(updated));
      return updated;
    });
    setBots((prev) => {
      const updated = prev.map((b) =>
        b.id === log.botId
          ? {
              ...b,
              trades: b.trades + 1,
              ...(b.strategy === "dca" && log.side === "BUY"
                ? { dcaLastBuyAt: log.ts }
                : {}),
            }
          : b,
      );
      localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
      return updated;
    });
  }, []);

  const handlePnlUpdate = useCallback(
    (botId: string, performance: BotPerformance) => {
      setBots((prev) => {
        let changed = false;
        const updated = prev.map((bot) => {
          if (bot.id !== botId) return bot;
          if (
            Math.round(bot.pnl * 100) === Math.round(performance.pnl * 100) &&
            bot.realizedPnl === performance.realizedPnl &&
            bot.position?.entryPrice === performance.position?.entryPrice &&
            bot.position?.quantity === performance.position?.quantity
          ) {
            return bot;
          }
          changed = true;
          return {
            ...bot,
            pnl: performance.pnl,
            pnlPct: (performance.pnl / bot.investment) * 100,
            realizedPnl: performance.realizedPnl,
            position: performance.position,
            markPrice: performance.markPrice,
          };
        });
        if (!changed) return prev;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
        return updated;
      });
    },
    [],
  );

  const handleMarketDataStatus = useCallback(
    (botId: string, status: "ready" | "unavailable") => {
      setBots((prev) => {
        let changed = false;
        const updated = prev.map((bot) => {
          if (bot.id !== botId || bot.marketDataStatus === status) return bot;
          changed = true;
          return { ...bot, marketDataStatus: status };
        });
        if (!changed) return prev;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
        return updated;
      });
    },
    [],
  );

  const handleSniperUpdate = useCallback(
    (
      botId: string,
      update: Partial<
        Pick<
          BotConfig,
          | "symbol"
          | "marketDataStatus"
          | "sniperAlert"
          | "sniperLastCandle"
          | "sniperMarketCount"
          | "rotationScore"
        >
      >,
    ) => {
      setBots((prev) => {
        let changed = false;
        const updated = prev.map((bot) => {
          if (bot.id !== botId) return bot;
          const currentAlert = bot.sniperAlert;
          const nextAlert = update.sniperAlert;
          const alertChanged =
            nextAlert !== undefined &&
            (currentAlert?.symbol !== nextAlert?.symbol ||
              currentAlert?.kind !== nextAlert?.kind ||
              currentAlert?.candleTime !== nextAlert?.candleTime);
          const nextStatus = update.marketDataStatus ?? bot.marketDataStatus;
          const nextSymbol = update.symbol ?? bot.symbol;
          const nextCandle = update.sniperLastCandle ?? bot.sniperLastCandle;
          const nextMarketCount =
            update.sniperMarketCount ?? bot.sniperMarketCount;
          const nextRotationScore = update.rotationScore ?? bot.rotationScore;
          const isAutoMarketSwitch = bot.strategy === "rotation" && nextSymbol !== bot.symbol;
          const leverageConflict =
            bot.liveMode &&
            (update.sniperAlert?.kind === "PUMP" || isAutoMarketSwitch) &&
            nextSymbol !== bot.symbol &&
            prev.some(
              (otherBot) =>
                otherBot.id !== bot.id &&
                otherBot.liveMode &&
                otherBot.symbol === nextSymbol &&
                (otherBot.status === "running" ||
                  (otherBot.position?.quantity ?? 0) > 0) &&
                getBotLeverage(otherBot) !== getBotLeverage(bot),
            );
          if (leverageConflict) {
            console.warn(
              `FrostDex Sniper skipped ${nextSymbol}: another live bot has an open or running position at a different leverage.`,
            );
            const blockedUpdate: BotConfig = {
              ...bot,
              symbol: bot.symbol,
              marketDataStatus: "ready",
              sniperAlert: null,
              sniperLastCandle: nextCandle,
              sniperMarketCount: nextMarketCount,
            };
            if (
              blockedUpdate.sniperAlert === bot.sniperAlert &&
              blockedUpdate.sniperLastCandle === bot.sniperLastCandle &&
              blockedUpdate.sniperMarketCount === bot.sniperMarketCount &&
              blockedUpdate.marketDataStatus === bot.marketDataStatus &&
              nextRotationScore === bot.rotationScore
            ) {
              return bot;
            }
            changed = true;
            return blockedUpdate;
          }
          if (
            !alertChanged &&
            nextStatus === bot.marketDataStatus &&
            nextSymbol === bot.symbol &&
            nextCandle === bot.sniperLastCandle &&
            nextMarketCount === bot.sniperMarketCount &&
            nextRotationScore === bot.rotationScore
          ) {
            return bot;
          }
          changed = true;
          return { ...bot, ...update };
        });
        if (!changed) return prev;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
        return updated;
      });
    },
    [],
  );

  const handlePaperUpdate = useCallback(
    (botId: string, update: PaperBotUpdate, trade?: Omit<TradeLog, "id">) => {
      if (trade) {
        setLogs((prev) => {
          const updated = [
            { ...trade, id: generateId() },
            ...prev.slice(0, 199),
          ];
          localStorage.setItem(LOGS_KEY, JSON.stringify(updated));
          return updated;
        });
      }
      setBots((prev) => {
        const updated = prev.map((current) =>
          current.id === botId
            ? {
                ...current,
                ...update,
                trades: current.trades + (trade ? 1 : 0),
                ...(current.strategy === "dca" && trade?.side === "BUY"
                  ? { dcaLastBuyAt: trade.ts }
                  : {}),
              }
            : current,
        );
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
        return updated;
      });
    },
    [],
  );

  const configureLiveBot = (bot: BotConfig) => {
    setStrategy(bot.strategy);
    setSymbol(bot.symbol);
    setInvestment(String(bot.investment));
    setBotName(bot.name);
    setGridUpper(
      bot.params.upper === "auto" ? "" : String(bot.params.upper ?? ""),
    );
    setGridLower(
      bot.params.lower === "auto" ? "" : String(bot.params.lower ?? ""),
    );
    setGridCount(String(bot.params.grids ?? 10));
    setDcaInterval(String(bot.params.interval ?? "1h"));
    setDcaAmount(String(bot.params.amount ?? 10));
    setSigRsi(String(bot.params.rsi ?? 14));
    setSigEma(String(bot.params.ema ?? 21));
    setSigRsiOversold(String(bot.params.rsiOversold ?? 35));
    setSigRsiOverbought(String(bot.params.rsiOverbought ?? 68));
    setSigEmaFast(String(bot.params.emaFast ?? 9));
    setTrendStopAtr(String(normalizeTrendParameter(bot.params.stopAtr, 2)));
    setTrendRewardRisk(
      String(normalizeTrendParameter(bot.params.rewardRisk, 2.5)),
    );
    setSimulationLeverage(String(getBotLeverage(bot)));
    setSniperAutoScan(bot.params.autoScan !== 0 && bot.params.autoScan !== "0");
    setLiveMode(false);
    setTab("create");
  };

  const handleCreate = () => {
    const lowerGrid = Number(gridLower);
    const upperGrid = Number(gridUpper);
    if (
      strategy === "grid" &&
      ((gridLower.trim() === "") !== (gridUpper.trim() === "") ||
        (gridLower.trim() !== "" &&
          (!Number.isFinite(lowerGrid) ||
            !Number.isFinite(upperGrid) ||
            lowerGrid >= upperGrid)))
    ) {
      setBalanceMessage(
        "Enter both grid bounds and make sure the lower price is below the upper price, or leave both set to Auto.",
      );
      return;
    }

    if (!Number.isFinite(Number(investment)) || Number(investment) < 10) {
      setBalanceMessage("Minimum bot allocation is 10 USDT.");
      return;
    }
    if (
      strategy === "dca" &&
      (!Number.isFinite(Number(dcaAmount)) || Number(dcaAmount) <= 0)
    ) {
      setBalanceMessage("DCA amount per buy must be a positive amount.");
      return;
    }

    if (liveMode && !isConnected) {
      setBalanceMessage(
        "Connect your Orderly account before starting a live bot.",
      );
      return;
    }

    if (liveMode && (!hasSimulationExperience || !hasLiveAcknowledgment)) {
      setBalanceMessage(
        "Run this strategy in Simulation on the selected market until you are satisfied, then confirm the live trading risk before launching.",
      );
      return;
    }

    if (
      liveMode &&
      (availableBalance <= 0 || Number(investment) > availableBalance)
    ) {
      setBalanceMessage(
        availableBalance <= 0
          ? "Your Orderly account has no available collateral. Deposit supported collateral before starting a live bot."
          : "Your investment is greater than your available collateral. Lower the investment or deposit more collateral.",
      );
      return;
    }

    if (liveMode) {
      if (
        !Number.isFinite(maxSymbolLeverage) ||
        maxSymbolLeverage < 1 ||
        selectedLeverage > maxSymbolLeverage
      ) {
        setBalanceMessage(
          `The selected ${selectedLeverage}x leverage is unavailable for ${symbolDisplay(symbol)}. The market maximum is ${Number.isFinite(maxSymbolLeverage) ? `${maxSymbolLeverage}x` : "not available"}.`,
        );
        return;
      }

      const conflictingBot = bots.find(
        (bot) =>
          bot.liveMode &&
          bot.symbol === symbol &&
          (bot.status === "running" || (bot.position?.quantity ?? 0) > 0) &&
          getBotLeverage(bot) !== selectedLeverage,
      );
      if (conflictingBot) {
        setBalanceMessage(
          `Another live bot on ${symbolDisplay(symbol)} is running or has an open position at ${getBotLeverage(conflictingBot)}x. Use the same leverage or stop and close that position first.`,
        );
        return;
      }
    }

    setBalanceMessage("");
    setCreating(true);
    const willUseLive = liveMode;
    setTimeout(() => {
      const newBot: BotConfig = {
        id: generateId(),
        name:
          botName ||
          `${STRATEGY_INFO[strategy].label} #${generateId().slice(0, 4)}`,
        strategy,
        symbol,
        investment: Number(investment),
        status: "running",
        pnl: 0,
        pnlPct: 0,
        trades: 0,
        createdAt: Date.now(),
        params: currentBotParams,
        liveMode: willUseLive,
        realizedPnl: 0,
        position: null,
        markPrice: 0,
      };
      saveBots([newBot, ...bots]);
      setCreating(false);
      setBotName("");
      setInvestment("100");
      setTab("bots");
    }, 1200);
  };

  const toggleBot = (id: string) => {
    saveBots(
      bots.map((b) =>
        b.id === id
          ? {
              ...b,
              status: b.status === "running" ? "stopped" : "running",
            }
          : b,
      ),
    );
  };

  const deleteBot = (id: string) => {
    const bot = bots.find((item) => item.id === id);
    if (bot?.liveMode && hasOpenBotPosition(bot)) {
      setBalanceMessage(
        "This live bot still has an open position. Stop new entries and let it close the position before deleting the bot.",
      );
      return;
    }
    saveBots(bots.filter((b) => b.id !== id));
  };

  const totalInvestment = bots.reduce((sum, bot) => sum + bot.investment, 0);
  const totalPnl = bots.reduce((sum, bot) => sum + bot.pnl, 0);
  const runningCount = bots.filter((b) => b.status === "running").length;
  const liveCount = bots.filter(
    (b) => b.status === "running" && b.liveMode,
  ).length;
  const investmentNum = Number(investment);
  const balanceWarning =
    liveMode && isConnected && investmentNum > 0 && investmentNum > availableBalance;

  const stats = [
    {
      label: "Active Bots",
      value: runningCount,
      suffix: "",
      color: "#0ecb81",
    },
    {
      label: "Live Bots",
      value: liveCount,
      suffix: "",
      color: "#38e0f8",
    },
    {
      label: "Total Invested",
      value: totalInvestment.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
      prefix: "$",
      color: "#eaecef",
    },
    {
      label: "Total P&L",
      value: (totalPnl >= 0 ? "+" : "") + totalPnl.toFixed(2),
      prefix: "$",
      color: totalPnl >= 0 ? "#0ecb81" : "#f6465d",
    },
    {
      label: "Wallet Balance · Free Collateral",
      value: isConnected
        ? availableBalance.toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })
        : "—",
      prefix: isConnected ? "$" : "",
      color: "#eaecef",
    },
  ];

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "rgb(11, 14, 17)",
        maxWidth: 1100,
        margin: "0 auto",
      }}
    >
      {/* AI Capital Rotation ranks markets and never switches away from an open position. */}
      {bots
        .filter((bot) => bot.status === "running" && bot.strategy === "rotation")
        .map((bot) => (
          <BotRotationEngine key={bot.id} bot={bot} onUpdate={handleSniperUpdate} />
        ))}
      {/* Sniper signals are displayed in both simulation and live mode. */}
      {bots
        .filter(
          (bot) =>
            bot.strategy === "sniper" &&
            (bot.status === "running" ||
              (bot.status === "stopped" && hasOpenBotPosition(bot))),
        )
        .map((bot) => (
          <BotSniperEngine
            key={bot.id}
            bot={bot}
            onUpdate={handleSniperUpdate}
          />
        ))}
      {/* Live engines keep managing existing positions after entries are stopped. */}
      {bots
        .filter(
          (b) =>
            b.liveMode &&
            isConnected &&
            (b.status === "running" ||
              (b.status === "stopped" && hasOpenBotPosition(b))),
        )
        .map((bot) => (
          <BotLiveEngine
            key={bot.id}
            bot={bot}
            tradeLogs={logs.filter((log) => log.botId === bot.id)}
            onTradeExecuted={handleTradeExecuted}
            onPnlUpdate={handlePnlUpdate}
            onMarketDataStatus={handleMarketDataStatus}
            onInsufficientBalance={handleInsufficientBalance}
          />
        ))}
      {bots
        .filter(
          (b) =>
            !b.liveMode &&
            (b.status === "running" ||
              (b.status === "stopped" && hasOpenBotPosition(b))) &&
            (b.strategy === "trend" || b.strategy === "rotation"),
        )
        .map((bot) => (
          <BotPaperEngine
            key={bot.id}
            bot={bot}
            onPaperUpdate={handlePaperUpdate}
          />
        ))}
      {bots
        .filter(
          (b) =>
            !b.liveMode &&
            (b.status === "running" ||
              (b.status === "stopped" && hasOpenBotPosition(b))) &&
            b.strategy !== "trend" &&
            b.strategy !== "rotation",
        )
        .map((bot) => (
          <BotSimulationEngine
            key={bot.id}
            bot={bot}
            onTradeExecuted={handleTradeExecuted}
            onPnlUpdate={handlePnlUpdate}
            onMarketDataStatus={handleMarketDataStatus}
          />
        ))}

      <div
        className="bot-hero"
        style={{
          position: "relative",
          overflow: "hidden",
          borderRadius: "0 0 20px 20px",
          marginBottom: 24,
          minHeight: 180,
          display: "flex",
          alignItems: "center",
        }}
      >
        <div
          className="bot-hero-overlay"
          style={{
            position: "absolute",
            inset: 0,
            backgroundImage: "url(/bot-bg.webp)",
            backgroundSize: "cover",
            backgroundPosition: "center 30%",
            backgroundRepeat: "no-repeat",
            opacity: 0.18,
            filter: "blur(1px)",
          }}
        />
        <div
          style={{
            position: "absolute",
            inset: 0,
            background:
              "linear-gradient(135deg, rgba(11,14,17,0.85) 0%, rgba(11,14,17,0.6) 50%, rgba(11,14,17,0.85) 100%)",
          }}
        />
        <div
          style={{
            position: "absolute",
            bottom: 0,
            left: 0,
            right: 0,
            height: 2,
            background:
              "linear-gradient(90deg, transparent 0%, rgba(56,224,248,0.5) 50%, transparent 100%)",
          }}
        />

        <div
          style={{ position: "relative", zIndex: 1, padding: "28px 24px 24px" }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              marginBottom: 8,
            }}
          >
            <div
              className="brand-snowflake-crop"
              aria-hidden="true"
              style={{
                width: 40,
                height: 40,
                flexShrink: 0,
              }}
            >
              <img src="/logo.webp" alt="" />
            </div>
            <h1
              className="bot-hero-title"
              style={{
                fontSize: 26,
                fontWeight: 800,
                fontFamily: "Manrope, sans-serif",
                background: "linear-gradient(135deg, #38e0f8 0%, #0ecb81 100%)",
                WebkitBackgroundClip: "text",
                WebkitTextFillColor: "transparent",
                backgroundClip: "text",
                margin: 0,
              }}
            >
              FROSTAI BOT
            </h1>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            <p
              style={{
                color: "rgba(180,190,210,0.65)",
                fontSize: 13,
                margin: 0,
              }}
            >
              Automated trading strategies —
            </p>
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                color: "#38e0f8",
                letterSpacing: 0.5,
                fontFamily: "Manrope, sans-serif",
                textShadow: "0 0 12px rgba(56,224,248,0.6)",
              }}
            >
              ❄ Powered by FrostDex
            </span>
            {liveCount > 0 && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  fontSize: 11,
                  fontWeight: 700,
                  color: "#0ecb81",
                  background: "rgba(14,203,129,0.1)",
                  border: "1px solid rgba(14,203,129,0.25)",
                  borderRadius: 4,
                  padding: "2px 8px",
                }}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: "50%",
                    background: "#0ecb81",
                    boxShadow: "0 0 6px #0ecb81",
                    animation: "dot-pulse 1.5s ease infinite",
                    display: "inline-block",
                  }}
                />
                {liveCount} bot{liveCount > 1 ? "s" : ""} trading live
              </span>
            )}
          </div>
        </div>
      </div>

      {balanceMessage && (
        <div
          role="alert"
          style={{
            margin: "0 16px 20px",
            padding: "12px 16px",
            border: "1px solid rgba(246,70,93,0.3)",
            borderRadius: 8,
            background: "rgba(246,70,93,0.08)",
            color: "#f6a0a9",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            fontSize: 13,
          }}
        >
          <span>{balanceMessage}</span>
          <span
            style={{ display: "inline-flex", alignItems: "center", gap: 12 }}
          >
            <button
              onClick={() => {
                setBalanceMessage("");
                navigate("/portfolio/assets");
              }}
              style={{
                border: 0,
                padding: 0,
                background: "none",
                color: "#38e0f8",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Deposit collateral
            </button>
            <button
              onClick={() => setBalanceMessage("")}
              aria-label="Dismiss balance warning"
              style={{
                border: 0,
                padding: 0,
                background: "none",
                color: "rgba(180,190,210,0.7)",
                cursor: "pointer",
              }}
            >
              Dismiss
            </button>
          </span>
        </div>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
          gap: 12,
          marginBottom: 24,
          padding: "0 16px",
        }}
      >
        {stats.map((stat) => (
          <div
            key={stat.label}
            className="bot-card"
            style={{ padding: "16px 20px" }}
          >
            <div
              style={{
                fontSize: 11,
                color: "rgba(180,190,210,0.5)",
                fontWeight: 600,
                letterSpacing: 0.5,
                marginBottom: 6,
              }}
            >
              {stat.label}
            </div>
            <div style={{ fontSize: 20, fontWeight: 700, color: stat.color }}>
              {stat.prefix ?? ""}
              {stat.value}
              {stat.suffix ?? ""}
            </div>
          </div>
        ))}
      </div>

      <div
        style={{
          display: "flex",
          gap: 4,
          marginBottom: 20,
          borderBottom: "1px solid rgba(30,36,50,1)",
          paddingBottom: 0,
          overflowX: "auto",
          padding: "0 16px",
        }}
      >
        {(["bots", "create", "backtest", "logs"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            style={{
              background: "none",
              border: "none",
              cursor: "pointer",
              padding: "10px 18px",
              fontSize: 13,
              fontWeight: 600,
              fontFamily: "Manrope, sans-serif",
              color: tab === t ? "#38e0f8" : "rgba(180,190,210,0.5)",
              borderBottom:
                tab === t ? "2px solid #38e0f8" : "2px solid transparent",
              marginBottom: -1,
              whiteSpace: "nowrap",
              transition: "color 0.15s ease",
            }}
          >
            {t === "bots"
              ? `My Bots (${bots.length})`
              : t === "create"
                ? "+ Create Bot"
                : t === "backtest"
                  ? "📊 Backtest"
                  : `Trade History (${logs.length})`}
          </button>
        ))}
      </div>

      {tab === "bots" && (
        <div style={{ padding: "0 16px" }}>
          {bots.length === 0 ? (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 16,
                padding: "64px 24px",
                color: "rgba(180,190,210,0.4)",
                textAlign: "center",
              }}
            >
              <span style={{ fontSize: 48 }}>🤖</span>
              <div style={{ fontSize: 16, fontWeight: 600 }}>No bots yet</div>
              <div style={{ fontSize: 13 }}>
                Create your first automated trading bot
              </div>
              <button
                className="bot-launch-button"
                onClick={() => setTab("create")}
                style={{
                  borderRadius: 8,
                  padding: "10px 24px",
                  fontWeight: 700,
                  fontSize: 14,
                  cursor: "pointer",
                  fontFamily: "Manrope, sans-serif",
                }}
              >
                Create Bot
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {bots.map((bot) => {
                const info = STRATEGY_INFO[bot.strategy];
                const isRunning = bot.status === "running";
                const isSniper = bot.strategy === "sniper";
                const isLive = bot.liveMode;
                const botLeverage = getBotLeverage(bot);
                const botLogs = logs.filter((l) => l.botId === bot.id);
                return (
                  <div key={bot.id} className="bot-card">
                    <div
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 12,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 12,
                        }}
                      >
                        <div
                          style={{
                            width: 40,
                            height: 40,
                            borderRadius: 10,
                            background: `rgba(${
                              info.color === "#38e0f8"
                                ? "56,224,248"
                                : info.color === "#0ecb81"
                                  ? "14,203,129"
                                  : info.color === "#ff8a65"
                                    ? "255,138,101"
                                    : info.color === "#ff5b73"
                                      ? "255,91,115"
                                      : "240,185,11"
                            },0.12)`,
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            fontSize: 18,
                            flexShrink: 0,
                          }}
                        >
                          {info.icon}
                        </div>
                        <div>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              flexWrap: "wrap",
                            }}
                          >
                            <span
                              style={{
                                fontWeight: 700,
                                fontSize: 15,
                                color: "#eaecef",
                              }}
                            >
                              {bot.name}
                            </span>
                            <span
                              className={`bot-status-dot ${
                                isRunning ? "running" : "stopped"
                              }`}
                            />
                            <span
                              style={{
                                fontSize: 11,
                                color: isRunning
                                  ? "#0ecb81"
                                  : "rgba(180,190,210,0.4)",
                                fontWeight: 600,
                              }}
                            >
                              {isRunning ? "RUNNING" : "STOPPED"}
                            </span>
                            {isLive && (
                              <span
                                style={{
                                  fontSize: 10,
                                  fontWeight: 700,
                                  padding: "1px 7px",
                                  borderRadius: 4,
                                  background: "rgba(14,203,129,0.12)",
                                  color: "#0ecb81",
                                  border: "1px solid rgba(14,203,129,0.25)",
                                  letterSpacing: 0.5,
                                }}
                              >
                                ● LIVE
                              </span>
                            )}
                            {!isLive && (
                              <span
                                style={{
                                  fontSize: 10,
                                  fontWeight: 600,
                                  padding: "1px 7px",
                                  borderRadius: 4,
                                  background: "rgba(180,190,210,0.06)",
                                  color: "rgba(180,190,210,0.4)",
                                  letterSpacing: 0.5,
                                }}
                              >
                                SIMULATION
                              </span>
                            )}
                          </div>
                          <div
                            style={{
                              fontSize: 12,
                              color: "rgba(180,190,210,0.5)",
                              marginTop: 2,
                            }}
                          >
                            {isSniper
                              ? `${info.label} · Auto market scan · ${botLeverage}x · $${bot.investment.toLocaleString()}`
                              : `${info.label} · ${symbolDisplay(bot.symbol)} · ${botLeverage}x · $${bot.investment.toLocaleString()} · ${botLogs.length} trades`}
                          </div>
                          {isRunning &&
                            isLive &&
                            (!isConnected || availableBalance <= 0) && (
                              <div
                                role="alert"
                                style={{
                                  marginTop: 4,
                                  color: "#f6a0a9",
                                  fontSize: 11,
                                }}
                              >
                                {!isConnected
                                  ? "Live orders paused — connect your Orderly account."
                                  : `Live orders paused — $${availableBalance.toFixed(2)} free collateral. Deposit supported collateral to continue.`}
                                {isConnected && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      navigate("/portfolio/assets")
                                    }
                                    style={{
                                      marginLeft: 8,
                                      border: 0,
                                      padding: 0,
                                      background: "none",
                                      color: "#38e0f8",
                                      font: "inherit",
                                      fontWeight: 700,
                                      cursor: "pointer",
                                    }}
                                  >
                                    Deposit
                                  </button>
                                )}
                              </div>
                            )}
                          {isLive && hasOpenBotPosition(bot) && (
                            <div role="status" style={{ marginTop: 4, color: "#f0b90b", fontSize: 11 }}>
                              {isRunning
                                ? "The bot is managing its open live position. Stop will halt new entries but keep position management active."
                                : "New entries are stopped; the bot is still managing its open live position. Deletion stays disabled until it closes."}
                            </div>
                          )}
                          {isRunning && bot.pnl <= -bot.investment && (
                            <div
                              role="status"
                              style={{
                                marginTop: 4,
                                color: "#f6a0a9",
                                fontSize: 11,
                              }}
                            >
                              Bot allocation exhausted — new entries are paused.
                            </div>
                          )}
                          {isRunning &&
                            bot.strategy !== "sniper" &&
                            bot.strategy !== "trend" &&
                            bot.marketDataStatus === "unavailable" && (
                              <div
                                role="alert"
                                style={{
                                  marginTop: 4,
                                  color: "#f6a0a9",
                                  fontSize: 11,
                                }}
                              >
                                Market data unavailable — bot entries are
                                paused.
                              </div>
                            )}
                          {isRunning &&
                            !isLive &&
                            bot.strategy !== "trend" &&
                            bot.strategy !== "sniper" && (
                              <div
                                role="status"
                                style={{
                                  fontSize: 11,
                                  color:
                                    bot.marketDataStatus === "unavailable"
                                      ? "#f6465d"
                                      : "rgba(180,190,210,0.55)",
                                  marginTop: 4,
                                }}
                              >
                                {bot.marketDataStatus === "unavailable"
                                  ? "Simulation paused — market data or market rules unavailable."
                                  : bot.marketDataStatus === "ready"
                                    ? "Simulation active · checking live market prices every 20 seconds. Keep this page open."
                                    : "Starting simulation and loading market data..."}
                              </div>
                            )}
                          {isRunning && isSniper && (
                            <div
                              role="status"
                              style={{
                                fontSize: 11,
                                color:
                                  bot.marketDataStatus === "unavailable"
                                    ? "#f6465d"
                                    : bot.sniperAlert?.kind === "DUMP"
                                      ? "#ff8293"
                                      : bot.sniperAlert?.kind === "PUMP"
                                        ? "#f0b90b"
                                        : "rgba(180,190,210,0.55)",
                                marginTop: 4,
                              }}
                            >
                              {bot.marketDataStatus === "unavailable"
                                ? "Market data unavailable — scanning paused."
                                : bot.marketDataStatus !== "ready"
                                  ? "Scanning Orderly perpetual markets..."
                                  : bot.sniperAlert
                                    ? `${bot.sniperAlert.kind} · ${symbolDisplay(bot.sniperAlert.symbol)} · ${bot.sniperAlert.changePct >= 0 ? "+" : ""}${bot.sniperAlert.changePct.toFixed(2)}% · volume ${bot.sniperAlert.volumeRatio.toFixed(1)}× · $${bot.sniperAlert.price.toLocaleString()} · ${new Date(bot.sniperAlert.candleTime).toLocaleString()}`
                                    : `Scanning ${bot.sniperMarketCount ?? "all"} active markets · waiting for a 2.5% one-hour pump or 2% drawdown with 1.5× relative volume. Keep this page open.`}
                            </div>
                          )}
                          {isRunning && bot.strategy === "rotation" && (
                            <div style={{ fontSize: 11, color: bot.marketDataStatus === "unavailable" ? "#f6465d" : "rgba(180,190,210,0.55)", marginTop: 4 }}>
                              {bot.marketDataStatus === "unavailable"
                                ? "Market scan unavailable — no new entries will be opened."
                                : bot.marketDataStatus === "ready"
                                  ? `Scanned ${bot.sniperMarketCount ?? 0} markets · ${bot.rotationScore ? `top setup score ${bot.rotationScore.toFixed(2)}` : "waiting for a qualified trend"} · ${bot.paperPosition || bot.position?.quantity ? "holding current market" : "auto-rotating"}`
                                  : "Scanning active markets for the strongest trend..."}
                            </div>
                          )}
                          {isRunning && !isLive && bot.strategy === "trend" && (
                            <div
                              style={{
                                fontSize: 11,
                                color:
                                  bot.marketDataStatus === "unavailable"
                                    ? "#f6465d"
                                    : "rgba(180,190,210,0.55)",
                                marginTop: 4,
                              }}
                            >
                              {bot.marketDataStatus === "unavailable"
                                ? "Market data unavailable — paper trading is paused."
                                : bot.marketDataStatus === "ready"
                                  ? bot.paperPosition
                                    ? `Paper position open · stop $${bot.paperPosition.stopPrice.toLocaleString()} · target $${bot.paperPosition.targetPrice.toLocaleString()}`
                                    : "Waiting for RSI/EMA signal. Keep this page open."
                                  : "Connecting to live market data..."}
                            </div>
                          )}
                        </div>
                      </div>

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 16,
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ textAlign: "right" }}>
                          <div
                            style={{
                              fontSize: 16,
                              fontWeight: 700,
                              color: bot.pnl >= 0 ? "#0ecb81" : "#f6465d",
                            }}
                          >
                            {bot.pnl >= 0 ? "+" : ""}${bot.pnl.toFixed(2)}
                          </div>
                          <div
                            style={{
                              fontSize: 11,
                              color: bot.pnlPct >= 0 ? "#0ecb81" : "#f6465d",
                              fontWeight: 600,
                            }}
                          >
                            {bot.pnlPct >= 0 ? "+" : ""}
                            {bot.pnlPct.toFixed(2)}%
                          </div>
                        </div>

                        <div style={{ display: "flex", gap: 8 }}>
                          {!isLive && (
                            <button
                              onClick={() => configureLiveBot(bot)}
                              style={{
                                background: "rgba(56,224,248,0.08)",
                                border: "1px solid rgba(56,224,248,0.25)",
                                borderRadius: 6,
                                color: "#38e0f8",
                                cursor: "pointer",
                                fontSize: 12,
                                fontWeight: 600,
                                padding: "6px 10px",
                                fontFamily: "Manrope, sans-serif",
                              }}
                            >
                              Configure Live
                            </button>
                          )}
                          <button
                            onClick={() => toggleBot(bot.id)}
                            style={{
                              background: isRunning
                                ? "rgba(246,70,93,0.1)"
                                : "rgba(14,203,129,0.1)",
                              border: `1px solid ${
                                isRunning
                                  ? "rgba(246,70,93,0.25)"
                                  : "rgba(14,203,129,0.25)"
                              }`,
                              borderRadius: 6,
                              color: isRunning ? "#f6465d" : "#0ecb81",
                              cursor: "pointer",
                              fontSize: 12,
                              fontWeight: 600,
                              padding: "6px 12px",
                              fontFamily: "Manrope, sans-serif",
                            }}
                          >
                            {isRunning
                              ? isLive && hasOpenBotPosition(bot)
                                ? "Stop Entries"
                                : "Stop"
                              : "Start"}
                          </button>
                          <button
                            onClick={() => deleteBot(bot.id)}
                            disabled={isLive && hasOpenBotPosition(bot)}
                            title={
                              isLive && hasOpenBotPosition(bot)
                                ? "Cannot delete a bot with an open live position."
                                : undefined
                            }
                            style={{
                              background: "none",
                              border: "1px solid rgba(30,36,50,1)",
                              borderRadius: 6,
                              color: isLive && hasOpenBotPosition(bot)
                                ? "rgba(180,190,210,0.2)"
                                : "rgba(180,190,210,0.4)",
                              cursor: isLive && hasOpenBotPosition(bot)
                                ? "not-allowed"
                                : "pointer",
                              fontSize: 12,
                              padding: "6px 10px",
                            }}
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                    </div>

                    <div
                      style={{
                        display: "flex",
                        gap: 16,
                        marginTop: 14,
                        flexWrap: "wrap",
                      }}
                    >
                      {Object.entries(bot.params)
                        .filter(
                          ([key]) =>
                            bot.strategy !== "trend" ||
                            !["interval", "grids", "lower", "upper"].includes(
                              key,
                            ),
                        )
                        .map(([k, v]) => (
                          <div key={k} style={{ fontSize: 11 }}>
                            <span
                              style={{
                                color: "rgba(180,190,210,0.4)",
                                textTransform: "uppercase",
                                letterSpacing: 0.5,
                              }}
                            >
                              {k}:{" "}
                            </span>
                            <span style={{ color: "#eaecef", fontWeight: 600 }}>
                              {String(
                                bot.strategy === "trend" && k === "stopAtr"
                                  ? normalizeTrendParameter(v, 2)
                                  : bot.strategy === "trend" &&
                                      k === "rewardRisk"
                                    ? normalizeTrendParameter(v, 2.5)
                                    : v,
                              )}
                            </span>
                          </div>
                        ))}
                      <div style={{ fontSize: 11 }}>
                        <span
                          style={{
                            color: "rgba(180,190,210,0.4)",
                            textTransform: "uppercase",
                            letterSpacing: 0.5,
                          }}
                        >
                          created:{" "}
                        </span>
                        <span style={{ color: "#eaecef", fontWeight: 600 }}>
                          {new Date(bot.createdAt).toLocaleDateString()}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === "create" && (
        <div style={{ maxWidth: 600, padding: "0 16px" }}>
          <div style={{ marginBottom: 24 }}>
            <div style={labelStyle}>Strategy</div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, 1fr)",
                gap: 10,
              }}
            >
              {(
                ["rotation", "grid", "dca", "signal", "trend", "sniper"] as BotStrategy[]
              ).map((s) => {
                const info = STRATEGY_INFO[s];
                const selected = strategy === s;
                return (
                  <button
                    key={s}
                    onClick={() => {
                      setStrategy(s);
                    }}
                    style={{
                      background: selected
                        ? `rgba(${
                            info.color === "#38e0f8"
                              ? "56,224,248"
                              : info.color === "#0ecb81"
                                ? "14,203,129"
                                : info.color === "#ff8a65"
                                  ? "255,138,101"
                                  : "240,185,11"
                          },0.1)`
                        : "rgb(20,24,30)",
                      border: `1px solid ${
                        selected ? info.color : "rgba(30,36,50,1)"
                      }`,
                      borderRadius: 10,
                      padding: "14px 10px",
                      cursor: "pointer",
                      textAlign: "left",
                      transition: "all 0.15s ease",
                      fontFamily: "Manrope, sans-serif",
                    }}
                  >
                    <div style={{ fontSize: 22, marginBottom: 6 }}>
                      {info.icon}
                    </div>
                    <div
                      style={{
                        fontSize: 13,
                        fontWeight: 700,
                        color: selected ? info.color : "#eaecef",
                      }}
                    >
                      {info.label}
                    </div>
                    <div
                      style={{
                        fontSize: 11,
                        color: "rgba(180,190,210,0.5)",
                        marginTop: 4,
                        lineHeight: 1.4,
                      }}
                    >
                      {info.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 14,
              marginBottom: 20,
            }}
          >
            {strategy === "rotation" ? (
              <>
                <div>
                  <label htmlFor="bot-name" style={labelStyle}>Bot Name (optional)</label>
                  <input id="bot-name" value={botName} onChange={(e) => setBotName(e.target.value)}
                    placeholder="AI Capital Rotation Desk" style={inputStyle} />
                </div>
                <div>
                  <label style={labelStyle}>Market Universe</label>
                  <div style={{ ...inputStyle, minHeight: 42, display: "flex", alignItems: "center", color: "#38e0f8" }}>
                    Auto-scan active Orderly USDC/USDT perpetuals
                  </div>
                  <div style={{ marginTop: 7, color: "rgba(180,190,210,0.65)", fontSize: 12, lineHeight: 1.5 }}>
                    Ranks up to 40 markets every 2 minutes. Opens only after a confirmed 15-minute trend/momentum signal; keeps the current market while a position is open.
                  </div>
                </div>
              </>
            ) : strategy === "sniper" ? (
              <div>
                <label htmlFor="sniper-market-selection" style={labelStyle}>
                  Sniper Market Selection
                </label>
                <select
                  id="sniper-market-selection"
                  value={sniperAutoScan ? "all" : "single"}
                  onChange={(event) => {
                    const autoScan = event.target.value === "all";
                    setSniperAutoScan(autoScan);
                  }}
                  style={inputStyle}
                >
                  <option value="all">Auto-scan all markets</option>
                  <option value="single">Choose one coin</option>
                </select>
                {!sniperAutoScan && (
                  <div style={{ marginTop: 10 }}>
                    <label htmlFor="bot-symbol" style={labelStyle}>
                      Coin
                    </label>
                    <select
                      id="bot-symbol"
                      value={symbol}
                      onChange={(event) => setSymbol(event.target.value)}
                      style={inputStyle}
                    >
                      {allSymbols.map((marketSymbol) => (
                        <option key={marketSymbol} value={marketSymbol}>
                          {symbolDisplay(marketSymbol)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div
                  style={{
                    marginTop: 8,
                    color: "rgba(180,190,210,0.65)",
                    fontSize: 12,
                    lineHeight: 1.5,
                  }}
                >
                  {sniperAutoScan
                    ? "Scans active Orderly perpetual markets and selects the strongest pump/dump signal."
                    : "Watches only the selected market for the same pump/dump signal."}
                </div>
              </div>
            ) : (
              <>
                <div>
                  <label htmlFor="bot-name" style={labelStyle}>
                    Bot Name (optional)
                  </label>
                  <input
                    id="bot-name"
                    value={botName}
                    onChange={(e) => setBotName(e.target.value)}
                    placeholder={`My ${STRATEGY_INFO[strategy].label}`}
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="bot-symbol" style={labelStyle}>
                    Symbol
                  </label>
                  <select
                    id="bot-symbol"
                    value={symbol}
                    onChange={(e) => setSymbol(e.target.value)}
                    style={inputStyle}
                  >
                    {allSymbols.map((s) => (
                      <option key={s} value={s}>
                        {symbolDisplay(s)}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}
            <div>
              <label htmlFor="bot-investment" style={labelStyle}>
                Investment ({strategy === "sniper" ? "USD" : quoteAsset})
                {isConnected && (
                  <span
                    style={{
                      marginLeft: 6,
                      color: "rgba(56,224,248,0.5)",
                      fontWeight: 500,
                      textTransform: "none",
                      letterSpacing: 0,
                    }}
                  >
                    available {strategy === "sniper" ? "USD" : quoteAsset}{" "}
                    {availableBalance.toFixed(2)}
                  </span>
                )}
              </label>
              <input
                id="bot-investment"
                type="number"
                value={investment}
                onChange={(e) => setInvestment(e.target.value)}
                placeholder="100"
                min="10"
                step="1"
                style={inputStyle}
              />
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
                {[10, 25, 50, 100, 250, 500].map((amount) => (
                  <button
                    key={amount}
                    type="button"
                    onClick={() => setInvestment(String(amount))}
                    aria-pressed={Number(investment) === amount}
                    style={{
                      border: `1px solid ${Number(investment) === amount ? "#38e0f8" : "rgba(30,36,50,1)"}`,
                      borderRadius: 7,
                      padding: "6px 11px",
                      background: Number(investment) === amount ? "rgba(56,224,248,0.12)" : "rgb(20,24,30)",
                      color: Number(investment) === amount ? "#38e0f8" : "#aab4c5",
                      fontSize: 12,
                      cursor: "pointer",
                    }}
                  >
                    $ {amount}
                  </button>
                ))}
              </div>
              <div style={{ marginTop: 5, fontSize: 11, color: "rgba(180,190,210,0.55)" }}>
                Minimum 10 USDT. Enter any amount above the minimum; each bot uses its own allocation.
              </div>
              {liveMode &&
                strategy !== "dca" &&
                strategy !== "sniper" &&
                minimumOrderNotional > 0 && (
                  <div
                    aria-live="polite"
                    style={{
                      fontSize: 11,
                      color: "rgba(240,185,11,0.75)",
                      marginTop: 4,
                    }}
                  >
                    Minimum order for {symbolDisplay(symbol)}: {quoteAsset}{" "}
                    {minimumOrderNotional.toFixed(2)}
                  </div>
                )}
              {balanceWarning && availableBalance > 0 && (
                <div
                  style={{
                    fontSize: 11,
                    color: "#f6465d",
                    marginTop: 4,
                  }}
                >
                  ⚠ Investment exceeds available balance ($
                  {availableBalance.toFixed(2)} free). Lower the investment or
                  deposit more collateral.{" "}
                  <button
                    type="button"
                    onClick={() => navigate("/portfolio/assets")}
                    style={{
                      border: 0,
                      padding: 0,
                      background: "none",
                      color: "#38e0f8",
                      font: "inherit",
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    Deposit
                  </button>
                </div>
              )}
              {liveMode && isConnected && availableBalance <= 0 && (
                <div
                  role="alert"
                  style={{
                    fontSize: 11,
                    color: "#f6465d",
                    marginTop: 4,
                  }}
                >
                  No available balance.{" "}
                  <button
                    type="button"
                    onClick={() => navigate("/portfolio/assets")}
                    style={{
                      border: 0,
                      padding: 0,
                      background: "none",
                      color: "#38e0f8",
                      font: "inherit",
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    Deposit collateral
                  </button>
                </div>
              )}
            </div>
          </div>

          {strategy === "grid" && (
            <div style={{ marginBottom: 20 }}>
              <div style={sectionLabelStyle}>Grid Parameters</div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr 1fr",
                  gap: 12,
                }}
              >
                <div>
                  <label htmlFor="grid-upper" style={labelStyle}>
                    Upper Price
                  </label>
                  <input
                    id="grid-upper"
                    value={gridUpper}
                    onChange={(e) => setGridUpper(e.target.value)}
                    placeholder="Auto"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="grid-lower" style={labelStyle}>
                    Lower Price
                  </label>
                  <input
                    id="grid-lower"
                    value={gridLower}
                    onChange={(e) => setGridLower(e.target.value)}
                    placeholder="Auto"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="grid-count" style={labelStyle}>
                    Grid Count
                  </label>
                  <input
                    id="grid-count"
                    type="number"
                    value={gridCount}
                    onChange={(e) => setGridCount(e.target.value)}
                    min="3"
                    max="200"
                    style={inputStyle}
                  />
                </div>
              </div>
            </div>
          )}

          {strategy === "dca" && (
            <div style={{ marginBottom: 20 }}>
              <div style={sectionLabelStyle}>DCA Parameters</div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 12,
                }}
              >
                <div>
                  <label htmlFor="dca-interval" style={labelStyle}>
                    Buy Interval
                  </label>
                  <select
                    id="dca-interval"
                    value={dcaInterval}
                    onChange={(e) => setDcaInterval(e.target.value)}
                    style={inputStyle}
                  >
                    {[
                      "15m",
                      "30m",
                      "1h",
                      "4h",
                      "8h",
                      "12h",
                      "1d",
                      "3d",
                      "1w",
                    ].map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>
                    Amount per Buy ({quoteAsset})
                  </label>
                  <input
                    type="number"
                    value={dcaAmount}
                    onChange={(e) => setDcaAmount(e.target.value)}
                    min="0.01"
                    style={inputStyle}
                  />
                </div>
              </div>
            </div>
          )}

          {strategy === "signal" && (
            <div style={{ marginBottom: 20 }}>
              <div style={sectionLabelStyle}>Signal Parameters</div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: 12,
                }}
              >
                <div>
                  <label htmlFor="signal-rsi" style={labelStyle}>
                    RSI Period
                  </label>
                  <input
                    id="signal-rsi"
                    type="number"
                    value={sigRsi}
                    onChange={(e) => setSigRsi(e.target.value)}
                    min="2"
                    max="50"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="signal-rsi-oversold" style={labelStyle}>
                    RSI Oversold
                  </label>
                  <input
                    id="signal-rsi-oversold"
                    type="number"
                    value={sigRsiOversold}
                    onChange={(e) => setSigRsiOversold(e.target.value)}
                    min="10"
                    max="50"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="signal-rsi-overbought" style={labelStyle}>
                    RSI Overbought
                  </label>
                  <input
                    id="signal-rsi-overbought"
                    type="number"
                    value={sigRsiOverbought}
                    onChange={(e) => setSigRsiOverbought(e.target.value)}
                    min="50"
                    max="90"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="signal-ema-fast" style={labelStyle}>
                    EMA Fast
                  </label>
                  <input
                    id="signal-ema-fast"
                    type="number"
                    value={sigEmaFast}
                    onChange={(e) => setSigEmaFast(e.target.value)}
                    min="3"
                    max="50"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="signal-ema" style={labelStyle}>
                    EMA Slow
                  </label>
                  <input
                    id="signal-ema"
                    type="number"
                    value={sigEma}
                    onChange={(e) => setSigEma(e.target.value)}
                    min="5"
                    max="200"
                    style={inputStyle}
                  />
                </div>
              </div>
            </div>
          )}

          {strategy === "trend" && (
            <div style={{ marginBottom: 20 }}>
              <div style={sectionLabelStyle}>Risk-Managed Trend Parameters</div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 12,
                }}
              >
                <div>
                  <label htmlFor="trend-stop-atr" style={labelStyle}>
                    Stop Distance (ATR)
                  </label>
                  <input
                    id="trend-stop-atr"
                    type="number"
                    value={trendStopAtr}
                    onChange={(e) => setTrendStopAtr(e.target.value)}
                    onBlur={() =>
                      setTrendStopAtr(
                        String(normalizeTrendParameter(trendStopAtr, 2)),
                      )
                    }
                    min="1"
                    max="5"
                    step="0.5"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="trend-reward-risk" style={labelStyle}>
                    Target (R multiple)
                  </label>
                  <input
                    id="trend-reward-risk"
                    type="number"
                    value={trendRewardRisk}
                    onChange={(e) => setTrendRewardRisk(e.target.value)}
                    onBlur={() =>
                      setTrendRewardRisk(
                        String(normalizeTrendParameter(trendRewardRisk, 2.5)),
                      )
                    }
                    min="1"
                    max="5"
                    step="0.5"
                    style={inputStyle}
                  />
                </div>
              </div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                  gap: 12,
                  marginTop: 12,
                }}
              >
                <div>
                  <label htmlFor="trend-signal-rsi" style={labelStyle}>
                    Signal RSI Period
                  </label>
                  <input
                    id="trend-signal-rsi"
                    type="number"
                    value={sigRsi}
                    onChange={(e) => setSigRsi(e.target.value)}
                    min="2"
                    max="50"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="trend-signal-ema" style={labelStyle}>
                    Signal EMA Slow
                  </label>
                  <input
                    id="trend-signal-ema"
                    type="number"
                    value={sigEma}
                    onChange={(e) => setSigEma(e.target.value)}
                    min="5"
                    max="200"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="trend-signal-rsi-oversold" style={labelStyle}>
                    RSI Oversold
                  </label>
                  <input
                    id="trend-signal-rsi-oversold"
                    type="number"
                    value={sigRsiOversold}
                    onChange={(e) => setSigRsiOversold(e.target.value)}
                    min="10"
                    max="50"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label
                    htmlFor="trend-signal-rsi-overbought"
                    style={labelStyle}
                  >
                    RSI Overbought
                  </label>
                  <input
                    id="trend-signal-rsi-overbought"
                    type="number"
                    value={sigRsiOverbought}
                    onChange={(e) => setSigRsiOverbought(e.target.value)}
                    min="50"
                    max="90"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="trend-signal-ema-fast" style={labelStyle}>
                    Signal EMA Fast
                  </label>
                  <input
                    id="trend-signal-ema-fast"
                    type="number"
                    value={sigEmaFast}
                    onChange={(e) => setSigEmaFast(e.target.value)}
                    min="3"
                    max="50"
                    style={inputStyle}
                  />
                </div>
              </div>
              <div
                style={{
                  marginTop: 10,
                  fontSize: 12,
                  color: "rgba(180,190,210,0.5)",
                  lineHeight: 1.5,
                }}
              >
                Entries use RSI/EMA signals only. Position sizing targets up to
                1% allocation risk with an ATR-based stop and a configurable
                reward target; notional is capped at 25%. Live stops are
                monitored by this app and can slip or fail during outages.
              </div>
            </div>
          )}

          <div style={{ marginBottom: 20 }}>
            <label htmlFor="bot-entry-frame" style={labelStyle}>
              Entry time frame
            </label>
            <select
              id="bot-entry-frame"
              value={entryFrame}
              onChange={(event) => setEntryFrame(event.target.value)}
              style={{ ...inputStyle }}
            >
              <option value="auto">Auto (cost-aware, recommended)</option>
              <option value="5">5 minutes</option>
              <option value="15">15 minutes</option>
              <option value="60">1 hour</option>
            </select>
            <div
              style={{
                marginTop: 6,
                fontSize: 11,
                color: "rgba(180,190,210,0.5)",
              }}
            >
              Auto picks, per market, the shortest frame whose round-trip costs
              (fees + slippage) stay under 25% of the risk taken per trade, so
              you get as many signals as costs can pay for. Shorter frames give
              more signals but a higher break-even win rate.
            </div>
            {getEffectiveLeverage(selectedLeverage, Number(investment)) >
              selectedLeverage && (
              <div
                aria-live="polite"
                style={{ marginTop: 6, fontSize: 11, color: "#f0b90b" }}
              >
                Leverage will be raised to{" "}
                {getEffectiveLeverage(selectedLeverage, Number(investment))}x
                automatically: a ${Number(investment)} allocation cannot afford
                the exchange minimum order at {selectedLeverage}x. Position
                size and risk per trade stay the same.
              </div>
            )}
          </div>
          <div style={{ marginBottom: 20 }}>
            <label htmlFor="bot-leverage" style={labelStyle}>
              Trade Leverage
              {Number.isFinite(maxSymbolLeverage) && maxSymbolLeverage >= 1
                ? ` · ${symbolDisplay(symbol)} max ${maxSymbolLeverage}x`
                : ""}
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <input
                aria-label="Trade leverage"
                type="range"
                min="1"
                max="100"
                step="1"
                value={selectedLeverage}
                onChange={(event) => setSimulationLeverage(event.target.value)}
                style={{ ...inputStyle, padding: 0, accentColor: "#38e0f8" }}
              />
              <input
                id="bot-leverage"
                type="number"
                min="1"
                max="100"
                step="1"
                value={simulationLeverage}
                onChange={(event) => setSimulationLeverage(event.target.value)}
                style={{ ...inputStyle, width: 96, flexShrink: 0 }}
              />
              <span style={{ color: "#38e0f8", fontSize: 13, fontWeight: 700 }}>
                ×
              </span>
            </div>
            <div
              style={{
                marginTop: 6,
                fontSize: 11,
                color: "rgba(180,190,210,0.5)",
                lineHeight: 1.5,
              }}
            >
              {liveMode
                ? `Live orders set ${simulationLeverage}x leverage for ${symbolDisplay(symbol)} before entry (market max: ${Number.isFinite(maxSymbolLeverage) ? `${maxSymbolLeverage}x` : "loading"}). Orderly leverage is shared by this account and symbol, so changing it can affect other positions. A connected wallet and positive free collateral are required before every order.`
                : "Simulation supports 1x–100x leverage. Higher leverage magnifies losses and increases liquidation risk; backtest results are not a profit guarantee."}
            </div>
            {liveMode &&
              Number.isFinite(maxSymbolLeverage) &&
              selectedLeverage > maxSymbolLeverage && (
                <div role="alert" style={{ marginTop: 6, color: "#f6465d", fontSize: 11 }}>
                  This market does not support {selectedLeverage}x. Reduce leverage to {maxSymbolLeverage}x or less before starting.
                </div>
              )}
          </div>

          {/* Live Mode Toggle */}
          <div
            style={{
              background: liveMode
                ? "rgba(14,203,129,0.06)"
                : "rgba(20,24,30,1)",
              border: `1px solid ${
                liveMode ? "rgba(14,203,129,0.25)" : "rgba(30,36,50,1)"
              }`,
              borderRadius: 8,
              padding: "14px 16px",
              marginBottom: 20,
              display: "flex",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <div>
              <div
                style={{
                  fontSize: 13,
                  fontWeight: 700,
                  color: liveMode ? "#0ecb81" : "#eaecef",
                  marginBottom: 4,
                }}
              >
                {liveMode ? "Live Trading Mode" : "Simulation Mode"}
              </div>
              <div
                style={{
                  fontSize: 12,
                  color: "rgba(180,190,210,0.5)",
                }}
              >
                {liveMode
                  ? isConnected
                    ? "Starting a bot in Live Mode places real orders using your Orderly account."
                    : "⚠ Connect your wallet first to use live trading."
                  : strategy === "trend"
                    ? "Paper trades use Orderly market data and the selected strategy. No real orders or funds are used."
                    : strategy === "sniper"
                      ? "Pump signals open simulated positions; dump signals close them. No real orders or funds are used."
                      : strategy === "rotation"
                        ? "Simulation ranks markets and paper-trades the strongest confirmed long trend. No real orders or funds are used."
                        : "Bot runs in simulation mode — no real orders are placed."}
              </div>
              <div style={{ marginTop: 10 }}>
                {!liveMode && (
                  <div
                    style={{
                      fontSize: 11,
                      color: hasSimulationExperience
                        ? "#0ecb81"
                        : "rgba(180,190,210,0.65)",
                    }}
                  >
                    {hasSimulationExperience
                      ? `${simulationTradeCount} simulation fill${simulationTradeCount === 1 ? "" : "s"} found for this strategy and market. Keep testing as long as you need.`
                      : `Run this ${STRATEGY_INFO[strategy].label} on ${symbolDisplay(symbol)} in Simulation and let it trade until you are satisfied.`}
                  </div>
                )}
                {liveMode && !hasSimulationExperience && (
                  <div
                    style={{
                      marginTop: 6,
                      fontSize: 11,
                      color: "#f6a0a9",
                    }}
                  >
                    Run this strategy in Simulation on this market before
                    starting a live bot.
                  </div>
                )}
                {liveMode && !isConnected && (
                  <div
                    style={{
                      marginTop: 6,
                      fontSize: 11,
                      color: "#f6a0a9",
                    }}
                  >
                    Connect your Orderly wallet before starting a live bot.
                  </div>
                )}
                {liveMode && isConnected && availableBalance <= 0 && (
                  <div
                    style={{
                      marginTop: 6,
                      fontSize: 11,
                      color: "#f6a0a9",
                    }}
                  >
                    Deposit collateral before starting a live bot.
                  </div>
                )}
                {hasSimulationExperience && (
                  <label
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 8,
                      marginTop: 8,
                      fontSize: 11,
                      lineHeight: 1.5,
                      color: "rgba(180,190,210,0.75)",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={hasLiveAcknowledgment}
                      onChange={(event) =>
                        setLiveAcknowledgedConfig(
                          event.target.checked ? liveConfigKey : null,
                        )
                      }
                    />
                    I ran this strategy in Simulation on this market for as
                    long as I needed, am satisfied with my testing, understand
                    that simulation does not guarantee live performance, and
                    accept that live trading can lose my funds.
                  </label>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setLiveMode((enabled) => !enabled)}
              aria-label={liveMode ? "Disable live mode" : "Enable live mode"}
              aria-pressed={liveMode}
              style={{
                flexShrink: 0,
                width: 44,
                height: 24,
                borderRadius: 12,
                border: "none",
                background: liveMode ? "#0ecb81" : "rgba(30,36,50,1)",
                cursor: "pointer",
                position: "relative",
              }}
            >
              <span
                style={{
                  position: "absolute",
                  top: 3,
                  left: liveMode ? 23 : 3,
                  width: 18,
                  height: 18,
                  borderRadius: "50%",
                  background: "#fff",
                }}
              />
            </button>
          </div>

          {/* Risk Warning */}
          <div
            style={{
              background: "rgba(246,70,93,0.06)",
              border: "1px solid rgba(246,70,93,0.15)",
              borderRadius: 8,
              padding: "12px 16px",
              marginBottom: 20,
              fontSize: 12,
              color: "rgba(246,70,93,0.8)",
              lineHeight: 1.5,
            }}
          >
            {strategy === "sniper"
              ? "⚠️ Sniper signals can be noisy or delayed. Live trades use up to 10% of the bot allocation per entry and can lose money; alerts are not a guarantee."
              : strategy === "rotation"
                ? "⚠️ Rotation is long-only on the current Orderly bot engine. It may stay in cash when no market qualifies. Live trading can lose funds; no profit is guaranteed."
                : "⚠️ Trading bots involve financial risk. Only invest what you can afford to lose. Past performance does not guarantee future results."}
          </div>

          <button
            className="bot-launch-button"
            onClick={handleCreate}
            disabled={
              creating ||
              !investment ||
              !Number.isFinite(Number(investment)) ||
              Number(investment) < 10 ||
              (liveMode &&
                (!isConnected || availableBalance <= 0 || balanceWarning))
            }
            style={{
              width: "100%",
              padding: "14px",
              borderRadius: 8,
              fontSize: 15,
              fontWeight: 700,
              cursor:
                creating ||
                (liveMode &&
                  (!isConnected || availableBalance <= 0 || balanceWarning))
                  ? "not-allowed"
                  : "pointer",
              fontFamily: "Manrope, sans-serif",
            }}
          >
            {creating
              ? "Creating Bot..."
              : liveMode && !isConnected
                ? "Connect Wallet to Use Live Mode"
                : `🚀 Launch ${STRATEGY_INFO[strategy].label}${
                    liveMode ? " (Live)" : " (Simulation)"
                  }`}
          </button>
        </div>
      )}

      {tab === "logs" && (
        <div style={{ padding: "0 16px" }}>
          {logs.length === 0 ? (
            <div
              style={{
                textAlign: "center",
                padding: "64px 24px",
                color: "rgba(180,190,210,0.35)",
              }}
            >
              <div style={{ fontSize: 40, marginBottom: 12 }}>📋</div>
              <div style={{ fontSize: 15, fontWeight: 600 }}>
                No trade history yet
              </div>
            </div>
          ) : (
            <div>
              {logs.slice(0, 100).map((log) => {
                const bot = bots.find((b) => b.id === log.botId);
                return (
                  <div
                    key={log.id}
                    style={{
                      display: "grid",
                      gridTemplateColumns:
                        "1fr 80px 130px 100px 110px 90px 120px",
                      gap: 8,
                      padding: "10px 16px",
                      fontSize: 13,
                      borderBottom: "1px solid rgba(30,36,50,0.5)",
                      alignItems: "center",
                    }}
                  >
                    <div style={{ color: "#eaecef", fontWeight: 600 }}>
                      {bot?.name || log.botId}
                    </div>
                    <div>
                      <span
                        style={{
                          fontSize: 11,
                          fontWeight: 700,
                          padding: "2px 8px",
                          borderRadius: 4,
                          background:
                            log.side === "BUY"
                              ? "rgba(14,203,129,0.12)"
                              : "rgba(246,70,93,0.12)",
                          color: log.side === "BUY" ? "#0ecb81" : "#f6465d",
                        }}
                      >
                        {log.side}
                      </span>
                    </div>
                    <div style={{ color: "rgba(180,190,210,0.7)" }}>
                      {symbolDisplay(log.symbol)}
                    </div>
                    <div style={{ textAlign: "right", color: "#eaecef" }}>
                      {log.qty}
                    </div>
                    <div style={{ textAlign: "right", color: "#eaecef" }}>
                      ${log.price.toFixed(2)}
                    </div>
                    <div>
                      {log.live ? (
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: 700,
                            color: "#0ecb81",
                          }}
                        >
                          LIVE
                        </span>
                      ) : (
                        <span
                          style={{
                            fontSize: 10,
                            color: "rgba(180,190,210,0.35)",
                          }}
                        >
                          SIM
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        textAlign: "right",
                        color: "rgba(180,190,210,0.45)",
                        fontSize: 11,
                      }}
                    >
                      {new Date(log.ts).toLocaleString()}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === "backtest" && (
        <div>
          <Suspense fallback={<div>Loading chart...</div>}>
            <BotBacktest defaultStrategy="signal" defaultSymbol="BTC" />
          </Suspense>
        </div>
      )}
    </div>
  );
}

const labelStyle: React.CSSProperties = {
  display: "block",
  fontSize: 11,
  fontWeight: 700,
  color: "rgba(180,190,210,0.5)",
  letterSpacing: 0.5,
  textTransform: "uppercase",
  marginBottom: 6,
};

const sectionLabelStyle: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 700,
  color: "rgba(180,190,210,0.5)",
  letterSpacing: 1,
  textTransform: "uppercase",
  marginBottom: 10,
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  background: "rgb(20,24,30)",
  border: "1px solid rgba(30,36,50,1)",
  borderRadius: 8,
  padding: "10px 12px",
  color: "#eaecef",
  fontSize: 14,
  fontFamily: "Manrope, sans-serif",
  outline: "none",
  boxSizing: "border-box",
};
