import { useState, useCallback, useEffect } from "react";
import { useBinanceFeed } from "@/hooks/useBinanceFeed";
import {
  runBacktest,
  type BacktestResult,
  type Strategy,
  type Timeframe,
} from "@/utils/backtest";
import { getDcaIntervalMs } from "@/utils/bot-strategy";
import BotChart from "./BotChart";

const SYMBOLS = [
  { value: "BTC", label: "BTC/USDT" },
  { value: "ETH", label: "ETH/USDT" },
  { value: "SOL", label: "SOL/USDT" },
  { value: "ARB", label: "ARB/USDT" },
  { value: "BNB", label: "BNB/USDT" },
];

const MAX_BACKTEST_CANDLES = 1000;
const TIMEFRAMES: Timeframe[] = ["1m", "15m", "1h", "4h", "1d"];
const TIMEFRAME_MS: Record<Timeframe, number> = {
  "1m": 60 * 1000,
  "15m": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
};
function EquityCurve({
  data,
  investment,
}: {
  data: number[];
  investment: number;
}) {
  if (data.length < 2) return null;
  const W = 800,
    H = 80;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const pad = (max - min) * 0.05 || 1;
  const lo = min - pad,
    hi = max + pad;
  const n = data.length;
  const pts = data
    .map(
      (v, i) =>
        `${((i / (n - 1)) * (W - 20) + 10).toFixed(1)},${lerp(v, lo, hi, H - 8, 8).toFixed(1)}`,
    )
    .join(" ");
  const areaEnd = `${(1 * (W - 20) + 10).toFixed(1)},${H} 10,${H}`;
  const isProfit = data[data.length - 1] >= investment;
  const color = isProfit ? "#0ecb81" : "#f6465d";
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      style={{ width: "100%", height: 80, display: "block" }}
    >
      <defs>
        <linearGradient id="eqGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.2" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polyline
        points={`${pts} ${areaEnd}`}
        fill="url(#eqGrad)"
        stroke="none"
      />
      <polyline points={pts} fill="none" stroke={color} strokeWidth="1.5" />
      <line
        x1="10"
        y1={lerp(investment, lo, hi, H - 8, 8)}
        x2={W - 10}
        y2={lerp(investment, lo, hi, H - 8, 8)}
        stroke="rgba(180,190,210,0.15)"
        strokeWidth="1"
        strokeDasharray="3,3"
      />
    </svg>
  );
}

function lerp(
  v: number,
  inMin: number,
  inMax: number,
  outMin: number,
  outMax: number,
) {
  if (inMax === inMin) return (outMin + outMax) / 2;
  return ((v - inMin) / (inMax - inMin)) * (outMax - outMin) + outMin;
}

interface Props {
  defaultStrategy?: Strategy;
  defaultSymbol?: string;
}

export default function BotBacktest({
  defaultStrategy = "signal",
  defaultSymbol = "BTC",
}: Props) {
  const [symbol, setSymbol] = useState(defaultSymbol);
  const [tf, setTf] = useState<Timeframe>(
    defaultStrategy === "sniper"
      ? "15m"
      : defaultStrategy === "capitalRotation"
        ? "1m"
        : "1h",
  );
  const [strategy, setStrategy] = useState<Strategy>(defaultStrategy);
  const [investment, setInvestment] = useState(1000);
  const [leverage, setLeverage] = useState(1);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [realtimeMode, setRealtimeMode] = useState(false);

  const feed = useBinanceFeed(symbol, tf, realtimeMode);

  // Params
  const [rsiOversold, setRsiOversold] = useState(35);
  const [rsiOverbought, setRsiOverbought] = useState(68);
  const [signalRsiPeriod, setSignalRsiPeriod] = useState(14);
  const [emaFast, setEmaFast] = useState(9);
  const [emaSlow, setEmaSlow] = useState(21);
  const [grids, setGrids] = useState(10);
  const [gridLowerBound, setGridLowerBound] = useState("");
  const [gridUpperBound, setGridUpperBound] = useState("");
  const [dcaInterval, setDcaInterval] = useState("1h");
  const [dcaAmount, setDcaAmount] = useState(50);
  const [trendStopAtr, setTrendStopAtr] = useState(2);
  const [trendRewardRisk, setTrendRewardRisk] = useState(2.5);

  // Reset results when symbol/tf changes
  useEffect(() => {
    setResult(null);
  }, [symbol, tf]);

  const handleBacktest = useCallback(() => {
    if (feed.candles.length < 20) return;
    setRunning(true);
    const snapshot = feed.candles.filter(
      (candle) => candle.t + TIMEFRAME_MS[tf] <= Date.now(),
    );
    setTimeout(() => {
      const params: Record<string, number> =
        strategy === "signal"
          ? {
              rsiOversold,
              rsiOverbought,
              emaFast,
              emaSlow,
              rsiPeriod: signalRsiPeriod,
            }
          : strategy === "grid"
            ? {
                grids,
                ...(gridLowerBound.trim() &&
                gridUpperBound.trim() &&
                Number.isFinite(Number(gridLowerBound)) &&
                Number.isFinite(Number(gridUpperBound)) &&
                Number(gridLowerBound) < Number(gridUpperBound)
                  ? {
                      lower: Number(gridLowerBound),
                      upper: Number(gridUpperBound),
                    }
                  : {}),
              }
            : strategy === "dca"
              ? {
                  intervalMs: getDcaIntervalMs(dcaInterval),
                  amountPerBuy: dcaAmount,
                }
              : strategy === "trend"
                ? {
                    stopAtr: trendStopAtr,
                    rewardRisk: trendRewardRisk,
                    rsiPeriod: signalRsiPeriod,
                    rsiOversold,
                    rsiOverbought,
                    emaFast,
                    emaSlow,
                  }
                : {};
      const res = runBacktest(
        snapshot,
        strategy,
        params,
        investment,
        leverage,
        tf,
      );
      setResult(res);
      setRunning(false);
    }, 400);
  }, [
    feed.candles,
    strategy,
    signalRsiPeriod,
    rsiOversold,
    rsiOverbought,
    emaFast,
    emaSlow,
    grids,
    gridLowerBound,
    gridUpperBound,
    dcaInterval,
    dcaAmount,
    trendStopAtr,
    trendRewardRisk,
    investment,
    leverage,
    tf,
  ]);

  const chartData = feed.candles;
  const chartSignals = result?.signals || [];

  const symInfo = SYMBOLS.find((s) => s.value === symbol) || SYMBOLS[0];

  const fmtPrice = (p: number | null) => {
    if (!p) return "—";
    if (p >= 1000)
      return p.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    if (p >= 1) return p.toFixed(4);
    return p.toFixed(6);
  };

  return (
    <div style={{ fontFamily: "Manrope, sans-serif" }}>
      {/* Controls bar */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 10,
          marginBottom: 16,
          alignItems: "flex-end",
        }}
      >
        <div>
          <label htmlFor="backtest-symbol" style={labelSt}>
            Symbol
          </label>
          <select
            id="backtest-symbol"
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
            style={selectSt}
          >
            {SYMBOLS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <div style={labelSt}>Timeframe</div>
          <div style={{ display: "flex", gap: 4 }}>
            {TIMEFRAMES.map((t) => (
              <button
                key={t}
                onClick={() => setTf(t)}
                disabled={
                  (strategy === "sniper" && t !== "15m") ||
                  (strategy === "capitalRotation" && t !== "1m")
                }
                style={{
                  ...btnSm,
                  background:
                    tf === t ? "rgba(56,224,248,0.15)" : "rgb(20,24,30)",
                  border: `1px solid ${tf === t ? "rgba(56,224,248,0.4)" : "rgba(30,36,50,1)"}`,
                  color: tf === t ? "#38e0f8" : "rgba(180,190,210,0.6)",
                  opacity:
                    (strategy === "sniper" && t !== "15m") ||
                    (strategy === "capitalRotation" && t !== "1m")
                      ? 0.4
                      : 1,
                  cursor:
                    (strategy === "sniper" && t !== "15m") ||
                    (strategy === "capitalRotation" && t !== "1m")
                      ? "not-allowed"
                      : "pointer",
                }}
              >
                {t}
              </button>
            ))}
          </div>
        </div>
        <div>
          <div style={labelSt}>Strategy</div>
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {(
              [
                "grid",
                "dca",
                "signal",
                "trend",
                "sniper",
                "rotation",
                "capitalRotation",
              ] as Strategy[]
            ).map((s) => (
              <button
                key={s}
                onClick={() => {
                  setStrategy(s);
                  if (s === "sniper") setTf("15m");
                  if (s === "capitalRotation") setTf("1m");
                }}
                style={{
                  ...btnSm,
                  background:
                    strategy === s ? "rgba(56,224,248,0.12)" : "rgb(20,24,30)",
                  border: `1px solid ${strategy === s ? "rgba(56,224,248,0.35)" : "rgba(30,36,50,1)"}`,
                  color: strategy === s ? "#38e0f8" : "rgba(180,190,210,0.55)",
                }}
              >
                {
                  {
                    grid: "Grid",
                    dca: "DCA",
                    signal: "Signal",
                    trend: "Risk-Managed Trend",
                    sniper: "FrostDex Sniper",
                    rotation: "Bot Rotation",
                    capitalRotation: "Capital Rotation AI",
                  }[s]
                }
              </button>
            ))}
          </div>
        </div>
        <div>
          <label htmlFor="backtest-investment" style={labelSt}>
            Investment ($)
          </label>
          <input
            id="backtest-investment"
            type="number"
            value={investment}
            onChange={(e) => setInvestment(Number(e.target.value))}
            min="1"
            step="1"
            style={{ ...selectSt, width: 90 }}
          />
        </div>
        <div>
          <label htmlFor="backtest-leverage" style={labelSt}>
            Sim leverage
          </label>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              aria-label="Simulation leverage"
              type="range"
              min={1}
              max={100}
              step={1}
              value={leverage}
              onChange={(e) => setLeverage(Number(e.target.value))}
              style={{ width: 110, accentColor: "#38e0f8" }}
            />
            <input
              id="backtest-leverage"
              type="number"
              min={1}
              max={100}
              step={1}
              value={leverage}
              onChange={(e) =>
                setLeverage(
                  Math.min(100, Math.max(1, Number(e.target.value) || 1)),
                )
              }
              style={{ ...selectSt, width: 70 }}
            />
            <span style={{ ...labelSt, margin: 0 }}>x</span>
          </div>
          <div style={{ ...labelSt, maxWidth: 220, marginTop: 4 }}>
            Binance candles · up to{" "}
            {Math.round(
              (MAX_BACKTEST_CANDLES * TIMEFRAME_MS[tf]) / (24 * 60 * 60 * 1000),
            )}{" "}
            days · modeled fees/costs · live fills differ
          </div>
        </div>
        <div
          style={{
            display: "flex",
            gap: 8,
            marginLeft: "auto",
            alignItems: "flex-end",
          }}
        >
          <button
            onClick={() => setRealtimeMode((v) => !v)}
            style={{
              ...btnSm,
              background: feed.wsConnected
                ? "rgba(14,203,129,0.12)"
                : realtimeMode
                  ? "rgba(240,185,11,0.1)"
                  : "rgb(20,24,30)",
              border: `1px solid ${feed.wsConnected ? "rgba(14,203,129,0.35)" : realtimeMode ? "rgba(240,185,11,0.3)" : "rgba(30,36,50,1)"}`,
              color: feed.wsConnected
                ? "#0ecb81"
                : realtimeMode
                  ? "#f0b90b"
                  : "rgba(180,190,210,0.55)",
              display: "flex",
              alignItems: "center",
              gap: 5,
              padding: "7px 12px",
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                background: feed.wsConnected
                  ? "#0ecb81"
                  : realtimeMode
                    ? "#f0b90b"
                    : "rgba(180,190,210,0.3)",
                boxShadow: feed.wsConnected ? "0 0 6px #0ecb81" : "none",
                animation: feed.wsConnected
                  ? "dot-pulse 1.5s ease infinite"
                  : "none",
                display: "inline-block",
              }}
            />
            {feed.wsConnected ? "Live" : realtimeMode ? "Connecting…" : "Live"}
          </button>
          <button
            onClick={handleBacktest}
            disabled={running || feed.loading || feed.candles.length < 20}
            style={{
              background:
                running || feed.loading || feed.candles.length < 20
                  ? "rgba(56,224,248,0.18)"
                  : "linear-gradient(135deg,#38e0f8,#0ecb81)",
              border: "none",
              borderRadius: 6,
              padding: "7px 18px",
              color: "#0b0e11",
              fontSize: 13,
              fontWeight: 700,
              cursor:
                running || feed.loading || feed.candles.length < 20
                  ? "not-allowed"
                  : "pointer",
              fontFamily: "Manrope, sans-serif",
            }}
          >
            {running ? "Running..." : feed.loading ? "Loading…" : "▶ Backtest"}
          </button>
        </div>
      </div>

      {/* Strategy params */}
      <div
        style={{ display: "flex", gap: 10, marginBottom: 14, flexWrap: "wrap" }}
      >
        {strategy === "signal" && (
          <>
            <ParamInput
              label="RSI Period"
              value={signalRsiPeriod}
              min={2}
              max={50}
              onChange={setSignalRsiPeriod}
            />
            <ParamInput
              label="RSI Oversold"
              value={rsiOversold}
              min={10}
              max={50}
              onChange={setRsiOversold}
            />
            <ParamInput
              label="RSI Overbought"
              value={rsiOverbought}
              min={50}
              max={90}
              onChange={setRsiOverbought}
            />
            <ParamInput
              label="EMA Fast"
              value={emaFast}
              min={3}
              max={50}
              onChange={setEmaFast}
            />
            <ParamInput
              label="EMA Slow"
              value={emaSlow}
              min={10}
              max={200}
              onChange={setEmaSlow}
            />
          </>
        )}
        {strategy === "grid" && (
          <>
            <ParamInput
              label="Grid Count"
              value={grids}
              min={3}
              max={50}
              onChange={setGrids}
            />
            <div>
              <label htmlFor="backtest-grid-lower" style={labelSt}>
                Lower bound (optional)
              </label>
              <input
                id="backtest-grid-lower"
                type="number"
                value={gridLowerBound}
                onChange={(event) => setGridLowerBound(event.target.value)}
                style={{ ...selectSt, width: 130 }}
              />
            </div>
            <div>
              <label htmlFor="backtest-grid-upper" style={labelSt}>
                Upper bound (optional)
              </label>
              <input
                id="backtest-grid-upper"
                type="number"
                value={gridUpperBound}
                onChange={(event) => setGridUpperBound(event.target.value)}
                style={{ ...selectSt, width: 130 }}
              />
            </div>
          </>
        )}
        {strategy === "dca" && (
          <>
            <div>
              <label htmlFor="backtest-dca-interval" style={labelSt}>
                Buy interval
              </label>
              <select
                id="backtest-dca-interval"
                value={dcaInterval}
                onChange={(event) => setDcaInterval(event.target.value)}
                style={selectSt}
              >
                {["15m", "30m", "1h", "4h", "8h", "12h", "1d", "3d", "1w"].map(
                  (interval) => (
                    <option key={interval} value={interval}>
                      {interval}
                    </option>
                  ),
                )}
              </select>
            </div>
            <ParamInput
              label="Amount per buy ($)"
              value={dcaAmount}
              min={1}
              max={10000}
              onChange={setDcaAmount}
            />
          </>
        )}
        {strategy === "trend" && (
          <>
            <ParamInput
              label="Stop Distance (ATR)"
              value={trendStopAtr}
              min={1}
              max={5}
              onChange={setTrendStopAtr}
            />
            <ParamInput
              label="Target (R multiple)"
              value={trendRewardRisk}
              min={1}
              max={5}
              onChange={setTrendRewardRisk}
            />
            <ParamInput
              label="RSI Period"
              value={signalRsiPeriod}
              min={2}
              max={50}
              onChange={setSignalRsiPeriod}
            />
            <ParamInput
              label="RSI Oversold"
              value={rsiOversold}
              min={10}
              max={50}
              onChange={setRsiOversold}
            />
            <ParamInput
              label="RSI Overbought"
              value={rsiOverbought}
              min={50}
              max={90}
              onChange={setRsiOverbought}
            />
            <ParamInput
              label="EMA Fast"
              value={emaFast}
              min={3}
              max={50}
              onChange={setEmaFast}
            />
            <ParamInput
              label="EMA Slow"
              value={emaSlow}
              min={5}
              max={200}
              onChange={setEmaSlow}
            />
            <span
              style={{
                alignSelf: "flex-end",
                fontSize: 11,
                color: "rgba(180,190,210,0.45)",
              }}
            >
              RSI/EMA entry · ATR stop/target · 1% risk · max 25% exposure
            </span>
          </>
        )}
        {strategy === "sniper" && (
          <span
            style={{
              alignSelf: "flex-end",
              fontSize: 11,
              color: "rgba(180,190,210,0.55)",
            }}
          >
            Same as live Sniper: 2.5% pump / 2% drawdown with 1.5× relative
            volume plus trend filters. Only 15m candles are supported.
          </span>
        )}
        {strategy === "rotation" && (
          <span
            style={{
              alignSelf: "flex-end",
              fontSize: 11,
              color: "rgba(180,190,210,0.55)",
            }}
          >
            Bot-page Rotation entry logic · ATR stop/target · 0.5% risk · max
            15% exposure.
          </span>
        )}
        {strategy === "capitalRotation" && (
          <span
            style={{
              alignSelf: "flex-end",
              fontSize: 11,
              color: "rgba(180,190,210,0.55)",
            }}
          >
            This strategy is calibrated for 1m candles (10-minute forecast
            horizon); other timeframes are disabled to avoid misleading results.
            At least 270 completed candles are needed. Single-symbol
            approximation, not the live multi-market ranking.
          </span>
        )}
      </div>

      {/* Chart */}
      <div
        className="bot-card"
        style={{ padding: 0, overflow: "hidden", marginBottom: 16 }}
      >
        {/* Chart header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 16px",
            borderBottom: "1px solid rgba(30,36,50,1)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontWeight: 700, fontSize: 14, color: "#eaecef" }}>
              {symInfo.label}
            </span>
            <span
              style={{
                fontSize: 11,
                color: "rgba(180,190,210,0.45)",
                background: "rgba(30,36,50,1)",
                padding: "2px 6px",
                borderRadius: 4,
              }}
            >
              {tf}
            </span>
            {/* Live price */}
            {feed.latestPrice !== null && (
              <span
                style={{
                  fontSize: 15,
                  fontWeight: 700,
                  color: "#eaecef",
                  letterSpacing: -0.3,
                }}
              >
                ${fmtPrice(feed.latestPrice)}
              </span>
            )}
            {realtimeMode && feed.wsConnected && (
              <span
                style={{
                  fontSize: 10,
                  color: "#0ecb81",
                  fontWeight: 700,
                  letterSpacing: 0.5,
                }}
              >
                ● LIVE
              </span>
            )}
            {realtimeMode && !feed.wsConnected && (
              <span
                style={{
                  fontSize: 10,
                  color: "#f0b90b",
                  fontWeight: 700,
                  letterSpacing: 0.5,
                }}
              >
                ◌ CONNECTING
              </span>
            )}
            {feed.loading && (
              <span style={{ fontSize: 10, color: "rgba(180,190,210,0.4)" }}>
                Loading data…
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            {feed.error && (
              <span style={{ fontSize: 10, color: "#f6465d" }}>
                ⚠ {feed.error}
              </span>
            )}
            {!feed.error && !feed.loading && (
              <span
                style={{
                  fontSize: 10,
                  color: "rgba(56,224,248,0.5)",
                  background: "rgba(56,224,248,0.07)",
                  padding: "2px 6px",
                  borderRadius: 4,
                }}
              >
                Binance · Real Data
              </span>
            )}
            <span style={{ fontSize: 11, color: "rgba(180,190,210,0.4)" }}>
              {chartData.length} candles
              {result ? ` · ${result.signals.length} signals` : ""}
            </span>
          </div>
        </div>
        {feed.loading ? (
          <div
            style={{
              height: 320,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "rgba(180,190,210,0.3)",
              fontSize: 13,
            }}
          >
            <span>Fetching candles from Binance…</span>
          </div>
        ) : (
          <BotChart
            candles={chartData}
            signals={chartSignals}
            height={320}
            showVolume
          />
        )}
      </div>

      {/* Results */}
      {result && (
        <div>
          <div
            style={{
              fontSize: 12,
              fontWeight: 700,
              color: "rgba(180,190,210,0.4)",
              letterSpacing: 1,
              textTransform: "uppercase",
              marginBottom: 12,
            }}
          >
            Backtest Results
          </div>
          <div
            role="status"
            style={{
              padding: "10px 12px",
              marginBottom: 12,
              borderRadius: 8,
              border: "1px solid rgba(56,224,248,0.12)",
              background: "rgba(56,224,248,0.04)",
              color: "rgba(180,190,210,0.65)",
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            {result.signals.length === 0
              ? strategy === "capitalRotation"
                ? "No entries were triggered. Capital Rotation requires at least 270 completed candles and may abstain when its validation or conformal filters find no eligible setup."
                : "No entries were triggered in this sample. Leverage cannot create signals; try another timeframe or market, then compare the settings before changing anything live."
              : result.totalReturn <= 0
                ? "This historical sample lost money after estimated costs. Higher leverage increases losses as well as gains; it does not improve the strategy's signal quality."
                : "This is a historical simulation, not a profit forecast. Binance candles and modeled costs may differ from Orderly live fills."}
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
              gap: 10,
              marginBottom: 16,
            }}
          >
            {[
              {
                label: "Total Return",
                value: `${result.totalReturnPct >= 0 ? "+" : ""}${result.totalReturnPct.toFixed(2)}%`,
                sub: `$${result.totalReturn >= 0 ? "+" : ""}${result.totalReturn.toFixed(2)}`,
                color: result.totalReturnPct >= 0 ? "#0ecb81" : "#f6465d",
              },
              {
                label: "Win Rate",
                value: `${result.winRate.toFixed(1)}%`,
                sub: `${result.totalTrades} trades`,
                color: result.winRate >= 50 ? "#0ecb81" : "#f6465d",
              },
              {
                label: "Max Drawdown",
                value: `-${result.maxDrawdown.toFixed(2)}%`,
                sub: "peak to trough",
                color:
                  result.maxDrawdown > 20
                    ? "#f6465d"
                    : result.maxDrawdown > 10
                      ? "#f0b90b"
                      : "#0ecb81",
              },
              {
                label: "Sharpe Ratio",
                value: result.sharpe.toFixed(2),
                sub: "annualized",
                color:
                  result.sharpe >= 1.5
                    ? "#0ecb81"
                    : result.sharpe >= 0.5
                      ? "#f0b90b"
                      : "#f6465d",
              },
              {
                label: "Buy Markers",
                value: result.signals
                  .filter((s) => s.side === "BUY")
                  .length.toString(),
                sub: "chart markers",
                color: "#38e0f8",
              },
              {
                label: "Sell Markers",
                value: result.signals
                  .filter((s) => s.side === "SELL")
                  .length.toString(),
                sub: "chart markers",
                color: "#38e0f8",
              },
              {
                label: "Trading costs",
                value: `$${(result.feesPaid + result.slippagePaid).toFixed(2)}`,
                sub: `fees/liquidations $${result.feesPaid.toFixed(2)} · slippage $${result.slippagePaid.toFixed(2)}`,
                color: "#f0b90b",
              },
              {
                label: "Liquidations",
                value: result.liquidations.toString(),
                sub: `${result.leverage}x scenario · estimated maintenance margin`,
                color: result.liquidations > 0 ? "#f6465d" : "#0ecb81",
              },
            ].map((stat) => (
              <div
                key={stat.label}
                className="bot-card"
                style={{ padding: "14px 16px" }}
              >
                <div
                  style={{
                    fontSize: 10,
                    color: "rgba(180,190,210,0.4)",
                    fontWeight: 700,
                    letterSpacing: 0.5,
                    textTransform: "uppercase",
                    marginBottom: 6,
                  }}
                >
                  {stat.label}
                </div>
                <div
                  style={{ fontSize: 18, fontWeight: 700, color: stat.color }}
                >
                  {stat.value}
                </div>
                <div
                  style={{
                    fontSize: 11,
                    color: "rgba(180,190,210,0.4)",
                    marginTop: 2,
                  }}
                >
                  {stat.sub}
                </div>
              </div>
            ))}
          </div>

          {/* Equity Curve */}
          <div
            className="bot-card"
            style={{ padding: 0, overflow: "hidden", marginBottom: 0 }}
          >
            <div
              style={{
                padding: "10px 16px",
                borderBottom: "1px solid rgba(30,36,50,1)",
                fontSize: 12,
                fontWeight: 700,
                color: "rgba(180,190,210,0.5)",
                letterSpacing: 0.5,
                textTransform: "uppercase",
              }}
            >
              Portfolio Value
            </div>
            <div style={{ padding: "8px 16px 12px" }}>
              <EquityCurve data={result.equityCurve} investment={investment} />
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 11,
                  color: "rgba(180,190,210,0.4)",
                  marginTop: 4,
                }}
              >
                <span>${investment.toFixed(0)} (start)</span>
                <span
                  style={{
                    color: result.totalReturnPct >= 0 ? "#0ecb81" : "#f6465d",
                    fontWeight: 700,
                  }}
                >
                  ${(investment + result.totalReturn).toFixed(2)} (final)
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ParamInput({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  return (
    <div>
      <label style={labelSt}>{label}</label>
      <input
        type="number"
        value={value}
        min={min}
        max={max}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ ...selectSt, width: 80 }}
      />
    </div>
  );
}

const labelSt: React.CSSProperties = {
  display: "block",
  fontSize: 10,
  fontWeight: 700,
  color: "rgba(180,190,210,0.45)",
  letterSpacing: 0.5,
  textTransform: "uppercase",
  marginBottom: 5,
};
const selectSt: React.CSSProperties = {
  background: "rgb(20,24,30)",
  border: "1px solid rgba(30,36,50,1)",
  borderRadius: 6,
  padding: "7px 10px",
  color: "#eaecef",
  fontSize: 13,
  fontFamily: "Manrope, sans-serif",
  outline: "none",
};
const btnSm: React.CSSProperties = {
  borderRadius: 6,
  padding: "7px 10px",
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  fontFamily: "Manrope, sans-serif",
};
