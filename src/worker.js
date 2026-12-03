const MAX_CHAT_TEXT = 2000;
const MAX_IMAGE_CHARS = 420_000;
const MAX_AVATAR_CHARS = 30_000;
// Sadece gerçek base64 resimler: tırnak/etiket içeren metin img src'ye sızamaz
const DATA_IMG = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+\/]+={0,2}$/;
// Piksel hakkı: en çok 60 sn birikir, saniyede 1 birim. Artık hesap başına SUNUCUDA tutulur
// (yeniden bağlanarak veya tarayıcı verisiyle hak doldurulamaz).
// İstemci piksel başına 4 sn harcar; sunucu 3 sn ister ki küçük saat farkları pikseli düşürmesin.
const POOL_MAX = 60;
const POOL_COST = 3;
const ONLINE_TTL = 90_000; // istemci 25 sn'de bir ping atar; 90 sn sessiz kalan bağlantı sayılmaz
const ALLOWED_CHANNELS = new Set(["tr", "en", "int", "art"]);

/* ---- hesap kuralları ---- */
const PBKDF2_ITER = 100_000;
const NAME_CHANGE_COOLDOWN = 7 * 24 * 3600 * 1000; // ad değişikliği: 7 günde bir
const SESSION_MAX = 8;                              // hesap başına en çok 8 açık oturum
const LOGIN_FAILS_PER_ACCOUNT = 6;                  // 15 dk içinde
const LOGIN_FAILS_PER_IP = 20;                      // 15 dk içinde
const REGISTER_PER_IP = 3;                          // saatte
const WIN_15M = 15 * 60 * 1000;
const WIN_1H = 3600 * 1000;
const NAME_CHARS = "A-Za-z0-9ÇĞİÖŞÜçğıöşü";
const NAME_FORMAT = new RegExp("^[" + NAME_CHARS + "_.-]{3,16}$");
const NAME_EDGE = new RegExp("^[" + NAME_CHARS + "](?:.*[" + NAME_CHARS + "])?$");
// Kimseye verilmez
const HARD_BLOCKED = new Set(["misafir", "guest", "anonim", "anonymous", "null", "undefined", "system", "sistem"].map(skeleton));
const COMMON_PASSWORDS = new Set(["12345678", "123456789", "1234567890", "password", "password1", "qwerty123", "qwertyui", "11111111", "1q2w3e4r", "iloveyou", "parola123", "sifre123", "abc12345", "123123123"]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws" || url.pathname.startsWith("/api/")) {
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
    this.rl = new Map();          // hız sınırı sayaçları (bellekte)
    this.queues = new WeakMap();  // soket başına mesaj sırası
    this.lastChat = new WeakMap();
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
    this.sql.exec(`CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      salt TEXT NOT NULL, hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      renamed_at INTEGER NOT NULL DEFAULT 0,
      avatar TEXT NOT NULL DEFAULT '',
      total INTEGER NOT NULL DEFAULT 0,
      day TEXT NOT NULL DEFAULT '', day_n INTEGER NOT NULL DEFAULT 0,
      pool REAL NOT NULL DEFAULT ${POOL_MAX}, pool_at INTEGER NOT NULL DEFAULT 0
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS sessions_acc ON sessions(account_id)");
    // Tek seferlik sıfırlama: tüm hesaplar, oturumlar ve istatistikler silinir (harita pikselleri ve sohbet kalır).
    // Silinen oturumlar yüzünden açık sayfalar kendiliğinden çıkış yapar. Bir daha çalışmaz.
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    if (!this.sql.exec("SELECT 1 FROM meta WHERE k='reset_accounts_v2'").toArray().length) {
      this.sql.exec("DELETE FROM sessions");
      this.sql.exec("DELETE FROM accounts");
      this.sql.exec("DELETE FROM color_stats");
      this.sql.exec("DROP TABLE IF EXISTS stats");
      this.sql.exec("INSERT INTO meta (k,v) VALUES ('reset_accounts_v2',?)", String(Date.now()));
    }
  }

  /* ================= HTTP ================= */
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/health") return Response.json({ ok: true, service: "pixelmap-world" });
    if (path === "/api/online") return Response.json({ online: this.onlineCount() });
    if (path === "/api/stats" && request.method === "GET") return this.statsResponse();
    if (path === "/api/snapshot" && request.method === "GET") return Response.json(this.snapshot(""));
    if (path.startsWith("/api/")) {
      try { return await this.account(request, path); }
      catch (e) { return json({ error: "Sunucu hatası, tekrar dene" }, 500); }
    }
    if (path !== "/ws") return new Response("Not found", { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    // Kimlik ilk "auth" mesajıyla doğrulanır; o zamana kadar bağlantı misafir sayılır ve veri almaz.
    server.serializeAttachment({ init: false, accountId: 0, username: "", sessionHash: "", exp: 0, lastSeen: Date.now() });
    return new Response(null, { status: 101, webSocket: client });
  }

  statsResponse() {
    const today = dayKey(Date.now());
    const players = this.sql.exec("SELECT name,total,day,day_n FROM accounts WHERE total>0").toArray()
      .map(r => ({ name: r.name, total: r.total, today: r.day === today ? r.day_n : 0 }));
    players.sort((a, b) => b.total - a.total);
    const colors = this.sql.exec("SELECT color,n FROM color_stats ORDER BY n DESC").toArray().map(r => ({ color: r.color, n: r.n }));
    return json({ players: players.slice(0, 500), colors });
  }

  async account(request, path) {
    const ip = request.headers.get("CF-Connecting-IP") || "local";
    const isPost = request.method === "POST";
    let body = {};
    if (isPost) {
      const text = await request.text();
      if (text.length > 80_000) return json({ error: "İstek çok büyük" }, 413);
      try { body = text ? JSON.parse(text) : {}; } catch { return json({ error: "Geçersiz istek" }, 400); }
      if (!body || typeof body !== "object") body = {};
    }

    if (path === "/api/register" && isPost) return this.register(ip, body);
    if (path === "/api/login" && isPost) return this.login(ip, body);

    // Bundan sonrası oturum ister
    const auth = await this.authRequest(request);
    if (!auth) return json({ error: "Oturum geçersiz, tekrar giriş yap" }, 401);
    const acc = auth.account;

    if (path === "/api/me" && request.method === "GET") return json({ account: this.profile(acc) });
    if (!isPost) return json({ error: "Bulunamadı" }, 404);

    if (path === "/api/logout") {
      this.sql.exec("DELETE FROM sessions WHERE token_hash=?", auth.hash);
      this.dropSockets(s => s.sessionHash === auth.hash, true);
      return json({ ok: true });
    }
    if (path === "/api/rename") {
      const name = String(body.name ?? "").normalize("NFC").trim();
      const err = validateName(name);
      if (err) return json({ error: err }, 400);
      const key = skeleton(name);
      const now = Date.now();
      if (name === acc.name) return json({ account: this.profile(acc) });
      if (key !== acc.name_key) {
        if (acc.renamed_at && now - acc.renamed_at < NAME_CHANGE_COOLDOWN) {
          const days = Math.ceil((NAME_CHANGE_COOLDOWN - (now - acc.renamed_at)) / 86400000);
          return json({ error: "Adını " + days + " gün sonra tekrar değiştirebilirsin" }, 429);
        }
        if (HARD_BLOCKED.has(key)) return json({ error: "Bu kullanıcı adı kullanılamaz" }, 400);
        if (this.sql.exec("SELECT 1 FROM accounts WHERE name_key=? AND id<>?", key, acc.id).toArray().length) return json({ error: "Bu kullanıcı adı alınmış" }, 409);
        try { this.sql.exec("UPDATE accounts SET name=?,name_key=?,renamed_at=? WHERE id=?", name, key, now, acc.id); }
        catch { return json({ error: "Bu kullanıcı adı alınmış" }, 409); }
      } else {
        // Sadece büyük/küçük harf veya ayraç düzeni değişiyor: aynı kimlik, bekleme yok
        this.sql.exec("UPDATE accounts SET name=? WHERE id=?", name, acc.id);
      }
      this.setSocketName(acc.id, name);
      return json({ account: this.profile(this.accountById(acc.id)) });
    }
    if (path === "/api/password") {
      const ok = await verifyPassword(String(body.oldPassword ?? ""), acc.salt, acc.hash);
      if (!ok) return json({ error: "Eski parola yanlış" }, 403);
      const np = String(body.newPassword ?? "");
      const perr = validatePassword(np, acc.name);
      if (perr) return json({ error: perr }, 400);
      if (np === String(body.oldPassword)) return json({ error: "Yeni parola eskisiyle aynı olamaz" }, 400);
      const salt = randHex(16);
      const hash = await hashPassword(np, salt);
      this.sql.exec("UPDATE accounts SET salt=?,hash=? WHERE id=?", salt, hash, acc.id);
      // Diğer cihazlardaki oturumlar kapanır
      this.sql.exec("DELETE FROM sessions WHERE account_id=? AND token_hash<>?", acc.id, auth.hash);
      this.dropSockets(s => s.accountId === acc.id && s.sessionHash !== auth.hash, false);
      return json({ ok: true });
    }
    if (path === "/api/delete") {
      const ok = await verifyPassword(String(body.password ?? ""), acc.salt, acc.hash);
      if (!ok) return json({ error: "Parola yanlış" }, 403);
      this.sql.exec("DELETE FROM sessions WHERE account_id=?", acc.id);
      this.sql.exec("DELETE FROM accounts WHERE id=?", acc.id);
      this.dropSockets(s => s.accountId === acc.id, false);
      return json({ ok: true });
    }
    if (path === "/api/avatar") {
      let av = body.avatar;
      if (av === null || av === "") av = "";
      else if (typeof av !== "string" || av.length > MAX_AVATAR_CHARS || !DATA_IMG.test(av)) return json({ error: "Geçersiz profil resmi" }, 400);
      this.sql.exec("UPDATE accounts SET avatar=? WHERE id=?", av, acc.id);
      return json({ account: this.profile(this.accountById(acc.id)) });
    }
    return json({ error: "Bulunamadı" }, 404);
  }

  async register(ip, body) {
    if (this.blocked("rgf:" + ip, 10)) return json({ error: "Çok fazla deneme. Biraz bekle" }, 429);
    if (this.blocked("rg:" + ip, REGISTER_PER_IP)) return json({ error: "Bu bağlantıdan saatte en fazla " + REGISTER_PER_IP + " hesap açılabilir" }, 429);
    const name = String(body.name ?? "").normalize("NFC").trim();
    const pw = String(body.password ?? "");
    const err = validateName(name) || validatePassword(pw, name);
    if (err) { this.fail("rgf:" + ip, WIN_1H); return json({ error: err }, 400); }
    const key = skeleton(name);
    if (HARD_BLOCKED.has(key)) return json({ error: "Bu kullanıcı adı kullanılamaz" }, 400);
    if (this.sql.exec("SELECT 1 FROM accounts WHERE name_key=?", key).toArray().length) {
      this.fail("rgf:" + ip, WIN_1H);
      return json({ error: "Bu kullanıcı adı alınmış" }, 409);
    }
    const salt = randHex(16);
    const hash = await hashPassword(pw, salt);
    const now = Date.now();
    let id;
    try {
      id = this.sql.exec(
        `INSERT INTO accounts (name,name_key,salt,hash,created_at,total,day,day_n,pool,pool_at)
         VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id`,
        name, key, salt, hash, now, 0, "", 0, POOL_MAX, now
      ).toArray()[0].id;
    } catch { return json({ error: "Bu kullanıcı adı alınmış" }, 409); }
    this.fail("rg:" + ip, WIN_1H); // başarılı kayıt sayacı
    const token = await this.createSession(id, sessionDays(body.keep));
    return json({ token, account: this.profile(this.accountById(id)) });
  }

  async login(ip, body) {
    const name = String(body.name ?? "").normalize("NFC").trim();
    const pw = String(body.password ?? "");
    const key = skeleton(name);
    if (this.blocked("lgi:" + ip, LOGIN_FAILS_PER_IP) || this.blocked("lga:" + key, LOGIN_FAILS_PER_ACCOUNT)) {
      return json({ error: "Çok fazla hatalı deneme. 15 dakika sonra tekrar dene" }, 429);
    }
    const acc = name && pw.length <= 200 ? this.sql.exec("SELECT * FROM accounts WHERE name_key=?", key).toArray()[0] : null;
    // Hesap olmasa da aynı işi yap: yanıt süresiyle ad var mı yok mu anlaşılmasın
    const ok = await verifyPassword(pw.slice(0, 200), acc ? acc.salt : "00".repeat(16), acc ? acc.hash : "00".repeat(32));
    if (!acc || !ok) {
      this.fail("lgi:" + ip, WIN_15M);
      this.fail("lga:" + key, WIN_15M);
      return json({ error: "Kullanıcı adı veya parola yanlış" }, 401);
    }
    this.rl.delete("lga:" + key);
    const token = await this.createSession(acc.id, sessionDays(body.keep));
    return json({ token, account: this.profile(acc) });
  }

  /* ---- hesap yardımcıları ---- */
  accountById(id) { return this.sql.exec("SELECT * FROM accounts WHERE id=?", id).toArray()[0]; }

  profile(acc) {
    const today = dayKey(Date.now());
    const todayN = acc.day === today ? acc.day_n : 0;
    const rankTotal = 1 + this.sql.exec("SELECT COUNT(*) c FROM accounts WHERE total>?", acc.total).toArray()[0].c;
    const rankToday = 1 + this.sql.exec("SELECT COUNT(*) c FROM accounts WHERE day=? AND day_n>?", today, todayN).toArray()[0].c;
    return {
      id: acc.id, name: acc.name, avatar: acc.avatar || "",
      total: acc.total, today: todayN, rankTotal, rankToday,
      renameIn: Math.max(0, (acc.renamed_at || 0) + NAME_CHANGE_COOLDOWN - Date.now())
    };
  }

  async createSession(accountId, days) {
    const token = randHex(32);
    const hash = await sha256hex(token);
    const now = Date.now();
    this.sql.exec("INSERT INTO sessions (token_hash,account_id,created_at,expires_at) VALUES (?,?,?,?)", hash, accountId, now, now + days * 86400000);
    this.sql.exec("DELETE FROM sessions WHERE expires_at<?", now);
    this.sql.exec("DELETE FROM sessions WHERE account_id=? AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE account_id=? ORDER BY created_at DESC LIMIT ?)", accountId, accountId, SESSION_MAX);
    return token;
  }

  async lookupSession(token) {
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
    const hash = await sha256hex(token);
    const row = this.sql.exec(
      `SELECT a.*, s.expires_at AS exp FROM sessions s JOIN accounts a ON a.id=s.account_id
       WHERE s.token_hash=? AND s.expires_at>?`, hash, Date.now()).toArray()[0];
    return row ? { account: row, hash, exp: row.exp } : null;
  }

  async authRequest(request) {
    const h = request.headers.get("authorization") || "";
    const m = /^Bearer ([0-9a-f]{64})$/.exec(h);
    return m ? this.lookupSession(m[1]) : null;
  }

  // Hız sınırı: fail() sayar, blocked() sınırı aştı mı bakar
  fail(key, windowMs) {
    const now = Date.now();
    if (this.rl.size > 5000) for (const [k, v] of this.rl) if (now > v.reset) this.rl.delete(k);
    let e = this.rl.get(key);
    if (!e || now > e.reset) { e = { n: 0, reset: now + windowMs }; this.rl.set(key, e); }
    e.n++;
  }
  blocked(key, limit) {
    const e = this.rl.get(key);
    return !!e && Date.now() < e.reset && e.n >= limit;
  }

  /* bağlı soketleri güncelle / düşür */
  eachSocket(fn) {
    for (const ws of this.ctx.getWebSockets()) {
      let a = null;
      try { a = ws.deserializeAttachment(); } catch { /* ignore */ }
      if (a) fn(ws, a);
    }
  }
  setSocketName(accountId, name) {
    this.eachSocket((ws, a) => {
      if (a.accountId === accountId) {
        a.username = name; ws.serializeAttachment(a);
        try { ws.send(JSON.stringify({ type: "auth", ok: true, name })); } catch { /* closed */ }
      }
    });
  }
  // Eşleşen soketleri misafir yap. silent=true ise (kendi çıkışı) istemciye ayrıca haber verme
  dropSockets(match, silent) {
    this.eachSocket((ws, a) => {
      if (a.accountId && match(a)) {
        ws.serializeAttachment({ init: true, accountId: 0, username: "", sessionHash: "", exp: 0, lastSeen: Date.now() });
        if (!silent) { try { ws.send(JSON.stringify({ type: "auth", ok: false, invalid: true })); } catch { /* closed */ } }
      }
    });
  }

  /* ================= WebSocket ================= */
  snapshot(username) {
    const pixels = this.sql.exec("SELECT x,y,color FROM pixels").toArray().map(r => [r.x, r.y, r.color]);
    const rows = this.sql.exec("SELECT payload,sender,recipient,mode FROM chat ORDER BY created_at DESC LIMIT 150").toArray();
    const messages = rows.reverse()
      .filter(r => r.mode === "public" || (username && (r.sender === username || r.recipient === username)))
      .map(r => JSON.parse(r.payload));
    return { pixels, messages };
  }

  // Mesajlar soket başına sırayla işlenir (auth beklerken sonraki mesajlar araya girmesin)
  webSocketMessage(ws, raw) {
    const prev = this.queues.get(ws) || Promise.resolve();
    const next = prev.then(() => this.handle(ws, raw)).catch(() => {});
    this.queues.set(ws, next);
    return next;
  }

  async handle(ws, raw) {
    let data;
    try { data = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); }
    catch { return; }
    if (!data || typeof data !== "object") return;
    let att = ws.deserializeAttachment() || { init: false, accountId: 0, username: "" };
    att.lastSeen = Date.now();

    if (data.type === "ping") {
      ws.serializeAttachment(att);
      try { ws.send(JSON.stringify({ type: "online", count: this.onlineCount() })); } catch { /* closed socket */ }
      return;
    }

    if (data.type === "auth") {
      const tokenGiven = typeof data.token === "string" && data.token.length > 0;
      const found = tokenGiven ? await this.lookupSession(data.token) : null;
      att = {
        init: true, accountId: found ? found.account.id : 0, username: found ? found.account.name : "",
        sessionHash: found ? found.hash : "", exp: found ? found.exp : 0, lastSeen: Date.now()
      };
      ws.serializeAttachment(att);
      try {
        ws.send(JSON.stringify({ type: "auth", ok: !!found, invalid: tokenGiven && !found, name: att.username }));
        ws.send(JSON.stringify({ type: "snapshot", ...this.snapshot(att.username), online: this.onlineCount() }));
      } catch { /* closed socket */ }
      this.broadcastOnline();
      return;
    }

    ws.serializeAttachment(att);
    if (!att.init || !att.accountId) return; // misafir sadece izler
    if (att.exp && Date.now() > att.exp) { this.dropSockets(s => s.accountId === att.accountId && s.sessionHash === att.sessionHash, false); return; }

    if (data.type === "pixel") {
      const x = Number(data.x), y = Number(data.y), color = Number(data.color);
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(color) || x < 0 || x >= 6144 || y < 0 || y >= 5400 || color < 0 || color > 29) return;
      const acc = this.accountById(att.accountId);
      if (!acc) { this.dropSockets(s => s.accountId === att.accountId, false); return; }
      const username = acc.name;
      const now = Date.now();
      // Aynı piksel zaten bu renkteyse hak harcama; sadece göndericiye onay (ack) yolla
      const prev = this.sql.exec("SELECT color FROM pixels WHERE x=? AND y=?", x, y).toArray()[0];
      if (prev && prev.color === color) {
        try { ws.send(JSON.stringify({ type: "pixel", pixel: { x, y, color, user: username, at: now } })); } catch { /* closed socket */ }
        return;
                            }
