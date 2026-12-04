// Pixelmap — Cloudflare'siz, ücretsiz barındırılabilen Node.js sürümü.
// worker.js'teki World mantığının birebir aynısı; index.html'de değişiklik gerekmez.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import Database from "better-sqlite3";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8080;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "world.db");

const MAX_CHAT_TEXT = 2000;
const MAX_IMAGE_CHARS = 420_000;
const MAX_AVATAR_CHARS = 30_000;
const DATA_IMG = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+\/]+={0,2}$/;
const POOL_MAX = 60;
const POOL_COST = 3;
const ONLINE_TTL = 90_000;
const ALLOWED_CHANNELS = new Set(["tr", "en", "int", "art"]);

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec(`CREATE TABLE IF NOT EXISTS pixels (
  x INTEGER NOT NULL, y INTEGER NOT NULL, color INTEGER NOT NULL,
  username TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (x, y));
CREATE TABLE IF NOT EXISTS chat (
  id TEXT PRIMARY KEY, mode TEXT NOT NULL, channel TEXT NOT NULL,
  sender TEXT NOT NULL, recipient TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS chat_created ON chat(created_at);`);

const qAllPixels = db.prepare("SELECT x,y,color FROM pixels");
const qChat = db.prepare("SELECT payload,sender,recipient,mode FROM chat ORDER BY created_at DESC LIMIT 150");
const qPixel = db.prepare("SELECT color FROM pixels WHERE x=? AND y=?");
const qUpsert = db.prepare(`INSERT INTO pixels (x,y,color,username,updated_at) VALUES (?,?,?,?,?)
  ON CONFLICT(x,y) DO UPDATE SET color=excluded.color, username=excluded.username, updated_at=excluded.updated_at`);
const qInsChat = db.prepare("INSERT OR REPLACE INTO chat (id,mode,channel,sender,recipient,payload,created_at) VALUES (?,?,?,?,?,?,?)");
const qTrim = db.prepare("DELETE FROM chat WHERE id IN (SELECT id FROM chat ORDER BY created_at DESC LIMIT -1 OFFSET 500)");

const clients = new Map(); // ws -> { username, pool, poolAt, lastSeen }

function cleanName(v) {
  return String(v || "Misafir").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 32) || "Misafir";
}
function snapshot(username) {
  const pixels = qAllPixels.all().map(r => [r.x, r.y, r.color]);
  const messages = qChat.all().reverse()
    .filter(r => r.mode === "public" || r.sender === username || r.recipient === username)
    .map(r => JSON.parse(r.payload));
  return { pixels, messages };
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const json = o => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (url.pathname === "/api/health") return json({ ok: true, service: "pixelmap-world" });
  if (url.pathname === "/api/online") return json({ online: onlineCount() });
  if (url.pathname === "/api/snapshot") return json(snapshot(cleanName(url.searchParams.get("user"))));
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/") rel = "/index.html";
  const file = path.join(__dirname, "public", path.normalize(rel));
  if (!file.startsWith(path.join(__dirname, "public")) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end("Not found");
  }
  const type = MIME[path.extname(file)] || "application/octet-stream";
  const body = fs.readFileSync(file);
  if (/gzip/.test(req.headers["accept-encoding"] || "")) {
    res.writeHead(200, { "content-type": type, "content-encoding": "gzip" });
    res.end(zlib.gzipSync(body));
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
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(color) || x < 0 || x >= 6144 || y < 0 || y >= 5400 || color < 0 || color > 29) return;
    const now = Date.now();
    const prev = qPixel.get(x, y);
    if (prev && prev.color === color) {
      try { ws.send(JSON.stringify({ type: "pixel", pixel: { x, y, color, user: username, at: now } })); } catch {}
      return;
    }
    let pool = Math.min(POOL_MAX, a.pool + Math.max(0, now - a.poolAt) / 1000);
    if (pool < POOL_COST) { a.pool = pool; a.poolAt = now; return; }
    a.pool = pool - POOL_COST; a.poolAt = now;
    qUpsert.run(x, y, color, username, now);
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
    qInsChat.run(message.id, mode, channel, username, recipient, JSON.stringify(message), Date.now());
    broadcast({ type: "chat", message }, (s, c) => mode === "public" || c.username === username || c.username === recipient);
    qTrim.run();
  }
}

// Ölü bağlantıları temizle
setInterval(() => {
  const now = Date.now();
  for (const [s, a] of clients) if (now - a.lastSeen > ONLINE_TTL * 2) { try { s.terminate(); } catch {} clients.delete(s); }
}, 30_000);

server.listen(PORT, () => console.log("Pixelmap http://localhost:" + PORT));
