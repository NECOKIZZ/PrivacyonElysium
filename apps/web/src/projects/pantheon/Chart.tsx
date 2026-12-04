import { useEffect, useRef, useState } from "react";
import { createChart, type IChartApi, type IPriceLine, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { candles, type Candle } from "@privacy-for-elysium/pantheon";

export const INTERVALS = ["1m", "5m", "15m", "1h", "4h", "1d"] as const;
export type Interval = (typeof INTERVALS)[number];
const LABEL: Record<Interval, string> = { "1m": "1m", "5m": "5m", "15m": "15m", "1h": "1H", "4h": "4H", "1d": "1D" };

export interface Line { price: number; label: string; kind: "entry" | "liq" | "tp" | "sl" }

/**
 * A CSS colour token as plain rgb(): browsers report color-mix() results as color(srgb …), which the chart library
 * can't parse, so the colour is painted on a 1-pixel canvas and read back.
 */
function token(name: string): string {
  const el = document.createElement("span");
  el.style.color = `var(${name})`;
  document.body.appendChild(el);
  const c = getComputedStyle(el).color;
  el.remove();
  const cv = document.createElement("canvas");
  cv.width = cv.height = 1;
  const g = cv.getContext("2d", { willReadFrequently: true })!;
  g.fillStyle = c;
  g.fillRect(0, 0, 1, 1);
  const [r, gg, b] = g.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${gg}, ${b})`;
}

const fmt = (x: number) => (x >= 1000 ? x.toLocaleString(undefined, { maximumFractionDigits: 2 }) : x >= 1 ? x.toFixed(4) : x.toPrecision(4));
const precisionOf = (x: number) => (x >= 1000 ? 2 : x >= 1 ? 4 : Math.min(10, Math.max(4, 3 - Math.floor(Math.log10(x)) + 1)));

/** A candlestick chart: Pantheon's own candles for a market by default, or any source through `load`. */
export function Chart({ market, feed, lines, source, load: source_ }: { market: string; feed?: string; lines: Line[]; source: string; load?: (interval: Interval) => Promise<Candle[]> }) {
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const drawn = useRef<IPriceLine[]>([]);
  const [interval, setInterval_] = useState<Interval>("1h");
  const [data, setData] = useState<Candle[] | null>(null);
  const [legend, setLegend] = useState<Candle | null>(null);
  const [failed, setFailed] = useState(false);
  const [dark, setDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);

  useEffect(() => {
    const m = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setDark(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);

  useEffect(() => {
    if (!host.current) return;
    const up = token("--up"), down = token("--down");
    const c = createChart(host.current, {
      autoSize: true,
      layout: { background: { color: "transparent" }, textColor: token("--mute"), fontFamily: "Geist Variable, Inter Variable, sans-serif", fontSize: 11 },
      grid: { vertLines: { color: token("--line") }, horzLines: { color: token("--line") } },
      rightPriceScale: { borderColor: token("--line") },
      timeScale: { borderColor: token("--line"), timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 },
    });
    series.current = c.addCandlestickSeries({ upColor: up, downColor: down, borderVisible: false, wickUpColor: up, wickDownColor: down });
    c.subscribeCrosshairMove((p) => {
      const d = p.seriesData.get(series.current!) as { open: number; high: number; low: number; close: number } | undefined;
      if (d) setLegend({ t: 0, o: d.open, h: d.high, l: d.low, c: d.close });
    });
    chart.current = c;
    return () => {
      c.remove();
      chart.current = null;
      drawn.current = [];
    };
  }, [dark]);

  // the candles, refreshed every 15 s (a minute for the slow intervals)
  useEffect(() => {
    let live = true;
    setData(null);
    setFailed(false);
    const load = () =>
      (source_ ? source_(interval) : candles(market, interval, feed))
        .then((k) => live && (setData(k), setFailed(false)))
        .catch(() => live && setFailed(true));
    load();
    const t = setInterval(load, interval === "1m" || interval === "5m" ? 15_000 : 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [market, interval, feed]);

  useEffect(() => {
    const s = series.current;
    if (!s || !data?.length) return;
    const last = data.at(-1)!.c;
    const precision = precisionOf(last);
    s.applyOptions({ priceFormat: { type: "price", precision, minMove: 1 / 10 ** precision } });
    s.setData(data.map((k) => ({ time: k.t as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c })));
    setLegend(data.at(-1)!);
  }, [data, dark]);
  useEffect(() => {
    chart.current?.timeScale().fitContent();
  }, [market, interval, dark, data === null]);

  useEffect(() => {
    const s = series.current;
    if (!s) return;
    for (const l of drawn.current) s.removePriceLine(l);
    const colour = { entry: token("--seal"), liq: token("--down"), tp: token("--up"), sl: token("--down") };
    drawn.current = lines
      .filter((l) => Number.isFinite(l.price) && l.price > 0)
      .map((l) => s.createPriceLine({ price: l.price, title: l.label, color: colour[l.kind], lineWidth: 1, lineStyle: l.kind === "entry" ? 0 : 2, axisLabelVisible: true }));
  }, [lines, data, dark]);

  return (
    <div className="chart-card">
      <div className="chart-top">
        <span className="seg" role="tablist" aria-label="Chart interval">
          {INTERVALS.map((i) => (
            <button key={i} className={i === interval ? "on" : ""} onClick={() => setInterval_(i)}>
              {LABEL[i]}
            </button>
          ))}
        </span>
        <span className="muted small">{source}</span>
      </div>
      <div className="chart-host" data-testid="chart">
        {legend && (
          <div className="chart-legend">
            O <span className={legend.c >= legend.o ? "up" : "down"}>{fmt(legend.o)}</span> H <span className={legend.c >= legend.o ? "up" : "down"}>{fmt(legend.h)}</span> L{" "}
            <span className={legend.c >= legend.o ? "up" : "down"}>{fmt(legend.l)}</span> C <span className={legend.c >= legend.o ? "up" : "down"}>{fmt(legend.c)}</span>
          </div>
        )}
        {!data && <div className="muted small" style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>{failed ? "Couldn't load the chart just now. Trying again…" : "Loading the chart…"}</div>}
        <div ref={host} style={{ position: "absolute", inset: 0 }} />
      </div>
    </div>
  );
}
