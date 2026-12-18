const express = require('express');
const { execFile } = require('child_process');
const crypto = require('crypto');
const path = require('path');

// ── App init & config ────────────────────────
const app = express();
const PORT = process.env.PORT || 3000;
// 힉스필드 공식 CLI를 대신 불러 구독 크레딧으로 그린다. 로그인 정보는 CLI가 보관하고 화면으로는 보내지 않는다.
// 모델별 이름과 옵션: https://github.com/higgsfield-ai/cli/blob/main/MODELS.md
const MODEL = 'nano_banana_flash'; // Nano Banana 2
const TIMEOUT_MS = 5 * 60 * 1000;

app.disable('x-powered-by');

// ── In-memory store ──────────────────────────
// 만든 그림. 최신이 앞에 오고, 서버를 끄면 사라진다.
const MAX_GALLERY = 60;
let gallery = []; // { id, prompt, createdAt, mimeType, bytes }

// ── Middleware ───────────────────────────────
app.use(express.json());

// ── 힉스필드 호출 ────────────────────────────
class UserError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const MAX_PROMPT = 2000;

function runHiggsfield(args) {
  let cli;
  try {
    cli = require.resolve('@higgsfield/cli/bin/higgsfield.js');
  } catch {
    throw new UserError(500, '힉스필드 CLI가 없어요. 터미널에서 npm install을 실행해 주세요.');
  }

  // 셸을 거치지 않고 실행해서 프롬프트에 어떤 글자가 있어도 명령으로 해석되지 않는다.
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args], { timeout: TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const detail = `${stderr}\n${stdout}`;
      console.error('힉스필드 오류:', detail.trim().slice(0, 500) || err.message);
      if (/not authenticated|session expired|auth login/i.test(detail)) {
        return reject(new UserError(500, '힉스필드 로그인이 필요해요. 터미널에서 npx higgsfield auth login을 실행해 주세요.'));
      }
      if (/no workspace selected/i.test(detail)) {
        return reject(new UserError(500, '힉스필드에 로그인하고 작업공간을 골라 주세요. 터미널에서 npx higgsfield auth login, npx higgsfield workspace list 순서로 실행해 주세요.'));
      }
      if (/credit/i.test(detail)) return reject(new UserError(402, '힉스필드 크레딧이 부족한 것 같아요. 남은 크레딧을 확인해 주세요.'));
      if (/nsfw|moderation/i.test(detail)) return reject(new UserError(422, '안전 기준 때문에 그릴 수 없어요. 프롬프트를 바꿔 주세요.'));
      if (err.killed) return reject(new UserError(504, '시간이 너무 오래 걸려 멈췄어요. 힉스필드 사이트에서 결과를 확인해 주세요.'));
      reject(new UserError(502, '힉스필드가 그림을 만들지 못했어요. 터미널에 나온 오류를 확인해 주세요.'));
    });
  });
}

async function drawImage(prompt) {
  const output = await runHiggsfield([
    'generate', 'create', MODEL,
    // CLI는 @로 시작하는 값을 파일 경로로 읽을 수 있어서, 그런 프롬프트 앞에는 빈칸을 둔다.
    '--prompt', prompt.startsWith('@') ? ` ${prompt}` : prompt,
    '--aspect_ratio', '1:1',
    '--resolution', '1k',
    '--wait', '--wait-timeout', '4m',
    '--json',
  ]);

  const job = [JSON.parse(output)].flat()[0];
  if (job?.status === 'nsfw') throw new UserError(422, '안전 기준 때문에 그릴 수 없어요. 프롬프트를 바꿔 주세요.');
  if (!job?.result_url) {
    console.error('힉스필드 응답:', output.slice(0, 500));
    throw new UserError(502, '힉스필드가 그림을 보내지 않았어요. 프롬프트를 바꿔 다시 시도해 주세요.');
  }

  try {
    const response = await fetch(job.result_url, { signal: AbortSignal.timeout(60 * 1000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return {
      mimeType: response.headers.get('content-type') || 'image/png',
      bytes: Buffer.from(await response.arrayBuffer()),
    };
  } catch (err) {
    console.error('그림 내려받기 오류:', err.message, job.result_url);
    throw new UserError(502, '그림은 만들어졌지만 가져오지 못했어요. 힉스필드 사이트에서 확인해 주세요.');
  }
}

// 목록에는 그림 파일 대신 주소만 담아 가볍게 보낸다.
const toItem = ({ id, prompt, createdAt }) => ({ id, prompt, createdAt, url: `/api/images/${id}` });

// ── API routes ───────────────────────────────
app.get('/api/gallery', (_req, res) => {
  res.json({ success: true, data: gallery.map(toItem) });
});

app.get('/api/images/:id', (req, res, next) => {
  const picture = gallery.find((item) => item.id === req.params.id);
  if (!picture) return next(new UserError(404, '그림을 찾을 수 없어요.'));
  res.set('Cache-Control', 'private, max-age=86400').type(picture.mimeType).send(picture.bytes);
});

app.post('/api/imagine', async (req, res, next) => {
  try {
    const { prompt } = req.body || {};
    if (typeof prompt !== 'string' || !prompt.trim()) throw new UserError(400, '그리고 싶은 장면을 적어 주세요.');
    if (prompt.trim().length > MAX_PROMPT) throw new UserError(400, `프롬프트는 ${MAX_PROMPT}자까지 쓸 수 있어요.`);

    const picture = {
      id: crypto.randomUUID(),
      prompt: prompt.trim(),
      ...(await drawImage(prompt.trim())),
      createdAt: new Date().toISOString(),
    };
    gallery = [picture, ...gallery].slice(0, MAX_GALLERY);
    res.status(201).json({ success: true, data: toItem(picture) });
  } catch (err) {
    next(err);
  }
});

app.use('/api', (_req, _res, next) => next(new UserError(404, '없는 API 주소입니다.')));

// ── 화면 ─────────────────────────────────────
// 폴더 전체를 공개하지 않고 index.html만 보낸다 (server.js 노출 방지).
app.get('/{*splat}', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ── Error handler ────────────────────────────
app.use((err, _req, res, _next) => {
  if (err instanceof UserError) return res.status(err.status).json({ success: false, message: err.message });
  if (err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ success: false, message: '요청 형식이 올바르지 않습니다.' });
  }
  console.error(err);
  res.status(500).json({ success: false, message: '서버에서 문제가 생겼습니다.' });
});

// 그릴 때마다 크레딧이 들고 이 컴퓨터의 힉스필드 로그인을 쓰므로 이 컴퓨터에서만 접속되게 한다.
if (require.main === module) {
  app.listen(PORT, '127.0.0.1', (err) => {
    if (err) {
      console.error(err.code === 'EADDRINUSE' ? `${PORT}번 포트를 이미 쓰고 있습니다.` : err);
      process.exit(1);
    }
    console.log(`상상화실: http://localhost:${PORT}`);
  });
}
module.exports = app;
