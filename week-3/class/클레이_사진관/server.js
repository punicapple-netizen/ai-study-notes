const express = require('express');
const fs = require('fs');
const path = require('path');

// ── App init & config ────────────────────────
// 로컬에서는 이 폴더나 저장소 맨 위 폴더의 .env를 읽고, Vercel에서는 프로젝트 환경변수를 쓴다.
for (const dir of [__dirname, path.join(__dirname, '../../..')]) {
  const envFile = path.join(dir, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
}

const app = express();
const PORT = process.env.PORT || 3000;
const FAL_KEY = (process.env.FAL_KEY || process.env.MY_KEY || '').trim();
const FAL_URL = 'https://queue.fal.run/fal-ai/nano-banana-2/edit';
const POLL_MS = 1500;
const TIMEOUT_MS = 120 * 1000;

app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));

// ── 프롬프트 ─────────────────────────────────
// 화면의 선택값 → 프롬프트 문장. 여기 없는 값은 요청을 거절한다.
const PROMPTS = {
  color: {
    original: 'Keep the original colors of the photo, translated into matte colored clay.',
    vivid: 'Use bright, highly saturated toy-like clay colors.',
    pastel: 'Use a soft pastel clay palette.',
    mono: 'Make everything from a single unpainted terracotta clay color.',
  },
  puff: {
    flat: 'Keep the shapes fairly slim, like a low clay relief.',
    normal: 'Give the shapes soft, rounded volume.',
    puffy: 'Make the shapes extra chubby, puffy and inflated.',
  },
  touch: {
    smooth: 'The clay surface is smooth and neatly finished.',
    normal: 'The clay surface shows a few subtle fingerprints and tool marks.',
    rough: 'The clay surface is clearly handmade, with many visible fingerprints, dents and tool marks.',
  },
};

const buildPrompt = (options) => [
  'Recreate this photo as a handmade 3D clay (plasticine) scene, like a still from a stop-motion claymation film.',
  'Sculpt every element, including the background, out of clay.',
  'Keep the same subjects, pose, expression, composition and framing, so that any person stays recognizable in hairstyle, clothing and features.',
  ...Object.keys(PROMPTS).map((key) => PROMPTS[key][options[key]]),
  'Soft studio lighting with gentle shadows. Do not add any text, border or watermark.',
].join(' ');

// ── Fal 호출 ─────────────────────────────────
class UserError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function callFal(url, init = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { Authorization: `Key ${FAL_KEY}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30 * 1000),
    });
  } catch {
    throw new UserError(502, 'AI 서비스에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.');
  }
  if (response.ok) return response.json();

  const detail = await response.text();
  console.error(`Fal ${response.status}:`, detail.slice(0, 500));
  if (detail.includes('content_policy_violation')) {
    throw new UserError(422, 'AI 안전 기준 때문에 이 사진은 만들 수 없어요. 다른 사진을 골라 주세요.');
  }
  if (response.status === 401) throw new UserError(502, 'Fal API 키가 올바르지 않아요. .env 파일을 확인해 주세요.');
  if (response.status === 403) throw new UserError(502, 'Fal이 요청을 거절했어요. 키 권한과 크레딧 잔액을 확인해 주세요.');
  if (response.status === 429) throw new UserError(503, '요청이 몰렸어요. 잠시 뒤 다시 시도해 주세요.');
  throw new UserError(502, 'AI가 이미지를 만들지 못했어요. 다시 시도해 주세요.');
}

async function generateImage(photo, options) {
  const job = await callFal(FAL_URL, {
    method: 'POST',
    body: JSON.stringify({
      prompt: buildPrompt(options),
      image_urls: [photo],
      num_images: 1,
      aspect_ratio: 'auto',
      resolution: '1K',
      output_format: 'jpeg',
      sync_mode: true, // 결과를 data URI로 받고 Fal 요청 기록에는 남기지 않는다
    }),
  });

  const deadline = Date.now() + TIMEOUT_MS;
  while ((await callFal(job.status_url)).status !== 'COMPLETED') {
    if (Date.now() > deadline) {
      callFal(job.cancel_url, { method: 'PUT' }).catch(() => {});
      throw new UserError(504, '시간이 너무 오래 걸려 멈췄어요. 다시 시도해 주세요.');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  const url = (await callFal(job.response_url)).images?.[0]?.url;
  if (!url) throw new UserError(502, 'AI가 이미지를 보내지 않았어요. 다른 사진으로 시도해 주세요.');
  if (url.startsWith('data:')) return url;

  // 주소로 온 경우에도 화면에서 바로 저장할 수 있게 data URI로 바꾼다
  const image = await fetch(url, { signal: AbortSignal.timeout(30 * 1000) });
  if (!image.ok) throw new UserError(502, '완성된 이미지를 받지 못했어요. 다시 시도해 주세요.');
  const type = image.headers.get('content-type') || 'image/jpeg';
  return `data:${type};base64,${Buffer.from(await image.arrayBuffer()).toString('base64')}`;
}

// ── API routes ───────────────────────────────
app.post('/api/generate', async (req, res, next) => {
  try {
    const { photo, options } = req.body || {};
    if (typeof photo !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(photo)) {
      throw new UserError(400, 'JPG, PNG, WebP 사진을 보내 주세요.');
    }
    const valid = Object.keys(PROMPTS).every((key) => Object.hasOwn(PROMPTS[key], options?.[key]));
    if (!valid) throw new UserError(400, '점토 색, 볼륨, 손자국 설정을 확인해 주세요.');
    if (!FAL_KEY) throw new UserError(500, '서버에 Fal API 키가 없어요. .env 파일을 확인해 주세요.');

    res.json({ success: true, data: { image: await generateImage(photo, options) } });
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
  if (err instanceof UserError) return res.status(err.status).json({ success: false, message: err.message });
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: '사진이 너무 커요. 더 작은 사진을 골라 주세요.' });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, message: '요청 형식이 올바르지 않습니다.' });
  }
  console.error(err);
  res.status(500).json({ success: false, message: '서버에서 문제가 생겼습니다.' });
});

// Local: 서버 시작 / Vercel: app export
// 생성할 때마다 비용이 들어서 로컬에서는 이 컴퓨터에서만 접속되게 한다.
if (require.main === module) {
  app.listen(PORT, '127.0.0.1', (err) => {
    if (err) {
      console.error(err.code === 'EADDRINUSE' ? `${PORT}번 포트를 이미 쓰고 있습니다.` : err);
      process.exit(1);
    }
    console.log(`클레이 사진관: http://localhost:${PORT}`);
  });
}
module.exports = app;
