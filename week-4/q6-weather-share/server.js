const express = require('express');
const fs = require('fs');
const path = require('path');

// ── App init & config ────────────────────────
// API 키는 서버에서만 쓴다. 로컬에서는 .env를 읽고, Vercel에서는 프로젝트 환경변수를 쓴다.
// 화면(index.html)에는 키가 절대 내려가지 않는다.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = (process.env.OPENWEATHER_API_KEY || '').trim();
const OPENWEATHER_URL = 'https://api.openweathermap.org/data/2.5';

const WARDROBE_FILE = path.join(__dirname, '내옷장.md');
const PLACE = { name: '압구정', lat: 37.5271, lon: 127.0286 };

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const KST_OFFSET = 9 * HOUR;
const UMBRELLA_HOURS = 12; // 앞으로 몇 시간 안에 비·눈이 오면 우산을 챙기라고 할지
const UMBRELLA_POP = 0.4; // 강수확률 40% 이상이면 우산

app.disable('x-powered-by');

// ── OpenWeather 호출 ─────────────────────────
// 호출 한도를 아끼기 위해 응답을 10분간 재사용한다.
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map(); // endpoint → { expires, promise }

class UpstreamError extends Error {}

async function requestOpenWeather(endpoint) {
  if (!API_KEY) throw new UpstreamError('서버에 OPENWEATHER_API_KEY가 설정되지 않았습니다.');

  const query = new URLSearchParams({ lat: PLACE.lat, lon: PLACE.lon, units: 'metric', appid: API_KEY });
  let response;
  try {
    response = await fetch(`${OPENWEATHER_URL}/${endpoint}?${query}`, { signal: AbortSignal.timeout(8000) });
  } catch {
    throw new UpstreamError('OpenWeather에 연결하지 못했습니다.');
  }
  if (response.status === 401) throw new UpstreamError('OpenWeather API 키가 올바르지 않거나 아직 활성화되지 않았습니다.');
  if (response.status === 429) throw new UpstreamError('OpenWeather 호출 한도를 넘었습니다. 잠시 뒤 다시 시도해 주세요.');
  if (!response.ok) throw new UpstreamError('OpenWeather가 날씨를 보내지 못했습니다.');
  return response.json();
}

// 같은 요청이 동시에 와도 한 번만 호출하고, 실패한 결과는 남기지 않는다.
function getOpenWeather(endpoint) {
  const cached = cache.get(endpoint);
  if (cached && cached.expires > Date.now()) return cached.promise;

  const entry = { expires: Date.now() + CACHE_MS, promise: requestOpenWeather(endpoint) };
  cache.set(endpoint, entry);
  entry.promise.catch(() => {
    if (cache.get(endpoint) === entry) cache.delete(endpoint);
  });
  return entry.promise;
}

// ── 날씨 해석 ────────────────────────────────
// 날씨 코드: https://openweathermap.org/weather-conditions
// character: 그림이 맑음·비·눈 3장뿐이라 흐림·안개도 'sunny' 그림을 쓴다.
function describe(id) {
  if (id < 300) return { character: 'rain', label: '천둥번개', wet: true };
  if (id < 400) return { character: 'rain', label: '이슬비', wet: true };
  if (id < 600) return { character: 'rain', label: '비', wet: true };
  if (id >= 611 && id <= 616) return { character: 'snow', label: '진눈깨비', wet: true };
  if (id < 700) return { character: 'snow', label: '눈', wet: true };
  if ([731, 751, 761, 762].includes(id)) return { character: 'sunny', label: '먼지', wet: false };
  if (id < 800) return { character: 'sunny', label: '안개', wet: false };
  if (id === 800) return { character: 'sunny', label: '맑음', wet: false };
  if (id <= 802) return { character: 'sunny', label: '구름 조금', wet: false };
  return { character: 'sunny', label: '흐림', wet: false };
}

// 받침이 있으면 withBatchim(이/을), 없으면 without(가/를)
function josa(word, withBatchim, without) {
  const code = word.charCodeAt(word.length - 1) - 0xac00;
  return code >= 0 && code <= 11171 && code % 28 !== 0 ? withBatchim : without;
}

const startOfDayKST =(time) => Math.floor((time + KST_OFFSET) / DAY) * DAY - KST_OFFSET;

// 오늘(한국 시각) 최고·최저.
// OpenWeather 무료 예보에는 이미 지난 시간이 없어 저녁이면 값이 거의 같아진다.
// 그래서 하루 전체 최고·최저는 Open-Meteo(키 없는 무료 API)에서 받고,
// 실패하면 지금 기온 + 오늘 남은 3시간 예보로 계산한다.
async function requestDailyRange() {
  const query = new URLSearchParams({
    latitude: PLACE.lat, longitude: PLACE.lon,
    daily: 'temperature_2m_max,temperature_2m_min', timezone: 'Asia/Seoul', forecast_days: 1,
  });
  const response = await fetch(`https://api.open-meteo.com/v1/forecast?${query}`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('open-meteo');
  const { daily } = await response.json();
  return { date: daily.time[0], max: daily.temperature_2m_max[0], min: daily.temperature_2m_min[0] };
}

let dailyCache = null; // { expires, promise }
function getDailyRange() {
  if (dailyCache && dailyCache.expires > Date.now()) return dailyCache.promise;
  const entry = { expires: Date.now() + CACHE_MS, promise: requestDailyRange() };
  dailyCache = entry;
  entry.promise.catch(() => { if (dailyCache === entry) dailyCache = null; });
  return entry.promise;
}

async function todayRange(current, forecast) {
  const now = current.dt * 1000;
  const temp = current.main.temp;
  const todayKST = new Date(now + KST_OFFSET).toISOString().slice(0, 10);
  try {
    const daily = await getDailyRange();
    if (daily.date === todayKST) return { max: Math.max(daily.max, temp), min: Math.min(daily.min, temp) };
  } catch {
    // 아래 계산으로 넘어간다
  }
  const end = startOfDayKST(now) + DAY;
  const temps = [temp, ...forecast.list.filter((f) => f.dt * 1000 < end).map((f) => f.main.temp)];
  return { max: Math.max(...temps), min: Math.min(...temps) };
}

// 지금 비·눈이 오거나, 앞으로 12시간 안에 비·눈 예보 또는 강수확률 40% 이상이 있으면 우산.
function umbrellaAdvice(current, forecast) {
  const now = current.dt * 1000;
  const upcoming = forecast.list.filter((f) => f.dt * 1000 <= now + UMBRELLA_HOURS * HOUR);
  const wetNow = describe(current.weather[0].id).wet;
  const wetSlot = upcoming.find((f) => describe(f.weather[0].id).wet || f.pop >= UMBRELLA_POP);
  const maxPop = Math.round(Math.max(0, ...upcoming.map((f) => f.pop)) * 100);

  if (wetNow) {
    const { label } = describe(current.weather[0].id);
    return { need: true, text: `지금 ${label}${josa(label, '이', '가')} 와요. 우산 꼭 챙기세요!` };
  }
  if (wetSlot) {
    const time = wetSlot.dt * 1000;
    const hour = new Date(time + KST_OFFSET).getUTCHours();
    // 0시는 "밤 12시"로 읽는다 (그 전날 밤으로 본다)
    const day = startOfDayKST(time - 1) > startOfDayKST(now) ? '내일 ' : '';
    const when = hour === 0 ? `${day}밤 12시` : `${day}${hour < 12 ? '오전' : '오후'} ${hour % 12}시`;
    const slot = describe(wetSlot.weather[0].id);
    const label = slot.wet ? slot.label : '비';
    return { need: true, text: `${when}쯤 ${label} 소식이 있어요 (강수확률 ${Math.round(wetSlot.pop * 100)}%). 우산을 챙기세요.` };
  }
  return { need: false, text: `앞으로 ${UMBRELLA_HOURS}시간 동안 비·눈 소식이 없어요 (강수확률 최대 ${maxPop}%). 우산은 두고 가도 돼요.` };
}

// ── 내옷장.md 읽기 ───────────────────────────
// "## 기온별로 입을 옷" 표의 각 줄을 기온 구간으로 바꾼다.
//   "0도 미만" → (-∞, 0)   "0 ~ 10도" → [0, 10)   "18도 이상" → [18, ∞)
// 경계 기온은 위쪽 구간에 넣는다 (10도 → 후드티, 18도 → 반팔).
function readWardrobe() {
  const text = fs.readFileSync(WARDROBE_FILE, 'utf8');
  const section = text.split(/^## /m).find((s) => s.startsWith('기온별'));
  if (!section) return [];

  const rules = [];
  for (const line of section.split('\n')) {
    const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2 || /^-+$/.test(cells[0]) || cells[0] === '기온') continue;
    const [range, clothes] = cells;
    if (!clothes || clothes.startsWith('(')) continue;

    let m;
    if ((m = range.match(/(-?\d+(?:\.\d+)?)\s*~\s*(-?\d+(?:\.\d+)?)\s*도/))) rules.push({ min: +m[1], max: +m[2], clothes });
    else if ((m = range.match(/(-?\d+(?:\.\d+)?)\s*도\s*미만/))) rules.push({ min: -Infinity, max: +m[1], clothes });
    else if ((m = range.match(/(-?\d+(?:\.\d+)?)\s*도\s*이상/))) rules.push({ min: +m[1], max: Infinity, clothes });
  }
  return rules;
}

function outfitAdvice(temp) {
  let rules;
  try {
    rules = readWardrobe();
  } catch {
    return { clothes: null, text: '내옷장.md를 읽지 못했어요.' };
  }
  // 화면에 보이는 반올림 기온으로 고른다 (9.6°C를 "10°C"로 보여 주면서 코트를 고르지 않도록)
  const shown = Math.round(temp) || 0; // -0 → 0
  const rule = rules.find((r) => shown >= r.min && shown < r.max);
  if (!rule) return { clothes: null, text: `지금 ${shown}°C에 맞는 옷이 내옷장.md에 없어요.` };
  return { clothes: rule.clothes, text: `지금 ${shown}°C, 오늘은 ${rule.clothes}${josa(rule.clothes, '을', '를')} 입고 나가세요!` };
}

// ── API routes ───────────────────────────────
// 압구정의 지금 날씨 + 오늘 최고·최저 + 옷 추천 + 우산 여부
app.get('/api/today', async (_req, res, next) => {
  try {
    const [current, forecast] = await Promise.all([getOpenWeather('weather'), getOpenWeather('forecast')]);
    const { character, label } = describe(current.weather[0].id);

    res.json({
      success: true,
      data: {
        place: PLACE.name,
        updatedAt: current.dt * 1000,
        current: {
          temp: current.main.temp,
          feels: current.main.feels_like,
          humidity: current.main.humidity,
          wind: current.wind.speed,
          label,
          character,
        },
        today: await todayRange(current, forecast),
        outfit: outfitAdvice(current.main.temp),
        umbrella: umbrellaAdvice(current, forecast),
      },
    });
  } catch (err) {
    next(err);
  }
});

app.use('/api', (_req, res) => {
  res.status(404).json({ success: false, message: '없는 API 주소입니다.' });
});

// ── 화면 ─────────────────────────────────────
// 폴더 전체를 공개하지 않는다 (.env, server.js, 내옷장.md 노출 방지). 그림과 index.html만 보낸다.
app.use('/images', express.static(path.join(__dirname, 'images'), { maxAge: '7d' }));
app.get('/{*splat}', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ── Error handler ────────────────────────────
app.use((err, _req, res, _next) => {
  if (err instanceof UpstreamError) {
    return res.status(502).json({ success: false, message: err.message });
  }
  console.error(err);
  res.status(500).json({ success: false, message: '서버에서 문제가 생겼습니다.' });
});

// Local: 서버 시작 / Vercel: app export
if (require.main === module) {
  app.listen(PORT, (err) => {
    if (err) {
      console.error(err.code === 'EADDRINUSE' ? `${PORT}번 포트를 이미 쓰고 있습니다.` : err);
      process.exit(1);
    }
    console.log(`압구정 날씨: http://localhost:${PORT}`);
  });
}
module.exports = app;
