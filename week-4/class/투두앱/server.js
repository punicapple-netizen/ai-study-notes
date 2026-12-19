const express = require('express');
const path = require('path');
const { Pool } = require('pg');

// ── App & config ─────────────────────────────
const app = express();
const PORT = process.env.PORT || 3000;
const MAX_TEXT = 100;

// 로컬에서는 저장소 맨 위의 .env를 읽는다. Vercel에서는 프로젝트 환경변수를 쓴다.
if (!process.env.DATABASE_URL_01) {
  try {
    process.loadEnvFile(path.join(__dirname, '../../../.env'));
  } catch {
    // .env가 없으면 아래 initDB에서 이유를 알려 준다.
  }
}

// ── Database ─────────────────────────────────
const connectionString = (process.env.DATABASE_URL_01 || '').trim();
const pool = new Pool({
  connectionString,
  ssl: { rejectUnauthorized: false },
  max: 3,
  connectionTimeoutMillis: 10000,
});
pool.on('error', (err) => console.error('DB 연결 오류:', err.message));

let dbReady = null; // 서버가 켜진 뒤 한 번만 초기화한다.
function initDB() {
  if (!connectionString) return Promise.reject(new Error('DATABASE_URL_01이 설정되지 않았습니다.'));
  if (!dbReady) {
    // RLS를 켜 두면 Supabase 공개 API 키로는 이 테이블을 읽거나 쓸 수 없다.
    dbReady = pool
      .query(`
        CREATE TABLE IF NOT EXISTS week4_todos (
          id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          text VARCHAR(${MAX_TEXT}) NOT NULL,
          done BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        ALTER TABLE week4_todos ENABLE ROW LEVEL SECURITY;
      `)
      .catch((err) => {
        dbReady = null; // 실패하면 다음 요청에서 다시 시도한다.
        throw err;
      });
  }
  return dbReady;
}

// ── Middleware ───────────────────────────────
app.use(express.json());

app.use('/api', async (_req, res, next) => {
  try {
    await initDB();
    next();
  } catch (err) {
    console.error('DB 초기화 실패:', err.message);
    res.status(500).json({ success: false, message: '데이터베이스에 연결하지 못했어요.' });
  }
});

app.param('id', (req, res, next, value) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    return res.status(400).json({ success: false, message: '잘못된 할 일 번호예요.' });
  }
  req.todoId = id;
  next();
});

// 올바른 할 일 문구면 다듬어 돌려주고, 아니면 null
function parseText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text.length <= MAX_TEXT ? text : null;
}

const TEXT_ERROR = `할 일은 1~${MAX_TEXT}자로 적어 주세요.`;
const NOT_FOUND = '할 일을 찾을 수 없어요.';

// ── API routes ───────────────────────────────
// Express 5는 async 핸들러의 에러를 아래 에러 핸들러로 자동 전달한다.
app.get('/api/todos', async (_req, res) => {
  const { rows } = await pool.query('SELECT id, text, done FROM week4_todos ORDER BY id');
  res.json({ success: true, data: rows });
});

app.post('/api/todos', async (req, res) => {
  const text = parseText(req.body?.text);
  if (!text) return res.status(400).json({ success: false, message: TEXT_ERROR });

  const { rows } = await pool.query('INSERT INTO week4_todos (text) VALUES ($1) RETURNING id, text, done', [text]);
  res.status(201).json({ success: true, data: rows[0] });
});

app.patch('/api/todos/:id', async (req, res) => {
  const { text: rawText, done } = req.body || {};
  const text = rawText === undefined ? null : parseText(rawText);
  if (rawText !== undefined && !text) return res.status(400).json({ success: false, message: TEXT_ERROR });
  if (done !== undefined && typeof done !== 'boolean') {
    return res.status(400).json({ success: false, message: 'done은 true 또는 false여야 해요.' });
  }
  if (rawText === undefined && done === undefined) {
    return res.status(400).json({ success: false, message: '바꿀 내용이 없어요.' });
  }

  const { rows } = await pool.query(
    `UPDATE week4_todos
        SET text = COALESCE($2::varchar, text), done = COALESCE($3::boolean, done)
      WHERE id = $1
      RETURNING id, text, done`,
    [req.todoId, text, done ?? null]
  );
  if (!rows.length) return res.status(404).json({ success: false, message: NOT_FOUND });
  res.json({ success: true, data: rows[0] });
});

// 끝낸 일 모두 지우기 (/:id 보다 먼저 등록)
app.delete('/api/todos/done', async (_req, res) => {
  const { rows } = await pool.query('DELETE FROM week4_todos WHERE done RETURNING id');
  res.json({ success: true, data: rows });
});

app.delete('/api/todos/:id', async (req, res) => {
  const { rows } = await pool.query('DELETE FROM week4_todos WHERE id = $1 RETURNING id', [req.todoId]);
  if (!rows.length) return res.status(404).json({ success: false, message: NOT_FOUND });
  res.json({ success: true, data: rows[0] });
});

app.use('/api', (_req, res) => {
  res.status(404).json({ success: false, message: '없는 주소예요.' });
});

// ── Page ─────────────────────────────────────
// 폴더 전체를 공개하면 server.js까지 노출되므로 index.html만 내보낸다.
app.get('/{*splat}', (_req, res) => {
  res.sendFile('index.html', { root: __dirname });
});

// ── Error handler ────────────────────────────
app.use((err, _req, res, _next) => {
  if (err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ success: false, message: '요청을 이해하지 못했어요.' });
  }
  console.error(err);
  res.status(500).json({ success: false, message: '서버에 문제가 생겼어요. 잠시 후 다시 시도해 주세요.' });
});

// ── Startup & export ─────────────────────────
if (require.main === module) {
  app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
}
module.exports = app;
