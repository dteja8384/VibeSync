const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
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

// Serve static assets from public/ or root (prevents "Cannot GET /" on flat uploads)
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : __dirname;

app.use(express.static(PUBLIC_DIR));

// ==========================================================
// PERSISTENT JSON STORAGE (No SQL required)
// ==========================================================
function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STORE_FILE)) {
    const empty = { users: {}, codeToUserId: {}, workspaces: {} };
    fs.writeFileSync(STORE_FILE, JSON.stringify(empty, null, 2));
    return empty;
  }
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  } catch (e) {
    return { users: {}, codeToUserId: {}, workspaces: {} };
  }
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
      return {
        code: c.code,
        role: c.role || 'Friend',
        pinned: !!c.pinned,
        name: target ? target.name : c.name || c.code,
        initials: target ? target.initials : c.initials || c.code.slice(-2),
        color: target ? target.color : c.color || 'from-teal-500 to-indigo-500',
        status: target ? target.status : 'Connected via Code',
        online: onlineSockets.has(c.code)
      };
    })
  };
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

function emitToCode(code, event, payload) {
  const set = onlineSockets.get(code.toUpperCase());
  if (!set) return false;
  for (const sid of set) {
    io.to(sid).emit(event, payload);
  }
  return set.size > 0;
}

// ==========================================================
// REST API ROUTES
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
    code = `${generatePermanentCode(userId + suffix, name)}`;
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

  // Add connection for requester
  let myConn = me.connections.find(c => c.code === target.code);
  if (!myConn) {
    myConn = { code: target.code, role, pinned: false, name: target.name, initials: target.initials, color: target.color };
    me.connections.unshift(myConn);
  } else {
    myConn.role = role;
  }

  // Also ensure mutual visibility on target's list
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
// SOCKET.IO REAL-TIME MESSAGING, WORKSPACE SYNC & WEBRTC CALLS
// ==========================================================
io.on('connection', socket => {
  let registeredCode = null;

  socket.on('register', ({ code }) => {
    if (!code) return;
    registeredCode = String(code).trim().toUpperCase();
    if (!onlineSockets.has(registeredCode)) onlineSockets.set(registeredCode, new Set());
    onlineSockets.get(registeredCode).add(socket.id);
    io.emit('presence:update', { code: registeredCode, online: true });
  });

  // Real-time chat message
  socket.on('chat:send', ({ fromCode, toCode, message }) => {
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
    emitToCode(t, 'chat:message', { peerCode: f, message: saved });

    // Server-enforced 10s self-destruct across both phones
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

  // Live Sheet sync
  socket.on('sheet:update', ({ fromCode, toCode, sheet }) => {
    const f = String(fromCode || '').toUpperCase();
    const t = String(toCode || '').toUpperCase();
    const { ws } = getOrCreateWorkspace(f, t);
    ws.sheet = sheet;
    persistStore();
    emitToCode(t, 'sheet:sync', { peerCode: f, sheet });
  });

  // Live Whiteboard stroke sync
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

  // Live Kanban Tasks sync
  socket.on('tasks:update', ({ fromCode, toCode, tasks }) => {
    const f = String(fromCode || '').toUpperCase();
    const t = String(toCode || '').toUpperCase();
    const { ws } = getOrCreateWorkspace(f, t);
    ws.tasks = tasks;
    persistStore();
    emitToCode(t, 'tasks:sync', { peerCode: f, tasks });
  });

  // Live Shared Notes sync
  socket.on('notes:update', ({ fromCode, toCode, notes }) => {
    const f = String(fromCode || '').toUpperCase();
    const t = String(toCode || '').toUpperCase();
    const { ws } = getOrCreateWorkspace(f, t);
    ws.notes = notes;
    persistStore();
    emitToCode(t, 'notes:sync', { peerCode: f, notes });
  });

  // ==========================================================
  // REAL PHONE-TO-PHONE WEBRTC VOICE & VIDEO SIGNALING
  // ==========================================================
  socket.on('call:initiate', ({ fromCode, fromName, fromInitials, toCode, isVideo }) => {
    const target = String(toCode || '').toUpperCase();
    const delivered = emitToCode(target, 'call:incoming', {
      fromCode: String(fromCode || '').toUpperCase(),
      fromName: fromName || fromCode,
      fromInitials: fromInitials || 'VS',
      isVideo: !!isVideo
    });
    if (!delivered) {
      socket.emit('call:offline', { toCode: target });
    }
  });

  socket.on('call:accept', ({ fromCode, toCode }) => {
    emitToCode(String(toCode || '').toUpperCase(), 'call:accepted', {
      fromCode: String(fromCode || '').toUpperCase()
    });
  });

  socket.on('call:decline', ({ fromCode, toCode }) => {
    emitToCode(String(toCode || '').toUpperCase(), 'call:declined', {
      fromCode: String(fromCode || '').toUpperCase()
    });
  });

  socket.on('call:end', ({ fromCode, toCode }) => {
    emitToCode(String(toCode || '').toUpperCase(), 'call:ended', {
      fromCode: String(fromCode || '').toUpperCase()
    });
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

// Fallback route to index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

server.listen(PORT, () => {
  console.log(`VibeSync full-stack server running on http://localhost:${PORT}`);
});
