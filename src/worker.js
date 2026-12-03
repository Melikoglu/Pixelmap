const MAX_CHAT_TEXT = 2000;
const MAX_IMAGE_CHARS = 420_000;
const MAX_AVATAR_CHARS = 30_000;
// Sadece gerçek base64 resimler: tırnak/etiket içeren metin img src'ye sızamaz
const DATA_IMG = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+\/]+={0,2}$/;
// Piksel hakkı: en çok 60 sn birikir, saniyede 1 birim. Artık hesap başına SUNUCUDA tutulur
// (yeniden bağlanarak veya tarayıcı verisiyle hak doldurulamaz).
// Normal piksel maliyeti istemci ve sunucuda eşit: 4 saniye.
const POOL_MAX = 60;
const POOL_COST = 4;
const ONLINE_TTL = 90_000; // istemci 25 sn'de bir ping atar; 90 sn sessiz kalan bağlantı sayılmaz
const ALLOWED_CHANNELS = new Set(["tr", "en", "int", "art"]);
const CHAT_PER_MIN = 30;        // hesap başına dakikada en çok mesaj
const CHAT_SPAM_COUNT = 10;
const CHAT_SPAM_WINDOW = 10_000;
const CHAT_MUTE_MS = 5 * 60_000;
const DM_AVATAR_CHARS = 8_000;  // DM listesinde/mesajlarda taşınan en büyük profil resmi
const MEDAL_TIERS = [
  { key: "bronze", name: "Bronze", threshold: 500 },
  { key: "silver", name: "Silver", threshold: 1000 },
  { key: "gold", name: "Gold", threshold: 2000 },
  { key: "diamond", name: "Diamond", threshold: 3000 },
  { key: "obsidian", name: "Obsidian", threshold: 4000 }
];

function medalFor(total) {
  const n = Number(total) || 0;
  return [...MEDAL_TIERS].reverse().find(tier => n >= tier.threshold)?.key || null;
}

/* ---- hesap kuralları ---- */
const PBKDF2_ITER = 100_000;
const NAME_CHANGE_COOLDOWN = 7 * 24 * 3600 * 1000; // ad değişikliği: 7 günde bir
const SESSION_MAX = 8;                              // hesap başına en çok 8 açık oturum
const BOOSTER_TZ = "Europe/Istanbul";

function boosterClock(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: BOOSTER_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = type => Number(parts.find(p => p.type === type)?.value || 0);
  return { hour: get("hour"), minute: get("minute"), day: `${get("year")}-${String(get("month")).padStart(2, "0")}-${String(get("day")).padStart(2, "0")}` };
}
function twoSecondHours(day) {
  let seed = 2166136261;
  for (let i = 0; i < day.length; i++) seed = Math.imul(seed ^ day.charCodeAt(i), 16777619) >>> 0;
  const hours = Array.from({ length: 24 }, (_, i) => i);
  for (let i = hours.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed % (i + 1);
    [hours[i], hours[j]] = [hours[j], hours[i]];
  }
  return hours.slice(0, 3);
}
function isTwoSecondHour(now = Date.now()) {
  const { hour, day } = boosterClock(now);
  return twoSecondHours(day).includes(hour);
}
function pixelCostAt(now = Date.now()) {
  const { minute, day, hour } = boosterClock(now);
  if (minute < 5) return 1;
  return twoSecondHours(day).includes(hour) ? 2 : POOL_COST;
}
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
    this.pixelSnapshot = null;
    this.pixelSnapshotIndex = null;
    this.medalCache = new Map();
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
    this.sql.exec("CREATE TABLE IF NOT EXISTS chat_mutes (account_id INTEGER PRIMARY KEY, muted_until INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS chat_bursts (account_id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, last_at INTEGER NOT NULL, message_count INTEGER NOT NULL)");
    this.sql.exec("DELETE FROM chat_mutes WHERE muted_until<=?", Date.now());
    // DM'ler ada değil hesap kimliğine bağlanır: ad değişse de konuşma kaybolmaz
    for (const col of ["sender_id", "recipient_id"]) {
      try { this.sql.exec(`ALTER TABLE chat ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`); } catch { /* sütun zaten var */ }
    }
    this.sql.exec(`DELETE FROM chat
      WHERE mode='public' AND rowid NOT IN (
        SELECT keep.rowid FROM chat AS keep
        WHERE keep.mode='public' AND keep.channel=chat.channel
        ORDER BY keep.created_at DESC, keep.rowid DESC LIMIT 70
      )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS chat_dm ON chat(mode, sender_id, recipient_id)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS organizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
      owner_id INTEGER NOT NULL, avatar TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '', hidden INTEGER NOT NULL DEFAULT 0,
      open_join INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS organization_members (
      organization_id INTEGER NOT NULL, account_id INTEGER NOT NULL, role TEXT NOT NULL DEFAULT 'member',
      joined_at INTEGER NOT NULL, PRIMARY KEY (organization_id,account_id)
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS org_members_account ON organization_members(account_id)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS organization_invitations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, organization_id INTEGER NOT NULL,
      inviter_id INTEGER NOT NULL, invitee_id INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL, UNIQUE(organization_id,invitee_id)
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS org_invites_recipient ON organization_invitations(invitee_id,status)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS dm_read (
      account_id INTEGER NOT NULL, peer_id INTEGER NOT NULL,
      read_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (account_id, peer_id)
    )`);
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
    // Tek seferlik göç: kimlik sütunlarından önce yazılmış DM kayıtlarını hesap kimliğine bağla
    if (!this.sql.exec("SELECT 1 FROM meta WHERE k='chat_ids_v1'").toArray().length) {
      const byKey = new Map(this.sql.exec("SELECT id,name FROM accounts").toArray().map(a => [skeleton(a.name), a.id]));
      const old = this.sql.exec("SELECT id,sender,recipient FROM chat WHERE sender_id=0 OR recipient_id=0 LIMIT 2000").toArray();
      for (const r of old) {
        const sid = byKey.get(skeleton(r.sender)) || 0, rid = byKey.get(skeleton(r.recipient)) || 0;
        if (sid || rid) this.sql.exec("UPDATE chat SET sender_id=?, recipient_id=? WHERE id=?", sid, rid, r.id);
      }
      this.sql.exec("INSERT INTO meta (k,v) VALUES ('chat_ids_v1',?)", String(Date.now()));
    }
    this.ensureBoosterAlarm();
  }

  ensureBoosterAlarm() {
    this.ctx.storage.getAlarm().then(alarm => {
      if (alarm === null) return this.ctx.storage.setAlarm(Math.floor(Date.now() / 60_000) * 60_000 + 60_250);
    }).catch(() => {});
  }

  async alarm() {
    const now = Date.now();
    const { minute } = boosterClock(now);
    if (minute === 55) this.announceSystemToAllChannels("Pixel Booster etkinliği 5 dakika sonra başlayacak! Her piksel 1 saniyede bir hazır olacak.", now);
    else if (minute === 57) this.announceSystemToAllChannels("Pixel Booster etkinliğinin başlamasına 3 dakika kaldı!", now);
    else if (minute === 59) this.announceSystemToAllChannels("Pixel Booster etkinliğinin başlamasına 1 dakika kaldı!", now);
    else if (minute === 0) {
      this.announceSystemToAllChannels("Pixel Booster başladı! Önümüzdeki 5 dakika boyunca piksel maliyeti 1 saniye.", now);
      if (isTwoSecondHour(now)) this.announceSystemToAllChannels("Bugünün 2 saniyelik saatlerinden biri başladı. İlk 5 dakikada Pixel Booster nedeniyle maliyet 1 saniye; Booster bitince bu saatin kalanında 2 saniye olacak.", now);
    }
    else if (minute === 5) this.announceSystemToAllChannels(isTwoSecondHour(now)
      ? "Pixel Booster sona erdi. Bu saatin kalanında piksel maliyeti 2 saniye."
      : "Pixel Booster sona erdi. Normal piksel maliyeti 4 saniye.", now);
    await this.ctx.storage.setAlarm(Math.floor(now / 60_000) * 60_000 + 60_250);
  }

  /* ================= HTTP ================= */
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/health") return Response.json({ ok: true, service: "pixelmap-world" });
    if (path === "/api/online") return Response.json({ online: this.onlineCount() });
    if (path === "/api/stats" && request.method === "GET") return this.statsResponse();
    if (path === "/api/medals" && request.method === "GET") return this.medalsResponse();
    if (path === "/api/snapshot" && request.method === "GET") return Response.json(this.snapshot(null));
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
    const ip = request.headers.get("CF-Connecting-IP") || "";
    this.ctx.acceptWebSocket(server);
    // IP ve bağlantı zamanı yalnızca aktif soket eki içinde tutulur; ilk auth'a kadar piksel hakkı yoktur.
    server.serializeAttachment({ init: false, accountId: 0, username: "", sessionHash: "", exp: 0, lastSeen: Date.now(), ip, connectedAt: Date.now(), pixelAllowed: true });
    return new Response(null, { status: 101, webSocket: client });
  }

  statsResponse() {
    const today = dayKey(Date.now());
    const players = this.sql.exec(`SELECT a.id,a.name,a.total,a.day,a.day_n,o.name AS org_name
      FROM accounts a LEFT JOIN organization_members m ON m.account_id=a.id
      LEFT JOIN organizations o ON o.id=m.organization_id WHERE a.total>0`).toArray()
      .map(r => ({ name: r.org_name ? this.tagName(r.name,r.org_name) : r.name, total: r.total, today: r.day === today ? r.day_n : 0 }));
    players.sort((a, b) => b.total - a.total);
    const colors = this.sql.exec("SELECT color,n FROM color_stats ORDER BY n DESC").toArray().map(r => ({ color: r.color, n: r.n }));
    return json({ players: players.slice(0, 500), colors });
  }

  medalsResponse() {
    const accounts = this.sql.exec(`SELECT a.id,a.name,a.total FROM accounts a WHERE a.total>=? ORDER BY a.total DESC,a.name COLLATE NOCASE`, MEDAL_TIERS[0].threshold).toArray()
      .map(account => ({ ...account, displayName: this.displayName(account.id, account.name) }));
    const medals = MEDAL_TIERS.map(tier => ({
      key: tier.key, name: tier.name, threshold: tier.threshold,
      owners: accounts.filter(account => account.total >= tier.threshold).map(account => ({
        name: account.displayName, total: account.total, medal: tier.key
      }))
    }));
    return json({ medals });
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
    if (path === "/api/dms" && request.method === "GET") return json({ dms: this.dmList(acc) });
    if (path === "/api/orgs" && request.method === "GET") return json(this.organizationDashboard(acc));
    if (!isPost) return json({ error: "Bulunamadı" }, 404);

    if (path === "/api/orgs/create") return this.createOrganization(acc, body);
    if (path === "/api/orgs/invite") return this.inviteOrganizationMember(acc, body);
    if (path === "/api/orgs/accept") return this.respondOrganizationInvite(acc, body, true);
    if (path === "/api/orgs/decline") return this.respondOrganizationInvite(acc, body, false);
    if (path === "/api/orgs/join") return this.joinOrganization(acc, body);
    if (path === "/api/orgs/leave") return this.leaveOrganization(acc, body);
    if (path === "/api/orgs/delete") return this.deleteOrganization(acc, body);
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
    if (path === "/api/dm/history") {
      const peer = Number.isInteger(Number(body.peerId)) && Number(body.peerId) > 0 ? this.accountById(Number(body.peerId)) : null;
      if (!peer) return json({ error: "Kullanıcı bulunamadı" }, 404);
      this.dmMarkRead(acc, peer.id);
      return json({
        peer: { id: peer.id, name: this.displayName(peer.id, peer.name), avatar: peer.avatar || "" },
        messages: this.dmHistory(acc, peer.id)
      });
    }
    if (path === "/api/dm/read") {
      const peerId = Number(body.peerId);
      if (!Number.isInteger(peerId) || peerId <= 0) return json({ error: "Geçersiz istek" }, 400);
      this.dmMarkRead(acc, peerId);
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

  tagName(name, orgName) {
    const tag = Array.from(String(orgName || "")).slice(0, 3).join("").toUpperCase();
    return tag ? `[${tag}] ${name}` : name;
  }

  displayName(accountId, name) {
    const row = this.sql.exec(`SELECT o.name FROM organization_members m JOIN organizations o ON o.id=m.organization_id
      WHERE m.account_id=? ORDER BY m.joined_at LIMIT 1`, accountId).toArray()[0];
    return row ? this.tagName(name, row.name) : name;
  }

  organizationsFor(acc) {
    return this.sql.exec(`SELECT o.id,o.name,o.avatar,o.title,o.description,o.hidden,o.open_join,o.created_at,m.role,
      (SELECT COUNT(*) FROM organization_members x WHERE x.organization_id=o.id) AS member_count
      FROM organization_members m JOIN organizations o ON o.id=m.organization_id
      WHERE m.account_id=? ORDER BY o.created_at DESC`, acc.id).toArray();
  }

  organizationDashboard(acc) {
    const invitations = this.sql.exec(`SELECT i.id AS invitation_id,o.id AS organization_id,o.name,o.avatar,o.title,a.name AS inviter_name
      FROM organization_invitations i JOIN organizations o ON o.id=i.organization_id
      JOIN accounts a ON a.id=i.inviter_id WHERE i.invitee_id=? AND i.status='pending' ORDER BY i.created_at DESC`, acc.id).toArray();
    const member = this.sql.exec("SELECT organization_id FROM organization_members WHERE account_id=? LIMIT 1", acc.id).toArray()[0];
    const available = member ? [] : this.sql.exec(`SELECT o.id,o.name,o.avatar,o.title,o.description,
      (SELECT COUNT(*) FROM organization_members x WHERE x.organization_id=o.id) AS member_count
      FROM organizations o WHERE o.hidden=0 AND o.open_join=1 ORDER BY o.created_at DESC LIMIT 100`).toArray();
    return { organizations: this.organizationsFor(acc), invitations, available };
  }

  createOrganization(acc, body) {
    if (Number(acc.total) < 200) return json({ error: "Örgüt kurmak için en az 200 piksel atmış olmalısın." }, 403);
    if (this.sql.exec("SELECT 1 FROM organization_members WHERE account_id=? LIMIT 1", acc.id).toArray().length)
      return json({ error: "Bir örgüte zaten üyesin. Yeni örgüte geçmeden önce mevcut örgütten ayrıl." }, 409);
    const name = String(body.name ?? "").trim();
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(name)) return json({ error: "Örgüt adı 3-32 karakter olmalı; harf, rakam, nokta, tire ve alt çizgi kullanılabilir." }, 400);
    const title = String(body.title ?? "").trim().slice(0, 80);
    const description = String(body.description ?? "").trim().slice(0, 500);
    const avatar = body.avatar == null ? "" : body.avatar;
    if (typeof avatar !== "string" || avatar.length > MAX_AVATAR_CHARS || (avatar && !DATA_IMG.test(avatar))) return json({ error: "Örgüt avatarı geçersiz veya çok büyük." }, 400);
    if (!title) return json({ error: "Örgüt başlığını gir." }, 400);
    const nameKey = name.toLowerCase();
    const now = Date.now();
    let id;
    try {
      id = this.sql.exec(`INSERT INTO organizations (name,name_key,owner_id,avatar,title,description,hidden,open_join,created_at)
        VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`, name, nameKey, acc.id, avatar, title, description,
        body.hidden ? 1 : 0, body.openJoin ? 1 : 0, now).toArray()[0].id;
    } catch { return json({ error: "Bu örgüt adı kullanılıyor." }, 409); }
    this.sql.exec("INSERT INTO organization_members (organization_id,account_id,role,joined_at) VALUES (?,?,?,?)", id, acc.id, "owner", now);
    this.pushOrganizationTag(acc.id);
    return json({ organization: this.sql.exec(`SELECT id,name,avatar,title,description,hidden,open_join,created_at,'owner' AS role
      FROM organizations WHERE id=?`, id).toArray()[0] }, 201);
  }

  inviteOrganizationMember(acc, body) {
    const orgId = Number(body.organizationId);
    const org = this.sql.exec(`SELECT o.id,o.name FROM organizations o JOIN organization_members m ON m.organization_id=o.id
      WHERE o.id=? AND m.account_id=?`, orgId, acc.id).toArray()[0];
    if (!org) return json({ error: "Bu örgüte davet gönderme yetkin yok." }, 403);
    const name = String(body.username ?? "").normalize("NFC").trim();
    const target = name ? this.sql.exec("SELECT id,name FROM accounts WHERE name_key=?", skeleton(name)).toArray()[0] : null;
    if (!target) return json({ error: "Bu kullanıcı bulunamadı." }, 404);
    if (target.id === acc.id) return json({ error: "Kendine davet gönderemezsin." }, 400);
    if (this.sql.exec("SELECT 1 FROM organization_members WHERE organization_id=? AND account_id=?", orgId, target.id).toArray().length)
      return json({ error: "Bu kullanıcı zaten örgüt üyesi." }, 409);
    if (this.sql.exec("SELECT 1 FROM organization_members WHERE account_id=? LIMIT 1", target.id).toArray().length)
      return json({ error: "Bu kullanıcı başka bir örgütün üyesi." }, 409);
    const now = Date.now();
    this.sql.exec(`INSERT INTO organization_invitations (organization_id,inviter_id,invitee_id,status,created_at)
      VALUES (?,?,?,'pending',?) ON CONFLICT(organization_id,invitee_id) DO UPDATE SET
      inviter_id=excluded.inviter_id,status='pending',created_at=excluded.created_at`, orgId, acc.id, target.id, now);
    this.sendToAccounts([target.id], { type: "org-invite", name: org.name });
    return json({ ok: true });
  }

  respondOrganizationInvite(acc, body, accept) {
    const inviteId = Number(body.invitationId);
    const invite = this.sql.exec(`SELECT id,organization_id FROM organization_invitations
      WHERE id=? AND invitee_id=? AND status='pending'`, inviteId, acc.id).toArray()[0];
    if (!invite) return json({ error: "Davet bulunamadı veya artık geçerli değil." }, 404);
    if (accept && this.sql.exec("SELECT 1 FROM organization_members WHERE account_id=? LIMIT 1", acc.id).toArray().length)
      return json({ error: "Zaten bir örgütün üyesisin. Önce mevcut örgütten ayrıl." }, 409);
    const now = Date.now();
    if (accept) this.sql.exec("INSERT INTO organization_members (organization_id,account_id,role,joined_at) VALUES (?,?,?,?)", invite.organization_id, acc.id, "member", now);
    this.sql.exec("UPDATE organization_invitations SET status=? WHERE id=?", accept ? "accepted" : "declined", invite.id);
    if (accept) this.pushOrganizationTag(acc.id);
    return json({ ok: true });
  }

  joinOrganization(acc, body) {
    const orgId = Number(body.organizationId);
    const org = this.sql.exec("SELECT id,name FROM organizations WHERE id=? AND hidden=0 AND open_join=1", orgId).toArray()[0];
    if (!org) return json({ error: "Bu örgüt davetsiz katılıma açık değil." }, 403);
    if (this.sql.exec("SELECT 1 FROM organization_members WHERE account_id=? LIMIT 1", acc.id).toArray().length)
      return json({ error: "Bir örgüte zaten üyesin. Önce mevcut örgütten ayrıl." }, 409);
    this.sql.exec("INSERT INTO organization_members (organization_id,account_id,role,joined_at) VALUES (?,?,?,?)", org.id, acc.id, "member", Date.now());
    this.pushOrganizationTag(acc.id);
    return json({ ok: true });
  }

  leaveOrganization(acc, body) {
    const orgId = Number(body.organizationId);
    const member = this.sql.exec("SELECT role FROM organization_members WHERE organization_id=? AND account_id=?", orgId, acc.id).toArray()[0];
    if (!member) return json({ error: "Bu örgütün üyesi değilsin." }, 404);
    if (member.role === "owner") return json({ error: "Kurucu örgütten ayrılamaz; örgütü silebilir." }, 403);
    this.sql.exec("DELETE FROM organization_members WHERE organization_id=? AND account_id=?", orgId, acc.id);
    this.pushOrganizationTag(acc.id);
    return json({ ok: true });
  }

  deleteOrganization(acc, body) {
    const orgId = Number(body.organizationId);
    const org = this.sql.exec("SELECT id FROM organizations WHERE id=? AND owner_id=?", orgId, acc.id).toArray()[0];
    if (!org) return json({ error: "Örgüt bulunamadı veya yalnızca kurucusu silebilir." }, 403);
    const members = this.sql.exec("SELECT account_id FROM organization_members WHERE organization_id=?", orgId).toArray().map(x => x.account_id);
    this.sql.exec("DELETE FROM organization_invitations WHERE organization_id=?", orgId);
    this.sql.exec("DELETE FROM organization_members WHERE organization_id=?", orgId);
    this.sql.exec("DELETE FROM organizations WHERE id=?", orgId);
    for (const id of members) this.pushOrganizationTag(id);
    return json({ ok: true });
  }

  pushOrganizationTag(accountId) {
    const account = this.accountById(accountId);
    if (!account) return;
    this.sendToAccounts([accountId], { type: "org-tag", displayName: this.displayName(accountId, account.name) });
  }

  profile(acc) {
    const today = dayKey(Date.now());
    const todayN = acc.day === today ? acc.day_n : 0;
    const rankTotal = 1 + this.sql.exec("SELECT COUNT(*) c FROM accounts WHERE total>?", acc.total).toArray()[0].c;
    const rankToday = 1 + this.sql.exec("SELECT COUNT(*) c FROM accounts WHERE day=? AND day_n>?", today, todayN).toArray()[0].c;
    return {
      id: acc.id, name: acc.name, displayName: this.displayName(acc.id, acc.name), avatar: acc.avatar || "",
      total: acc.total, medal: medalFor(acc.total), today: todayN, rankTotal, rankToday,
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
      if (a && ws.readyState !== 3) fn(ws, a);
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
  snapshot(acc) {
    if (!this.pixelSnapshot) {
      this.pixelSnapshot = this.sql.exec("SELECT x,y,color FROM pixels").toArray().map(r => [r.x, r.y, r.color]);
      this.pixelSnapshotIndex = new Map(this.pixelSnapshot.map((p, i) => [`${p[0]},${p[1]}`, i]));
    }
    const pixels = this.pixelSnapshot;
    const rows = this.sql.exec(
      "SELECT payload,mode,sender_id,recipient_id FROM chat ORDER BY created_at DESC LIMIT 400").toArray();
    const messages = rows.reverse()
      .filter(r => r.mode === "public" || (acc && (r.sender_id === acc.id || r.recipient_id === acc.id)))
      .map(r => this.messageWithMedal(safeParse(r.payload))).filter(Boolean);
    return { pixels, messages, dms: acc ? this.dmList(acc) : [] };
  }

  messageWithMedal(message) {
    if (!message) return message;
    const senderId = Number(message.fromId) || 0;
    if (!senderId) return { ...message, medal: null };
    if (this.medalCache.has(senderId)) return { ...message, medal: this.medalCache.get(senderId) };
    const sender = this.accountById(senderId);
    const medal = sender ? medalFor(sender.total) : null;
    this.medalCache.set(senderId, medal);
    return { ...message, medal };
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
        sessionHash: found ? found.hash : "", exp: found ? found.exp : 0, lastSeen: Date.now(),
        ip: att.ip || "", connectedAt: att.connectedAt || Date.now(), pixelAllowed: true
      };
      ws.serializeAttachment(att);
      try {
        ws.send(JSON.stringify({ type: "auth", ok: !!found, invalid: tokenGiven && !found, name: att.username }));
        ws.send(JSON.stringify({ type: "snapshot", ...this.snapshot(found ? found.account : null), online: this.onlineCount() }));
      } catch { /* closed socket */ }
      if (att.ip) this.refreshIpClaims(att.ip);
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
      if (!this.ipPixelAllowed(ws, att)) {
        att.pixelAllowed = false; ws.serializeAttachment(att);
        try { ws.send(JSON.stringify({ type: "ip-limit", allowed: false, message: "IP kısıtlaması: Bu ağdan başka bir cihaz piksel atıyor. Aynı ağda yalnızca tek cihaz piksel koyabilir." })); } catch { /* kapalı soket */ }
        return;
      }
      if (att.pixelAllowed === false) { att.pixelAllowed = true; ws.serializeAttachment(att); }
      const username = this.displayName(acc.id, acc.name);
      const now = Date.now();
      // Aynı piksel zaten bu renkteyse hak harcama; sadece göndericiye onay (ack) yolla
      const prev = this.sql.exec("SELECT color FROM pixels WHERE x=? AND y=?", x, y).toArray()[0];
      if (prev && prev.color === color) {
        try { ws.send(JSON.stringify({ type: "pixel", pixel: { x, y, color, user: username, fromId: acc.id, at: now } })); } catch { /* closed socket */ }
        return;
      }

      // Piksel hakkı sunucuda tutulur: yeniden bağlanarak veya tarayıcı verisiyle doldurulamaz
      const pool = Math.min(POOL_MAX, acc.pool + Math.max(0, now - acc.pool_at) / 1000);
      const cost = pixelCostAt(now);
      if (pool < cost) return;
      this.sql.exec("UPDATE accounts SET pool=?, pool_at=? WHERE id=?", pool - cost, now, acc.id);
      const today = dayKey(now);
      if (acc.day === today) this.sql.exec("UPDATE accounts SET total=total+1, day_n=day_n+1 WHERE id=?", acc.id);
      else this.sql.exec("UPDATE accounts SET total=total+1, day=?, day_n=1 WHERE id=?", today, acc.id);
      this.medalCache.delete(acc.id);
      this.sql.exec(
        `INSERT INTO pixels (x,y,color,username,updated_at) VALUES (?,?,?,?,?)
         ON CONFLICT(x,y) DO UPDATE SET color=excluded.color, username=excluded.username, updated_at=excluded.updated_at`,
        x, y, color, username, now);
      if (this.pixelSnapshot) {
        const key = `${x},${y}`;
        const index = this.pixelSnapshotIndex.get(key);
        if (index === undefined) {
          this.pixelSnapshotIndex.set(key, this.pixelSnapshot.length);
          this.pixelSnapshot.push([x, y, color]);
        } else {
          this.pixelSnapshot[index][2] = color;
        }
      }
      if (prev && prev.color !== color) this.sql.exec("UPDATE color_stats SET n=MAX(0,n-1) WHERE color=?", prev.color);
      if (!prev || prev.color !== color) {
        this.sql.exec("INSERT INTO color_stats (color,n) VALUES (?,1) ON CONFLICT(color) DO UPDATE SET n=n+1", color);
      }
      this.broadcast({ type: "pixel", pixel: { x, y, color, user: username, fromId: acc.id, at: now } });
      return;
    }

    if (data.type === "chat") {
      this.chat(att, data.message, ws);
      return;
    }
  }

  webSocketClose(ws) {
    const a = ws.deserializeAttachment();
    this.queues.delete(ws);
    this.lastChat.delete(ws);
    if (a && a.ip) this.refreshIpClaims(a.ip);
    this.broadcastOnline();
  }

  webSocketError(ws) {
    try { ws.close(); } catch { /* zaten kapalı */ }
  }

  /* ================= sohbet ================= */
  // Genel sohbet: herkese (giriş yapmış) yayınlanır.
  // DM: hem gönderenin hem alıcının tüm açık sekme/cihazlarına gönderilir, ikisinin de DM kutusuna yazılır.
  chat(att, raw, ws) {
    if (!raw || typeof raw !== "object") return;
    const acc = this.accountById(att.accountId);
    if (!acc) return;
    const now = Date.now();
    const key = "ch:" + acc.id;
    const mute = this.sql.exec("SELECT muted_until FROM chat_mutes WHERE account_id=?", acc.id).toArray()[0];
    if (mute && mute.muted_until > now) {
      try { ws.send(JSON.stringify({ type: "chat-error", error: "Sohbet spam nedeniyle susturuldu. Kalan süre: " + Math.ceil((mute.muted_until-now)/1000) + " sn" })); } catch { /* kapalı soket */ }
      return;
    }
    if (this.blocked(key, CHAT_PER_MIN)) {
      try { ws.send(JSON.stringify({ type: "chat-error", error: "Çok hızlı yazıyorsun, biraz bekle" })); } catch { /* kapalı soket */ }
      return;
    }
    const mode = raw.mode === "dm" ? "dm" : "public";
    let text = typeof raw.text === "string" ? raw.text.replace(/\s+$/, "") : "";
    if (text.length > MAX_CHAT_TEXT) text = text.slice(0, MAX_CHAT_TEXT);
    let image = "";
    if (typeof raw.image === "string" && raw.image) {
      if (raw.image.length > MAX_IMAGE_CHARS || !DATA_IMG.test(raw.image)) return;
      image = raw.image;
    }
    if (!text.trim() && !image) return;
    let channel = "dm", target = null;
    if (mode === "public") {
      channel = ALLOWED_CHANNELS.has(raw.channel) ? raw.channel : "tr";
    } else {
      const byId = Number(raw.toId);
      const byName = skeleton(String(raw.to ?? "").normalize("NFC").trim());
      target = Number.isInteger(byId) && byId > 0
        ? this.sql.exec("SELECT id,name FROM accounts WHERE id=?", byId).toArray()[0]
        : (byName ? this.sql.exec("SELECT id,name FROM accounts WHERE name_key=?", byName).toArray()[0] : null);
      if (!target || target.id === acc.id) {
        const error = target ? "Kendine DM gönderemezsin" : "Kullanıcı bulunamadı";
        try { ws.send(JSON.stringify({ type: "chat-error", error })); } catch { /* kapalı soket */ }
        return;
      }
    }
    const burst = this.sql.exec("SELECT started_at,last_at,message_count FROM chat_bursts WHERE account_id=?", acc.id).toArray()[0];
    const count = burst && now - burst.started_at <= CHAT_SPAM_WINDOW ? burst.message_count + 1 : 1;
    const startedAt = count === 1 ? now : burst.started_at;
    this.sql.exec(`INSERT INTO chat_bursts (account_id,started_at,last_at,message_count) VALUES (?,?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET started_at=excluded.started_at,last_at=excluded.last_at,message_count=excluded.message_count`, acc.id, startedAt, now, count);
    if (count >= CHAT_SPAM_COUNT) {
      this.sql.exec("DELETE FROM chat_bursts WHERE account_id=?", acc.id);
      this.sql.exec("INSERT INTO chat_mutes (account_id,muted_until) VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET muted_until=excluded.muted_until", acc.id, now + CHAT_MUTE_MS);
      this.announceChatMute(this.displayName(acc.id, acc.name), mode === "public" ? channel : "tr", now);
      try { ws.send(JSON.stringify({ type: "chat-error", error: "10 saniyede 10 mesaj gönderdiğin için 5 dakika susturuldun." })); } catch { /* kapalı soket */ }
      return;
    }
    const reply = typeof raw.reply === "string" ? raw.reply.slice(0, 240) : "";
    const msg = {
      id: randHex(8), mode, channel,
      user: this.displayName(acc.id, acc.name), fromId: acc.id,
      medal: medalFor(acc.total),
      to: target ? this.displayName(target.id, target.name) : "", toId: target ? target.id : 0,
      avatar: acc.avatar && acc.avatar.length <= DM_AVATAR_CHARS ? acc.avatar : "",
      time: clock(now), at: now, text, image, reply
    };
    this.fail(key, 60_000);
    this.sql.exec(
      "INSERT INTO chat (id,mode,channel,sender,recipient,payload,created_at,sender_id,recipient_id) VALUES (?,?,?,?,?,?,?,?,?)",
      msg.id, mode, channel, acc.name, msg.to, JSON.stringify(msg), now, acc.id, msg.toId);
    if (mode === "public") {
      this.sql.exec(`DELETE FROM chat
        WHERE mode='public' AND channel=? AND rowid NOT IN (
          SELECT rowid FROM chat WHERE mode='public' AND channel=?
          ORDER BY created_at DESC, rowid DESC LIMIT 70
        )`, channel, channel);
      this.broadcast({ type: "chat", message: msg }, true);
    }
    else this.sendToAccounts([acc.id, msg.toId], { type: "chat", message: msg });
  }

  announceChatMute(username, channel, now) {
    const msg = { id: randHex(8), mode: "public", channel: ALLOWED_CHANNELS.has(channel) ? channel : "tr",
      user: "Sistem", fromId: 0, medal: null, to: "", toId: 0, avatar: "", time: clock(now), at: now,
      text: username + " adlı kullanıcı 10 saniyede 10 mesaj gönderdiği için 5 dakika susturuldu.", image: "", reply: "", system: true };
    this.sql.exec("INSERT INTO chat (id,mode,channel,sender,recipient,payload,created_at,sender_id,recipient_id) VALUES (?,?,?,?,?,?,?,?,?)",
      msg.id, "public", msg.channel, "Sistem", "", JSON.stringify(msg), now, 0, 0);
    this.sql.exec(`DELETE FROM chat WHERE mode='public' AND channel=? AND rowid NOT IN (
      SELECT rowid FROM chat WHERE mode='public' AND channel=? ORDER BY created_at DESC,rowid DESC LIMIT 70)`, msg.channel, msg.channel);
    this.broadcast({ type: "chat", message: msg }, true);
  }

  announceSystemToAllChannels(text, now) {
    for (const channel of ALLOWED_CHANNELS) {
      const msg = { id: randHex(8), mode: "public", channel, user: "Sistem", fromId: 0, to: "", toId: 0,
        medal: null, avatar: "", time: clock(now), at: now, text, image: "", reply: "", system: true };
      this.sql.exec("INSERT INTO chat (id,mode,channel,sender,recipient,payload,created_at,sender_id,recipient_id) VALUES (?,?,?,?,?,?,?,?,?)",
        msg.id, "public", channel, "Sistem", "", JSON.stringify(msg), now, 0, 0);
      this.sql.exec(`DELETE FROM chat WHERE mode='public' AND channel=? AND rowid NOT IN (
        SELECT rowid FROM chat WHERE mode='public' AND channel=? ORDER BY created_at DESC,rowid DESC LIMIT 70)`, channel, channel);
      this.broadcast({ type: "chat", message: msg }, true);
    }
  }

  ipPixelAllowed(ws, att) {
    if (!att.ip) return true;
    let owner = null;
    this.eachSocket((candidate, a) => {
      if (a.ip === att.ip && a.init && a.accountId && (!owner || (a.connectedAt || 0) < (owner.a.connectedAt || 0))) owner = { ws: candidate, a };
    });
    return owner ? owner.ws === ws : att.pixelAllowed !== false;
  }

  // Ağ başına en eski giriş yapmış canlı soket piksel atabilir; sonraki cihazlara doğrudan uyarı gider.
  refreshIpClaims(ip) {
    if (!ip) return;
    const matches = [];
    this.eachSocket((ws, a) => { if (a.ip === ip && a.init && a.accountId) matches.push([ws, a]); });
    matches.sort((a, b) => (a[1].connectedAt || 0) - (b[1].connectedAt || 0));
    const winner = matches[0] && matches[0][0];
    for (const [ws, a] of matches) {
      const allowed = ws === winner;
      if (a.pixelAllowed !== allowed) {
        a.pixelAllowed = allowed; ws.serializeAttachment(a);
        try { ws.send(JSON.stringify({ type: "ip-limit", allowed,
          message: allowed ? "Bu ağdaki piksel atma izni sana verildi." : "Bu ağdan başka bir cihaz piksel atıyor. Aynı ağdan yalnızca tek cihaz piksel koyabilir." })); } catch { /* kapalı soket */ }
      }
    }
  }

  dmReadAt(accountId, peerId) {
    const r = this.sql.exec("SELECT read_at FROM dm_read WHERE account_id=? AND peer_id=?", accountId, peerId).toArray()[0];
    return r ? r.read_at : 0;
  }

  // DM kutusu: konuşulan kişiler, profil adı/resmi, son mesaj ve okunmamış sayısı
  dmList(acc) {
    const rows = this.sql.exec(
      `SELECT payload, created_at, sender_id, recipient_id FROM chat
       WHERE mode='dm' AND (sender_id=? OR recipient_id=?)
       ORDER BY created_at DESC LIMIT 600`, acc.id, acc.id).toArray();
    const read = new Map(this.sql.exec("SELECT peer_id, read_at FROM dm_read WHERE account_id=?", acc.id).toArray()
      .map(r => [r.peer_id, r.read_at]));
    const out = new Map();
    for (const r of rows) {
      const peerId = r.sender_id === acc.id ? r.recipient_id : r.sender_id;
      if (!peerId || peerId === acc.id) continue;
      let e = out.get(peerId);
      if (!e) {
        const p = this.accountById(peerId);
        const m = safeParse(r.payload) || {};
        e = {
          id: peerId,
          name: p ? this.displayName(p.id, p.name) : (m.user || "Kullanıcı"),
          avatar: p && p.avatar && p.avatar.length <= DM_AVATAR_CHARS ? p.avatar : "",
          last: m.text || (m.image ? "Resim" : ""), at: r.created_at, unread: 0
        };
        out.set(peerId, e);
      }
      if (r.recipient_id === acc.id && r.created_at > (read.get(peerId) || 0)) e.unread++;
    }
    return [...out.values()].sort((a, b) => b.at - a.at);
  }

  dmHistory(acc, peerId) {
    const rows = this.sql.exec(
      `SELECT payload FROM chat WHERE mode='dm'
       AND ((sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?))
       ORDER BY created_at DESC LIMIT 120`, acc.id, peerId, peerId, acc.id).toArray();
    return rows.reverse().map(r => this.messageWithMedal(safeParse(r.payload))).filter(Boolean);
  }

  dmMarkRead(acc, peerId) {
    if (!Number.isInteger(peerId) || peerId <= 0) return;
    this.sql.exec(
      `INSERT INTO dm_read (account_id, peer_id, read_at) VALUES (?,?,?)
       ON CONFLICT(account_id, peer_id) DO UPDATE SET read_at=excluded.read_at`,
      acc.id, peerId, Date.now());
  }

  /* ---- bağlantı yardımcıları ---- */
  onlineCount() {
    const now = Date.now();
    let n = 0;
    this.eachSocket((ws, a) => { if (a.init && a.accountId && now - (a.lastSeen || 0) < ONLINE_TTL) n++; });
    return n;
  }
  broadcast(packet, authedOnly) {
    const s = JSON.stringify(packet);
    for (const ws of this.ctx.getWebSockets()) {
      if (authedOnly) {
        let a = null;
        try { a = ws.deserializeAttachment(); } catch { /* ignore */ }
        if (!a || !a.accountId) continue;
      }
      try { ws.send(s); } catch { /* kapalı soket */ }
    }
  }
  broadcastOnline() { this.broadcast({ type: "online", count: this.onlineCount() }); }
  sendToAccounts(ids, packet) {
    const want = new Set(ids.filter(Boolean));
    if (!want.size) return;
    const s = JSON.stringify(packet);
    this.eachSocket((ws, a) => {
      if (a.accountId && want.has(a.accountId)) { try { ws.send(s); } catch { /* kapalı soket */ } }
    });
  }
}

/* ================= yardımcılar ================= */
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}
function safeParse(s) { try { return JSON.parse(s); } catch { return null; } }
function bytesToHex(a) { let s = ""; for (const b of a) s += b.toString(16).padStart(2, "0"); return s; }
function hexToBytes(h) { const a = new Uint8Array(h.length >> 1); for (let i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16); return a; }
function randHex(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return bytesToHex(a); }

// Türkçe karakterleri sadeleştirir: "Şükrü" ile "sukru" aynı hesabı gösterir
function skeleton(name) {
  return String(name ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/ç/g, "c").replace(/ğ/g, "g").replace(/ı/g, "i")
    .replace(/ö/g, "o").replace(/ş/g, "s").replace(/ü/g, "u")
    .replace(/\s+/g, "");
}

function validateName(name) {
  if (typeof name !== "string" || !NAME_FORMAT.test(name)) return "Kullanıcı adı 3-16 karakter olmalı (harf, rakam, _ . -)";
  if (!NAME_EDGE.test(name)) return "Kullanıcı adı harf veya rakamla başlayıp bitmeli";
  return "";
}

function validatePassword(pw, name) {
  if (typeof pw !== "string" || pw.length < 8) return "Parola en az 8 karakter olmalı";
  if (pw.length > 200) return "Parola en çok 200 karakter olabilir";
  if (!/[A-Za-zÇĞİÖŞÜçğıöşü]/.test(pw) || !/[0-9]/.test(pw)) return "Parola harf ve rakam içermeli";
  if (COMMON_PASSWORDS.has(pw.toLowerCase())) return "Bu parola çok yaygın, başka bir parola seç";
  if (name && skeleton(pw) === skeleton(name)) return "Parola kullanıcı adıyla aynı olamaz";
  return "";
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return bytesToHex(new Uint8Array(d));
}

async function hashPassword(pw, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: hexToBytes(salt), iterations: PBKDF2_ITER, hash: "SHA-256" }, key, 256);
  return bytesToHex(new Uint8Array(bits));
}

async function verifyPassword(pw, salt, hash) {
  const h = await hashPassword(pw, salt);
  if (typeof hash !== "string" || h.length !== hash.length) return false;
  let r = 0;
  for (let i = 0; i < h.length; i++) r |= h.charCodeAt(i) ^ hash.charCodeAt(i);
  return r === 0;
}

const TR_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit" });
const TR_CLOCK = new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
function dayKey(ts) { return TR_DAY.format(new Date(ts)); }
function clock(ts) { return TR_CLOCK.format(new Date(ts)); }

// Oturum süresi: kayıt 30 gün, girişte seçilen süre; "oturum boyunca" 12 saat
function sessionDays(keep) {
  const n = Number(keep);
  if (n === 30 || n === 7 || n === 1) return n;
  return 0.5;
}
