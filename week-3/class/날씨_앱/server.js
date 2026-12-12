const express = require('express');
const fs = require('fs');
const path = require('path');

// ── App init & config ────────────────────────
// 로컬에서는 .env를 읽고, Vercel에서는 프로젝트 환경변수를 그대로 쓴다.
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = (process.env.OPENWEATHER_API_KEY || '').trim();
const OPENWEATHER_URL = 'https://api.openweathermap.org/data/2.5';

app.disable('x-powered-by');

// ── In-memory data ───────────────────────────
const CITIES = [
  { id: 'seoul', name: '서울', region: '수도권', lat: 37.5665, lon: 126.978 },
  { id: 'incheon', name: '인천', region: '수도권', lat: 37.4563, lon: 126.7052 },
  { id: 'chuncheon', name: '춘천', region: '강원', lat: 37.8813, lon: 127.73 },
  { id: 'gangneung', name: '강릉', region: '강원', lat: 37.7519, lon: 128.8761 },
  { id: 'daejeon', name: '대전', region: '충청', lat: 36.3504, lon: 127.3845 },
  { id: 'jeonju', name: '전주', region: '전라', lat: 35.8242, lon: 127.148 },
  { id: 'gwangju', name: '광주', region: '전라', lat: 35.1595, lon: 126.8526 },
  { id: 'daegu', name: '대구', region: '경상', lat: 35.8714, lon: 128.6014 },
  { id: 'busan', name: '부산', region: '경상', lat: 35.1796, lon: 129.0756 },
  { id: 'jeju', name: '제주', region: '제주', lat: 33.4996, lon: 126.5312 },
];

// OpenWeather 호출 한도를 아끼기 위해 응답을 10분간 재사용한다.
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map(); // key → { expires, promise }

// ── OpenWeather 호출 ─────────────────────────
class UpstreamError extends Error {}

async function requestOpenWeather(endpoint, city) {
  if (!API_KEY) throw new UpstreamError('서버에 OPENWEATHER_API_KEY가 설정되지 않았습니다.');

  const query = new URLSearchParams({ lat: city.lat, lon: city.lon, units: 'metric', appid: API_KEY });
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
function getOpenWeather(endpoint, city) {
  const key = `${endpoint}:${city.id}`;
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.promise;

  const entry = { expires: Date.now() + CACHE_MS, promise: requestOpenWeather(endpoint, city) };
  cache.set(key, entry);
  entry.promise.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry.promise;
}

// ── 응답 변환 ────────────────────────────────
// 날씨 코드: https://openweathermap.org/weather-conditions
function describe(id) {
  if (id < 300) return { condition: 'rain', label: '천둥번개' };
  if (id < 400) return { condition: 'rain', label: '이슬비' };
  if (id < 600) return { condition: 'rain', label: '비' };
  if (id >= 611 && id <= 616) return { condition: 'snow', label: '진눈깨비' };
  if (id < 700) return { condition: 'snow', label: '눈' };
  if ([731, 751, 761, 762].includes(id)) return { condition: 'cloudy', label: '먼지' };
  if (id < 800) return { condition: 'cloudy', label: '안개' };
  if (id === 800) return { condition: 'clear', label: '맑음' };
  if (id <= 802) return { condition: 'partly', label: '구름 조금' };
  return { condition: 'cloudy', label: '흐림' };
}

const toReading = (item) => ({
  time: item.dt * 1000,
  temp: item.main.temp,
  feels: item.main.feels_like,
  humidity: item.main.humidity,
  wind: item.wind.speed,
  ...describe(item.weather[0].id),
});

const publicCity = ({ id, name, region }) => ({ id, name, region });

// ── API routes ───────────────────────────────
// 도시 목록과 현재 날씨. 일부 도시만 실패하면 그 도시의 current만 null이 된다.
app.get('/api/cities', async (_req, res, next) => {
  try {
    const results = await Promise.allSettled(CITIES.map((city) => getOpenWeather('weather', city)));
    if (results.every((r) => r.status === 'rejected')) throw results[0].reason;

    const data = CITIES.map((city, i) => {
      const { status, value } = results[i];
      if (status === 'rejected') return { ...publicCity(city), current: null };
      const isNight = value.dt < value.sys.sunrise || value.dt > value.sys.sunset;
      return { ...publicCity(city), current: { ...toReading(value), isNight } };
    });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// 한 도시의 현재 날씨 + 5일 예보(3시간 간격) + 미세먼지 예보(1시간 간격)
app.get('/api/weather/:cityId', async (req, res, next) => {
  try {
    const city = CITIES.find((c) => c.id === req.params.cityId);
    if (!city) return res.status(404).json({ success: false, message: '지원하지 않는 도시입니다.' });

    const [current, forecast, air] = await Promise.all([
      getOpenWeather('weather', city),
      getOpenWeather('forecast', city),
      // 미세먼지만 실패하면 날씨는 그대로 보여 준다.
      getOpenWeather('air_pollution/forecast', city).catch(() => ({ list: [] })),
    ]);

    res.json({
      success: true,
      data: {
        city: publicCity(city),
        sunrise: current.sys.sunrise * 1000,
        sunset: current.sys.sunset * 1000,
        current: toReading(current),
        forecast: forecast.list.map((item) => ({ ...toReading(item), pop: Math.round(item.pop * 100) })),
        air: air.list.map(({ dt, components }) => ({
          time: dt * 1000,
          pm10: Math.round(components.pm10),
          pm25: Math.round(components.pm2_5),
        })),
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
// 폴더 전체를 공개하지 않고 index.html만 보낸다 (.env, server.js 노출 방지).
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
    console.log(`날씨 앱: http://localhost:${PORT}`);
  });
}
module.exports = app;
