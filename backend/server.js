const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
require("dotenv").config();
const axios = require("axios");
const app = express();
app.set("etag", false);
app.use(express.json({ limit: "2mb" }));
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

const PORT = 3000;
const DIR = path.join(__dirname, "data");
const DB = path.join(DIR, "db.json");
const USER_RE = /^[a-zA-Z0-9_]{2,20}$/;
const MAX_FRIENDS = 5;

// ===== 文件上传配置（新增）=====
const UPLOAD_ROOT = path.join(__dirname, "uploads");
const CHAT_UPLOAD_DIR = path.join(UPLOAD_ROOT, "chat");
if (!fs.existsSync(CHAT_UPLOAD_DIR)) fs.mkdirSync(CHAT_UPLOAD_DIR, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, CHAT_UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const originalName = fixFilename(file.originalname);
      const ext = path.extname(originalName || "");
      const base = path.basename(originalName || "file", ext).replace(/[^\w\u4e00-\u9fa5.-]/g, "_");
      cb(null, `${Date.now()}_${crypto.randomBytes(6).toString("hex")}_${base}${ext}`);
    }
  }),
  limits: { fileSize: 20 * 1024 * 1024 } // 20MB
});


function now() {
  return new Date().toISOString();
}
function fixFilename(name) {
  const raw = String(name || "file");
  try {
    const fixed = Buffer.from(raw, "latin1").toString("utf8");
    if (fixed.includes("�")) return raw;
    return fixed;
  } catch (_) {
    return raw;
  }
}
function ensure() {
  if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
  if (!fs.existsSync(DB)) {
    fs.writeFileSync(
      DB,
      JSON.stringify({ users: [], sessions: [], states: {}, friendships: [], friendRequests: [], chatMessages: [], npcChats: {} }, null, 2)
    );
  }
}

function normalizeSocial(db) {
  db.friendships = Array.isArray(db.friendships) ? db.friendships : [];
  db.friendRequests = Array.isArray(db.friendRequests) ? db.friendRequests : [];
  db.chatMessages = Array.isArray(db.chatMessages) ? db.chatMessages : [];

  const userIds = new Set(db.users.map((u) => u.id));

  const friendshipSeen = new Set();
  const normalizedFriendships = [];
  for (const f of db.friendships) {
    const a = String((f && f.a) || "").trim();
    const b = String((f && f.b) || "").trim();
    if (!a || !b || a === b) continue;
    if (!userIds.has(a) || !userIds.has(b)) continue;
    const x = a < b ? a : b;
    const y = a < b ? b : a;
    const key = x + "::" + y;
    if (friendshipSeen.has(key)) continue;
    friendshipSeen.add(key);
    normalizedFriendships.push({
      id: String((f && f.id) || ("f_" + crypto.randomBytes(10).toString("hex"))),
      a: x,
      b: y,
      createdAt: String((f && f.createdAt) || now())
    });
  }
  db.friendships = normalizedFriendships;

  const validStatus = new Set(["PENDING", "ACCEPTED", "REJECTED", "CANCELED"]);
  const normalizedRequests = [];
  for (const r of db.friendRequests) {
    const fromUserId = String((r && r.fromUserId) || "").trim();
    const toUserId = String((r && r.toUserId) || "").trim();
    if (!fromUserId || !toUserId || fromUserId === toUserId) continue;
    if (!userIds.has(fromUserId) || !userIds.has(toUserId)) continue;

    const status = validStatus.has(String(r.status || "").toUpperCase()) ? String(r.status).toUpperCase() : "PENDING";
    normalizedRequests.push({
      id: String((r && r.id) || ("fr_" + crypto.randomBytes(10).toString("hex"))),
      fromUserId,
      toUserId,
      message: String((r && r.message) || "").slice(0, 200),
      status,
      createdAt: String((r && r.createdAt) || now()),
      updatedAt: String((r && r.updatedAt) || now()),
      resolvedAt: String((r && r.resolvedAt) || ""),
      resolvedBy: String((r && r.resolvedBy) || "")
    });
  }
  db.friendRequests = normalizedRequests;

  const normalizedChats = [];
  for (const m of db.chatMessages) {
    const fromUserId = String((m && m.fromUserId) || "").trim();
    const toUserId = String((m && m.toUserId) || "").trim();
    const text = String((m && m.text) || "").trim();
    if (!fromUserId || !toUserId || fromUserId === toUserId) continue;
    if (!userIds.has(fromUserId) || !userIds.has(toUserId)) continue;
    if (!text) continue;
    normalizedChats.push({
      id: String((m && m.id) || ("cm_" + crypto.randomBytes(10).toString("hex"))),
      fromUserId,
      toUserId,
      text: text.slice(0, 500),
      createdAt: String((m && m.createdAt) || now()),
      readBy: Array.isArray(m && m.readBy)
        ? Array.from(new Set(m.readBy.map((x) => String(x || "").trim()).filter(Boolean)))
        : [fromUserId]
    });
  }
  db.chatMessages = normalizedChats;
}

function load() {
  ensure();
  const db = JSON.parse(fs.readFileSync(DB, "utf8") || "{}");
  db.users = Array.isArray(db.users) ? db.users : [];
  db.sessions = Array.isArray(db.sessions) ? db.sessions : [];
  db.states = db.states && typeof db.states === "object" ? db.states : {};
  db.saves = db.saves && typeof db.saves === "object" ? db.saves : {};
  const t = Date.now();
  db.sessions = db.sessions.filter((s) => Number((s && s.expiresAt) || 0) > t);

  normalizeSocial(db);
  return db;
}

function save(db) {
  ensure();
  const tmp = DB + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB);
}
const SAVE_SLOTS = new Set(["slot1", "slot2", "slot3", "auto", "0", "1", "2", "3"]);

function ensureUserSaves(db, userId) {
  if (!db.saves[userId] || typeof db.saves[userId] !== "object") {
    db.saves[userId] = { slot1: null, slot2: null, slot3: null, auto: null };
  }
  for (const slot of SAVE_SLOTS) {
    if (!(slot in db.saves[userId])) db.saves[userId][slot] = null;
  }
  return db.saves[userId];
}
function normalizeSlot(slotRaw) {
  const s = String(slotRaw || "").trim();
  if (s === "0" || s === "auto") return "auto";
  if (s === "1" || s === "slot1") return "slot1";
  if (s === "2" || s === "slot2") return "slot2";
  if (s === "3" || s === "slot3") return "slot3";
  return "";
}
function hashScrypt(pass, saltHex) {
  return crypto.scryptSync(pass, Buffer.from(saltHex, "hex"), 64).toString("hex");
}

function hashSha256(pass) {
  return crypto.createHash("sha256").update(String(pass)).digest("hex");
}

function hashLegacyFallback(text) {
  let h = 0;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    h = (h << 5) - h + s.charCodeAt(i);
    h |= 0;
  }
  return "fallback_" + (h >>> 0).toString(16);
}

function getFriendIds(db, userId) {
  const out = [];
  for (const f of db.friendships) {
    if (f.a === userId) out.push(f.b);
    else if (f.b === userId) out.push(f.a);
  }
  return Array.from(new Set(out));
}

function areFriends(db, a, b) {
  if (!a || !b || a === b) return false;
  const x = a < b ? a : b;
  const y = a < b ? b : a;
  return db.friendships.some((f) => f.a === x && f.b === y);
}

function findFriendship(db, a, b) {
  const x = a < b ? a : b;
  const y = a < b ? b : a;
  return db.friendships.find((f) => f.a === x && f.b === y) || null;
}

function addFriendship(db, a, b) {
  if (areFriends(db, a, b)) return false;
  const x = a < b ? a : b;
  const y = a < b ? b : a;
  db.friendships.push({
    id: "f_" + crypto.randomBytes(10).toString("hex"),
    a: x,
    b: y,
    createdAt: now()
  });
  return true;
}

function convKey(a, b) {
  const x = a < b ? a : b;
  const y = a < b ? b : a;
  return x + "::" + y;
}

function canChat(db, a, b) {
  return areFriends(db, a, b);
}

function markConversationRead(db, meId, withUserId) {
  for (const m of db.chatMessages) {
    const hit =
      (m.fromUserId === meId && m.toUserId === withUserId) ||
      (m.fromUserId === withUserId && m.toUserId === meId);
    if (!hit) continue;
    const readBy = Array.isArray(m.readBy) ? m.readBy : [];
    if (!readBy.includes(meId)) readBy.push(meId);
    m.readBy = readBy;
  }
}

function userById(db, userId) {
  return db.users.find((u) => u.id === userId) || null;
}

function userByAccount(db, account) {
  const k = String(account || "").trim().toLowerCase();
  return db.users.find(
    (x) => String(x.username || "").toLowerCase() === k || String(x.email || "").toLowerCase() === k
  );
}

function pub(u, db) {
  const out = {
    id: u.id,
    uid: u.id,
    username: u.username,
    email: u.email || "",
    createdAt: u.createdAt
  };
  if (db) out.friendCount = getFriendIds(db, u.id).length;
  return out;
}

function bearer(req) {
  const a = String(req.headers.authorization || "");
  return a.startsWith("Bearer ") ? a.slice(7).trim() : "";
}

function normalizeUser(u) {
  if (!u.hashType) {
    if ((u.passwordHash || "").startsWith("fallback_")) u.hashType = "legacy_fallback";
    else if ((u.salt || "") && u.passwordHash) u.hashType = "scrypt";
    else u.hashType = "legacy_sha256";
  }
  return u;
}

function verifyAndMaybeUpgrade(user, password) {
  normalizeUser(user);
  const pass = String(password || "");

  if (user.hashType === "scrypt") return hashScrypt(pass, user.salt || "") === user.passwordHash;

  if (user.hashType === "legacy_fallback") {
    if (hashLegacyFallback(pass) !== user.passwordHash) return false;
    const salt = crypto.randomBytes(16).toString("hex");
    user.salt = salt;
    user.passwordHash = hashScrypt(pass, salt);
    user.hashType = "scrypt";
    return true;
  }

  if (user.hashType === "legacy_sha256") {
    if (hashSha256(pass) !== user.passwordHash) return false;
    const salt = crypto.randomBytes(16).toString("hex");
    user.salt = salt;
    user.passwordHash = hashScrypt(pass, salt);
    user.hashType = "scrypt";
    return true;
  }

  return false;
}

function auth(req, res, next) {
  const token = bearer(req);
  if (!token) return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });

  const db = load();
  const s = db.sessions.find((x) => x.token === token);
  if (!s) {
    save(db);
    return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
  }

  const u = db.users.find((x) => x.id === s.userId);
  if (!u) {
    db.sessions = db.sessions.filter((x) => x.token !== token);
    save(db);
    return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
  }

  req.token = token;
  req.user = u;
  req.db = db;
  next();
}

function requestRelation(db, fromUserId, toUserId) {
  return db.friendRequests.find(
    (r) => r.fromUserId === fromUserId && r.toUserId === toUserId && r.status === "PENDING"
  ) || null;
}

function acceptFriendRequest(db, reqRow, operatorId) {
  if (!reqRow || reqRow.status !== "PENDING") return { ok: false, error: "REQUEST_NOT_PENDING" };
  if (reqRow.toUserId !== operatorId) return { ok: false, error: "FORBIDDEN" };

  const fromUser = userById(db, reqRow.fromUserId);
  const toUser = userById(db, reqRow.toUserId);
  if (!fromUser || !toUser) return { ok: false, error: "USER_NOT_FOUND" };

  if (getFriendIds(db, fromUser.id).length >= MAX_FRIENDS) return { ok: false, error: "FRIEND_LIMIT_TARGET" };
  if (getFriendIds(db, toUser.id).length >= MAX_FRIENDS) return { ok: false, error: "FRIEND_LIMIT_SELF" };

  addFriendship(db, fromUser.id, toUser.id);
  reqRow.status = "ACCEPTED";
  reqRow.updatedAt = now();
  reqRow.resolvedAt = reqRow.updatedAt;
  reqRow.resolvedBy = operatorId;

  return { ok: true, fromUser, toUser };
}

app.get("/api/health", (_q, r) => r.json({ ok: true, time: now() }));

app.post("/api/migrate/local-users", (req, res) => {
  try {
    const arr = Array.isArray(req.body?.users) ? req.body.users : [];
    if (!arr.length) return res.json({ ok: true, created: 0, skipped: 0 });

    const db = load();
    let created = 0;
    let skipped = 0;

    for (const row of arr.slice(0, 500)) {
      const username = String(row?.username || "").trim();
      const email = String(row?.email || "").trim().toLowerCase();
      const passwordHash = String(row?.passwordHash || "").trim();
      const createdAt = String(row?.createdAt || now());
      const legacyId = String(row?.id || "").trim();

      if (!USER_RE.test(username) || !passwordHash) {
        skipped++;
        continue;
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        skipped++;
        continue;
      }

      const unameLower = username.toLowerCase();
      if (
        db.users.some(
          (u) => String(u.username || "").toLowerCase() === unameLower || (email && String(u.email || "").toLowerCase() === email)
        )
      ) {
        skipped++;
        continue;
      }

      const id = legacyId && !db.users.some((u) => u.id === legacyId)
        ? legacyId
        : "u_" + crypto.randomBytes(10).toString("hex");

      const hashType = passwordHash.startsWith("fallback_") ? "legacy_fallback" : "legacy_sha256";
      db.users.push({ id, username, email, passwordHash, hashType, salt: "", createdAt });
      created++;
    }

    save(db);
    res.json({ ok: true, created, skipped });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.post("/api/auth/register", (req, res) => {
  try {
    const username = String(req.body?.username || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");

    if (!USER_RE.test(username)) return res.status(400).json({ ok: false, error: "INVALID_USERNAME" });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: "INVALID_EMAIL" });
    if (password.length < 6) return res.status(400).json({ ok: false, error: "PASSWORD_TOO_SHORT" });

    const db = load();
    const ul = username.toLowerCase();
    if (db.users.some((u) => String(u.username || "").toLowerCase() === ul)) {
      return res.status(409).json({ ok: false, error: "USERNAME_EXISTS" });
    }
    if (email && db.users.some((u) => String(u.email || "").toLowerCase() === email)) {
      return res.status(409).json({ ok: false, error: "EMAIL_EXISTS" });
    }

    const salt = crypto.randomBytes(16).toString("hex");
    const u = {
      id: "u_" + crypto.randomBytes(10).toString("hex"),
      username,
      email,
      salt,
      passwordHash: hashScrypt(password, salt),
      hashType: "scrypt",
      createdAt: now()
    };
    db.users.push(u);
    save(db);

    res.json({ ok: true, user: pub(u, db) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.post("/api/auth/login", (req, res) => {
  try {
    const account = String(req.body?.account || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    if (!account || !password) return res.status(400).json({ ok: false, error: "MISSING_CREDENTIALS" });

    const db = load();
    const u = userByAccount(db, account);
    if (!u) return res.status(401).json({ ok: false, error: "ACCOUNT_NOT_FOUND" });

    if (!verifyAndMaybeUpgrade(u, password)) return res.status(401).json({ ok: false, error: "INVALID_PASSWORD" });

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
    db.sessions.push({ token, userId: u.id, createdAt: now(), expiresAt });
    save(db);

    res.json({ ok: true, token, expiresAt, user: pub(u, db) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.get("/api/auth/me", auth, (req, res) => {
  res.json({ ok: true, user: pub(req.user, req.db) });
});

app.post("/api/auth/logout", auth, (req, res) => {
  const db = load();
  db.sessions = db.sessions.filter((x) => x.token !== req.token);
  save(db);
  res.json({ ok: true });
});

app.get("/api/state", auth, (req, res) => {
  const db = load();
  const row = db.states[req.user.id] || null;
  res.json({ ok: true, state: row ? row.state : null, updatedAt: row ? row.updatedAt : null });
});

app.put("/api/state", auth, (req, res) => {
  try {
    const state = req.body?.state;
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      return res.status(400).json({ ok: false, error: "INVALID_STATE" });
    }

    const db = load();
    db.states[req.user.id] = { state, updatedAt: now() };
    save(db);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.get("/api/users/search", auth, (req, res) => {
  try {
    const q = String(req.query.q || "").trim().toLowerCase();
    const qCompact = q.replace(/^u_/, "");
    if (!q) return res.json({ ok: true, users: [] });

    const db = load();
    const meId = req.user.id;
    const myFriendIds = new Set(getFriendIds(db, meId));
    const sentPending = new Set(
      db.friendRequests.filter((r) => r.fromUserId === meId && r.status === "PENDING").map((r) => r.toUserId)
    );
    const recvPending = new Set(
      db.friendRequests.filter((r) => r.toUserId === meId && r.status === "PENDING").map((r) => r.fromUserId)
    );

    const users = db.users
      .filter((u) => u.id !== meId)
      .filter((u) => {
        const uid = String(u.id || "").toLowerCase();
        const uidCompact = uid.replace(/^u_/, "");
        const idHit = uid.includes(q) || uidCompact.includes(qCompact);
        const nameHit = String(u.username || "").toLowerCase().includes(q);
        return idHit || nameHit;
      })
      .slice(0, 20)
      .map((u) => {
        let relation = "none";
        if (myFriendIds.has(u.id)) relation = "friend";
        else if (sentPending.has(u.id)) relation = "pending_sent";
        else if (recvPending.has(u.id)) relation = "pending_received";

        return {
          id: u.id,
          uid: u.id,
          username: u.username,
          createdAt: u.createdAt,
          relation
        };
      });

    res.json({
      ok: true,
      users,
      limit: MAX_FRIENDS,
      friendCount: myFriendIds.size
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});
app.get("/api/rankings", auth, (req, res) => {
  try {
    const db = load();

    const items = db.users.map((u) => {
      const row = db.states[u.id];
      const st = row && row.state ? row.state : {};
      const su = st.user || {};

      const level = Number(su.level || 0);
      const exp = Number(su.exp || 0);

      return {
        userId: u.id,
        uid: u.id,
        username: u.username || "用户",
        level,
        exp,
        updatedAt: row ? row.updatedAt : ""
      };
    });

    // 排序：先 level，再 exp，再更新时间
    items.sort((a, b) => {
      if (b.level !== a.level) return b.level - a.level;
      if (b.exp !== a.exp) return b.exp - a.exp;
      return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });

    res.json({
      ok: true,
      items: items.slice(0, 100)
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});
app.get("/api/friends", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;
    const friendIds = getFriendIds(db, meId);

    const friends = friendIds
      .map((fid) => {
        const u = userById(db, fid);
        if (!u) return null;
        const f = findFriendship(db, meId, fid);
        return {
          id: u.id,
          uid: u.id,
          username: u.username,
          createdAt: u.createdAt,
          since: f ? f.createdAt : ""
        };
      })
      .filter(Boolean)
      .sort((a, b) => String(b.since || "").localeCompare(String(a.since || "")));

    const pendingReceived = db.friendRequests
      .filter((r) => r.toUserId === meId && r.status === "PENDING")
      .map((r) => {
        const from = userById(db, r.fromUserId);
        return {
          id: r.id,
          fromUser: from ? { id: from.id, uid: from.id, username: from.username } : { id: r.fromUserId, uid: r.fromUserId, username: "Unknown" },
          message: r.message || "",
          createdAt: r.createdAt
        };
      })
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

    const pendingSent = db.friendRequests
      .filter((r) => r.fromUserId === meId && r.status === "PENDING")
      .map((r) => {
        const to = userById(db, r.toUserId);
        return {
          id: r.id,
          toUser: to ? { id: to.id, uid: to.id, username: to.username } : { id: r.toUserId, uid: r.toUserId, username: "Unknown" },
          message: r.message || "",
          createdAt: r.createdAt
        };
      })
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

    res.json({
      ok: true,
      limit: MAX_FRIENDS,
      friends,
      friendCount: friends.length,
      pendingReceived,
      pendingSent
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.post("/api/friends/request", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;

    const rawTarget = String(req.body?.targetUserId || req.body?.target || "").trim();
    const targetKey = rawTarget.toLowerCase();
    const targetCompact = targetKey.replace(/^u_/, "");
    const target = db.users.find((u) => {
      const uid = String(u.id || "").toLowerCase();
      const uidCompact = uid.replace(/^u_/, "");
      const name = String(u.username || "").toLowerCase();
      return uid === targetKey || uidCompact === targetCompact || name === targetKey;
    });

    if (!target) return res.status(404).json({ ok: false, error: "TARGET_NOT_FOUND" });
    if (target.id === meId) return res.status(400).json({ ok: false, error: "CANNOT_ADD_SELF" });

    if (areFriends(db, meId, target.id)) return res.status(409).json({ ok: false, error: "ALREADY_FRIENDS" });

    if (getFriendIds(db, meId).length >= MAX_FRIENDS) {
      return res.status(409).json({ ok: false, error: "FRIEND_LIMIT_SELF" });
    }
    if (getFriendIds(db, target.id).length >= MAX_FRIENDS) {
      return res.status(409).json({ ok: false, error: "FRIEND_LIMIT_TARGET" });
    }

    const samePending = requestRelation(db, meId, target.id);
    if (samePending) return res.status(409).json({ ok: false, error: "REQUEST_ALREADY_SENT" });

    const reversePending = requestRelation(db, target.id, meId);
    if (reversePending) {
      const accepted = acceptFriendRequest(db, reversePending, meId);
      if (!accepted.ok) return res.status(409).json({ ok: false, error: accepted.error });
      save(db);
      return res.json({
        ok: true,
        autoAccepted: true,
        friend: { id: target.id, uid: target.id, username: target.username }
      });
    }

    const message = String(req.body?.message || "").trim().slice(0, 200);
    const reqRow = {
      id: "fr_" + crypto.randomBytes(10).toString("hex"),
      fromUserId: meId,
      toUserId: target.id,
      message,
      status: "PENDING",
      createdAt: now(),
      updatedAt: now(),
      resolvedAt: "",
      resolvedBy: ""
    };

    db.friendRequests.push(reqRow);
    save(db);

    res.json({
      ok: true,
      request: {
        id: reqRow.id,
        toUser: { id: target.id, uid: target.id, username: target.username },
        createdAt: reqRow.createdAt
      }
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.get("/api/messages", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;

    const items = db.friendRequests
      .filter((r) => r.toUserId === meId)
      .sort((a, b) => {
        if (a.status === "PENDING" && b.status !== "PENDING") return -1;
        if (a.status !== "PENDING" && b.status === "PENDING") return 1;
        return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
      })
      .map((r) => {
        const from = userById(db, r.fromUserId);
        const fromName = from ? from.username : r.fromUserId;
        return {
          id: r.id,
          type: "FRIEND_REQUEST",
          status: r.status,
          message: r.message || `${fromName} 请求添加你为好友`,
          fromUser: from ? { id: from.id, uid: from.id, username: from.username } : { id: r.fromUserId, uid: r.fromUserId, username: fromName },
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          resolvedAt: r.resolvedAt || ""
        };
      });

    res.json({
      ok: true,
      unreadCount: items.filter((x) => x.status === "PENDING").length,
      items
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.post("/api/messages/:id/accept", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;
    const id = String(req.params.id || "").trim();

    const row = db.friendRequests.find((r) => r.id === id);
    if (!row || row.toUserId !== meId) return res.status(404).json({ ok: false, error: "MESSAGE_NOT_FOUND" });

    const accepted = acceptFriendRequest(db, row, meId);
    if (!accepted.ok) return res.status(409).json({ ok: false, error: accepted.error });

    save(db);
    res.json({
      ok: true,
      friend: { id: accepted.fromUser.id, uid: accepted.fromUser.id, username: accepted.fromUser.username }
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.post("/api/messages/:id/reject", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;
    const id = String(req.params.id || "").trim();

    const row = db.friendRequests.find((r) => r.id === id);
    if (!row || row.toUserId !== meId) return res.status(404).json({ ok: false, error: "MESSAGE_NOT_FOUND" });
    if (row.status !== "PENDING") return res.status(409).json({ ok: false, error: "REQUEST_NOT_PENDING" });

    row.status = "REJECTED";
    row.updatedAt = now();
    row.resolvedAt = row.updatedAt;
    row.resolvedBy = meId;

    save(db);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.get("/api/chat/conversations", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;
    const friendIds = getFriendIds(db, meId);

    const conv = new Map();
    for (const fid of friendIds) {
      const u = userById(db, fid);
      if (!u) continue;
      conv.set(convKey(meId, fid), {
        withUser: { id: u.id, uid: u.id, username: u.username },
        lastMessage: "",
        lastFromMe: false,
        lastAt: "",
        unreadCount: 0
      });
    }

    const msgs = Array.isArray(db.chatMessages) ? db.chatMessages.slice() : [];
    msgs.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

    for (const m of msgs) {
      const hit = m.fromUserId === meId || m.toUserId === meId;
      if (!hit) continue;
      const otherId = m.fromUserId === meId ? m.toUserId : m.fromUserId;
      if (!friendIds.includes(otherId)) continue;
      const key = convKey(meId, otherId);
      if (!conv.has(key)) continue;
      const c = conv.get(key);
      c.lastMessage = String(m.text || "");
      c.lastAt = String(m.createdAt || "");
      c.lastFromMe = m.fromUserId === meId;
      const readBy = Array.isArray(m.readBy) ? m.readBy : [];
      if (m.toUserId === meId && !readBy.includes(meId)) c.unreadCount += 1;
    }

    const conversations = Array.from(conv.values()).sort((a, b) => {
      const ka = String(a.lastAt || "");
      const kb = String(b.lastAt || "");
      if (ka !== kb) return kb.localeCompare(ka);
      return String(a.withUser.username || "").localeCompare(String(b.withUser.username || ""));
    });

    res.json({ ok: true, conversations });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.get("/api/chat/messages", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;
    const withUserId = String(req.query.userId || "").trim();
    if (!withUserId) return res.status(400).json({ ok: false, error: "MISSING_USER" });
    if (!canChat(db, meId, withUserId)) return res.status(403).json({ ok: false, error: "NOT_FRIENDS" });

    const withUser = userById(db, withUserId);
    if (!withUser) return res.status(404).json({ ok: false, error: "USER_NOT_FOUND" });

    const messages = db.chatMessages
      .filter((m) =>
        (m.fromUserId === meId && m.toUserId === withUserId) ||
        (m.fromUserId === withUserId && m.toUserId === meId)
      )
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")))
      .map((m) => ({
        id: m.id,
        fromUserId: m.fromUserId,
        toUserId: m.toUserId,
        text: m.text,
        createdAt: m.createdAt
      }));

    markConversationRead(db, meId, withUserId);
    save(db);

    res.json({
      ok: true,
      withUser: { id: withUser.id, uid: withUser.id, username: withUser.username },
      messages
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// ===== 聊天文件上传接口（新增）=====
app.post("/api/chat/upload", auth, upload.single("file"), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: "NO_FILE" });

    const originalName = fixFilename(req.file.originalname);
    const fileUrl = `/api/chat/file/${encodeURIComponent(req.file.filename)}`;

    res.json({
      ok: true,
      file: {
        name: originalName,
        size: req.file.size,
        mime: req.file.mimetype,
        url: fileUrl
      }
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "UPLOAD_FAILED" });
  }
});

app.get("/api/chat/file/:name", auth, (req, res) => {
  try {
    const name = path.basename(String(req.params.name || "").trim());
    if (!name) return res.status(400).json({ ok: false, error: "BAD_FILE" });

    const filePath = path.join(CHAT_UPLOAD_DIR, name);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ ok: false, error: "FILE_NOT_FOUND" });
    }

    const idx1 = name.indexOf("_");
    const idx2 = name.indexOf("_", idx1 + 1);
    const downloadName = idx2 > -1 ? name.slice(idx2 + 1) : name;

    res.setHeader(
      "Content-Disposition",
      `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
    );
    res.setHeader("Content-Type", "application/octet-stream");
    res.sendFile(filePath);
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "DOWNLOAD_FAILED" });
  }
});
app.post("/api/chat/messages", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;
    const toUserId = String(req.body?.toUserId || "").trim();
    const text = String(req.body?.text || "").trim();

    if (!toUserId) return res.status(400).json({ ok: false, error: "MISSING_USER" });
    if (!text) return res.status(400).json({ ok: false, error: "EMPTY_TEXT" });
    if (!canChat(db, meId, toUserId)) return res.status(403).json({ ok: false, error: "NOT_FRIENDS" });

    const toUser = userById(db, toUserId);
    if (!toUser) return res.status(404).json({ ok: false, error: "USER_NOT_FOUND" });

    const row = {
      id: "cm_" + crypto.randomBytes(10).toString("hex"),
      fromUserId: meId,
      toUserId,
      text: text.slice(0, 500),
      createdAt: now(),
      readBy: [meId]
    };

    db.chatMessages.push(row);
    save(db);

    res.json({ ok: true, message: row });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.post("/api/chat/read", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;
    const withUserId = String(req.body?.withUserId || "").trim();
    if (!withUserId) return res.status(400).json({ ok: false, error: "MISSING_USER" });
    if (!canChat(db, meId, withUserId)) return res.status(403).json({ ok: false, error: "NOT_FRIENDS" });

    markConversationRead(db, meId, withUserId);
    save(db);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.get("/api/chat/unread-count", auth, (req, res) => {
  try {
    const db = load();
    const meId = req.user.id;
    const unread = db.chatMessages.filter((m) => {
      if (m.toUserId !== meId) return false;
      const readBy = Array.isArray(m.readBy) ? m.readBy : [];
      return !readBy.includes(meId);
    }).length;
    res.json({ ok: true, unreadCount: unread });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});
app.get("/api/saves", auth, (req, res) => {
  try {
    const db = load();
    const saves = ensureUserSaves(db, req.user.id);
    const slots = {
      slot1: saves.slot1 || null,
      slot2: saves.slot2 || null,
      slot3: saves.slot3 || null,
      auto: saves.auto || null
    };
    res.json({ ok: true, slots, saves });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.get("/api/saves/:slot", auth, (req, res) => {
  try {
    const slot = normalizeSlot(req.params.slot);
    if (!slot) return res.status(400).json({ ok: false, error: "INVALID_SLOT" });

    const db = load();
    const saves = ensureUserSaves(db, req.user.id);
    res.json({ ok: true, slot, data: saves[slot] || null, state: saves[slot] ? saves[slot].state || null : null });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.put("/api/saves/:slot", auth, (req, res) => {
  try {
    const slot = normalizeSlot(req.params.slot);
    if (!slot) return res.status(400).json({ ok: false, error: "INVALID_SLOT" });

    const incomingState = req.body?.state;
    const incomingData = req.body?.data;

    let stateObj = null;
    if (incomingState && typeof incomingState === "object" && !Array.isArray(incomingState)) {
      stateObj = incomingState;
    } else if (incomingData && typeof incomingData === "object" && !Array.isArray(incomingData)) {
      stateObj = (incomingData.state && typeof incomingData.state === "object" && !Array.isArray(incomingData.state))
        ? incomingData.state
        : incomingData;
    }

    if (!stateObj) {
      return res.status(400).json({ ok: false, error: "INVALID_SAVE_DATA" });
    }

    const meta = {
      savedAt: now(),
      globalWeek: Number(stateObj.globalWeek || 0),
      term: Number(stateObj.term || 0),
      weekInTerm: Number(stateObj.weekInTerm || 0),
      money: Number(stateObj.money || 0)
    };

    const db = load();
    const saves = ensureUserSaves(db, req.user.id);
    saves[slot] = { meta, state: stateObj };
    save(db);

    res.json({ ok: true, slot, meta });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.delete("/api/saves/:slot", auth, (req, res) => {
  try {
    const slot = normalizeSlot(req.params.slot);
    if (!slot) return res.status(400).json({ ok: false, error: "INVALID_SLOT" });

    const db = load();
    const saves = ensureUserSaves(db, req.user.id);
    saves[slot] = null;
    save(db);

    res.json({ ok: true, slot });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});
// ===== 单NPC（室友B）聊天：数据结构工具 =====
function ensureNpcChats(db) {
  db.npcChats = db.npcChats && typeof db.npcChats === "object" ? db.npcChats : {};
}
function getUserNpcChats(db, userId) {
  ensureNpcChats(db);
  if (!db.npcChats[userId] || typeof db.npcChats[userId] !== "object") {
    db.npcChats[userId] = {};
  }
  return db.npcChats[userId];
}

// ===== 调用 Responses API =====
async function callResponses(systemPrompt, history, userText) {
  const base = String(process.env.LLM_BASE_URL || "").trim().replace(/\/+$/, "");
  const key = String(process.env.LLM_API_KEY || "").trim();
  const model = String(process.env.LLM_MODEL || "gpt-4o-mini").trim();

  if (!base || !key) throw new Error("LLM_NOT_CONFIGURED");

  const messages = [
    { role: "system", content: systemPrompt },
    ...history.map((m) => ({
      role: m.role === "npc" ? "assistant" : "user",
      content: String(m.text || "")
    })),
    { role: "user", content: userText }
  ];

  const resp = await axios.post(
    `${base}/chat/completions`,
    {
      model,
      messages,
      temperature: 0.9
    },
    {
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json"
      },
      timeout: 30000
    }
  );

  const text = String(resp?.data?.choices?.[0]?.message?.content || "").trim();
  return text;
}

// ===== GET: 读取室友B聊天记录 =====
app.get("/api/npc-chat/roommateB/messages", auth, (req, res) => {
  try {
    const db = load();
    const userChats = getUserNpcChats(db, req.user.id);
    const arr = Array.isArray(userChats.roommateB) ? userChats.roommateB : [];
    res.json({
      ok: true,
      npc: { id: "roommateB", name: "室友B（游戏宅）" },
      messages: arr
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// ===== POST: 发消息给室友B并获取AI回复 =====
app.post("/api/npc-chat/roommateB/messages", auth, async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    if (!text) return res.status(400).json({ ok: false, error: "EMPTY_TEXT" });

    const db = load();
    const stateRow = db.states[req.user.id] || null;
    const st = stateRow && stateRow.state ? stateRow.state : {};

    const userChats = getUserNpcChats(db, req.user.id);
    const history = Array.isArray(userChats.roommateB) ? userChats.roommateB : [];

    const systemPrompt =
      "你是室友B（游戏宅），中国大学男生。语气轻松幽默，偶尔用游戏梗，但不过火。"
      + "你在校园模拟器里和玩家聊天。"
      + "规则：1) 尽量简短，优先60字内；2) 不要编造系统功能；3) 不要输出危险内容。"
      + ` 玩家状态：学业${Number(st.study || 0)}，社交${Number(st.social || 0)}，体质${Number(st.vitality || 0)}，心态${Number(st.mood || 0)}，金钱${Number(st.money || 0)}。`;

    let reply = "";
    try {
      reply = await callResponses(systemPrompt, history.slice(-10), text);
    } catch (err) {
      console.error("LLM_CALL_FAIL:", err?.response?.status, err?.response?.data || err.message || err);
      reply = "我这边网络波动了下，但我在！你刚刚说得挺有意思，继续聊～";
    }

    const userMsg = {
      id: "ncm_" + crypto.randomBytes(8).toString("hex"),
      role: "user",
      text: text.slice(0, 500),
      createdAt: now()
    };
    const npcMsg = {
      id: "ncm_" + crypto.randomBytes(8).toString("hex"),
      role: "npc",
      text: (reply || "我刚刚卡了一下网，再说一遍？").slice(0, 500),
      createdAt: now()
    };

    userChats.roommateB = [...history, userMsg, npcMsg].slice(-100);
    save(db);

    res.json({
      ok: true,
      npc: { id: "roommateB", name: "室友B（游戏宅）" },
      userMessage: userMsg,
      npcMessage: npcMsg
    });
  } catch (e) {
    console.error(e?.response?.data || e);
    res.status(500).json({ ok: false, error: "NPC_CHAT_FAILED" });
  }
});
// ===== 账号完整备份（导出/导入）=====
app.get("/api/backup/export", auth, (req, res) => {
  try {
    const db = load();
    const uid = req.user.id;
    const saves = ensureUserSaves(db, uid);

    const friendIds = new Set(getFriendIds(db, uid));

    const backup = {
      version: "campus-backup-v1",
      exportedAt: now(),
      app: "campus-simulator",
      user: {
        id: req.user.id,
        username: req.user.username || "",
        email: req.user.email || ""
      },
      // 当前游戏进行中的state（/api/state）
      state: db.states[uid] || null,
      // 4个云存档槽
      saves: {
        slot1: saves.slot1 || null,
        slot2: saves.slot2 || null,
        slot3: saves.slot3 || null,
        auto: saves.auto || null
      },
      // 可选：社交和聊天（仅当前用户相关）
      social: {
        friendships: db.friendships.filter(f => f.a === uid || f.b === uid),
        friendRequests: db.friendRequests.filter(r => r.fromUserId === uid || r.toUserId === uid),
        chatMessages: db.chatMessages.filter(m => m.fromUserId === uid || m.toUserId === uid),
      },
      // 可选：NPC聊天
      npcChats: (db.npcChats && db.npcChats[uid]) ? db.npcChats[uid] : {}
    };

    res.json({ ok: true, backup });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

app.post("/api/backup/import", auth, (req, res) => {
  try {
    const payload = req.body || {};
    const backup = payload.backup || payload; // 兼容直接传backup对象
    const rawSize = Buffer.byteLength(JSON.stringify(backup || {}), "utf8");
    if (rawSize > 2 * 1024 * 1024) {
      return res.status(400).json({ ok: false, error: "BACKUP_TOO_LARGE" });
    }
    if (!backup || typeof backup !== "object" || Array.isArray(backup)) {
      return res.status(400).json({ ok: false, error: "INVALID_BACKUP" });
    }

    const db = load();
    const uid = req.user.id;
    const saves = ensureUserSaves(db, uid);

    // 1) 导入当前state
    if (backup.state && backup.state.state && typeof backup.state.state === "object" && !Array.isArray(backup.state.state)) {
      db.states[uid] = {
        state: backup.state.state,
        updatedAt: now()
      };
    }

    // 2) 导入4个存档槽
    const bs = backup.saves || {};
    ["slot1", "slot2", "slot3", "auto"].forEach(slot => {
      const row = bs[slot];
      if (row === null) {
        saves[slot] = null;
        return;
      }
      if (row && typeof row === "object" && row.state && typeof row.state === "object" && !Array.isArray(row.state)) {
        saves[slot] = {
          meta: Object.assign({
            savedAt: now(),
            globalWeek: Number(row.state.globalWeek || 0),
            term: Number(row.state.term || 0),
            weekInTerm: Number(row.state.weekInTerm || 0),
            money: Number(row.state.money || 0)
          }, (row.meta && typeof row.meta === "object") ? row.meta : {}),
          state: row.state
        };
      }
    });

    // 3) 可选导入NPC聊天（只覆盖自己的）
    if (backup.npcChats && typeof backup.npcChats === "object" && !Array.isArray(backup.npcChats)) {
      ensureNpcChats(db);
      db.npcChats[uid] = backup.npcChats;
    }

    // 4) 可选导入社交数据（只导入与自己有关）
    //    为防止污染，这里采用“替换自己相关记录”的方式
    if (backup.social && typeof backup.social === "object") {
      // friendships
      if (Array.isArray(backup.social.friendships)) {
        db.friendships = db.friendships.filter(f => !(f.a === uid || f.b === uid));
        for (const f of backup.social.friendships) {
          const a = String((f && f.a) || "").trim();
          const b = String((f && f.b) || "").trim();
          if (!a || !b || a === b) continue;
          if (a !== uid && b !== uid) continue;
          if (!userById(db, a) || !userById(db, b)) continue;
          const x = a < b ? a : b;
          const y = a < b ? b : a;
          if (!db.friendships.some(z => z.a === x && z.b === y)) {
            db.friendships.push({
              id: String((f && f.id) || ("f_" + crypto.randomBytes(10).toString("hex"))),
              a: x,
              b: y,
              createdAt: String((f && f.createdAt) || now())
            });
          }
        }
      }

      // friendRequests
      if (Array.isArray(backup.social.friendRequests)) {
        db.friendRequests = db.friendRequests.filter(r => !(r.fromUserId === uid || r.toUserId === uid));
        for (const r of backup.social.friendRequests) {
          const fromUserId = String((r && r.fromUserId) || "").trim();
          const toUserId = String((r && r.toUserId) || "").trim();
          if (!fromUserId || !toUserId || fromUserId === toUserId) continue;
          if (fromUserId !== uid && toUserId !== uid) continue;
          if (!userById(db, fromUserId) || !userById(db, toUserId)) continue;
          db.friendRequests.push({
            id: String((r && r.id) || ("fr_" + crypto.randomBytes(10).toString("hex"))),
            fromUserId,
            toUserId,
            message: String((r && r.message) || "").slice(0, 200),
            status: String((r && r.status) || "PENDING"),
            createdAt: String((r && r.createdAt) || now()),
            updatedAt: String((r && r.updatedAt) || now()),
            resolvedAt: String((r && r.resolvedAt) || ""),
            resolvedBy: String((r && r.resolvedBy) || "")
          });
        }
      }

      // chatMessages
      if (Array.isArray(backup.social.chatMessages)) {
        db.chatMessages = db.chatMessages.filter(m => !(m.fromUserId === uid || m.toUserId === uid));
        for (const m of backup.social.chatMessages) {
          const fromUserId = String((m && m.fromUserId) || "").trim();
          const toUserId = String((m && m.toUserId) || "").trim();
          const text = String((m && m.text) || "").trim();
          if (!fromUserId || !toUserId || !text || fromUserId === toUserId) continue;
          if (fromUserId !== uid && toUserId !== uid) continue;
          if (!userById(db, fromUserId) || !userById(db, toUserId)) continue;
          db.chatMessages.push({
            id: String((m && m.id) || ("cm_" + crypto.randomBytes(10).toString("hex"))),
            fromUserId,
            toUserId,
            text: text.slice(0, 500),
            createdAt: String((m && m.createdAt) || now()),
            readBy: Array.isArray(m && m.readBy) ? m.readBy.map(x => String(x || "")) : [fromUserId]
          });
        }
      }
    }

    normalizeSocial(db);
    save(db);

    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});
app.listen(PORT, "127.0.0.1", () => console.log("campussim backend on " + PORT));