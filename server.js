// Pixelmap — Cloudflare'siz Node.js sürümü (Northflank / Render / VM).
// DATABASE_URL (Postgres) varsa pikseller ve sohbet kalıcı olur; yoksa sadece bellekte tutulur.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8080;
const W = 6144, H = 5400;

const MAX_CHAT_TEXT = 2000;
const MAX_IMAGE_CHARS = 420_000;
const MAX_AVATAR_CHARS = 30_000;
const DATA_IMG = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+\/]+={0,2}$/;
const POOL_MAX = 60;
const POOL_COST = 3;
const ONLINE_TTL = 90_000;
const ALLOWED_CHANNELS = new Set(["tr", "en", "int", "art"]);

// ---------- Depolama: bellek + Postgres ----------
const pixels = new Map();      // y*W+x -> color
let chatLog = [];              // son 500 mesaj: {id,mode,sender,recipient,payload,created_at}
const pending = new Map();     // henüz DB'ye yazılmamış pikseller
let pool = null;

async function connectDb() {
  const url = process.env.DATABASE_URL;
  if (!url) { console.log("DATABASE_URL yok: veriler sadece bellekte (kalıcı değil)."); return; }
  const tries = process.env.DATABASE_SSL === "true" ? [true, false] : [false, true];
  let lastErr;
  for (const ssl of tries) {
    const p = new pg.Pool({ connectionString: url, max: 5, ssl: ssl ? { rejectUnauthorized: false } : undefined });
    try { await p.query("SELECT 1"); pool = p; console.log("Postgres bağlandı (ssl=" + ssl + ")"); break; }
    catch (e) { lastErr = e; try { await p.end(); } catch {} }
  }
  if (!pool) { console.error("Postgres'e bağlanılamadı, bellek modunda devam:", lastErr?.message); return; }
  pool.on("error", e => console.error("pg hata:", e.message));
  await pool.query(`CREATE TABLE IF NOT EXISTS pixels (
    x INTEGER NOT NULL, y INTEGER NOT NULL, color INTEGER NOT NULL,
    username TEXT NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (x, y))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS chat (
    id TEXT PRIMARY KEY, mode TEXT NOT NULL, channel TEXT NOT NULL,
    sender TEXT NOT NULL, recipient TEXT NOT NULL, payload TEXT NOT NULL, created_at BIGINT NOT NULL)`);
  await pool.query("CREATE INDEX IF NOT EXISTS chat_created ON chat(created_at)");
  const px = await pool.query("SELECT x,y,color FROM pixels");
  for (const r of px.rows) pixels.set(r.y * W + r.x, r.color);
  const ch = await pool.query("SELECT id,mode,sender,recipient,payload,created_at FROM chat ORDER BY created_at DESC LIMIT 500");
  chatLog = ch.rows.reverse().map(r => ({ ...r, created_at: Number(r.created_at) }));
  console.log(`Yüklendi: ${px.rows.length} piksel, ${chatLog.length} mesaj`);
}

async function flushPixels() {
  if (!pool || pending.size === 0) return;
  const rows = [...pending.values()];
  pending.clear();
  try {
    for (let i = 0; i < rows.length; i += 2000) {
      const part = rows.slice(i, i + 2000);
      await pool.query(
        `INSERT INTO pixels (x,y,color,username,updated_at)
         SELECT * FROM unnest($1::int[],$2::int[],$3::int[],$4::text[],$5::bigint[])
         ON CONFLICT (x,y) DO UPDATE SET color=EXCLUDED.color, username=EXCLUDED.username, updated_at=EXCLUDED.updated_at`,
        [part.map(r => r.x), part.map(r => r.y), part.map(r => r.color), part.map(r => r.username), part.map(r => r.at)]);
    }
  } catch (e) {
    console.error("Piksel yazma hatası:", e.message);
    for (const r of rows) if (!pending.has(r.y * W + r.x)) pending.set(r.y * W + r.x, r); // tekrar dene
  }
}
setInterval(flushPixels, 2000);

function saveChat(m) {
  chatLog.push(m);
  if (chatLog.length > 500) chatLog = chatLog.slice(-500);
  if (!pool) return;
  pool.query("INSERT INTO chat (id,mode,channel,sender,recipient,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO UPDATE SET payload=EXCLUDED.payload",
    [m.id, m.mode, m.channel, m.sender, m.recipient, m.payload, m.created_at]).catch(e => console.error("Sohbet yazma hatası:", e.message));
  if (Math.random() < 0.02) pool.query("DELETE FROM chat WHERE id IN (SELECT id FROM chat ORDER BY created_at DESC OFFSET 500)").catch(() => {});
}

// ---------- Oyun mantığı ----------
const clients = new Map(); // ws -> { username, pool, poolAt, lastSeen }

function cleanName(v) {
  return String(v || "Misafir").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 32) || "Misafir";
}
function snapshot(username) {
  const px = [];
  for (const [k, c] of pixels) px.push([k % W, Math.floor(k / W), c]);
  const messages = chatLog.slice(-150)
    .filter(r => r.mode === "public" || r.sender === username || r.recipient === username)
    .map(r => JSON.parse(r.payload));
  return { pixels: px, messages };
}
function onlineCount(exclude) {
  const now = Date.now();
  let n = 0;
  for (const [s, a] of clients) if (s !== exclude && s.readyState === 1 && now - a.lastSeen < ONLINE_TTL) n++;
  return n;
}
function broadcast(payload, filter = () => true) {
  const text = JSON.stringify(payload);
  for (const [s, a] of clients) {
    try { if (s.readyState === 1 && filter(s, a)) s.send(text); } catch {}
  }
}
const broadcastOnline = exclude => broadcast({ type: "online", count: onlineCount(exclude) }, s => s !== exclude);

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".json": "application/json" };
const publicDir = path.join(__dirname, "public");
const gzCache = new Map();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const json = o => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (url.pathname === "/api/health") return json({ ok: true, service: "pixelmap-world", db: !!pool });
  if (url.pathname === "/api/online") return json({ online: onlineCount() });
  if (url.pathname === "/api/snapshot") return json(snapshot(cleanName(url.searchParams.get("user"))));
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/") rel = "/index.html";
  const file = path.join(publicDir, path.normalize(rel));
  if (!file.startsWith(publicDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end("Not found");
  }
  const type = MIME[path.extname(file)] || "application/octet-stream";
  const body = fs.readFileSync(file);
  if (/gzip/.test(req.headers["accept-encoding"] || "")) {
    let gz = gzCache.get(file);
    if (!gz || gz.len !== body.length) { gz = { len: body.length, data: zlib.gzipSync(body) }; gzCache.set(file, gz); }
    res.writeHead(200, { "content-type": type, "content-encoding": "gzip" });
    res.end(gz.data);
  } else { res.writeHead(200, { "content-type": type }); res.end(body); }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/ws") return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => {
    const username = cleanName(url.searchParams.get("user"));
    clients.set(ws, { username, pool: POOL_MAX, poolAt: Date.now(), lastSeen: Date.now() });
    ws.send(JSON.stringify({ type: "snapshot", ...snapshot(username), online: onlineCount() }));
    broadcastOnline();
    ws.on("message", raw => onMessage(ws, raw));
    ws.on("close", () => { clients.delete(ws); broadcastOnline(); });
    ws.on("error", () => { clients.delete(ws); broadcastOnline(); });
  });
});

function onMessage(ws, raw) {
  let data;
  try { data = JSON.parse(raw.toString()); } catch { return; }
  const a = clients.get(ws);
  if (!a) return;
  a.lastSeen = Date.now();
  if (data.type === "ping") {
    try { ws.send(JSON.stringify({ type: "online", count: onlineCount() })); } catch {}
    return;
  }
  const username = cleanName(a.username);
  if (data.type === "pixel") {
    const x = Number(data.x), y = Number(data.y), color = Number(data.color);
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(color) || x < 0 || x >= W || y < 0 || y >= H || color < 0 || color > 29) return;
    const now = Date.now();
    const key = y * W + x;
    if (pixels.get(key) === color) {
      try { ws.send(JSON.stringify({ type: "pixel", pixel: { x, y, color, user: username, at: now } })); } catch {}
      return;
    }
    let p = Math.min(POOL_MAX, a.pool + Math.max(0, now - a.poolAt) / 1000);
    if (p < POOL_COST) { a.pool = p; a.poolAt = now; return; }
    a.pool = p - POOL_COST; a.poolAt = now;
    pixels.set(key, color);
    pending.set(key, { x, y, color, username, at: now });
    broadcast({ type: "pixel", pixel: { x, y, color, user: username, at: now } });
    return;
  }
  if (data.type === "chat") {
    const m = data.message || {};
    const mode = m.mode === "dm" ? "dm" : "public";
    const channel = ALLOWED_CHANNELS.has(m.channel) ? m.channel : "tr";
    const recipient = mode === "dm" ? cleanName(m.to || "") : "";
    if (mode === "dm" && (!recipient || recipient === username)) return;
    const message = {
      id: String(m.id || crypto.randomUUID()).slice(0, 80), mode, channel, to: recipient, user: username,
      time: new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Europe/Istanbul" }),
      text: String(m.text || "").slice(0, MAX_CHAT_TEXT),
      image: typeof m.image === "string" && m.image.length <= MAX_IMAGE_CHARS && DATA_IMG.test(m.image) ? m.image : "",
      avatar: typeof m.avatar === "string" && m.avatar.length <= MAX_AVATAR_CHARS && DATA_IMG.test(m.avatar) ? m.avatar : "",
      reply: String(m.reply || "").slice(0, 300)
    };
    if (!message.text && !message.image) return;
    saveChat({ id: message.id, mode, channel, sender: username, recipient, payload: JSON.stringify(message), created_at: Date.now() });
    broadcast({ type: "chat", message }, (s, c) => mode === "public" || c.username === username || c.username === recipient);
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [s, a] of clients) if (now - a.lastSeen > ONLINE_TTL * 2) { try { s.terminate(); } catch {} clients.delete(s); }
}, 30_000);

async function shutdown() { try { await flushPixels(); } catch {} process.exit(0); }
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await connectDb();
server.listen(PORT, "0.0.0.0", () => console.log("Pixelmap port " + PORT));
