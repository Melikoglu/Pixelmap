const MAX_CHAT_TEXT = 2000;
const MAX_IMAGE_CHARS = 420_000;
const MAX_AVATAR_CHARS = 30_000;
// Sadece gerçek base64 resimler: tırnak/etiket içeren metin img src'ye sızamaz
const DATA_IMG = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+\/]+={0,2}$/;
// Piksel hakkı: istemciyle aynı mantık (en çok 60 sn birikir, saniyede 1 dolar).
// İstemci piksel başına 4 sn harcar; sunucu 3 sn ister ki küçük saat farkları pikseli düşürmesin.
const POOL_MAX = 60;
const POOL_COST = 3;
const ONLINE_TTL = 90_000; // istemci 25 sn'de bir ping atar; 90 sn sessiz kalan bağlantı sayılmaz
const ALLOWED_CHANNELS = new Set(["tr", "en", "int", "art"]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      const id = env.WORLD.idFromName("pixelplanet-global-world");
      return env.WORLD.get(id).fetch(request);
    }
    if (url.pathname.startsWith("/api/")) {
      const id = env.WORLD.idFromName("pixelplanet-global-world");
      return env.WORLD.get(id).fetch(request);
    }
    return env.ASSETS.fetch(request);
  }
};

export class World {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pixels (
      x INTEGER NOT NULL, y INTEGER NOT NULL, color INTEGER NOT NULL,
      username TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (x, y)
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS chat (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, channel TEXT NOT NULL,
      sender TEXT NOT NULL, recipient TEXT NOT NULL, payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS chat_created ON chat(created_at)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS color_stats (color INTEGER PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stats (
      username TEXT PRIMARY KEY, total INTEGER NOT NULL DEFAULT 0,
      day TEXT NOT NULL DEFAULT '', day_n INTEGER NOT NULL DEFAULT 0
    )`);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, service: "pixelmap-world" });
    }
    if (url.pathname === "/api/online") {
      return Response.json({ online: this.onlineCount() });
    }
    if (url.pathname === "/api/stats" && request.method === "GET") {
      const today = dayKey(Date.now());
      const rows = this.sql.exec("SELECT username,total,day,day_n FROM stats ORDER BY total DESC LIMIT 500").toArray();
      const players = rows.map(r => ({ name: r.username, total: r.total, today: r.day === today ? r.day_n : 0 }));
      const colors = this.sql.exec("SELECT color,n FROM color_stats ORDER BY n DESC").toArray().map(r => ({ color: r.color, n: r.n }));
      return new Response(JSON.stringify({ players, colors }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/snapshot" && request.method === "GET") {
      return Response.json(this.snapshot(url.searchParams.get("user") || "Misafir"));
    }
    if (url.pathname !== "/ws") return new Response("Not found", { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const username = cleanName(url.searchParams.get("user") || "Misafir");
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ username, pool: POOL_MAX, poolAt: Date.now(), lastSeen: Date.now() });
    server.send(JSON.stringify({ type: "snapshot", ...this.snapshot(username), online: this.onlineCount() }));
    this.broadcastOnline();
    return new Response(null, { status: 101, webSocket: client });
  }

  snapshot(username) {
    const pixels = this.sql.exec("SELECT x,y,color FROM pixels").toArray().map(r => [r.x, r.y, r.color]);
    const rows = this.sql.exec("SELECT payload,sender,recipient,mode FROM chat ORDER BY created_at DESC LIMIT 150").toArray();
    const messages = rows.reverse().filter(r => r.mode === "public" || r.sender === username || r.recipient === username).map(r => JSON.parse(r.payload));
    return { pixels, messages };
  }

  webSocketMessage(ws, raw) {
    let data;
    try { data = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); }
    catch { return; }
    const attachment = ws.deserializeAttachment() || { username: "Misafir", lastPixelAt: 0 };
    attachment.lastSeen = Date.now();
    ws.serializeAttachment(attachment);
    if (data.type === "ping") {
      try { ws.send(JSON.stringify({ type: "online", count: this.onlineCount() })); } catch { /* closed socket */ }
      return;
    }
    const username = cleanName(attachment.username || "Misafir");
    if (data.type === "pixel") {
      const x = Number(data.x), y = Number(data.y), color = Number(data.color);
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(color) || x < 0 || x >= 6144 || y < 0 || y >= 5400 || color < 0 || color > 29) return;
      const now = Date.now();
      // Aynı piksel zaten bu renkteyse hak harcama; sadece göndericiye onay (ack) yolla
      const prev = this.sql.exec("SELECT color FROM pixels WHERE x=? AND y=?", x, y).toArray()[0];
      if (prev && prev.color === color) {
        try { ws.send(JSON.stringify({ type: "pixel", pixel: { x, y, color, user: username, at: now } })); } catch { /* closed socket */ }
        return;
      }
      let pool = typeof attachment.pool === "number" ? attachment.pool : POOL_MAX;
      pool = Math.min(POOL_MAX, pool + Math.max(0, now - (attachment.poolAt || now)) / 1000);
      if (pool < POOL_COST) {
        attachment.pool = pool;
        attachment.poolAt = now;
        ws.serializeAttachment(attachment);
        return;
      }
      attachment.pool = pool - POOL_COST;
      attachment.poolAt = now;
      ws.serializeAttachment(attachment);
      this.sql.exec(`INSERT INTO pixels (x,y,color,username,updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(x,y) DO UPDATE SET color=excluded.color, username=excluded.username, updated_at=excluded.updated_at`, x, y, color, username, now);
      this.sql.exec(`INSERT INTO stats (username,total,day,day_n) VALUES (?,1,?,1)
        ON CONFLICT(username) DO UPDATE SET total=total+1,
        day_n=CASE WHEN day=excluded.day THEN day_n+1 ELSE 1 END, day=excluded.day`, username, dayKey(now));
      this.sql.exec("INSERT INTO color_stats (color,n) VALUES (?,1) ON CONFLICT(color) DO UPDATE SET n=n+1", color);
      this.broadcast({ type: "pixel", pixel: { x, y, color, user: username, at: now } });
      return;
    }
    if (data.type === "chat") {
      const m = data.message || {};
      const mode = m.mode === "dm" ? "dm" : "public";
      const channel = ALLOWED_CHANNELS.has(m.channel) ? m.channel : "tr";
      const recipient = mode === "dm" ? cleanName(m.to || "") : "";
      if (mode === "dm" && (!recipient || recipient === username)) return;
      const message = {
        id: String(m.id || crypto.randomUUID()).slice(0, 80),
        mode, channel, to: recipient, user: username,
        time: new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
        text: String(m.text || "").slice(0, MAX_CHAT_TEXT),
        image: typeof m.image === "string" && m.image.length <= MAX_IMAGE_CHARS && DATA_IMG.test(m.image) ? m.image : "",
        avatar: typeof m.avatar === "string" && m.avatar.length <= MAX_AVATAR_CHARS && DATA_IMG.test(m.avatar) ? m.avatar : "",
        reply: String(m.reply || "").slice(0, 300)
      };
      if (!message.text && !message.image) return;
      this.sql.exec("INSERT OR REPLACE INTO chat (id,mode,channel,sender,recipient,payload,created_at) VALUES (?,?,?,?,?,?,?)",
        message.id, mode, channel, username, recipient, JSON.stringify(message), Date.now());
      this.broadcast({ type: "chat", message }, socket => {
        const a = socket.deserializeAttachment() || {};
        return mode === "public" ? true : a.username === username || a.username === recipient;
      });
      this.sql.exec("DELETE FROM chat WHERE id IN (SELECT id FROM chat ORDER BY created_at DESC LIMIT -1 OFFSET 500)");
    }
  }

  // Gerçek çevrimiçi sayısı: açık ve yakın zamanda ping/mesaj atmış bağlantılar
  onlineCount(exclude) {
    const now = Date.now();
    let n = 0;
    for (const s of this.ctx.getWebSockets()) {
      if (s === exclude || s.readyState !== 1) continue;
      const a = s.deserializeAttachment() || {};
      if (now - (a.lastSeen ?? now) < ONLINE_TTL) n++;
    }
    return n;
  }

  broadcastOnline(exclude) {
    this.broadcast({ type: "online", count: this.onlineCount(exclude) }, s => s !== exclude);
  }

  broadcast(payload, filter = () => true) {
    const text = JSON.stringify(payload);
    for (const socket of this.ctx.getWebSockets()) {
      try { if (filter(socket)) socket.send(text); } catch { /* closed socket */ }
    }
  }

  webSocketClose(ws) {
    try { ws.close(1000, "bye"); } catch { /* already closed */ }
    this.broadcastOnline(ws);
  }

  webSocketError(ws) {
    this.broadcastOnline(ws);
  }
}

// "Bugün" Türkiye saatine (UTC+3) göre sayılır
function dayKey(ms) {
  return new Date(ms + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

function cleanName(value) {
  return String(value || "Misafir").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 32) || "Misafir";
  }
                  
