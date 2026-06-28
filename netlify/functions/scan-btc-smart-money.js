const TD = 'https://api.twelvedata.com/time_series';
const SYMBOL = process.env.BTC_SYMBOL || 'BTC/USD';
const API_KEY = process.env.TWELVE_DATA_API_KEY || process.env.TWELVE_DATA_KEY || process.env.VITE_TWELVE_DATA_API_KEY;
// ETH Confirmation is visual-only. It never changes the BTC verdict, trade logic, zones, targets or confidence.
const ETH_CONFLUENCE_SYMBOL = process.env.BTC_ETH_CONFLUENCE_SYMBOL || process.env.ETH_SYMBOL || 'ETH/USD';
// ETH confirmation is visual-only. Fallback symbols are tried safely and never affect BTC logic.
const ETH_CONFLUENCE_SYMBOLS = Array.from(new Set([
  ETH_CONFLUENCE_SYMBOL,
  'ETH/USD',
  'ETH/BTC',
  'ETH/USDT',
  'ETHUSDT',
].filter(Boolean)));
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY;
const SCAN_INTERVALS = ['5min', '15min', '30min', '1h', '4h'];
const TF_LABEL = { '5min': 'M5', '15min': 'M15', '30min': 'M30', '1h': 'H1', '4h': 'H4' };
const TF_MINUTES = { M5: 5, M15: 15, M30: 30, H1: 60, H4: 240 };
// World-class/repaint-safe rule: analyse only fully closed candles.
// The scheduled BTC scanner runs every 5 minutes and analyses only fully closed candles.
const CLOSED_CANDLE_MODE = String(process.env.BTC_CLOSED_CANDLE_MODE || 'true').toLowerCase() !== 'false';
const TF_WEIGHT = { M5: 8, M15: 12, M30: 15, H1: 22, H4: 28 };
const OUTPUT_SIZE = Number(process.env.BTC_OUTPUT_SIZE || 220);

function supabaseRestClient(url, key) {
  const base = `${url.replace(/\/$/, '')}/rest/v1`;
  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(`${base}/${path}`, {
      method,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    if (!response.ok) {
      return { data: null, error: { message: data?.message || data?.error_description || data?.error || text || `Supabase REST error ${response.status}` } };
    }
    return { data, error: null };
  }
  const quoteIn = (values) => values.map(v => `"${String(v).replace(/"/g, '\\"')}"`).join(',');
  return {
    from(table) {
      return {
        select(columns = '*') {
          return {
            in(column, values) {
              const filter = `${encodeURIComponent(column)}=${encodeURIComponent(`in.(${quoteIn(values || [])})`)}`;
              return request(`${table}?select=${encodeURIComponent(columns)}&${filter}`);
            },
          };
        },
        insert(payload) {
          const minimalPromise = request(table, { method: 'POST', body: payload, headers: { Prefer: 'return=minimal' } });
          return {
            then(resolve, reject) { return minimalPromise.then(resolve, reject); },
            catch(reject) { return minimalPromise.catch(reject); },
            select(columns = '*') {
              return {
                async single() {
                  const result = await request(`${table}?select=${encodeURIComponent(columns)}`, { method: 'POST', body: payload, headers: { Prefer: 'return=representation' } });
                  if (result.error) return result;
                  return { data: Array.isArray(result.data) ? result.data[0] : result.data, error: null };
                },
              };
            },
          };
        },
        upsert(payload, options = {}) {
          const conflict = options.onConflict ? `?on_conflict=${encodeURIComponent(options.onConflict)}` : '';
          return request(`${table}${conflict}`, { method: 'POST', body: payload, headers: { Prefer: 'resolution=merge-duplicates,return=minimal' } });
        },
      };
    },
  };
}

const supabase = SUPABASE_URL && SERVICE_KEY ? supabaseRestClient(SUPABASE_URL, SERVICE_KEY) : null;

function n(v) { const x = Number(v); return Number.isFinite(x) ? x : null; }
function round(v, d = 2) { return Number.isFinite(v) ? Number(v.toFixed(d)) : null; }
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
function avg(nums) { return nums.length ? nums.reduce((s, x) => s + x, 0) / nums.length : 0; }
function median(nums) { if (!nums.length) return 0; const s = [...nums].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
function latest(cs) { return cs?.[cs.length - 1] || null; }

// M5 Fib Read - bias-controlled, visual-only. It never changes BTC verdict, trade logic, zones, targets or confidence.
const FIB_KEY_ZONE_DISTANCE = Number(process.env.BTC_FIB_KEY_ZONE_DISTANCE || process.env.FIB_KEY_ZONE_DISTANCE || 250); // default BTC warning band in dollars
const FIB_ALERT_ZONES = new Set(['61-65', '88']);

function detectFibPivots(cs = [], left = 3, right = 3) {
  const pivots = [];
  for (let i = left; i < cs.length - right; i++) {
    const c = cs[i];
    if (!c) continue;
    let high = true;
    let low = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i || !cs[j]) continue;
      if (cs[j].high >= c.high) high = false;
      if (cs[j].low <= c.low) low = false;
    }
    if (high) pivots.push({ type: 'high', price: c.high, time: c.candle_close_time || c.time, index: i });
    if (low) pivots.push({ type: 'low', price: c.low, time: c.candle_close_time || c.time, index: i });
  }
  return pivots.sort((a, b) => a.index - b.index);
}

function addUniqueFibPivot(list, pivot) {
  if (!pivot || !Number.isFinite(Number(pivot.price)) || !Number.isFinite(Number(pivot.index))) return;
  const exists = list.some(x => x.type === pivot.type && Math.abs(Number(x.index) - Number(pivot.index)) <= 1 && Math.abs(Number(x.price) - Number(pivot.price)) <= 1);
  if (!exists) list.push(pivot);
}

function findBiasImpulseFibRange(cs = [], pivots = [], price, atrValue = 0, bias = 'neutral') {
  const p = Number(price);
  const side = String(bias || '').toLowerCase();
  if (!Array.isArray(cs) || cs.length < 30 || !Array.isArray(pivots) || !Number.isFinite(p)) return null;
  if (side !== 'bullish' && side !== 'bearish') return null;

  const tolerance = Math.max(25, Number(atrValue || 0) * 0.10);
  const minRange = Math.max(120, Number(atrValue || 0) * 1.80);
  const lookbackBars = Math.min(cs.length, 96); // 8 hours on M5. Big enough to find the real impulse, not tiny chop.
  const startIndex = Math.max(0, cs.length - lookbackBars);

  const allPivots = pivots.filter(x => Number(x.index) >= startIndex);
  const recentWindow = cs.map((c, i) => ({ ...c, index: i })).slice(-Math.min(30, cs.length));
  if (recentWindow.length) {
    const recentHigh = recentWindow.reduce((a, b) => Number(b.high) > Number(a.high) ? b : a, recentWindow[0]);
    const recentLow = recentWindow.reduce((a, b) => Number(b.low) < Number(a.low) ? b : a, recentWindow[0]);
    addUniqueFibPivot(allPivots, { type: 'high', price: Number(recentHigh.high), time: recentHigh.candle_close_time || recentHigh.time, index: recentHigh.index, provisional: true });
    addUniqueFibPivot(allPivots, { type: 'low', price: Number(recentLow.low), time: recentLow.candle_close_time || recentLow.time, index: recentLow.index, provisional: true });
  }

  const highs = allPivots.filter(x => x.type === 'high').sort((a, b) => a.index - b.index);
  const lows = allPivots.filter(x => x.type === 'low').sort((a, b) => a.index - b.index);
  const candidates = [];

  if (side === 'bullish') {
    for (const low of lows) {
      for (const high of highs) {
        if (high.index <= low.index) continue;
        const range = Number(high.price) - Number(low.price);
        if (!Number.isFinite(range) || range < minRange) continue;
        if (p > Number(high.price) + tolerance || p < Number(low.price) - tolerance) continue;
        const retrace = (Number(high.price) - p) / range;
        if (retrace < -0.05 || retrace > 1.08) continue;
        const barsSinceEnd = Math.max(0, (cs.length - 1) - high.index);
        const barsSinceStart = Math.max(0, (cs.length - 1) - low.index);
        const rangePower = range / Math.max(1, Number(atrValue || 1));
        const trendQuality = high.index - low.index;
        const score = (rangePower * 8) + Math.min(18, trendQuality * 0.30) - (barsSinceEnd * 0.16) - (barsSinceStart * 0.03);
        candidates.push({ high, low, range, latestAnchorIndex: high.index, internal_from_index: low.index, score, mode: 'bullish bias pullback', expected_direction: 'buy' });
      }
    }
  }

  if (side === 'bearish') {
    for (const high of highs) {
      for (const low of lows) {
        if (low.index <= high.index) continue;
        const range = Number(high.price) - Number(low.price);
        if (!Number.isFinite(range) || range < minRange) continue;
        if (p > Number(high.price) + tolerance || p < Number(low.price) - tolerance) continue;
        const retrace = (p - Number(low.price)) / range;
        if (retrace < -0.05 || retrace > 1.08) continue;
        const barsSinceEnd = Math.max(0, (cs.length - 1) - low.index);
        const barsSinceStart = Math.max(0, (cs.length - 1) - high.index);
        const rangePower = range / Math.max(1, Number(atrValue || 1));
        const trendQuality = low.index - high.index;
        const score = (rangePower * 8) + Math.min(18, trendQuality * 0.30) - (barsSinceEnd * 0.16) - (barsSinceStart * 0.03);
        candidates.push({ high, low, range, latestAnchorIndex: low.index, internal_from_index: high.index, score, mode: 'bearish bias retracement', expected_direction: 'sell' });
      }
    }
  }

  return candidates.sort((a, b) => b.score - a.score || b.latestAnchorIndex - a.latestAnchorIndex)[0] || null;
}

function priceDistanceToZone(price, low, high) {
  const p = Number(price);
  const lo = Math.min(Number(low), Number(high));
  const hi = Math.max(Number(low), Number(high));
  if (!Number.isFinite(p) || !Number.isFinite(lo) || !Number.isFinite(hi)) return Infinity;
  if (p >= lo && p <= hi) return 0;
  return Math.min(Math.abs(p - lo), Math.abs(p - hi));
}

function nearestFibZone(levels = {}, price, expectedDirection = '') {
  const p = n(price);
  if (p === null) return null;
  const dir = String(expectedDirection || '').toLowerCase() === 'sell' ? 'SELL' : 'BUY';
  const zones = [
    {
      key: '61-65',
      pct: '61.8-65',
      label: `${dir} 61-65 golden zone`,
      price: levels['63'],
      low: levels['65_low'],
      high: levels['618_high'],
    },
    {
      key: '88',
      pct: '88.6',
      label: `${dir} 88.6 big boys reaction area`,
      price: levels['88'],
      low: levels['88_low'],
      high: levels['88_high'],
    },
  ].filter(z => Number.isFinite(z.price));
  if (!zones.length) return null;
  const nearest = zones
    .map(z => ({ ...z, distance: priceDistanceToZone(p, z.low ?? z.price, z.high ?? z.price) }))
    .sort((a, b) => a.distance - b.distance)[0];
  return {
    ...nearest,
    price: round(nearest.price),
    low: round(Math.min(Number(nearest.low ?? nearest.price), Number(nearest.high ?? nearest.price))),
    high: round(Math.max(Number(nearest.low ?? nearest.price), Number(nearest.high ?? nearest.price))),
    distance: round(nearest.distance),
    alert_distance: round(FIB_KEY_ZONE_DISTANCE),
    expected_direction: String(expectedDirection || '').toLowerCase() === 'sell' ? 'sell' : 'buy',
  };
}

function fibZoneName(zone) {
  return zone?.key === '88' ? '88.6 Big Boys Area' : '61-65 Golden Zone';
}

function fibReactionText(zone, atrValue = 0, expectedDirection = '') {
  if (!zone) return 'Waiting for clean M5 swing';
  const dist = Number(zone.distance || 0);
  const alertBand = Math.max(FIB_KEY_ZONE_DISTANCE, Number(atrValue || 0) * 0.12);
  const directionText = String(expectedDirection || zone.expected_direction || '').toLowerCase() === 'sell' ? 'SELL' : 'BUY';
  const reactionText = directionText === 'SELL' ? 'bearish rejection' : 'bullish rejection';
  const name = fibZoneName(zone);
  if (dist <= alertBand) return `Price near ${directionText} ${name} - wait for ${reactionText}`;
  return `Watching ${directionText} ${name}`;
}

function candleReactionAtFib(cs = [], zone = null, atrValue = 0, mode = '', expectedDirection = '') {
  const wanted = String(expectedDirection || zone?.expected_direction || '').toLowerCase() === 'sell' ? 'sell' : 'buy';
  if (!zone || !FIB_ALERT_ZONES.has(String(zone.key)) || !Array.isArray(cs) || cs.length < 3) {
    return { direction: 'waiting', expected_direction: wanted, strength: 0, text: wanted === 'sell' ? 'Waiting for bearish rejection' : 'Waiting for bullish rejection' };
  }
  const last = cs[cs.length - 1];
  const prev = cs[cs.length - 2] || last;
  const zLow = Number(zone.low ?? zone.price);
  const zHigh = Number(zone.high ?? zone.price);
  const zoneLow = Math.min(zLow, zHigh);
  const zoneHigh = Math.max(zLow, zHigh);
  if (!Number.isFinite(zoneLow) || !Number.isFinite(zoneHigh)) return { direction: 'waiting', expected_direction: wanted, strength: 0, text: 'Waiting for reaction' };

  const open = Number(last.open);
  const close = Number(last.close);
  const high = Number(last.high);
  const low = Number(last.low);
  const prevOpen = Number(prev.open);
  const prevClose = Number(prev.close);
  const range = Math.max(1, high - low);
  const body = Math.abs(close - open);
  const upperWick = high - Math.max(open, close);
  const lowerWick = Math.min(open, close) - low;
  const band = Math.max(FIB_KEY_ZONE_DISTANCE, Number(atrValue || 0) * 0.15);
  const touched = low <= zoneHigh + band && high >= zoneLow - band;
  const closeNear = close >= zoneLow - band && close <= zoneHigh + band;

  const zoneName = fibZoneName(zone);
  if (!touched && !closeNear) {
    return { direction: 'waiting', expected_direction: wanted, strength: 0, text: fibReactionText(zone, atrValue, wanted) };
  }

  const strongBody = body / range >= 0.45;
  const bearishEngulfLike = close < open && open >= prevClose && close <= prevOpen;
  const bullishEngulfLike = close > open && open <= prevClose && close >= prevOpen;
  const sellContinuationPressure = close < open && lowerWick <= body * 0.30 && strongBody;
  const buyContinuationPressure = close > open && upperWick <= body * 0.30 && strongBody;
  const bearishRejection = close < open && (upperWick >= body * 0.35 || close < zoneLow || bearishEngulfLike || sellContinuationPressure);
  const bullishRejection = close > open && (lowerWick >= body * 0.35 || close > zoneHigh || bullishEngulfLike || buyContinuationPressure);
  const strength = Math.round(Math.min(100, 50 + (strongBody ? 20 : 8) + (touched ? 18 : 10) + (String(zone.key) === '88' ? 12 : 8) + ((bearishEngulfLike || bullishEngulfLike || sellContinuationPressure || buyContinuationPressure) ? 12 : 0)));

  if (wanted === 'buy') {
    if (bullishRejection) return { direction: 'buy', expected_direction: wanted, strength, text: `Buy reaction from ${zoneName}` };
    return { direction: 'waiting', expected_direction: wanted, strength: 0, text: `In BUY ${zoneName} - wait for bullish rejection` };
  }

  if (bearishRejection) return { direction: 'sell', expected_direction: wanted, strength, text: `Sell reaction from ${zoneName}` };
  return { direction: 'waiting', expected_direction: wanted, strength: 0, text: `In SELL ${zoneName} - wait for bearish rejection` };
}

function calculateFibForTimeframe(tf, cs = [], price, bias = 'neutral') {
  const clean = (cs || []).filter(c => [c.high, c.low, c.close].every(Number.isFinite));
  const livePrice = Number(price);
  const activeBias = String(bias || '').toLowerCase();
  if (tf !== 'M5') {
    return { timeframe: tf, status: 'disabled', hint: 'Fib disabled on this timeframe', reason: 'Fib is M5 only so small-timeframe noise cannot create false zones.' };
  }
  if (activeBias !== 'bullish' && activeBias !== 'bearish') {
    return { timeframe: tf, status: 'waiting', hint: 'Waiting for clear bias', reason: 'Fib is bias-controlled. No buy Fib or sell Fib is shown while bias is neutral.' };
  }
  if (clean.length < 30 || !Number.isFinite(livePrice)) {
    return { timeframe: tf, status: 'waiting', hint: 'Waiting for M5 data', reason: 'Not enough closed M5 candle data for a clean Fib read.' };
  }

  const atrValue = atr(clean, 14);
  const pivotStrength = 3;
  const pivots = detectFibPivots(clean, pivotStrength, pivotStrength);
  const rangeCandidate = findBiasImpulseFibRange(clean, pivots, livePrice, atrValue, activeBias);

  if (!rangeCandidate) {
    return {
      timeframe: tf,
      status: 'waiting',
      hint: activeBias === 'bullish' ? 'No clean BUY Fib swing' : 'No clean SELL Fib swing',
      reason: activeBias === 'bullish'
        ? 'Bias is bullish, so Fib is waiting for a clean M5 swing low to swing high. It will not show sell zones.'
        : 'Bias is bearish, so Fib is waiting for a clean M5 swing high to swing low. It will not show buy zones.',
      bias: activeBias,
      expected_direction: activeBias === 'bullish' ? 'buy' : 'sell',
      rule: 'M5 Fib is controlled by bias. Opposite-direction Fib zones are ignored completely.',
    };
  }

  const anchorHigh = rangeCandidate.high;
  const anchorLow = rangeCandidate.low;
  const range = Math.abs(anchorHigh.price - anchorLow.price);
  const minimumRange = Math.max(120, atrValue * 1.8);
  if (!Number.isFinite(range) || range < minimumRange) {
    return {
      timeframe: tf,
      status: 'waiting',
      hint: 'M5 swing too tight',
      reason: 'The selected M5 impulse swing is too small to give a useful Fib read.',
      bias: activeBias,
      expected_direction: activeBias === 'bullish' ? 'buy' : 'sell',
      swing_high: round(anchorHigh.price),
      swing_low: round(anchorLow.price),
      range: round(range),
      atr14: round(atrValue),
    };
  }

  const expectedDirection = activeBias === 'bullish' ? 'buy' : 'sell';
  const mode = activeBias === 'bullish' ? 'bullish bias pullback' : 'bearish bias retracement';
  const zonePad = Math.max(25, Number(atrValue || 0) * 0.06);
  const levels = activeBias === 'bullish'
    ? {
        '382': anchorHigh.price - range * 0.382,
        '50': anchorHigh.price - range * 0.5,
        '618': anchorHigh.price - range * 0.618,
        '63': anchorHigh.price - range * 0.63,
        '65': anchorHigh.price - range * 0.65,
        '65_low': anchorHigh.price - range * 0.65,
        '618_high': anchorHigh.price - range * 0.618,
        '786': anchorHigh.price - range * 0.786,
        '88': anchorHigh.price - range * 0.886,
        '88_low': anchorHigh.price - range * 0.886 - zonePad,
        '88_high': anchorHigh.price - range * 0.886 + zonePad,
      }
    : {
        '382': anchorLow.price + range * 0.382,
        '50': anchorLow.price + range * 0.5,
        '618': anchorLow.price + range * 0.618,
        '63': anchorLow.price + range * 0.63,
        '65': anchorLow.price + range * 0.65,
        '65_low': anchorLow.price + range * 0.618,
        '618_high': anchorLow.price + range * 0.65,
        '786': anchorLow.price + range * 0.786,
        '88': anchorLow.price + range * 0.886,
        '88_low': anchorLow.price + range * 0.886 - zonePad,
        '88_high': anchorLow.price + range * 0.886 + zonePad,
      };

  const nearest = nearestFibZone(levels, livePrice, expectedDirection);
  const reaction = candleReactionAtFib(clean, nearest, atrValue, mode, expectedDirection);
  const monitorDistance = Math.max(FIB_KEY_ZONE_DISTANCE, Number(atrValue || 0) * 0.12);
  const monitorChart = !!nearest && Number(nearest.distance || Infinity) <= monitorDistance;
  const status = monitorChart ? 'monitor_chart' : 'watching_key_zone';

  return {
    timeframe: tf,
    status,
    hint: reaction?.direction && reaction.direction !== 'waiting' ? reaction.text : fibReactionText(nearest, atrValue, expectedDirection),
    reaction,
    mode,
    bias: activeBias,
    expected_direction: expectedDirection,
    visual_only: true,
    range_rule: activeBias === 'bullish'
      ? 'Bullish bias only: M5 Fib uses the main swing low to swing high and warns only at buy pullback zones.'
      : 'Bearish bias only: M5 Fib uses the main swing high to swing low and warns only at sell retracement zones.',
    swing_high: round(anchorHigh.price),
    swing_low: round(anchorLow.price),
    swing_high_time: anchorHigh.time || null,
    swing_low_time: anchorLow.time || null,
    internal_from_index: rangeCandidate.internal_from_index,
    range: round(range),
    atr14: round(atrValue),
    nearest,
    monitor_chart: monitorChart,
    monitor_distance: round(monitorDistance),
    alert_zones: ['61-65', '88'],
    levels: Object.fromEntries(Object.entries(levels).map(([k, v]) => [k, round(v)])),
    rule: 'Bias decides Fib direction. Only Golden Zone and 88.6 are watched. Trade the reaction, not just the number.',
  };
}

function calculateFibRead(data = {}, price, bias = 'neutral') {
  const activeBias = String(bias || '').toLowerCase();
  const timeframes = ['M5'];
  const reads = { M5: calculateFibForTimeframe('M5', data.M5, price, activeBias) };
  return {
    visual_only: true,
    timeframes,
    bias: activeBias,
    reads,
    level_meanings: {
      '61-65': 'Golden Zone - main pullback/retracement reaction area in the direction of bias only',
      '88': '88.6 Big Boys Reaction Area - deep pullback/trap area in the direction of bias only',
    },
    range_rule: 'M5 only. Bias chooses the Fib direction: bullish = swing low to swing high, bearish = swing high to swing low.',
    bias_rule: 'Fib is bias-controlled. If bias is buy, sell Fib zones are ignored. If bias is sell, buy Fib zones are ignored.',
    rule: 'M5 Fib only warns when price approaches the 61.8-65 Golden Zone or the 88.6 Big Boys Area that matches the active bias. It does not create trades by itself.',
    generated_at: new Date().toISOString(),
  };
}


function parseCandleTime(value) {
  if (!value) return null;
  // Twelve Data commonly returns "YYYY-MM-DD HH:mm:ss". Treat it as UTC for close-time labelling.
  const iso = String(value).includes('T') ? String(value) : `${String(value).replace(' ', 'T')}Z`;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d : null;
}

function withClosedCandleMeta(c, label) {
  const opened = parseCandleTime(c.time);
  const minutes = TF_MINUTES[label] || 1;
  const closed = opened ? new Date(opened.getTime() + minutes * 60_000) : null;
  return {
    ...c,
    candle_open_time: opened ? opened.toISOString() : c.time,
    candle_close_time: closed ? closed.toISOString() : null,
    candle_status: 'closed',
  };
}

async function candles(interval, count = OUTPUT_SIZE) {
  // Pull a couple extra because we deliberately remove the most recent live/unfinished candle.
  const label = TF_LABEL[interval] || interval;
  const requested = count + (CLOSED_CANDLE_MODE ? 3 : 0);
  const url = `${TD}?symbol=${encodeURIComponent(SYMBOL)}&interval=${interval}&outputsize=${requested}&apikey=${API_KEY}&format=JSON`;
  const response = await fetch(url);
  const json = await response.json();
  if (!json.values || !Array.isArray(json.values)) {
    throw new Error(json.message || json.status || `No candle data returned for ${interval}`);
  }
  let rows = json.values.reverse().map(v => ({
    time: v.datetime,
    open: n(v.open),
    high: n(v.high),
    low: n(v.low),
    close: n(v.close),
  })).filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite));

  if (CLOSED_CANDLE_MODE && rows.length > 2) {
    // Important: this removes the candle currently forming. That stops M15/H1/H4 from changing before their own candle close.
    rows = rows.slice(0, -1);
  }

  return rows.slice(-count).map(c => withClosedCandleMeta(c, label));
}

async function candlesForSymbol(symbol, interval, count = 60) {
  const label = TF_LABEL[interval] || interval;
  const requested = count + (CLOSED_CANDLE_MODE ? 3 : 0);
  const url = `${TD}?symbol=${encodeURIComponent(symbol)}&interval=${interval}&outputsize=${requested}&apikey=${API_KEY}&format=JSON`;
  const response = await fetch(url);
  const json = await response.json();
  if (!json.values || !Array.isArray(json.values)) {
    throw new Error(json.message || json.status || `No candle data returned for ${symbol} ${interval}`);
  }
  let rows = json.values.reverse().map(v => ({
    time: v.datetime,
    open: n(v.open),
    high: n(v.high),
    low: n(v.low),
    close: n(v.close),
  })).filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite));

  if (CLOSED_CANDLE_MODE && rows.length > 2) rows = rows.slice(0, -1);
  return rows.slice(-count).map(c => withClosedCandleMeta(c, label));
}

function symbolDirectionFromCandles(rows = []) {
  if (!rows.length) return 'neutral';
  const closes = rows.map(c => c.close).filter(Number.isFinite);
  if (closes.length < 25) return 'neutral';
  const last = closes[closes.length - 1];
  const prior3 = closes[closes.length - 4] ?? closes[0];
  const prior8 = closes[closes.length - 9] ?? closes[0];
  const ema20 = ema(closes, 20);
  const threeMove = last - prior3;
  const eightMove = last - prior8;
  const emaDistance = ema20 ? last - ema20 : 0;

  if (emaDistance > 0 && threeMove > 0 && eightMove >= 0) return 'bullish';
  if (emaDistance < 0 && threeMove < 0 && eightMove <= 0) return 'bearish';
  if (emaDistance > 0 && eightMove > 0) return 'bullish';
  if (emaDistance < 0 && eightMove < 0) return 'bearish';
  return 'neutral';
}

function buildEthVisual(btcBias, ethDirection, ethMeta = {}) {
  const bb = String(btcBias || 'neutral').toLowerCase();
  const ed = String(ethDirection || 'neutral').toLowerCase();
  const base = {
    visual_only: true,
    symbol: ethMeta.symbol || ETH_CONFLUENCE_SYMBOL,
    timeframe: 'M5',
    eth_direction: ed,
    btc_bias: bb,
    status: 'WAITING',
    message: 'Press Run Scan once to refresh ETH confirmation',
    tone: 'neutral',
    updated_at: ethMeta.updated_at || null,
    subtitle: 'ETH/USD confirmation',
    source_mode: 'direct-eth',
  };

  if (bb === 'bullish' && ed === 'bullish') return { ...base, status: 'ETH SUPPORTS BTC BUY', message: 'Ethereum strength agrees with the Bitcoin bullish read', tone: 'good' };
  if (bb === 'bearish' && ed === 'bearish') return { ...base, status: 'ETH SUPPORTS BTC SELL', message: 'Ethereum weakness agrees with the Bitcoin bearish read', tone: 'bad' };
  if (ed === 'bullish' || ed === 'bearish' || ed === 'neutral') return { ...base, status: 'ETH MIXED / NEUTRAL', message: 'Ethereum is not giving a clean BTC confirmation', tone: 'warn' };
  return { ...base, status: 'ETH MIXED / NEUTRAL', message: 'Ethereum is not giving a clean BTC confirmation', tone: 'warn' };
}

async function getEthVisual(btcBias) {
  const errors = [];

  for (const symbol of ETH_CONFLUENCE_SYMBOLS) {
    try {
      const rows = await candlesForSymbol(symbol, '5min', 80);
      const latestRow = latest(rows);
      const ethDirection = symbolDirectionFromCandles(rows);
      const visual = buildEthVisual(btcBias, ethDirection, {
        symbol,
        updated_at: latestRow?.candle_close_time || latestRow?.time || null,
      });
      return {
        ...visual,
        symbol,
        source_symbol: symbol,
        source_mode: 'direct-eth-fallback-safe',
      };
    } catch (err) {
      errors.push(`${symbol}: ${err.message}`);
    }
  }

  return {
    visual_only: true,
    symbol: ETH_CONFLUENCE_SYMBOL,
    attempted_symbols: ETH_CONFLUENCE_SYMBOLS,
    timeframe: 'M5',
    eth_direction: 'unknown',
    btc_bias: String(btcBias || 'neutral').toLowerCase(),
    status: 'ETH DATA ERROR',
    message: 'ETH confirmation is not receiving ETH candle data',
    tone: 'warn',
    subtitle: 'ETH/USD confirmation',
    error: errors.join(' | '),
    updated_at: null,
    source_mode: 'direct-eth-fallback-safe',
  };
}

function ema(values, period) {
  if (!values.length) return null;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function atr(cs, period = 14) {
  if (cs.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < cs.length; i++) {
    trs.push(Math.max(
      cs[i].high - cs[i].low,
      Math.abs(cs[i].high - cs[i - 1].close),
      Math.abs(cs[i].low - cs[i - 1].close),
    ));
  }
  return avg(trs.slice(-period));
}

function swings(cs, len = 3) {
  const highs = [];
  const lows = [];
  for (let i = len; i < cs.length - len; i++) {
    const c = cs[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - len; j <= i + len; j++) {
      if (j === i) continue;
      if (cs[j].high >= c.high) isHigh = false;
      if (cs[j].low <= c.low) isLow = false;
    }
    if (isHigh) highs.push({ price: c.high, time: c.time, index: i });
    if (isLow) lows.push({ price: c.low, time: c.time, index: i });
  }
  return { highs, lows };
}

function displacementScore(cs, index, direction) {
  const base = Math.max(1, avg(cs.slice(Math.max(0, index - 20), index).map(c => c.high - c.low)) || atr(cs, 14));
  const next = cs.slice(index + 1, index + 7);
  if (!next.length) return 0;
  const origin = cs[index]?.close || cs[index]?.open;
  const move = direction === 'up'
    ? Math.max(...next.map(c => c.high)) - origin
    : origin - Math.min(...next.map(c => c.low));
  return clamp((move / base) * 9, 0, 18);
}

function impulseAfter(cs, index, direction) {
  const next = cs.slice(index + 1, index + 5);
  if (!next.length) return false;
  const base = Math.max(1, avg(cs.slice(Math.max(0, index - 20), index).map(c => c.high - c.low)) || atr(cs, 14));
  const move = direction === 'up'
    ? Math.max(...next.map(c => c.high)) - cs[index].close
    : cs[index].close - Math.min(...next.map(c => c.low));
  return move >= base * 1.4;
}

function clusterLevels(points, tolerance) {
  if (!points.length) return [];
  const sorted = [...points].sort((a, b) => a.price - b.price);
  const clusters = [];
  let current = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const cAvg = avg(current.map(p => p.price));
    if (Math.abs(sorted[i].price - cAvg) <= tolerance) current.push(sorted[i]);
    else { clusters.push(current); current = [sorted[i]]; }
  }
  clusters.push(current);
  return clusters.map(group => ({
    price: round(avg(group.map(p => p.price)), 2),
    touches: group.length,
    first_time: group[0].time,
    last_time: group[group.length - 1].time,
  })).sort((a, b) => b.touches - a.touches);
}

function detectLiquidity(cs, label) {
  const sw = swings(cs, label === 'M5' ? 3 : 2);
  const a = Math.max(1, atr(cs, 14));
  const tolerance = a * 0.35;
  const equalHighs = clusterLevels(sw.highs.slice(-32), tolerance).filter(x => x.touches >= 2);
  const equalLows = clusterLevels(sw.lows.slice(-32), tolerance).filter(x => x.touches >= 2);
  const lastHigh = sw.highs.at(-1)?.price ?? null;
  const lastLow = sw.lows.at(-1)?.price ?? null;
  const price = latest(cs)?.close ?? null;
  const buySide = [...equalHighs.map(x => ({ ...x, type: 'equal highs' })), ...(lastHigh ? [{ price: round(lastHigh), touches: 1, type: 'swing high' }] : [])]
    .filter(x => price == null || x.price > price)
    .sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price));
  const sellSide = [...equalLows.map(x => ({ ...x, type: 'equal lows' })), ...(lastLow ? [{ price: round(lastLow), touches: 1, type: 'swing low' }] : [])]
    .filter(x => price == null || x.price < price)
    .sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price));
  return { equalHighs, equalLows, buySide: buySide[0] || null, sellSide: sellSide[0] || null, lastHigh, lastLow };
}

function detectSweep(cs, label) {
  const lookback = label === 'M5' ? 16 : 12;
  const a = Math.max(1, atr(cs, 14));
  const start = Math.max(lookback + 3, cs.length - 40);
  const events = [];
  for (let i = start; i < cs.length; i++) {
    const c = cs[i];
    const previous = cs.slice(Math.max(0, i - lookback), i);
    if (previous.length < 5) continue;
    const prevHigh = Math.max(...previous.map(x => x.high));
    const prevLow = Math.min(...previous.map(x => x.low));
    const buySideSweep = c.high > prevHigh + a * 0.05 && c.close < prevHigh && c.close < c.open;
    const sellSideSweep = c.low < prevLow - a * 0.05 && c.close > prevLow && c.close > c.open;
    if (buySideSweep) {
      events.push({ timeframe: label, direction: 'bearish', type: 'buy-side sweep', swept_level: round(prevHigh), candle_high: round(c.high), candle_low: round(c.low), close: round(c.close), time: c.time, strength: round(clamp(((c.high - prevHigh) / a) * 35 + 55, 0, 100), 0) });
    }
    if (sellSideSweep) {
      events.push({ timeframe: label, direction: 'bullish', type: 'sell-side sweep', swept_level: round(prevLow), candle_high: round(c.high), candle_low: round(c.low), close: round(c.close), time: c.time, strength: round(clamp(((prevLow - c.low) / a) * 35 + 55, 0, 100), 0) });
    }
  }
  return events.at(-1) || null;
}

function detectStructure(cs, label) {
  const price = latest(cs)?.close ?? null;
  const { highs, lows } = swings(cs, label === 'M5' ? 3 : 2);
  const lastHighPoint = highs.at(-1) || null;
  const prevHighPoint = highs.at(-2) || null;
  const lastLowPoint = lows.at(-1) || null;
  const prevLowPoint = lows.at(-2) || null;
  const lastHigh = lastHighPoint?.price ?? null;
  const prevHigh = prevHighPoint?.price ?? null;
  const lastLow = lastLowPoint?.price ?? null;
  const prevLow = prevLowPoint?.price ?? null;
  const recent = cs.slice(-4);
  const brokeHigh = lastHigh != null && recent.some(c => c.close > lastHigh);
  const brokeLow = lastLow != null && recent.some(c => c.close < lastLow);
  let structure = 'range';
  if (lastHigh != null && prevHigh != null && lastLow != null && prevLow != null) {
    if (lastHigh > prevHigh && lastLow > prevLow) structure = 'bullish structure';
    else if (lastHigh < prevHigh && lastLow < prevLow) structure = 'bearish structure';
  }
  let event = 'none';
  if (brokeHigh) event = structure.includes('bearish') ? 'bullish CHoCH' : 'bullish BOS';
  if (brokeLow) event = structure.includes('bullish') ? 'bearish CHoCH' : 'bearish BOS';

  let structureRead = 'Neutral / rebuilding structure';
  if (event === 'bullish CHoCH') structureRead = 'Downtrend weakening - bullish CHoCH detected';
  else if (event === 'bearish CHoCH') structureRead = 'Uptrend weakening - bearish CHoCH detected';
  else if (structure === 'bullish structure' && event === 'bullish BOS') structureRead = 'Downtrend broken - bullish BOS confirmed';
  else if (structure === 'bearish structure' && event === 'bearish BOS') structureRead = 'Uptrend broken - bearish BOS confirmed';
  else if (structure === 'bullish structure') structureRead = 'Bullish structure active';
  else if (structure === 'bearish structure') structureRead = 'Bearish structure active';

  return {
    structure,
    event,
    structure_read: structureRead,
    bos_level: round(lastHigh),
    choch_level: round(lastLow),
    bos_label: event === 'bullish BOS' || event === 'bearish BOS' ? event : 'BOS level',
    choch_label: event === 'bullish CHoCH' || event === 'bearish CHoCH' ? event : 'CHoCH level',
    bos_time: lastHighPoint?.time || null,
    choch_time: lastLowPoint?.time || null,
    lastHigh: round(lastHigh),
    lastLow: round(lastLow),
    lastHighTime: lastHighPoint?.time || null,
    lastLowTime: lastLowPoint?.time || null,
    event_time: event !== 'none' ? (latest(recent)?.candle_close_time || latest(recent)?.time || null) : null,
    price: round(price),
  };
}

function analyseTimeframe(label, cs) {
  const closes = cs.map(c => c.close);
  const e20 = ema(closes.slice(-120), 20);
  const e50 = ema(closes.slice(-160), 50);
  const e200 = ema(closes.slice(-220), 200);
  const price = latest(cs)?.close ?? null;
  const slope = e20 != null && closes.length > 8 ? e20 - ema(closes.slice(-80, -5), 20) : 0;
  const structure = detectStructure(cs, label);
  const sweep = detectSweep(cs, label);
  const liquidity = detectLiquidity(cs, label);
  let bias = 'neutral';
  let reasons = [];
  let score = 50;

  if (price != null && e20 != null && e50 != null) {
    if (price > e20 && e20 > e50) { bias = 'bullish'; score += 18; reasons.push('price above EMA20/EMA50'); }
    else if (price < e20 && e20 < e50) { bias = 'bearish'; score -= 18; reasons.push('price below EMA20/EMA50'); }
    else reasons.push('EMA stack mixed');
  }
  if (e200 != null && price != null) {
    if (price > e200) { score += 5; if (bias === 'bullish') reasons.push('above EMA200'); }
    if (price < e200) { score -= 5; if (bias === 'bearish') reasons.push('below EMA200'); }
  }
  if (slope > 0) score += 3;
  if (slope < 0) score -= 3;
  if (structure.structure.includes('bullish')) { score += 7; if (bias !== 'bearish') reasons.push('higher-high / higher-low structure'); }
  if (structure.structure.includes('bearish')) { score -= 7; if (bias !== 'bullish') reasons.push('lower-high / lower-low structure'); }
  if (structure.event.includes('bullish')) { score += 8; reasons.push(structure.event); }
  if (structure.event.includes('bearish')) { score -= 8; reasons.push(structure.event); }
  if (sweep?.direction === 'bullish') { score += 9; reasons.push('sell-side liquidity swept'); }
  if (sweep?.direction === 'bearish') { score -= 9; reasons.push('buy-side liquidity swept'); }

  const confidence = round(Math.abs(score - 50) * 2, 0);
  if (score >= 58) bias = 'bullish';
  else if (score <= 42) bias = 'bearish';
  else bias = 'neutral';

  return {
    timeframe: label,
    latest_closed_candle: latest(cs)?.candle_close_time || latest(cs)?.time || null,
    candle_status: CLOSED_CANDLE_MODE ? 'closed-candle only' : 'live/incomplete allowed',
    bias,
    score: round(score, 0),
    confidence: clamp(confidence, 0, 100),
    ema20: round(e20),
    ema50: round(e50),
    ema200: round(e200),
    structure,
    sweep,
    liquidity,
    reason: reasons.slice(0, 4).join(', ') || 'mixed market conditions',
  };
}

function mtfAgreement(analyses) {
  let bull = 0;
  let bear = 0;
  let total = 0;
  const rows = analyses.map(a => {
    const w = TF_WEIGHT[a.timeframe] || 5;
    total += w;
    if (a.bias === 'bullish') bull += w;
    if (a.bias === 'bearish') bear += w;
    return { timeframe: a.timeframe, bias: a.bias, confidence: a.confidence, event: a.structure?.event || 'none', sweep: a.sweep?.type || 'none', reason: a.reason };
  });
  const bullPct = round((bull / Math.max(1, total)) * 100, 0);
  const bearPct = round((bear / Math.max(1, total)) * 100, 0);
  const neutralPct = Math.max(0, 100 - bullPct - bearPct);
  let bias = 'neutral';
  if (bullPct >= 58 && bullPct >= bearPct + 15) bias = 'bullish';
  if (bearPct >= 58 && bearPct >= bullPct + 15) bias = 'bearish';
  const agreementScore = Math.max(bullPct, bearPct);
  return { bias, bullPct, bearPct, neutralPct, agreementScore, rows };
}

function reactionStats(cs, low, high, type) {
  let touches = 0;
  let successful = 0;
  let failed = 0;
  let maxFavourableMove = 0;
  const zoneSize = Math.max(1, high - low);
  const base = Math.max(1, atr(cs, 14));
  for (let i = 0; i < cs.length - 6; i++) {
    const c = cs[i];
    const touched = c.low <= high && c.high >= low;
    if (!touched) continue;
    touches += 1;
    const future = cs.slice(i + 1, Math.min(cs.length, i + 18));
    if (!future.length) continue;
    if (type === 'demand') {
      const fav = Math.max(...future.map(x => x.high)) - high;
      const broken = future.some(x => x.close < low - base * 0.08);
      if (fav >= zoneSize * 1.15 || fav >= base * 0.9) successful += 1;
      if (broken) failed += 1;
      maxFavourableMove = Math.max(maxFavourableMove, fav);
    } else {
      const fav = low - Math.min(...future.map(x => x.low));
      const broken = future.some(x => x.close > high + base * 0.08);
      if (fav >= zoneSize * 1.15 || fav >= base * 0.9) successful += 1;
      if (broken) failed += 1;
      maxFavourableMove = Math.max(maxFavourableMove, fav);
    }
  }
  return { touches, successful, failed, maxFavourableMove: round(maxFavourableMove) };
}

function zoneFingerprint(type, timeframe, low, high) {
  const bucket = 25;
  return `${SYMBOL}:${type}:${timeframe}:${Math.round(low / bucket) * bucket}:${Math.round(high / bucket) * bucket}`;
}

function buildZonesFromTf(label, cs, executionM5, price, mtfBias, latestSweeps) {
  const { highs, lows } = swings(cs, label === 'M5' ? 3 : 2);
  const a = Math.max(20, atr(cs, 14));
  const zoneWidth = a * (label === 'H4' ? 0.55 : label === 'H1' ? 0.5 : 0.42);
  const zones = [];
  const addZone = (type, point) => {
    const low = type === 'demand' ? point.price - zoneWidth * 0.35 : point.price - zoneWidth * 0.80;
    const high = type === 'demand' ? point.price + zoneWidth * 0.80 : point.price + zoneWidth * 0.35;
    const perf = reactionStats(executionM5, low, high, type);
    const direction = type === 'demand' ? 'up' : 'down';
    const displacement = displacementScore(cs, point.index, direction);
    const freshScore = clamp(14 - perf.touches * 2.3, 0, 14);
    const reactionScore = perf.touches === 0 ? 3 : perf.touches <= 3 ? perf.touches * 5.5 : Math.max(4, 18 - (perf.touches - 3) * 4);
    const successScore = perf.successful ? clamp(perf.successful * 3 - perf.failed * 4, -8, 12) : 0;
    const mtfScore = (type === 'demand' && mtfBias === 'bullish') || (type === 'supply' && mtfBias === 'bearish') ? 13 : mtfBias === 'neutral' ? 4 : -8;
    const sweepScore = latestSweeps.some(s => (type === 'demand' && s?.direction === 'bullish') || (type === 'supply' && s?.direction === 'bearish')) ? 7 : 0;
    const distance = price != null ? Math.min(Math.abs(price - low), Math.abs(price - high)) : null;
    const distanceAtr = distance != null ? distance / Math.max(1, atr(executionM5, 14)) : 99;
    const proximityScore = clamp(10 - distanceAtr * 1.8, 0, 10);
    const broken = false; // dynamic zones only fail after two closed M5 candles when selected as locked zones
    const base = 25 + (TF_WEIGHT[label] || 6) * 0.5;
    let score = base + reactionScore + freshScore + displacement + successScore + mtfScore + sweepScore + proximityScore;
    if (broken) score -= 35;
    score = clamp(Math.round(score), 12, 94);
    const fingerprint = zoneFingerprint(type, label, low, high);
    const cleanLow = round(low);
    const cleanHigh = round(high);
    zones.push({
      zone_fingerprint: fingerprint,
      type,
      low: cleanLow,
      high: cleanHigh,
      score,
      reactions: perf.touches,
      successful_reactions: perf.successful,
      failed_breaks: perf.failed,
      max_favourable_move: perf.maxFavourableMove,
      timeframe: label,
      status: broken ? 'broken / invalidated' : 'active',
      distance_from_price: round(distance),
      freshness_score: round(freshScore, 0),
      displacement_score: round(displacement, 0),
      mtf_alignment_score: round(mtfScore, 0),
      sweep_link: sweepScore > 0,
      reason: `${label} ${type} formed from a swing ${type === 'demand' ? 'low' : 'high'} with ${perf.touches} touch(es), ${perf.successful} proven reaction(s), displacement score ${round(displacement, 0)}, and ${mtfBias === 'neutral' ? 'mixed' : mtfBias} multi-timeframe context.`,
      performance: perf,
    });
  };
  lows.slice(-7).forEach(p => addZone('demand', p));
  highs.slice(-7).forEach(p => addZone('supply', p));
  return zones;
}

function mergeNearbyZones(zones) {
  const out = [];
  const sorted = [...zones].sort((a, b) => b.score - a.score);
  for (const z of sorted) {
    const existing = out.find(x => x.type === z.type && Math.abs(((x.low + x.high) / 2) - ((z.low + z.high) / 2)) <= Math.max(35, Math.abs(z.high - z.low) * 0.8));
    if (!existing) out.push(z);
    else if (z.score > existing.score) Object.assign(existing, z, { reason: `${z.reason} Confluent with nearby ${existing.timeframe} zone.` });
  }
  return out.sort((a, b) => b.score - a.score);
}

function balancedZoneBook(zones, price, max = 16) {
  const clean = [...zones].filter(z => Number.isFinite(Number(z.low)) && Number.isFinite(Number(z.high)));
  const byScore = list => [...list].sort((a, b) => b.score - a.score);
  const active = clean.filter(z => z.status === 'active');
  const demand = byScore(clean.filter(z => z.type === 'demand'));
  const supply = byScore(clean.filter(z => z.type === 'supply'));
  const activeDemand = byScore(active.filter(z => z.type === 'demand'));
  const activeSupply = byScore(active.filter(z => z.type === 'supply'));

  // Sellable-machine rule: never let a bullish tape hide supply, and never let a bearish tape hide demand.
  // The dashboard must show both sides of the order book when both exist, even if one side is weaker.
  const selected = [];
  const addMany = (items, count) => {
    for (const z of items) {
      if (selected.length >= max) break;
      if (selected.some(x => x.zone_fingerprint === z.zone_fingerprint)) continue;
      selected.push(z);
      if (selected.filter(x => items.includes(x)).length >= count) break;
    }
  };

  addMany(activeDemand, 5);
  addMany(activeSupply, 5);

  // If BTC is trending so hard that one side has no active zones, still keep the best historical/broken side visible
  // and label it as invalidated rather than pretending it is tradable supply/demand.
  if (!selected.some(z => z.type === 'demand')) addMany(demand, 3);
  if (!selected.some(z => z.type === 'supply')) addMany(supply, 3);

  for (const z of byScore(clean)) {
    if (selected.length >= max) break;
    if (!selected.some(x => x.zone_fingerprint === z.zone_fingerprint)) selected.push(z);
  }

  const sideBalanced = [
    ...selected.filter(z => z.type === 'demand').sort((a, b) => b.score - a.score),
    ...selected.filter(z => z.type === 'supply').sort((a, b) => b.score - a.score),
  ];

  return sideBalanced.slice(0, max).map(z => {
    const note = z.type === 'supply' && price != null && price > z.high
      ? ' This is broken supply below current price, so it is logged for history but not treated as active sell-side resistance.'
      : z.type === 'demand' && price != null && price < z.low
        ? ' This is broken demand above current price, so it is logged for history but not treated as active buy-side support.'
        : '';
    return note && !String(z.reason || '').includes('broken supply below current price') && !String(z.reason || '').includes('broken demand above current price')
      ? { ...z, reason: `${z.reason}${note}` }
      : z;
  });
}

async function attachHistoricalPerformance(zones) {
  if (!supabase || !zones.length) return zones;
  const fingerprints = zones.map(z => z.zone_fingerprint);
  const { data, error } = await supabase
    .from('btc_smart_money_zone_performance')
    .select('*')
    .in('zone_fingerprint', fingerprints);
  if (error) return zones;
  const map = new Map((data || []).map(r => [r.zone_fingerprint, r]));
  return zones.map(z => {
    const h = map.get(z.zone_fingerprint);
    if (!h) return { ...z, historical_score: 0, history: null };
    const reliability = h.touches ? ((h.successful_reactions || 0) - (h.failed_breaks || 0)) / Math.max(1, h.touches) : 0;
    const historicalScore = clamp(Math.round(reliability * 12), -10, 12);
    return { ...z, score: clamp(z.score + historicalScore, 12, 96), historical_score: historicalScore, history: h };
  }).sort((a, b) => b.score - a.score);
}

async function updateHistoricalPerformance(zones) {
  if (!supabase || !zones.length) return;
  const fingerprints = zones.map(z => z.zone_fingerprint);
  const { data: existing } = await supabase
    .from('btc_smart_money_zone_performance')
    .select('*')
    .in('zone_fingerprint', fingerprints);
  const existingMap = new Map((existing || []).map(r => [r.zone_fingerprint, r]));
  const now = new Date().toISOString();
  const rows = zones.map(z => {
    const old = existingMap.get(z.zone_fingerprint) || {};
    return {
      zone_fingerprint: z.zone_fingerprint,
      symbol: SYMBOL,
      type: z.type,
      timeframe: z.timeframe,
      low: z.low,
      high: z.high,
      first_seen_at: old.first_seen_at || now,
      last_seen_at: now,
      times_seen: Number(old.times_seen || 0) + 1,
      touches: Math.max(Number(old.touches || 0), Number(z.reactions || 0)),
      successful_reactions: Math.max(Number(old.successful_reactions || 0), Number(z.successful_reactions || 0)),
      failed_breaks: Math.max(Number(old.failed_breaks || 0), Number(z.failed_breaks || 0)),
      max_favourable_move: Math.max(Number(old.max_favourable_move || 0), Number(z.max_favourable_move || 0)),
      last_score: z.score,
      last_status: z.status,
      last_reason: z.reason,
    };
  });
  await supabase.from('btc_smart_money_zone_performance').upsert(rows, { onConflict: 'zone_fingerprint' });
}


function tradingZoneFingerprint(row) {
  if (!row) return null;
  return row.zone_fingerprint || zoneFingerprint(row.type, row.timeframe || 'M5', Number(row.low), Number(row.high));
}

function normalizeTradingZone(row) {
  if (!row) return null;
  return {
    zone_fingerprint: tradingZoneFingerprint(row),
    type: row.type,
    low: round(Number(row.low)),
    high: round(Number(row.high)),
    score: Number(row.score || 0),
    timeframe: row.timeframe || 'M5',
    status: row.status || 'active',
    lock_status: row.lock_status || 'locked',
    locked_at: row.locked_at || null,
    updated_at: row.updated_at || null,
    selected_at_price: row.selected_at_price != null ? round(Number(row.selected_at_price)) : null,
    reason: row.reason || '',
    lock_reason: row.lock_reason || '',
    metadata: row.metadata || {},
    reactions: Number(row.reactions || row.metadata?.reactions || 0),
    successful_reactions: Number(row.successful_reactions || row.metadata?.successful_reactions || 0),
  };
}

function zoneBreakBuffer(m5Atr) {
  // BTC-sized M5 break buffer. Keeps locked zones stable until an M5 decision close clearly breaks them.
  return Math.max(15, Number(m5Atr || 0) * 0.15);
}

function isZoneBroken(zone, price, m5Atr) {
  if (!zone || price == null) return false;
  const buffer = zoneBreakBuffer(m5Atr);
  if (zone.type === 'demand') return price < Number(zone.low) - buffer;
  if (zone.type === 'supply') return price > Number(zone.high) + buffer;
  return false;
}

function isZoneFailedByClosedM5(zone, m5Candles = [], m5Atr = 0) {
  if (!zone || !Array.isArray(m5Candles) || m5Candles.length < 2) return false;
  const buffer = zoneBreakBuffer(m5Atr);
  const lastTwo = m5Candles.slice(-2);
  if (zone.type === 'demand') return lastTwo.every(c => Number(c.close) < Number(zone.low) - buffer);
  if (zone.type === 'supply') return lastTwo.every(c => Number(c.close) > Number(zone.high) + buffer);
  return false;
}

function zoneDistanceForPlot(zone, price) {
  if (!zone || price == null) return 999999;
  if (price >= zone.low && price <= zone.high) return 0;
  if (zone.type === 'demand') return price > zone.high ? price - zone.high : 999999;
  if (zone.type === 'supply') return price < zone.low ? zone.low - price : 999999;
  return 999999;
}

function pickTradingZone(zones, type, price, m5Atr, data = {}) {
  const tfPower = { M5: 8, M15: 12, M30: 16, H1: 20, H4: 24 };
  const candidates = zones
    .filter(z => z.type === type && z.status === 'active')
    .filter(z => !isZoneFailedByClosedM5(z, data.M5 || [], m5Atr))
    .map(z => ({ ...z, plot_distance: zoneDistanceForPlot(z, price) }))
    .filter(z => z.plot_distance < 999999)
    .sort((a, b) => {
      const aRank = Number(a.score || 0) * 1.6 + (tfPower[a.timeframe] || 8) - (a.plot_distance / Math.max(1, m5Atr)) * 4;
      const bRank = Number(b.score || 0) * 1.6 + (tfPower[b.timeframe] || 8) - (b.plot_distance / Math.max(1, m5Atr)) * 4;
      return bRank - aRank;
    });
  return candidates[0] || null;
}

function lockRowFromZone(zone, price, reason, previous = null, scanId = null) {
  const now = new Date().toISOString();
  const old = previous ? normalizeTradingZone(previous) : null;
  return {
    type: zone.type,
    symbol: SYMBOL,
    low: zone.low,
    high: zone.high,
    score: zone.score,
    timeframe: zone.timeframe,
    zone_fingerprint: zone.zone_fingerprint,
    status: zone.status || 'active',
    lock_status: 'locked',
    locked_at: old && old.zone_fingerprint === zone.zone_fingerprint ? old.locked_at : now,
    updated_at: now,
    broken_at: null,
    used_at: null,
    last_scan_id: scanId,
    selected_at_price: round(price),
    reason: zone.reason,
    lock_reason: reason,
    metadata: {
      source: 'locked-m5-trading-zone',
      source_zone_fingerprint: zone.zone_fingerprint,
      previous_zone_fingerprint: old?.zone_fingerprint || null,
      reactions: zone.reactions || 0,
      successful_reactions: zone.successful_reactions || 0,
      displacement_score: zone.displacement_score || 0,
      selected_at_price: round(price),
      rule: 'Keep this trader-facing zone until it breaks, is used, or a manual/schema reset is performed. Live zone book may still re-rank separately.',
    },
  };
}

function brokenLockRow(row, price, m5Atr) {
  const old = normalizeTradingZone(row);
  const now = new Date().toISOString();
  return {
    ...row,
    status: 'broken / invalidated',
    lock_status: 'broken',
    updated_at: now,
    broken_at: row.broken_at || now,
    selected_at_price: round(price),
    lock_reason: `${old.type === 'demand' ? 'Demand' : 'Supply'} lock failed after two consecutive closed M5 candles beyond the zone boundary. Waiting for a fresh ${old.type} lock.`,
    metadata: { ...(row.metadata || {}), broken_at_price: round(price), break_buffer: round(zoneBreakBuffer(m5Atr)) },
  };
}

async function resolveLockedTradingZones({ zones, price, data, scanId = null }) {
  const m5Atr = Math.max(1, atr(data.M5 || [], 14));
  const desired = {
    demand: pickTradingZone(zones, 'demand', price, m5Atr, data),
    supply: pickTradingZone(zones, 'supply', price, m5Atr, data),
  };

  let existing = [];
  let tableAvailable = true;
  try {
    const { data: rows, error } = await supabase
      .from('btc_smart_money_trading_zones')
      .select('*')
      .in('type', ['demand', 'supply']);
    if (error) throw new Error(error.message || 'Trading zones table unavailable');
    existing = rows || [];
  } catch (e) {
    tableAvailable = false;
  }

  const byType = new Map(existing.map(r => [r.type, r]));
  const output = [];
  const upserts = [];
  const now = new Date().toISOString();

  for (const type of ['demand', 'supply']) {
    const current = byType.get(type) || null;
    const currentNorm = normalizeTradingZone(current);
    const wanted = desired[type];

    if (!currentNorm && wanted) {
      const row = lockRowFromZone(wanted, price, `Initial ${type} trading zone locked for plotting.`, null, scanId);
      output.push(normalizeTradingZone(row));
      upserts.push(row);
      continue;
    }

    const currentAlreadyBroken = currentNorm && (String(currentNorm.status || '').includes('broken') || String(currentNorm.lock_status || '').includes('broken'));
    if (currentNorm && (currentAlreadyBroken || isZoneFailedByClosedM5(currentNorm, data.M5 || [], m5Atr))) {
      if (wanted) {
        const row = lockRowFromZone(wanted, price, `${type} trading zone replaced because the previous lock was broken.`, current, scanId);
        output.push(normalizeTradingZone(row));
        upserts.push(row);
      } else {
        const row = brokenLockRow(current, price, m5Atr);
        output.push(normalizeTradingZone(row));
        upserts.push(row);
      }
      continue;
    }

    if (currentNorm) {
      const row = { ...current, updated_at: now, last_scan_id: scanId, selected_at_price: round(price) };
      output.push(normalizeTradingZone(row));
      upserts.push(row);
      continue;
    }

    if (wanted) {
      const row = lockRowFromZone(wanted, price, `New ${type} trading zone locked for plotting.`, null, scanId);
      output.push(normalizeTradingZone(row));
      upserts.push(row);
    }
  }

  if (tableAvailable && upserts.length) {
    await supabase.from('btc_smart_money_trading_zones').upsert(upserts, { onConflict: 'type' });
  }

  return {
    zones: output,
    demand: output.find(z => z.type === 'demand') || null,
    supply: output.find(z => z.type === 'supply') || null,
    table_available: tableAvailable,
    rule: 'Trader-facing M5 zones stay locked until failed by two consecutive closed M5 candles beyond the boundary. Wicks/sweeps alone do not fail the zone.',
  };
}

function previousDayFromH1(h1) {
  const lastTime = latest(h1)?.time;
  if (!lastTime) return { high: null, low: null };
  const d = new Date(lastTime.includes('T') ? lastTime : `${lastTime}Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  const key = d.toISOString().slice(0, 10);
  const prev = h1.filter(c => c.time.startsWith(key));
  if (!prev.length) return { high: null, low: null };
  return { high: round(Math.max(...prev.map(c => c.high))), low: round(Math.min(...prev.map(c => c.low))) };
}

function chooseTargets(price, zones, analyses, mtf, options = {}) {
  const minRoom = Math.max(0, Number(options.minRoom || 0));
  const decorate = (x, side) => {
    const p = Number(x.price);
    const distance = Number.isFinite(p) && price != null ? Math.abs(p - price) : null;
    return {
      ...x,
      side,
      price: round(p),
      distance: round(distance),
      tradable_room: distance != null ? distance >= minRoom : false,
      target_room_required: round(minRoom),
    };
  };

  const allBuy = analyses
    .map(a => a.liquidity?.buySide ? { ...a.liquidity.buySide, timeframe: a.timeframe, objective: `${a.timeframe} buy-side liquidity`, source: 'liquidity' } : null)
    .filter(Boolean);
  const allSell = analyses
    .map(a => a.liquidity?.sellSide ? { ...a.liquidity.sellSide, timeframe: a.timeframe, objective: `${a.timeframe} sell-side liquidity`, source: 'liquidity' } : null)
    .filter(Boolean);

  const supplyAbove = zones
    .filter(z => z && z.type === 'supply' && Number(z.low) > price && z.status === 'active')
    .map(z => ({ price: Number(z.low), touches: z.reactions, objective: `${z.timeframe || 'locked'} supply`, source: 'zone', score: z.score, zone_fingerprint: z.zone_fingerprint }));
  const demandBelow = zones
    .filter(z => z && z.type === 'demand' && Number(z.high) < price && z.status === 'active')
    .map(z => ({ price: Number(z.high), touches: z.reactions, objective: `${z.timeframe || 'locked'} demand`, source: 'zone', score: z.score, zone_fingerprint: z.zone_fingerprint }));

  const byDistance = (a, b) => Math.abs(Number(a.price) - price) - Math.abs(Number(b.price) - price);
  const buyTargets = [...allBuy, ...supplyAbove].filter(x => Number(x.price) > price).sort(byDistance).map(x => decorate(x, 'upside'));
  const sellTargets = [...allSell, ...demandBelow].filter(x => Number(x.price) < price).sort(byDistance).map(x => decorate(x, 'downside'));

  const chooseTradable = (list) => {
    // Important trader fix: do not let a tiny nearby micro-liquidity pool become the full trade target.
    // First choose the nearest target with enough room; only fall back to the nearest target when no tradable target exists.
    const tradable = list.find(x => Number(x.distance) >= minRoom);
    return tradable || list[0] || null;
  };

  const directionalList = mtf.bias === 'bullish' ? buyTargets : mtf.bias === 'bearish' ? sellTargets : [];
  let primary = directionalList.length ? chooseTradable(directionalList) : null;
  if (!primary) {
    const neutralNearest = [buyTargets[0], sellTargets[0]].filter(Boolean).sort((a, b) => Number(a.distance) - Number(b.distance));
    const neutralTradable = [...buyTargets, ...sellTargets].filter(x => Number(x.distance) >= minRoom).sort((a, b) => Number(a.distance) - Number(b.distance));
    primary = neutralTradable[0] || neutralNearest[0] || null;
  }

  const nearestInDirection = directionalList[0] || null;
  const reason = primary
    ? mtf.bias === 'bullish'
      ? primary.tradable_room
        ? 'Bullish agreement: using the nearest upside objective with enough tradable room.'
        : 'Bullish agreement, but the only upside objective found is very close.'
      : mtf.bias === 'bearish'
        ? primary.tradable_room
          ? 'Bearish agreement: using the nearest downside objective with enough tradable room.'
          : 'Bearish agreement, but the only downside objective found is very close.'
        : primary.tradable_room
          ? 'Mixed bias: using the nearest liquidity objective with enough tradable room.'
          : 'Mixed bias: nearest liquidity objective is very close.'
    : null;

  return {
    primary: primary ? { ...primary, reason, target_mode: primary.tradable_room ? 'tradable target' : 'nearest target only / too close' } : null,
    nearest_directional: nearestInDirection,
    nearest_upside: buyTargets[0] || null,
    nearest_downside: sellTargets[0] || null,
    target_room_required: round(minRoom),
    upside: buyTargets.slice(0, 5),
    downside: sellTargets.slice(0, 5),
  };
}


function pickRelevantSweep(analyses, direction) {
  const wanted = direction === 'buy' ? 'bullish' : 'bearish';
  const priority = ['M5', 'M15', 'M30', 'H1', 'H4'];
  for (const tf of priority) {
    const sweep = analyses.find(a => a.timeframe === tf)?.sweep;
    if (sweep?.direction === wanted) return { ...sweep, relevance: tf === 'M5' ? 'primary M5 sweep' : `${tf} context sweep` };
  }
  return null;
}

function directionFromBias(bias) {
  if (bias === 'bullish') return 'buy';
  if (bias === 'bearish') return 'sell';
  return 'wait';
}

function structureBosDirection(a = {}) {
  const event = String(a.structure?.event || '').toLowerCase();
  const structure = String(a.structure?.structure || '').toLowerCase();
  const bias = String(a.bias || '').toLowerCase();
  if (event.includes('bullish bos')) return 'bullish';
  if (event.includes('bearish bos')) return 'bearish';
  if (structure.includes('bullish')) return 'bullish';
  if (structure.includes('bearish')) return 'bearish';
  if (bias.includes('bull')) return 'bullish';
  if (bias.includes('bear')) return 'bearish';
  return 'neutral';
}

function buildMtfBosConfluence(analyses = [], bias = 'neutral') {
  const wanted = String(bias || 'neutral').toLowerCase();
  const tfs = ['M5', 'M15', 'M30', 'H1', 'H4'];
  const rows = tfs.map(tf => {
    const a = analyses.find(x => x.timeframe === tf) || {};
    return { timeframe: tf, direction: structureBosDirection(a), event: a.structure?.event || 'none', read: a.structure?.structure_read || '' };
  });
  const aligned = wanted === 'bullish' || wanted === 'bearish' ? rows.filter(r => r.direction === wanted).length : 0;
  const opposite = wanted === 'bullish' ? rows.filter(r => r.direction === 'bearish').length : wanted === 'bearish' ? rows.filter(r => r.direction === 'bullish').length : 0;
  const m5 = rows.find(r => r.timeframe === 'M5')?.direction || 'neutral';
  const m15 = rows.find(r => r.timeframe === 'M15')?.direction || 'neutral';
  const m30 = rows.find(r => r.timeframe === 'M30')?.direction || 'neutral';
  let label = 'Mixed / unclear';
  let strength = 'mixed';
  if (wanted === 'bullish' || wanted === 'bearish') {
    if (aligned === 5) { label = wanted === 'bullish' ? 'STRONG BULLISH CONFLUENCE' : 'STRONG BEARISH CONFLUENCE'; strength = 'very strong'; }
    else if ([m5, m15, m30].every(x => x === wanted) && opposite === 0) { label = wanted === 'bullish' ? 'STRONG INTRADAY BULLISH CONFLUENCE' : 'STRONG INTRADAY BEARISH CONFLUENCE'; strength = 'strong'; }
    else if ([m5, m15].every(x => x === wanted) && opposite <= 1) { label = wanted === 'bullish' ? 'MODERATE BULLISH CONFLUENCE' : 'MODERATE BEARISH CONFLUENCE'; strength = 'moderate'; }
    else if (m5 === wanted && (m15 !== wanted || m30 !== wanted)) { label = 'M5 may be retrace only'; strength = 'weak'; }
    else if (aligned > opposite && aligned >= 2) { label = wanted === 'bullish' ? 'MODERATE BULLISH CONFLUENCE' : 'MODERATE BEARISH CONFLUENCE'; strength = 'moderate'; }
  }
  return { label, strength, rows, aligned, opposite, m5, m15, m30 };
}

function zoneStatus(zone, data = {}, m5Atr = 0, price = null) {
  if (!zone) return 'none';
  if (isZoneFailedByClosedM5(zone, data.M5 || [], m5Atr)) return 'failed';
  if (String(zone.status || '').toLowerCase().includes('broken')) return 'failed';
  const p = Number(price);
  const low = Number(zone.low);
  const high = Number(zone.high);
  if (Number.isFinite(p) && p >= low && p <= high) return 'touched';
  return Number(zone.reactions || zone.successful_reactions || 0) > 0 ? 'touched' : 'fresh';
}

function zoneLabel(zone) {
  if (!zone) return 'none';
  return `${String(zone.type || '').toUpperCase()} ${round(Number(zone.low))} - ${round(Number(zone.high))}`;
}

function closestValidZone(zones = [], lockedZone = null, type, price, data = {}, m5Atr = 0) {
  const p = Number(price);
  const list = [lockedZone, ...zones.filter(z => z.type === type)].filter(Boolean)
    .filter(z => !isZoneFailedByClosedM5(z, data.M5 || [], m5Atr))
    .filter(z => !String(z.status || '').toLowerCase().includes('broken'))
    .map(z => ({ ...z, watch_status: zoneStatus(z, data, m5Atr, price), watch_distance: zoneDistanceForPlot(z, p) }))
    .sort((a, b) => Number(a.watch_distance) - Number(b.watch_distance) || Number(b.score || 0) - Number(a.score || 0));
  return list[0] || null;
}

function scanDataStatus(data = {}) {
  const last = latest(data.M5 || []);
  if (!last) return { status: 'DATA STALE', fresh: false, age_minutes: null, reason: 'No closed M5 candle available.' };
  const raw = last.candle_close_time || last.time;
  const t = new Date(String(raw).includes('T') ? raw : `${raw}Z`).getTime();
  if (!Number.isFinite(t)) return { status: 'DATA STALE', fresh: false, age_minutes: null, reason: 'Latest M5 candle time is invalid.' };
  const age = Math.round((Date.now() - t) / 60000);
  if (age > 20) return { status: 'SCAN STALE', fresh: false, age_minutes: age, reason: `Latest closed M5 candle is ${age} minutes old.` };
  return { status: 'SCAN FRESH', fresh: true, age_minutes: age, reason: 'BTC scanner uses closed M5 candle scans.' };
}

function buildStructurePlan({ analyses, mtf, price, zones, data, tradingZones = null, fibRead = null }) {
  const m5Atr = Math.max(1, atr(data.M5 || [], 14));
  const bias = String(mtf?.bias || 'neutral').toLowerCase();
  const dataStatus = scanDataStatus(data);
  const confluence = buildMtfBosConfluence(analyses, bias);
  const lockedDemand = tradingZones?.demand && !String(tradingZones.demand.status || '').toLowerCase().includes('broken') ? tradingZones.demand : null;
  const lockedSupply = tradingZones?.supply && !String(tradingZones.supply.status || '').toLowerCase().includes('broken') ? tradingZones.supply : null;
  const closestDemand = closestValidZone(zones, lockedDemand, 'demand', price, data, m5Atr);
  const closestSupply = closestValidZone(zones, lockedSupply, 'supply', price, data, m5Atr);
  const demandStatus = zoneStatus(closestDemand, data, m5Atr, price);
  const supplyStatus = zoneStatus(closestSupply, data, m5Atr, price);
  const activeZone = bias === 'bullish' ? closestDemand : bias === 'bearish' ? closestSupply : null;
  const oppositeZone = bias === 'bullish' ? closestSupply : bias === 'bearish' ? closestDemand : null;
  const activeZoneStatus = bias === 'bullish' ? demandStatus : bias === 'bearish' ? supplyStatus : 'none';
  const priceInDemand = closestDemand && Number(price) >= Number(closestDemand.low) && Number(price) <= Number(closestDemand.high);
  const priceInSupply = closestSupply && Number(price) >= Number(closestSupply.low) && Number(price) <= Number(closestSupply.high);
  const fibText = fibConfluenceText(fibRead, bias);
  const base = {
    status: 'NO SETUP',
    verdict: 'NO SETUP',
    direction: 'none',
    action: 'No clear structure setup.',
    reason: 'Bias and structure are not aligned enough for a clean BTC structure plan.',
    data_status: dataStatus.status,
    data_fresh: dataStatus.fresh,
    bias,
    mtf_bos_confluence: confluence,
    active_structure: confluence.label,
    active_zone_to_watch: activeZone ? zoneLabel(activeZone) : 'none',
    active_zone: activeZone ? { type: activeZone.type, low: round(Number(activeZone.low)), high: round(Number(activeZone.high)), status: activeZoneStatus, timeframe: activeZone.timeframe || 'M5', score: activeZone.score || null, reason: 'Same zone used by the Structure Plan.' } : null,
    active_zone_status: activeZoneStatus,
    closest_valid_demand: closestDemand ? zoneLabel(closestDemand) : 'none',
    closest_valid_supply: closestSupply ? zoneLabel(closestSupply) : 'none',
    fib_confluence: fibText,
    wait_for_next: 'Wait for next 5-minute scan.',
    zone_failure_rule: 'Two consecutive closed M5 candles beyond the boundary fail the zone. Wicks/sweeps alone do not fail it.',
    note: 'Structure only. BTC scanner is 5-minute scan based, not WebSocket. No trade orders are produced.',
  };

  if (!dataStatus.fresh) {
    return { ...base, status: 'DATA STALE', verdict: 'DATA STALE', reason: dataStatus.reason, action: 'Wait for fresh M5 scan data.', wait_for_next: 'Fresh closed M5 candle data must resume.' };
  }

  if (bias !== 'bullish' && bias !== 'bearish') {
    return { ...base, status: 'NO SETUP', verdict: 'NO SETUP', reason: 'Bias is neutral or mixed. Structure-only scanner is standing down.' };
  }

  const strongEnough = ['very strong', 'strong', 'moderate'].includes(confluence.strength);
  if (!strongEnough || confluence.label === 'M5 may be retrace only') {
    return { ...base, status: 'WAIT - STRUCTURE MIXED', verdict: 'WAIT - STRUCTURE MIXED', action: 'Wait for M5/M15/M30 structure to align.', reason: confluence.label === 'M5 may be retrace only' ? `${bias.toUpperCase()} M5 move may only be a retrace because higher timeframes do not confirm it.` : 'Timeframes disagree. Do not treat M5 alone as full confirmation.' };
  }

  if (bias === 'bearish') {
    if (priceInSupply) {
      return { ...base, status: 'WATCH BEARISH RETRACE', verdict: 'WATCH BEARISH RETRACE', direction: 'bearish', active_zone_to_watch: closestSupply ? zoneLabel(closestSupply) : 'none', active_zone_status: supplyStatus, action: 'Watch supply reaction. Price has retraced into the closest valid supply.', reason: 'Bearish MTF structure is aligned and price is testing the closest valid supply. Watch whether supply holds as resistance or fails by two closed M5 candles above the supply boundary. No order signal because BTC scanner is 5-minute scan only.', wait_for_next: 'Supply reaction/hold, or two closed M5 candles above supply to mark supply failed.' };
    }
    if (priceInDemand) {
      return { ...base, status: 'WAIT - AT TARGET/REACTION AREA', verdict: 'WAIT - AT TARGET/REACTION AREA', direction: 'bearish', active_zone_to_watch: closestSupply ? zoneLabel(closestSupply) : 'none', active_zone_status: supplyStatus, action: 'Wait. Price is at/near demand target/reaction area.', reason: 'Bearish structure is active, but price is at/near demand. Demand is a target/reaction area, not the bearish retrace/watch zone. Wait for demand failure by two closed M5 candles or a retrace back into valid supply.', wait_for_next: 'Demand failure, or retrace back into closest valid supply.' };
    }
    if (closestSupply) {
      return { ...base, status: 'WATCH BEARISH RETRACE', verdict: 'WATCH BEARISH RETRACE', direction: 'bearish', action: 'Watch for bearish retrace toward closest valid supply.', reason: 'Bearish MTF structure is aligned. Closest valid supply is the retrace/watch zone. No order signal because BTC scanner is 5-minute scan only.', wait_for_next: 'Next 5-minute scan showing price retracing toward supply.' };
    }
  }

  if (bias === 'bullish') {
    if (priceInDemand) {
      return { ...base, status: 'WATCH BULLISH PULLBACK', verdict: 'WATCH BULLISH PULLBACK', direction: 'bullish', active_zone_to_watch: closestDemand ? zoneLabel(closestDemand) : 'none', active_zone_status: demandStatus, action: 'Watch demand reaction. Price has pulled back into the closest valid demand.', reason: 'Bullish MTF structure is aligned and price is testing the closest valid demand. Watch whether demand holds as support or fails by two closed M5 candles below the demand boundary. No order signal because BTC scanner is 5-minute scan only.', wait_for_next: 'Demand reaction/hold, or two closed M5 candles below demand to mark demand failed.' };
    }
    if (priceInSupply) {
      return { ...base, status: 'WAIT - AT TARGET/REACTION AREA', verdict: 'WAIT - AT TARGET/REACTION AREA', direction: 'bullish', active_zone_to_watch: closestDemand ? zoneLabel(closestDemand) : 'none', active_zone_status: demandStatus, action: 'Wait. Price is at/near supply target/reaction area.', reason: 'Bullish structure is active, but price is at/near supply. Supply is a target/reaction area, not the bullish pullback/watch zone. Wait for supply failure by two closed M5 candles or a pullback back into valid demand.', wait_for_next: 'Supply failure, or pullback back into closest valid demand.' };
    }
    if (closestDemand) {
      return { ...base, status: 'WATCH BULLISH PULLBACK', verdict: 'WATCH BULLISH PULLBACK', direction: 'bullish', action: 'Watch for bullish pullback toward closest valid demand.', reason: 'Bullish MTF structure is aligned. Closest valid demand is the pullback/watch zone. No order signal because BTC scanner is 5-minute scan only.', wait_for_next: 'Next 5-minute scan showing price pulling back toward demand.' };
    }
  }

  return { ...base, status: 'NO SETUP', verdict: 'NO SETUP', reason: `${bias.toUpperCase()} structure exists but no valid ${bias === 'bullish' ? 'demand' : 'supply'} watch zone is available.` };
}

function fibConfluenceText(fibRead = null, bias = 'neutral') {
  const read = fibRead?.best || fibRead?.M5 || fibRead;
  if (!read) return 'M5 Fib confluence only. No clean Fib read yet.';
  const state = read.state || read.status || read.hint || '';
  if (String(state).toLowerCase().includes('no clean')) return 'M5 Fib confluence only. No clean Fib read yet.';
  if (bias === 'bullish') return 'M5 Fib supports bullish pullback only when demand context agrees.';
  if (bias === 'bearish') return 'M5 Fib supports bearish retrace only when supply context agrees.';
  return 'M5 Fib confluence only. Bias must be clear first.';
}

function buildM5ExecutionSetup(args) {
  return buildStructurePlan(args);
}

function buildNarrative({ mtf, sweeps, price, targets, zones }) {
  const latestSweep = sweeps.find(Boolean) || null;
  const bestDemand = zones.find(z => z.type === 'demand' && z.status === 'active');
  const bestSupply = zones.find(z => z.type === 'supply' && z.status === 'active');
  const parts = [];
  if (mtf.bias === 'bullish') parts.push(`BTC is showing bullish institutional control with ${mtf.bullPct}% weighted timeframe agreement.`);
  else if (mtf.bias === 'bearish') parts.push(`BTC is showing bearish institutional control with ${mtf.bearPct}% weighted timeframe agreement.`);
  else parts.push(`BTC is mixed: bull/bear agreement is ${mtf.bullPct}% / ${mtf.bearPct}%, so the machine is treating this as a liquidity-hunt/range environment.`);
  if (latestSweep) parts.push(`${latestSweep.timeframe} printed a ${latestSweep.type} at ${latestSweep.swept_level}, which suggests institutions may have cleared ${latestSweep.direction === 'bullish' ? 'sell-side stops before repricing higher' : 'buy-side stops before repricing lower'}.`);
  if (targets.primary) parts.push(`The next likely smart-money objective is ${targets.primary.objective} around ${targets.primary.price}.`);
  if (bestDemand && mtf.bias !== 'bearish') parts.push(`Demand to defend: ${bestDemand.timeframe} ${bestDemand.low}-${bestDemand.high} scored ${bestDemand.score}/100.`);
  if (bestSupply && mtf.bias !== 'bullish') parts.push(`Supply to defend: ${bestSupply.timeframe} ${bestSupply.low}-${bestSupply.high} scored ${bestSupply.score}/100.`);
  if (price && bestDemand && bestSupply) parts.push(`Price is currently between ranked demand and supply, so confirmation comes from sweep + BOS/CHoCH rather than blind zone touching.`);
  return parts.join(' ');
}

function finalVerdict(mtf, confidence, sweeps) {
  const sweep = sweeps.find(Boolean);
  if (mtf.bias === 'bullish') return sweep?.direction === 'bullish' ? 'BUY / SELL-SIDE SWEEP CONFIRMED' : 'BUY BIAS';
  if (mtf.bias === 'bearish') return sweep?.direction === 'bearish' ? 'SELL / BUY-SIDE SWEEP CONFIRMED' : 'SELL BIAS';
  if (confidence < 45) return 'NO CLEAR INSTITUTIONAL EDGE';
  return 'LIQUIDITY HUNT / WAIT';
}

exports.handler = async function(event) {
  try {
    if (!API_KEY) throw new Error('Missing TWELVE_DATA_API_KEY');
    if (!supabase) throw new Error('Missing Supabase server environment variables');

    const fetched = await Promise.all(SCAN_INTERVALS.map(async interval => [TF_LABEL[interval], await candles(interval)]));
    const data = Object.fromEntries(fetched);
    const liveReferencePrice = latest(data.M5)?.close || null;
    const decisionPrice = latest(data.M5)?.close || liveReferencePrice || null;
    const price = decisionPrice;
    if (!price) throw new Error('No BTC price available from Twelve Data');

    const analyses = ['M5', 'M15', 'M30', 'H1', 'H4'].map(tf => analyseTimeframe(tf, data[tf]));
    const mtf = mtfAgreement(analyses);
    const fibRead = calculateFibRead(data, price, mtf.bias);
    const ethVisual = await getEthVisual(mtf.bias);
    const sweeps = analyses.map(a => a.sweep).filter(Boolean).sort((a, b) => ['M5', 'M15', 'M30', 'H1', 'H4'].indexOf(a.timeframe) - ['M5', 'M15', 'M30', 'H1', 'H4'].indexOf(b.timeframe));
    const m5AtrForTargets = Math.max(1, atr(data.M5 || [], 14));
    const minTradableTargetRoom = Math.max(25, m5AtrForTargets * 0.45);
    const allCandidateZones = mergeNearbyZones([
      ...buildZonesFromTf('M5', data.M5, data.M5, price, mtf.bias, sweeps),
      ...buildZonesFromTf('M15', data.M15, data.M5, price, mtf.bias, sweeps),
      ...buildZonesFromTf('M30', data.M30, data.M5, price, mtf.bias, sweeps),
      ...buildZonesFromTf('H1', data.H1, data.M5, price, mtf.bias, sweeps),
      ...buildZonesFromTf('H4', data.H4, data.M5, price, mtf.bias, sweeps),
    ]);
    const candidateZones = balancedZoneBook(allCandidateZones, price, 16);
    const zonesWithHistory = await attachHistoricalPerformance(candidateZones);
    const zones = balancedZoneBook(zonesWithHistory, price, 16);
    const tradingZones = await resolveLockedTradingZones({ zones, price, data });
    const targetZones = [tradingZones.demand, tradingZones.supply].filter(Boolean).length ? [tradingZones.demand, tradingZones.supply].filter(Boolean) : zones;
    const targets = chooseTargets(price, targetZones, analyses, mtf, { minRoom: minTradableTargetRoom });
    const executionSetup = buildM5ExecutionSetup({ analyses, mtf, price, targets, zones, data, tradingZones, fibRead });
    const strongestSideScore = mtf.bias === 'bullish' ? mtf.bullPct : mtf.bias === 'bearish' ? mtf.bearPct : Math.max(mtf.bullPct, mtf.bearPct);
    const bestZoneScore = zones[0]?.score || 45;
    const sweepBoost = sweeps.some(s => (mtf.bias === 'bullish' && s.direction === 'bullish') || (mtf.bias === 'bearish' && s.direction === 'bearish')) ? 8 : 0;
    const institutionalConfidence = clamp(Math.round(strongestSideScore * 0.48 + bestZoneScore * 0.34 + (targets.primary ? 10 : 3) + sweepBoost), 0, 100);
    const broadVerdict = finalVerdict(mtf, institutionalConfidence, sweeps);
    const verdict = executionSetup.verdict;
    const prevDay = previousDayFromH1(data.H1);
    const m5Structure = analyses.find(a => a.timeframe === 'M5')?.structure || {};
    const nearestBuy = chooseTargets(price, zones, analyses, { ...mtf, bias: 'bullish' }, { minRoom: 0 }).primary;
    const nearestSell = chooseTargets(price, zones, analyses, { ...mtf, bias: 'bearish' }, { minRoom: 0 }).primary;
    const invalidation = mtf.bias === 'bullish'
      ? tradingZones.demand?.low || zones.find(z => z.type === 'demand' && z.status === 'active')?.low || m5Structure.lastLow
      : mtf.bias === 'bearish'
        ? tradingZones.supply?.high || zones.find(z => z.type === 'supply' && z.status === 'active')?.high || m5Structure.lastHigh
        : null;
    const broadNarrative = buildNarrative({ mtf, sweeps, price, targets, zones: targetZones });
    const narrative = `${executionSetup.action} ${executionSetup.reason} Market read: ${broadNarrative}`;

    const scanPayload = {
      symbol: SYMBOL,
      price: round(price),
      verdict,
      confidence: institutionalConfidence,
      institutional_confidence: institutionalConfidence,
      market_state: mtf.bias === 'neutral' ? 'Mixed / liquidity hunt' : `${mtf.bias.toUpperCase()} smart-money bias`,
      mtf_bias: mtf.bias,
      bull_score: mtf.bullPct,
      bear_score: mtf.bearPct,
      explanation: narrative,
      smart_money_narrative: narrative,
      timeframe_agreement: mtf,
      liquidity_sweep: sweeps[0] || null,
      sweep_direction: sweeps[0]?.direction || null,
      sweep_level: sweeps[0]?.swept_level || null,
      smart_money_targets: targets,
      target_level: targets.primary?.price || null,
      target_reason: targets.primary?.reason || null,
      m5_bos_level: m5Structure.bos_level || null,
      m5_choch_level: m5Structure.choch_level || null,
      invalidation_level: invalidation ? round(invalidation) : null,
      pdh: prevDay.high,
      pdl: prevDay.low,
      buy_side_liquidity: nearestBuy?.price || null,
      sell_side_liquidity: nearestSell?.price || null,
      raw: {
        mode: 'server-side-btc-v18-structure-plan-m5-only',
        trader_mode: 'M5 structure plan with MTF BOS confluence, locked zones, and no order signals',
        decision_price: round(decisionPrice),
        live_reference_price: round(liveReferencePrice),
        price_logic: 'M5 structure plan uses the latest closed M5 candle. BTC scanner is 5-minute scan based, not WebSocket live execution.',
        target_logic: 'Smart Money Target is context only. Structure Plan focuses on closest valid demand for bullish bias and closest valid supply for bearish bias.',
        broad_machine_verdict: broadVerdict,
        execution_setup: executionSetup,
        m5_structure_info: m5Structure,
        eth_visual: ethVisual,
        eth_visual_rule: 'ETH Confirmation is visual only. It does not create trades, cancel trades, block trades, change confidence, change zones, change targets, or alter the BTC Smart Money Machine verdict.',
        fib_read: fibRead,
        fib_read_rule: 'Fib Read is M5 only and bias-controlled. Bullish bias shows only buy pullback Fib zones. Bearish bias shows only sell retracement Fib zones. It warns near Golden Zone or 88.6 and waits for reaction. It does not create trades, cancel trades, change confidence, change zones, change targets, or alter the BTC Smart Money Machine verdict.',
        locked_trading_zones: tradingZones,
        closed_candle_mode: CLOSED_CANDLE_MODE,
        generated_at: new Date().toISOString(),
        latest_closed_candles: Object.fromEntries(Object.entries(data).map(([tf, cs]) => [tf, latest(cs)])),
        scan_heartbeat: '5 minutes',
        timeframe_update_rule: 'Scheduled scan runs every 5 minutes. M5/M15/M30/H1/H4 update only after their own closed candle.',
        analyses,
      },
    };

    const { data: scan, error: scanError } = await supabase.from('btc_smart_money_scans').insert(scanPayload).select().single();
    if (scanError) throw scanError;

    if (zones.length) {
      const rows = zones.slice(0, 16).map(z => ({
        scan_id: scan.id,
        zone_fingerprint: z.zone_fingerprint,
        type: z.type,
        low: z.low,
        high: z.high,
        score: z.score,
        reactions: z.reactions,
        successful_reactions: z.successful_reactions,
        failed_breaks: z.failed_breaks,
        max_favourable_move: z.max_favourable_move,
        timeframe: z.timeframe,
        status: z.status,
        reason: z.reason,
        distance_from_price: z.distance_from_price,
        freshness_score: z.freshness_score,
        displacement_score: z.displacement_score,
        mtf_alignment_score: z.mtf_alignment_score,
        sweep_link: z.sweep_link,
        historical_score: z.historical_score || 0,
        performance: { ...z.performance, history: z.history || null },
      }));
      const { error: zoneError } = await supabase.from('btc_smart_money_zones').insert(rows);
      if (zoneError) throw zoneError;
      await updateHistoricalPerformance(zones.slice(0, 16));
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true, version: 'btc-v18-structure-plan-m5-only', scan_id: scan.id, verdict, institutional_confidence: institutionalConfidence, mtf_bias: mtf.bias, target: targets.primary, zones_saved: zones.slice(0, 16).length, demand_zones: zones.filter(z => z.type === 'demand').length, supply_zones: zones.filter(z => z.type === 'supply').length }),
    };
  } catch (error) {
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: false, error: error.message }),
    };
  }
}
