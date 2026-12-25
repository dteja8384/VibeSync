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
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');

app.use(express.json({ limit: '2mb' }));

// Serve static assets from public/ or root (prevents "Cannot GET /")
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : __dirname;

app.use(express.static(PUBLIC_DIR));

// ==========================================================
// PERSISTENT JSON STORAGE (No SQL required)
// ==========================================================
function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  let data = { users: {}, codeToUserId: {}, workspaces: {}, pushSubscriptions: {}, vapidKeys: null };
  if (fs.existsSync(STORE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      data = Object.assign(data, parsed);
    } catch (e) {}
  }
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

// Configure Web Push with auto-persisted VAPID keys
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:support@vibesync.app';
webpush.setVapidDetails(VAPID_SUBJECT, store.vapidKeys.publicKey, store.vapidKeys.privateKey);

// ==========================================================
// HELPERS: PASSWORD HASHING & PERMANENT CODE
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

function generatePermanentCode(userId, name) {
  const cleanId = userId.trim().toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < cleanId.length; i++) {
    h ^= cleanId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const digits = 1000 + (Math.abs(h) % 9000);
  const letters = (name || cleanId).replace(/[^a-zA-Z]/g, '').slice(0, 2).toUpperCase().padEnd(2, 'X');
  return `VS-${digits}-${letters}`;
}

function getPairKey(codeA, codeB) {
  return [codeA.toUpperCase(), codeB.toUpperCase()].sort().join('__');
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

const AVATAR_COLORS = [
  'from-teal-500 to-emerald-500',
  'from-indigo-500 to-purple-500',
  'from-pink-500 to-rose-500',
  'from-orange-500 to-amber-500',
  'from-sky-500 to-blue-600'
];

// Online presence map: permanentCode -> Set of socket.ids
const onlineSockets = new Map();

// Pending background calls: targetCode -> { fromCode, fromName, fromInitials, isVideo, timer }
const pendingCalls = new Map();

function emitToCode(code, event, payload) {
  const set = onlineSockets.get(String(code || '').toUpperCase());
  if (!set) return false;
  for (const sid of set) {
    io.to(sid).emit(event, payload);
  }
  return set.size > 0;
}

async function sendWebPushToCode(code, payload, ttlSeconds) {
  const upper = String(code || '').toUpperCase();
  const subs = store.pushSubscriptions[upper] || [];
  if (!subs.length) return 0;

  let sentCount = 0;
  const alive = [];
  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload), {
        TTL: ttlSeconds || 45,
        urgency: 'high'
      });
      alive.push(sub);
      sentCount++;
    } catch (err) {
      // Remove expired/revoked subscriptions (404/410)
      if (err.statusCode !== 404 && err.statusCode !== 410) {
        alive.push(sub);
      }
    }
  }
  if (alive.length !== subs.length) {
    store.pushSubscriptions[upper] = alive;
    persistStore();
  }
  return sentCount;
}

function clearPendingCall(targetCode) {
  const upper = String(targetCode || '').toUpperCase();
  const entry = pendingCalls.get(upper);
  if (entry && entry.timer) clearTimeout(entry.timer);
  pendingCalls.delete(upper);
}

function sanitizeUser(u) {
  return {
    userId: u.userId,
    name: u.name,
    code: u.code,
    initials: u.initials,
    color: u.color,
    status: u.status || 'Online',
    connections: (u.connections || []).map(c => {
      const targetUid = store.codeToUserId[c.code];
      const target = targetUid ? store.users[targetUid] : null;
      const hasPush = (store.pushSubscriptions[c.code] || []).length > 0;
      return {
        code: c.code,
        role: c.role || 'Friend',
        pinned: !!c.pinned,
        name: target ? target.name : c.name || c.code,
        initials: target ? target.initials : c.initials || c.code.slice(-2),
        color: target ? target.color : c.color || 'from-teal-500 to-indigo-500',
        status: target ? target.status : 'Connected via Code',
        online: onlineSockets.has(c.code),
        pushReady: hasPush
      };
    })
  };
}

// ==========================================================
// PUSH NOTIFICATION API ROUTES
// ==========================================================
app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: store.vapidKeys.publicKey });
});

app.post('/api/push/subscribe', (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const subscription = req.body.subscription;
  if (!code || !subscription || !subscription.endpoint) {
    return res.status(400).json({ error: 'Valid code and push subscription required.' });
  }
  if (!store.pushSubscriptions[code]) store.pushSubscriptions[code] = [];
  const exists = store.pushSubscriptions[code].some(s => s.endpoint === subscription.endpoint);
  if (!exists) {
    store.pushSubscriptions[code].push(subscription);
    // Keep up to 5 recent devices per user
    if (store.pushSubscriptions[code].length > 5) {
      store.pushSubscriptions[code] = store.pushSubscriptions[code].slice(-5);
    }
    persistStore();
  }
  res.json({ ok: true, devices: store.pushSubscriptions[code].length });
});

// Background Decline endpoint called directly by Service Worker notification button
app.post('/api/call/decline', (req, res) => {
  const fromCode = String(req.body.fromCode || '').trim().toUpperCase();
  const toCode = String(req.body.toCode || '').trim().toUpperCase();
  if (fromCode) clearPendingCall(fromCode);
  if (toCode) {
    emitToCode(toCode, 'call:declined', { fromCode });
  }
  res.json({ ok: true });
});

// ==========================================================
// AUTH & WORKSPACE REST API ROUTES
// ==========================================================
app.post('/api/signup', (req, res) => {
  const userId = String(req.body.userId || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const name = String(req.body.name || userId).trim();

  if (userId.length < 2 || password.length < 3) {
    return res.status(400).json({ error: 'User ID (min 2 chars) and Password (min 3 chars) are required.' });
  }
  if (store.users[userId]) {
    return res.status(409).json({ error: 'User ID already exists. Please Sign In instead.' });
  }

  let code = generatePermanentCode(userId, name);
  let suffix = 1;
  while (store.codeToUserId[code]) {
    code = generatePermanentCode(userId + suffix, name);
    suffix++;
  }

  const parts = name.split(/\s+/);
  const initials = ((parts[0]?.[0] || '') + (parts[1]?.[0] || parts[0]?.[1] || '')).toUpperCase() || 'VS';
  const color = AVATAR_COLORS[Object.keys(store.users).length % AVATAR_COLORS.length];

  const user = {
    userId,
    name,
    code,
    initials,
    color,
    status: 'Available via Code',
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
  const userId = String(req.params.userId || '').trim().toLowerCase();
  const user = store.users[userId];
  if (!user) return res.status(404).json({ error: 'Account not found.' });
  res.json({ user: sanitizeUser(user) });
});

app.post('/api/connect', (req, res) => {
  const myUserId = String(req.body.userId || '').trim().toLowerCase();
  const targetCode = String(req.body.code || '').trim().toUpperCase();
  const role = req.body.role === 'Guest' ? 'Guest' : 'Friend';

  const me = store.users[myUserId];
  if (!me) return res.status(404).json({ error: 'Your account was not found. Please sign in again.' });
  if (targetCode === me.code) return res.status(400).json({ error: 'You cannot connect to your own code.' });

  const targetUid = store.codeToUserId[targetCode];
  const target = targetUid ? store.users[targetUid] : null;
  if (!target) {
    return res.status(404).json({ error: `No user found with code ${targetCode}. Ask them to create an account first.` });
  }

  let myConn = me.connections.find(c => c.code === target.code);
  if (!myConn) {
    myConn = { code: target.code, role, pinned: false, name: target.name, initials: target.initials, color: target.color };
    me.connections.unshift(myConn);
  } else {
    myConn.role = role;
  }

  let theirConn = target.connections.find(c => c.code === me.code);
  if (!theirConn) {
    target.connections.unshift({ code: me.code, role, pinned: false, name: me.name, initials: me.initials, color: me.color });
  }

  const { ws } = getOrCreateWorkspace(me.code, target.code);
  persistStore();

  emitToCode(target.code, 'connections:refresh', {});

  res.json({
    user: sanitizeUser(me),
    contact: {
      code: target.code,
      name: target.name,
      initials: target.initials,
      color: target.color,
      role,
      status: target.status,
      online: onlineSockets.has(target.code)
    },
    workspace: ws
  });
});

app.get('/api/workspace/:codeA/:codeB', (req, res) => {
  const { ws } = getOrCreateWorkspace(req.params.codeA, req.params.codeB);
  res.json({ workspace: ws });
});

app.post('/api/status', (req, res) => {
  const userId = String(req.body.userId || '').trim().toLowerCase();
  const status = String(req.body.status || '').trim().slice(0, 60) || 'Online';
  const user = store.users[userId];
  if (!user) return res.status(404).json({ error: 'User not found' });
  user.status = status;
  persistStore();
  io.emit('presence:status', { code: user.code, status });
  res.json({ ok: true, status });
});

app.post('/api/pin', (req, res) => {
  const userId = String(req.body.userId || '').trim().toLowerCase();
  const code = String(req.body.code || '').trim().toUpperCase();
  const user = store.users[userId];
  if (!user) return res.status(404).json({ error: 'User not found' });
  const conn = user.connections.find(c => c.code === code);
  if (conn) {
    conn.pinned = !conn.pinned;
    persistStore();
  }
  res.json({ ok: true, pinned: conn ? conn.pinned : false });
});

// ==========================================================
// SOCKET.IO REAL-TIME MESSAGING, BACKGROUND PUSH & WEBRTC CALLS
// ==========================================================
io.on('connection', socket => {
  let registeredCode = null;

  socket.on('register', ({ code }) => {
    if (!code) return;
    registeredCode = String(code).trim().toUpperCase();
    if (!onlineSockets.has(registeredCode)) onlineSockets.set(registeredCode, new Set());
    onlineSockets.get(registeredCode).add(socket.id);
    io.emit('presence:update', { code: registeredCode, online: true });

    // If a call is currently ringing for this user (e.g. they just tapped the Push Notification!), deliver it immediately!
    const pending = pendingCalls.get(registeredCode);
    if (pending) {
      socket.emit('call:incoming', {
        fromCode: pending.fromCode,
        fromName: pending.fromName,
        fromInitials: pending.fromInitials,
        isVideo: pending.isVideo
      });
    }
  });

  // Real-time chat message + Background Push Notification if receiver is closed
  socket.on('chat:send', async ({ fromCode, toCode, message }) => {
    if (!fromCode || !toCode || !message) return;
    const f = fromCode.toUpperCase();
    const t = toCode.toUpperCase();
    const { key, ws } = getOrCreateWorkspace(f, t);

    const saved = {
      id: message.id || Date.now(),
      fromCode: f,
      text: String(message.text || '').slice(0, 2000),
      time: message.time || new Date().toTimeString().slice(0, 5),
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
      await sendWebPushToCode(t, {
        type: 'message',
        title: `${senderName} (${f})`,
        body: saved.blur ? '👁️ Sent you a secret message' : saved.text,
        fromCode: f
      }, 3600);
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
    const f = String(fromCode || '').toUpperCase();
    const t = String(toCode || '').toUpperCase();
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
    emitToCode(String(toCode || '').toUpperCase(), 'chat:typing', {
      peerCode: String(fromCode || '').toUpperCase(),
      isTyping: !!isTyping
    });
  });

  socket.on('sheet:update', ({ fromCode, toCode, sheet }) => {
    const f = String(fromCode || '').toUpperCase();
    const t = String(toCode || '').toUpperCase();
    const { ws } = getOrCreateWorkspace(f, t);
    ws.sheet = sheet;
    persistStore();
    emitToCode(t, 'sheet:sync', { peerCode: f, sheet });
  });

  socket.on('board:stroke', ({ fromCode, toCode, stroke }) => {
    emitToCode(String(toCode || '').toUpperCase(), 'board:stroke', {
      peerCode: String(fromCode || '').toUpperCase(),
      stroke
    });
  });

  socket.on('board:clear', ({ fromCode, toCode }) => {
    emitToCode(String(toCode || '').toUpperCase(), 'board:clear', {
      peerCode: String(fromCode || '').toUpperCase()
    });
  });

  socket.on('tasks:update', ({ fromCode, toCode, tasks }) => {
    const f = String(fromCode || '').toUpperCase();
    const t = String(toCode || '').toUpperCase();
    const { ws } = getOrCreateWorkspace(f, t);
    ws.tasks = tasks;
    persistStore();
    emitToCode(t, 'tasks:sync', { peerCode: f, tasks });
  });

  socket.on('notes:update', ({ fromCode, toCode, notes }) => {
    const f = String(fromCode || '').toUpperCase();
    const t = String(toCode || '').toUpperCase();
    const { ws } = getOrCreateWorkspace(f, t);
    ws.notes = notes;
    persistStore();
    emitToCode(t, 'notes:sync', { peerCode: f, notes });
  });

  // ==========================================================
  // BACKGROUND-CAPABLE WEBRTC CALL SIGNALING (Works Even When App Is Closed!)
  // ==========================================================
  socket.on('call:initiate', async ({ fromCode, fromName, fromInitials, toCode, isVideo }) => {
    const caller = String(fromCode || '').toUpperCase();
    const target = String(toCode || '').toUpperCase();

    if (!store.codeToUserId[target]) {
      socket.emit('call:offline', { toCode: target, reason: `No VibeSync account exists for code ${target}.` });
      return;
    }

    // Store pending call for 45 seconds so receiver can wake up & answer from Push Notification!
    clearPendingCall(target);
    const timeoutId = setTimeout(() => {
      if (pendingCalls.has(target)) {
        pendingCalls.delete(target);
        emitToCode(caller, 'call:missed', { toCode: target });
        emitToCode(target, 'call:ended', { fromCode: caller });
      }
    }, 45000);

    pendingCalls.set(target, {
      fromCode: caller,
      fromName: fromName || caller,
      fromInitials: fromInitials || caller.slice(-2),
      isVideo: !!isVideo,
      timer: timeoutId
    });

    // 1. Try live Socket.IO ring if app is open
    const deliveredLive = emitToCode(target, 'call:incoming', {
      fromCode: caller,
      fromName: fromName || caller,
      fromInitials: fromInitials || caller.slice(-2),
      isVideo: !!isVideo
    });

    // 2. ALWAYS fire high-priority Web Push Notification to wake up closed/backgrounded phone!
    const pushCount = await sendWebPushToCode(target, {
      type: 'call',
      title: `📞 Incoming ${isVideo ? 'Video' : 'Voice'} Call`,
      body: `${fromName || caller} (${caller}) is calling you on VibeSync! Tap to Answer.`,
      fromCode: caller,
      fromName: fromName || caller,
      toCode: target,
      isVideo: !!isVideo
    }, 45);

    if (deliveredLive) {
      socket.emit('call:ringing_status', { status: 'Ringing...' });
    } else if (pushCount > 0) {
      socket.emit('call:ringing_status', { status: 'Ringing phone via Push Notification...' });
    } else {
      // Keep ringing for 45s in case they open the app, while letting caller know
      socket.emit('call:ringing_status', { status: 'Ringing... (Waiting for receiver to open VibeSync)' });
    }
  });

  socket.on('call:accept', ({ fromCode, toCode }) => {
    const receiver = String(fromCode || '').toUpperCase();
    const caller = String(toCode || '').toUpperCase();
    clearPendingCall(receiver);
    emitToCode(caller, 'call:accepted', { fromCode: receiver });
  });

  socket.on('call:decline', ({ fromCode, toCode }) => {
    const receiver = String(fromCode || '').toUpperCase();
    const caller = String(toCode || '').toUpperCase();
    clearPendingCall(receiver);
    emitToCode(caller, 'call:declined', { fromCode: receiver });
  });

  socket.on('call:end', ({ fromCode, toCode }) => {
    const me = String(fromCode || '').toUpperCase();
    const peer = String(toCode || '').toUpperCase();
    clearPendingCall(peer);
    clearPendingCall(me);
    emitToCode(peer, 'call:ended', { fromCode: me });
  });

  socket.on('webrtc:offer', ({ fromCode, toCode, offer }) => {
    emitToCode(String(toCode || '').toUpperCase(), 'webrtc:offer', {
      fromCode: String(fromCode || '').toUpperCase(),
      offer
    });
  });

  socket.on('webrtc:answer', ({ fromCode, toCode, answer }) => {
    emitToCode(String(toCode || '').toUpperCase(), 'webrtc:answer', {
      fromCode: String(fromCode || '').toUpperCase(),
      answer
    });
  });

  socket.on('webrtc:ice', ({ fromCode, toCode, candidate }) => {
    emitToCode(String(toCode || '').toUpperCase(), 'webrtc:ice', {
      fromCode: String(fromCode || '').toUpperCase(),
      candidate
    });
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
  console.log(`VibeSync full-stack server with Web Push running on http://localhost:${PORT}`);
});
