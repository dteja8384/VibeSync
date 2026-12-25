const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const webpush = require('web-push');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 8e6 // Allow photo & voice note sharing up to 8MB
});

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');

app.use(express.json({ limit: '10mb' }));

const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : __dirname;

app.use(express.static(PUBLIC_DIR));

// ==========================================================
// PERSISTENT JSON STORAGE (No SQL required)
// ==========================================================
function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  let data = {
    users: {},
    codeToUserId: {},
    workspaces: {},
    statuses: {},        // code -> [{ id, text, image, bg, createdAt, viewers: [] }]
    callLogs: {},        // code -> [{ id, peerCode, peerName, direction, isVideo, status, time }]
    pushSubscriptions: {},
    vapidKeys: null
  };
  if (fs.existsSync(STORE_FILE)) {
    try {
      data = Object.assign(data, JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')));
    } catch (e) {}
  }
  if (!data.statuses) data.statuses = {};
  if (!data.callLogs) data.callLogs = {};
  if (!data.pushSubscriptions) data.pushSubscriptions = {};
  if (!data.vapidKeys) {
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      data.vapidKeys = {
        publicKey: process.env.VAPID_PUBLIC_KEY,
        privateKey: process.env.VAPID_PRIVATE_KEY
      };
    } else {
      data.vapidKeys = webpush.generateVAPIDKeys();
    }
    fs.writeFileSync(STORE_FILE, JSON.stringify(data, null, 2));
  }
  return data;
}

let store = ensureStore();
let saveTimer = null;

function persistStore() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));
    } catch (err) {
      console.error('Store write error:', err.message);
    }
  }, 150);
}

const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:support@vibesync.app';
webpush.setVapidDetails(VAPID_SUBJECT, store.vapidKeys.publicKey, store.vapidKeys.privateKey);

// ==========================================================
// HELPERS: PASSWORD HASHING & SIMPLE 6-DIGIT NUMERIC CODE
// ==========================================================
function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), s, 64).toString('hex');
  return `${s}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, key] = stored.split(':');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
}

// Clean, easy-to-remember 6-digit numeric Vibe Code (no capitals, no dashes!)
function generateNumericCode(userId) {
  const cleanId = userId.trim().toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < cleanId.length; i++) {
    h ^= cleanId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return String(100000 + (Math.abs(h) % 900000));
}

function normalizeCode(raw) {
  return String(raw || '').replace(/\D/g, '').slice(0, 6);
}

function getPairKey(codeA, codeB) {
  return [String(codeA), String(codeB)].sort().join('__');
}

function getOrCreateWorkspace(codeA, codeB) {
  const key = getPairKey(codeA, codeB);
  if (!store.workspaces[key]) {
    store.workspaces[key] = {
      messages: [],
      sheet: [
        ['', '', '', ''],
        ['', '', '', ''],
        ['', '', '', ''],
        ['Total', '=SUM(B1:B3)', '=SUM(C1:C3)', '']
      ],
      tasks: [],
      notes: ''
    };
    persistStore();
  }
  return { key, ws: store.workspaces[key] };
}

// Auto-save contact into BOTH users' chat lists on first message or call (just like WhatsApp!)
function autoSaveMutualContact(codeA, codeB) {
  const uidA = store.codeToUserId[codeA];
  const uidB = store.codeToUserId[codeB];
  if (!uidA || !uidB || codeA === codeB) return false;
  const userA = store.users[uidA];
  const userB = store.users[uidB];
  if (!userA || !userB) return false;

  let changed = false;
  if (!userA.connections.some(c => c.code === codeB)) {
    userA.connections.unshift({ code: codeB, nickname: '', pinned: false, color: userB.color });
    changed = true;
  }
  if (!userB.connections.some(c => c.code === codeA)) {
    userB.connections.unshift({ code: codeA, nickname: '', pinned: false, color: userA.color });
    changed = true;
  }
  if (changed) {
    persistStore();
    emitToCode(codeA, 'connections:refresh', {});
    emitToCode(codeB, 'connections:refresh', {});
  }
  return true;
}

function recordCallLog(ownerCode, peerCode, direction, isVideo, status) {
  const peerUid = store.codeToUserId[peerCode];
  const peer = peerUid ? store.users[peerUid] : null;
  if (!store.callLogs[ownerCode]) store.callLogs[ownerCode] = [];
  store.callLogs[ownerCode].unshift({
    id: Date.now() + Math.floor(Math.random() * 1000),
    peerCode,
    peerName: peer ? peer.name : peerCode,
    peerInitials: peer ? peer.initials : peerCode.slice(-2),
    peerColor: peer ? peer.color : 'from-emerald-500 to-teal-500',
    direction, // 'outgoing' | 'incoming'
    isVideo: !!isVideo,
    status,    // 'connected' | 'missed' | 'declined' | 'ringing'
    time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  });
  if (store.callLogs[ownerCode].length > 50) store.callLogs[ownerCode] = store.callLogs[ownerCode].slice(0, 50);
  persistStore();
}

const AVATAR_COLORS = [
  'from-emerald-500 to-teal-600',
  'from-indigo-500 to-violet-600',
  'from-rose-500 to-pink-600',
  'from-amber-500 to-orange-600',
  'from-sky-500 to-blue-600'
];

const onlineSockets = new Map();
const pendingCalls = new Map();

function emitToCode(code, event, payload) {
  const set = onlineSockets.get(String(code || ''));
  if (!set) return false;
  for (const sid of set) io.to(sid).emit(event, payload);
  return set.size > 0;
}

async function sendWebPushToCode(code, payload, ttlSeconds) {
  const subs = store.pushSubscriptions[String(code || '')] || [];
  if (!subs.length) return 0;
  let sentCount = 0;
  const alive = [];
  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: ttlSeconds || 45, urgency: 'high' });
      alive.push(sub);
      sentCount++;
    } catch (err) {
      if (err.statusCode !== 404 && err.statusCode !== 410) alive.push(sub);
    }
  }
  if (alive.length !== subs.length) {
    store.pushSubscriptions[String(code || '')] = alive;
    persistStore();
  }
  return sentCount;
}

function clearPendingCall(targetCode) {
  const entry = pendingCalls.get(String(targetCode || ''));
  if (entry && entry.timer) clearTimeout(entry.timer);
  pendingCalls.delete(String(targetCode || ''));
}

function getActiveStatuses(code) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const list = (store.statuses[code] || []).filter(s => s.createdAt > cutoff);
  if (list.length !== (store.statuses[code] || []).length) {
    store.statuses[code] = list;
    persistStore();
  }
  return list;
}

function sanitizeUser(u) {
  return {
    userId: u.userId,
    name: u.name,
    code: u.code,
    initials: u.initials,
    color: u.color,
    bio: u.bio || 'Hey there! I am using VibeSync.',
    myStatuses: getActiveStatuses(u.code),
    callLogs: store.callLogs[u.code] || [],
    connections: (u.connections || []).map(c => {
      const targetUid = store.codeToUserId[c.code];
      const target = targetUid ? store.users[targetUid] : null;
      const ws = store.workspaces[getPairKey(u.code, c.code)];
      const lastMsg = ws && ws.messages.length ? ws.messages[ws.messages.length - 1] : null;
      return {
        code: c.code,
        pinned: !!c.pinned,
        nickname: c.nickname || '',
        name: c.nickname || (target ? target.name : c.code),
        realName: target ? target.name : c.code,
        initials: target ? target.initials : c.code.slice(-2),
        color: target ? target.color : c.color || 'from-emerald-500 to-teal-600',
        bio: target ? target.bio : '',
        online: onlineSockets.has(c.code),
        statuses: getActiveStatuses(c.code),
        lastMessage: lastMsg ? (lastMsg.blur ? '👁️ Secret message' : lastMsg.type === 'image' ? '📷 Photo' : lastMsg.type === 'audio' ? '🎤 Voice note' : lastMsg.text) : '',
        lastTime: lastMsg ? lastMsg.time : ''
      };
    })
  };
}

// ==========================================================
// PUSH & CALL DECLINE ROUTES
// ==========================================================
app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: store.vapidKeys.publicKey });
});

app.post('/api/push/subscribe', (req, res) => {
  const code = normalizeCode(req.body.code);
  const subscription = req.body.subscription;
  if (!code || !subscription || !subscription.endpoint) {
    return res.status(400).json({ error: 'Valid code and push subscription required.' });
  }
  if (!store.pushSubscriptions[code]) store.pushSubscriptions[code] = [];
  if (!store.pushSubscriptions[code].some(s => s.endpoint === subscription.endpoint)) {
    store.pushSubscriptions[code].push(subscription);
    if (store.pushSubscriptions[code].length > 5) store.pushSubscriptions[code] = store.pushSubscriptions[code].slice(-5);
    persistStore();
  }
  res.json({ ok: true });
});

app.post('/api/call/decline', (req, res) => {
  const fromCode = normalizeCode(req.body.fromCode);
  const toCode = normalizeCode(req.body.toCode);
  if (fromCode) clearPendingCall(fromCode);
  if (toCode) emitToCode(toCode, 'call:declined', { fromCode });
  res.json({ ok: true });
});

// ==========================================================
// AUTH, CONTACTS & STATUS ROUTES
// ==========================================================
app.post('/api/signup', (req, res) => {
  const userId = String(req.body.userId || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const name = String(req.body.name || userId).trim();
  if (userId.length < 2 || password.length < 3) {
    return res.status(400).json({ error: 'User ID (min 2 chars) and Password (min 3 chars) required.' });
  }
  if (store.users[userId]) {
    return res.status(409).json({ error: 'User ID already exists. Please Sign In.' });
  }

  let code = generateNumericCode(userId);
  let tries = 1;
  while (store.codeToUserId[code]) {
    code = generateNumericCode(userId + tries);
    tries++;
  }

  const parts = name.split(/\s+/);
  const initials = ((parts[0]?.[0] || '') + (parts[1]?.[0] || parts[0]?.[1] || '')).toUpperCase() || 'VS';
  const color = AVATAR_COLORS[Object.keys(store.users).length % AVATAR_COLORS.length];

  const user = {
    userId, name, code, initials, color,
    bio: 'Hey there! Reach me on my 6-digit Vibe Code.',
    passwordHash: hashPassword(password),
    connections: []
  };
  store.users[userId] = user;
  store.codeToUserId[code] = userId;
  persistStore();
  res.json({ user: sanitizeUser(user) });
});

app.post('/api/signin', (req, res) => {
  const userId = String(req.body.userId || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const user = store.users[userId];
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid User ID or Password.' });
  }
  res.json({ user: sanitizeUser(user) });
});

app.get('/api/profile/:userId', (req, res) => {
  const user = store.users[String(req.params.userId || '').trim().toLowerCase()];
  if (!user) return res.status(404).json({ error: 'Account not found.' });
  res.json({ user: sanitizeUser(user) });
});

app.post('/api/connect', (req, res) => {
  const myUserId = String(req.body.userId || '').trim().toLowerCase();
  const targetCode = normalizeCode(req.body.code);
  const me = store.users[myUserId];
  if (!me) return res.status(404).json({ error: 'Please sign in again.' });
  if (targetCode.length !== 6) return res.status(400).json({ error: 'Enter a valid 6-digit code (e.g. 482915).' });
  if (targetCode === me.code) return res.status(400).json({ error: 'That is your own code!' });

  const targetUid = store.codeToUserId[targetCode];
  const target = targetUid ? store.users[targetUid] : null;
  if (!target) return res.status(404).json({ error: `No user found with code ${targetCode}.` });

  autoSaveMutualContact(me.code, target.code);
  const { ws } = getOrCreateWorkspace(me.code, target.code);
  res.json({ user: sanitizeUser(me), contactCode: target.code, workspace: ws });
});

app.post('/api/contact/rename', (req, res) => {
  const user = store.users[String(req.body.userId || '').trim().toLowerCase()];
  const code = normalizeCode(req.body.code);
  const nickname = String(req.body.nickname || '').trim().slice(0, 32);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const c = user.connections.find(x => x.code === code);
  if (c) { c.nickname = nickname; persistStore(); }
  res.json({ ok: true, user: sanitizeUser(user) });
});

app.post('/api/pin', (req, res) => {
  const user = store.users[String(req.body.userId || '').trim().toLowerCase()];
  const code = normalizeCode(req.body.code);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const c = user.connections.find(x => x.code === code);
  if (c) { c.pinned = !c.pinned; persistStore(); }
  res.json({ ok: true, pinned: c ? c.pinned : false });
});

// Post 24-hour Text or Photo Status
app.post('/api/status/post', (req, res) => {
  const user = store.users[String(req.body.userId || '').trim().toLowerCase()];
  if (!user) return res.status(404).json({ error: 'User not found' });
  const text = String(req.body.text || '').trim().slice(0, 220);
  const image = req.body.image ? String(req.body.image) : '';
  const bg = String(req.body.bg || 'linear-gradient(135deg,#059669,#4f46e5)');
  if (!text && !image) return res.status(400).json({ error: 'Write text or pick a photo.' });

  if (!store.statuses[user.code]) store.statuses[user.code] = [];
  const st = {
    id: Date.now(),
    text,
    image,
    bg,
    createdAt: Date.now(),
    timeLabel: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    viewers: []
  };
  store.statuses[user.code].push(st);
  if (store.statuses[user.code].length > 10) store.statuses[user.code] = store.statuses[user.code].slice(-10);
  persistStore();
  io.emit('status:updated', { code: user.code });
  res.json({ ok: true, statuses: getActiveStatuses(user.code) });
});

app.post('/api/status/view', (req, res) => {
  const ownerCode = normalizeCode(req.body.ownerCode);
  const viewerCode = normalizeCode(req.body.viewerCode);
  const statusId = Number(req.body.statusId);
  const list = store.statuses[ownerCode] || [];
  const st = list.find(s => s.id === statusId);
  if (st && viewerCode && viewerCode !== ownerCode && !st.viewers.includes(viewerCode)) {
    st.viewers.push(viewerCode);
    persistStore();
  }
  res.json({ ok: true, views: st ? st.viewers.length : 0 });
});

app.get('/api/workspace/:codeA/:codeB', (req, res) => {
  const { ws } = getOrCreateWorkspace(normalizeCode(req.params.codeA), normalizeCode(req.params.codeB));
  res.json({ workspace: ws });
});

// ==========================================================
// SOCKET.IO REAL-TIME CHAT, AUTO-SAVE, WEBRTC & PUSH
// ==========================================================
io.on('connection', socket => {
  let registeredCode = null;

  socket.on('register', ({ code }) => {
    const clean = normalizeCode(code);
    if (!clean) return;
    registeredCode = clean;
    if (!onlineSockets.has(clean)) onlineSockets.set(clean, new Set());
    onlineSockets.get(clean).add(socket.id);
    io.emit('presence:update', { code: clean, online: true });

    const pending = pendingCalls.get(clean);
    if (pending) {
      socket.emit('call:incoming', {
        fromCode: pending.fromCode,
        fromName: pending.fromName,
        fromInitials: pending.fromInitials,
        isVideo: pending.isVideo
      });
    }
  });

  // Sending a message automatically saves the contact for both users!
  socket.on('chat:send', async ({ fromCode, toCode, message }) => {
    const f = normalizeCode(fromCode);
    const t = normalizeCode(toCode);
    if (!f || !t || !message) return;

    autoSaveMutualContact(f, t);
    const { key, ws } = getOrCreateWorkspace(f, t);

    const saved = {
      id: message.id || Date.now(),
      fromCode: f,
      type: message.type || 'text', // 'text' | 'image' | 'audio'
      text: String(message.text || '').slice(0, 2000),
      media: message.media || '',
      time: message.time || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      reactions: [],
      replyTo: message.replyTo || null,
      blur: !!message.blur,
      destruct: !!message.destruct
    };
    ws.messages.push(saved);
    if (ws.messages.length > 500) ws.messages = ws.messages.slice(-500);
    persistStore();

    emitToCode(f, 'chat:message', { peerCode: t, message: saved });
    const deliveredLive = emitToCode(t, 'chat:message', { peerCode: f, message: saved });

    if (!deliveredLive) {
      const senderUid = store.codeToUserId[f];
      const senderName = senderUid && store.users[senderUid] ? store.users[senderUid].name : f;
      const bodyPreview = saved.blur ? '👁️ Secret message' : saved.type === 'image' ? '📷 Sent a photo' : saved.type === 'audio' ? '🎤 Voice note' : saved.text;
      await sendWebPushToCode(t, { type: 'message', title: `${senderName} (${f})`, body: bodyPreview, fromCode: f }, 3600);
    }

    if (saved.destruct) {
      setTimeout(() => {
        const cur = store.workspaces[key];
        if (!cur) return;
        cur.messages = cur.messages.filter(m => m.id !== saved.id);
        persistStore();
        emitToCode(f, 'chat:delete', { peerCode: t, messageId: saved.id });
        emitToCode(t, 'chat:delete', { peerCode: f, messageId: saved.id });
      }, 10000);
    }
  });

  socket.on('chat:react', ({ fromCode, toCode, messageId, emoji }) => {
    const f = normalizeCode(fromCode), t = normalizeCode(toCode);
    const { ws } = getOrCreateWorkspace(f, t);
    const msg = ws.messages.find(m => m.id === messageId);
    if (msg) {
      msg.reactions = msg.reactions || [];
      if (!msg.reactions.includes(emoji)) msg.reactions.push(emoji);
      persistStore();
      emitToCode(f, 'chat:reacted', { peerCode: t, messageId, reactions: msg.reactions });
      emitToCode(t, 'chat:reacted', { peerCode: f, messageId, reactions: msg.reactions });
    }
  });

  socket.on('chat:typing', ({ fromCode, toCode, isTyping }) => {
    emitToCode(normalizeCode(toCode), 'chat:typing', { peerCode: normalizeCode(fromCode), isTyping: !!isTyping });
  });

  socket.on('sheet:update', ({ fromCode, toCode, sheet }) => {
    const f = normalizeCode(fromCode), t = normalizeCode(toCode);
    const { ws } = getOrCreateWorkspace(f, t);
    ws.sheet = sheet;
    persistStore();
    emitToCode(t, 'sheet:sync', { peerCode: f, sheet });
  });

  socket.on('board:stroke', ({ fromCode, toCode, stroke }) => {
    emitToCode(normalizeCode(toCode), 'board:stroke', { peerCode: normalizeCode(fromCode), stroke });
  });

  socket.on('board:clear', ({ fromCode, toCode }) => {
    emitToCode(normalizeCode(toCode), 'board:clear', { peerCode: normalizeCode(fromCode) });
  });

  socket.on('tasks:update', ({ fromCode, toCode, tasks }) => {
    const f = normalizeCode(fromCode), t = normalizeCode(toCode);
    const { ws } = getOrCreateWorkspace(f, t);
    ws.tasks = tasks;
    persistStore();
    emitToCode(t, 'tasks:sync', { peerCode: f, tasks });
  });

  socket.on('notes:update', ({ fromCode, toCode, notes }) => {
    const f = normalizeCode(fromCode), t = normalizeCode(toCode);
    const { ws } = getOrCreateWorkspace(f, t);
    ws.notes = notes;
    persistStore();
    emitToCode(t, 'notes:sync', { peerCode: f, notes });
  });

  // Calling a 6-digit code ALSO auto-saves the contact & logs the call!
  socket.on('call:initiate', async ({ fromCode, fromName, fromInitials, toCode, isVideo }) => {
    const caller = normalizeCode(fromCode);
    const target = normalizeCode(toCode);

    if (!store.codeToUserId[target]) {
      socket.emit('call:offline', { toCode: target, reason: `No VibeSync user found for code ${target}.` });
      return;
    }

    // Auto-save contact in both chat lists & log call history immediately
    autoSaveMutualContact(caller, target);
    recordCallLog(caller, target, 'outgoing', isVideo, 'ringing');
    recordCallLog(target, caller, 'incoming', isVideo, 'ringing');

    clearPendingCall(target);
    const timeoutId = setTimeout(() => {
      if (pendingCalls.has(target)) {
        pendingCalls.delete(target);
        emitToCode(caller, 'call:missed', { toCode: target });
        emitToCode(target, 'call:ended', { fromCode: caller });
      }
    }, 60000);

    pendingCalls.set(target, {
      fromCode: caller,
      fromName: fromName || caller,
      fromInitials: fromInitials || caller.slice(-2),
      isVideo: !!isVideo,
      timer: timeoutId
    });

    const deliveredLive = emitToCode(target, 'call:incoming', {
      fromCode: caller,
      fromName: fromName || caller,
      fromInitials: fromInitials || caller.slice(-2),
      isVideo: !!isVideo
    });

    const pushCount = await sendWebPushToCode(target, {
      type: 'call',
      title: `📞 Incoming ${isVideo ? 'Video' : 'Voice'} Call`,
      body: `${fromName || caller} (${caller}) is calling! Tap Answer.`,
      fromCode: caller,
      fromName: fromName || caller,
      toCode: target,
      isVideo: !!isVideo
    }, 60);

    socket.emit('call:ringing_status', {
      status: deliveredLive ? 'Ringing...' : pushCount > 0 ? 'Ringing phone via Push Alert...' : 'Ringing... (Waiting for user)'
    });
  });

  socket.on('call:accept', ({ fromCode, toCode }) => {
    const receiver = normalizeCode(fromCode), caller = normalizeCode(toCode);
    clearPendingCall(receiver);
    emitToCode(caller, 'call:accepted', { fromCode: receiver });
  });

  socket.on('call:decline', ({ fromCode, toCode }) => {
    const receiver = normalizeCode(fromCode), caller = normalizeCode(toCode);
    clearPendingCall(receiver);
    emitToCode(caller, 'call:declined', { fromCode: receiver });
  });

  socket.on('call:screen_state', ({ fromCode, toCode, sharing }) => {
    emitToCode(normalizeCode(toCode), 'call:screen_state', { fromCode: normalizeCode(fromCode), sharing: !!sharing });
  });

  socket.on('call:end', ({ fromCode, toCode }) => {
    const me = normalizeCode(fromCode), peer = normalizeCode(toCode);
    clearPendingCall(peer); clearPendingCall(me);
    emitToCode(peer, 'call:ended', { fromCode: me });
  });

  socket.on('webrtc:offer', ({ fromCode, toCode, offer }) => {
    emitToCode(normalizeCode(toCode), 'webrtc:offer', { fromCode: normalizeCode(fromCode), offer });
  });

  socket.on('webrtc:answer', ({ fromCode, toCode, answer }) => {
    emitToCode(normalizeCode(toCode), 'webrtc:answer', { fromCode: normalizeCode(fromCode), answer });
  });

  socket.on('webrtc:ice', ({ fromCode, toCode, candidate }) => {
    emitToCode(normalizeCode(toCode), 'webrtc:ice', { fromCode: normalizeCode(fromCode), candidate });
  });

  socket.on('disconnect', () => {
    if (registeredCode && onlineSockets.has(registeredCode)) {
      const set = onlineSockets.get(registeredCode);
      set.delete(socket.id);
      if (set.size === 0) {
        onlineSockets.delete(registeredCode);
        io.emit('presence:update', { code: registeredCode, online: false });
      }
    }
  });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

server.listen(PORT, () => {
  console.log(`VibeSync Pro Server running on http://localhost:${PORT}`);
});
