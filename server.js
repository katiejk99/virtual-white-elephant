'use strict';
// Zero-dependency server: static files + JSON API + Server-Sent Events for live updates.
// Run: node server.js   (PORT and HOST_KEY env vars are optional)

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const game = require('./game');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const KEY_FILE = path.join(DATA_DIR, 'host-key.txt');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- persistence (so a crash or restart mid-party doesn't lose the game) ----------

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return game.createState();
  }
}

function loadHostKey() {
  if (process.env.HOST_KEY) return process.env.HOST_KEY;
  try {
    const k = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (k) return k;
  } catch {}
  const k = crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(KEY_FILE, k + '\n');
  return k;
}

let state = loadState();
const HOST_KEY = loadHostKey();
let undoStack = []; // JSON snapshots taken before each game move
let saveTimer = null;
let publicUrl = process.env.PUBLIC_URL || ''; // set by share.js once the tunnel is up

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(state), (err) => {
      if (!err) fs.rename(tmp, STATE_FILE, () => {});
    });
  }, 150);
}

// ---------- live updates ----------

const clients = new Set(); // { res, playerId, isHost }

function send(client) {
  const view = game.viewFor(state, { playerId: client.playerId, isHost: client.isHost, now: Date.now() });
  view.publicUrl = publicUrl;
  client.res.write(`data: ${JSON.stringify(view)}\n\n`);
}

function broadcast() {
  for (const c of clients) send(c);
  save();
}

setInterval(() => {
  for (const c of clients) c.res.write(': ping\n\n');
}, 20000);

// Turn timeouts and the lightning round are time-based, so check once a second.
let lastLightning = game.isLightning(state, Date.now());
setInterval(() => {
  const now = Date.now();
  let changed = false;
  if (state.settings.autoPickOnTimeout && game.isTurnExpired(state, now)) {
    snapshot();
    game.randomPick(state, now, undefined, { auto: true });
    changed = true;
  }
  const lightning = state.startedAt && state.phase === 'playing' ? game.isLightning(state, now) : false;
  if (lightning !== lastLightning) {
    lastLightning = lightning;
    if (lightning) state.log.push({ t: now, kind: 'lightning', text: '⚡ Lightning round! Steals are off — open gifts only.' });
    changed = true;
  }
  if (changed) broadcast();
}, 1000);

function snapshot() {
  undoStack.push(JSON.stringify(state));
  if (undoStack.length > 30) undoStack.shift();
}

// ---------- helpers ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 20000) {
        reject(new game.GameError('Request too large', 413));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new game.GameError('Bad JSON'));
      }
    });
    req.on('error', reject);
  });
}

const playerByToken = (token) => (token ? state.players.find((p) => p.token === token) : null);
const isHostKey = (key) =>
  typeof key === 'string' &&
  key.length === HOST_KEY.length &&
  crypto.timingSafeEqual(Buffer.from(key), Buffer.from(HOST_KEY));

function serveStatic(req, res, pathname) {
  if (pathname === '/' || pathname === '/host') pathname = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return json(res, 404, { error: 'Not found' });
  fs.readFile(file, (err, buf) => {
    if (err) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

// Best effort: grab the product image from Amazon so the reveal looks great. Amazon often blocks
// automated requests; if it does, the reveal just shows a fallback illustration instead.
async function fetchAmazonImage(url) {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        Accept: 'text/html',
      },
    });
    if (!res.ok) return '';
    const html = (await res.text()).slice(0, 1500000);
    const patterns = [
      /data-old-hires="(https:\/\/[^"]+)"/,
      /"hiRes":"(https:\/\/[^"]+)"/,
      /id="landingImage"[^>]*src="(https:\/\/[^"]+)"/,
      /<meta[^>]+property="og:image"[^>]+content="(https:\/\/[^"]+)"/,
    ];
    for (const re of patterns) {
      const m = html.match(re);
      if (m && /^https:\/\/[a-z0-9.-]*(media-amazon|ssl-images-amazon)\.com\//.test(m[1])) return m[1];
    }
  } catch {}
  return '';
}

// ---------- routes ----------

async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/events') {
    const p = playerByToken(url.searchParams.get('token'));
    const client = { res, playerId: p ? p.id : null, isHost: isHostKey(url.searchParams.get('key')) };
    // no-transform + X-Accel-Buffering stop proxies/tunnels from buffering or compressing the stream
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.write('retry: 2000\n\n');
    clients.add(client);
    send(client);
    req.on('close', () => clients.delete(client));
    return;
  }

  const body = await readBody(req);
  const now = Date.now();

  if (route === 'POST /api/join') {
    const p = game.join(state, body.name, now);
    broadcast();
    return json(res, 200, { token: p.token, playerId: p.id });
  }

  if (route === 'POST /api/submit') {
    const p = playerByToken(body.token);
    if (!p) throw new game.GameError('Join the game first', 401);
    const sub = game.submitGift(state, p.id, body, now);
    broadcast();
    json(res, 200, { ok: true });
    if (!sub.imageUrl && !sub.autoImageUrl) {
      const img = await fetchAmazonImage(sub.url);
      const cur = state.submissions[p.id];
      if (img && cur && cur.url === sub.url && state.phase === 'lobby') {
        cur.autoImageUrl = img;
        broadcast();
      }
    }
    return;
  }

  if (route === 'POST /api/action') {
    const host = isHostKey(body.key);
    const p = playerByToken(body.token);
    if (!host && !p) throw new game.GameError('Join the game first', 401);
    snapshot();
    try {
      game.act(state, { actorId: p ? p.id : null, isHost: host }, { type: body.type, giftId: body.giftId }, now);
    } catch (e) {
      undoStack.pop();
      throw e;
    }
    broadcast();
    return json(res, 200, { ok: true });
  }

  if (route === 'POST /api/host') {
    if (!isHostKey(body.key)) throw new game.GameError('Host key required', 403);
    switch (body.cmd) {
      case 'start':
        undoStack = [];
        game.startGame(state, now);
        lastLightning = false;
        break;
      case 'settings':
        game.updateSettings(state, body.settings);
        break;
      case 'kick':
        game.removePlayer(state, body.playerId, now);
        break;
      case 'pause':
        game.pause(state, now);
        break;
      case 'resume':
        game.resume(state, now);
        break;
      case 'extend':
        game.extendTurn(state, 60, now);
        break;
      case 'steals':
        game.setStealsDisabled(state, body.disabled, now);
        break;
      case 'random':
        snapshot();
        game.randomPick(state, now);
        break;
      case 'finish':
        snapshot();
        game.forceFinish(state, now);
        break;
      case 'undo': {
        if (!undoStack.length) throw new game.GameError('Nothing to undo');
        const prev = JSON.parse(undoStack.pop());
        prev.eventSeq = state.eventSeq + 1; // keep seq moving forward so clients don't replay animations
        prev.lastEvent = { seq: prev.eventSeq, t: now, type: 'undo' };
        prev.log.push({ t: now, kind: 'undo', text: '↩️ Host undid the last move' });
        state = prev;
        break;
      }
      case 'lobby':
        undoStack = [];
        state = game.backToLobby(state, now);
        break;
      case 'wipe':
        undoStack = [];
        const seq = state.eventSeq + 1;
        state = game.createState(state.settings);
        state.eventSeq = seq;
        break;
      default:
        throw new game.GameError('Unknown command');
    }
    broadcast();
    return json(res, 200, { ok: true });
  }

  json(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
    serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!(e instanceof game.GameError)) console.error(e);
    if (!res.headersSent) json(res, e.status || 500, { error: e instanceof game.GameError ? e.message : 'Server error' });
  }
});

const ready = new Promise((resolve) => server.listen(PORT, '0.0.0.0', resolve));

ready.then(() => {
  if (process.env.QUIET_BANNER) return;
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
  console.log('\n  🎁  Virtual White Elephant is running\n');
  console.log(`  Players:     http://localhost:${PORT}`);
  for (const ip of lan) console.log(`               http://${ip}:${PORT}   (same Wi-Fi)`);
  console.log(`  Host (you):  http://localhost:${PORT}/host?key=${HOST_KEY}`);
  console.log('\n  Keep the host link private — it can start, pause, undo and reset the game.\n');
});

module.exports = {
  PORT,
  HOST_KEY,
  ready,
  setPublicUrl(url) {
    publicUrl = url;
    broadcast();
  },
};
