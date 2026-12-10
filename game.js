'use strict';
// Pure game logic for the virtual white elephant. No I/O here so it can be unit tested.
//
// Anonymity model:
//   * Submissions are stored per player, but clients never receive another player's submission.
//   * At game start, submissions are shuffled into "boxes". Each box gets a random wrap, shape and
//     number that have nothing to do with who submitted it (and are never shown to the submitter
//     beforehand), so nobody can tell which box is theirs or anyone else's.
//   * A wrapped box's contents (URL, title, price, image) are only sent to clients once opened.
//   * If a player picks a box that happens to hold their own gift, its contents are silently swapped
//     with another wrapped box. All wrapped boxes are indistinguishable, so this leaks nothing.
//   * Who gave what is only revealed after the game ends (and only if the host leaves that on).

const crypto = require('crypto');

const DEFAULT_SETTINGS = {
  maxPlayers: 10,
  priceCap: 20,
  maxStealsPerGift: 2, // after this many steals a gift is locked with its holder
  maxStealsPerTurn: 3, // a steal chain can't go longer than this; the next person must open
  turnSeconds: 120, // soft turn timer (chatter-friendly); turns red when over
  gameMinutes: 60, // hard budget shown on the game clock
  lightningAtMinute: 40, // after this, steals are switched off so the game wraps up in time
  autoPickOnTimeout: false, // if true, an expired turn opens a random wrapped gift automatically
  finalSwap: true, // first player gets one last swap at the end
  revealGiversAtEnd: true,
};

const SETTING_LIMITS = {
  maxPlayers: [2, 30],
  priceCap: [1, 500],
  maxStealsPerGift: [0, 10],
  maxStealsPerTurn: [1, 10],
  turnSeconds: [15, 900],
  gameMinutes: [10, 240],
  lightningAtMinute: [0, 240],
};

// Wrapping paper designs. Assigned randomly at game start.
const WRAPS = [
  { pattern: 'stripes', c1: '#d62839', c2: '#f7f3e3', rib: '#1f7a4d' },
  { pattern: 'dots', c1: '#1f6f4a', c2: '#ffd166', rib: '#e63946' },
  { pattern: 'checks', c1: '#2b59c3', c2: '#9ec5ff', rib: '#ffffff' },
  { pattern: 'zigzag', c1: '#7b2cbf', c2: '#f4a261', rib: '#ffd166' },
  { pattern: 'plaid', c1: '#b5179e', c2: '#ffffff', rib: '#ffd166' },
  { pattern: 'confetti', c1: '#073b4c', c2: '#06d6a0', rib: '#ef476f' },
  { pattern: 'stripes', c1: '#f77f00', c2: '#003049', rib: '#fcbf49' },
  { pattern: 'dots', c1: '#e63946', c2: '#ffffff', rib: '#2a9d8f' },
  { pattern: 'diamonds', c1: '#264653', c2: '#e9c46a', rib: '#e76f51' },
  { pattern: 'shine', c1: '#c9a227', c2: '#fff3b0', rib: '#8d0801' },
  { pattern: 'checks', c1: '#2a9d8f', c2: '#e9f5db', rib: '#d62828' },
  { pattern: 'zigzag', c1: '#003566', c2: '#ffc300', rib: '#ffffff' },
  { pattern: 'plaid', c1: '#386641', c2: '#f2e8cf', rib: '#bc4749' },
  { pattern: 'confetti', c1: '#5a189a', c2: '#ffbe0b', rib: '#3a86ff' },
];
const SHAPES = ['square', 'tall', 'wide'];

class GameError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const defaultRng = (n) => crypto.randomInt(n);
const newId = () => crypto.randomBytes(6).toString('hex');
const newToken = () => crypto.randomBytes(18).toString('base64url');

function shuffle(arr, rng = defaultRng) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = rng(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function createState(settings = {}) {
  return {
    phase: 'lobby', // lobby | playing | finalSwap | done
    settings: { ...DEFAULT_SETTINGS, ...settings },
    players: [], // { id, name, token, joinedAt }
    submissions: {}, // playerId -> { url, title, price, imageUrl, submittedAt }
    gifts: [], // boxes, created at game start
    order: [],
    turnPointer: 0,
    activePlayerId: null,
    forbiddenGiftId: null,
    stealsThisTurn: 0,
    startedAt: null,
    endedAt: null,
    turnStartedAt: null,
    pausedAt: null,
    pausedMs: 0,
    stealsDisabledManually: false,
    eventSeq: 0,
    lastEvent: null,
    log: [],
  };
}

// ---------- helpers ----------

const player = (s, id) => s.players.find((p) => p.id === id);
const nameOf = (s, id) => (player(s, id) || { name: '???' }).name;
const giftById = (s, id) => s.gifts.find((g) => g.id === id);
const giftHeldBy = (s, playerId) => s.gifts.find((g) => g.opened && g.holderId === playerId);
const wrappedGifts = (s) => s.gifts.filter((g) => !g.opened);
const isLocked = (s, g) => g.steals >= s.settings.maxStealsPerGift;

function addLog(s, now, kind, text) {
  s.log.push({ t: now, kind, text });
  if (s.log.length > 300) s.log.splice(0, s.log.length - 300);
}

function emit(s, now, event) {
  s.eventSeq += 1;
  s.lastEvent = { seq: s.eventSeq, t: now, ...event };
}

function elapsedMs(s, now) {
  if (!s.startedAt) return 0;
  const end = s.endedAt || now;
  const pausedNow = s.pausedAt && !s.endedAt ? now - s.pausedAt : 0;
  return Math.max(0, end - s.startedAt - s.pausedMs - pausedNow);
}

function turnElapsedMs(s, now) {
  if (!s.turnStartedAt) return 0;
  const pausedNow = s.pausedAt ? now - s.pausedAt : 0;
  return Math.max(0, now - s.turnStartedAt - pausedNow);
}

function isLightning(s, now) {
  return elapsedMs(s, now) >= s.settings.lightningAtMinute * 60000;
}

function stealsAllowed(s, now) {
  return !s.stealsDisabledManually && !isLightning(s, now) && s.settings.maxStealsPerGift > 0;
}

// Why can't the active player steal this gift? null = they can.
function stealBlocker(s, g, now) {
  if (!g || !g.opened) return 'That gift is still wrapped';
  if (g.holderId === s.activePlayerId) return 'You already hold that gift';
  if (s.phase === 'finalSwap') return isLocked(s, g) ? 'That gift is locked' : null;
  if (!stealsAllowed(s, now)) return 'Steals are off — open a wrapped gift';
  if (isLocked(s, g)) return `That gift is locked (stolen ${s.settings.maxStealsPerGift}×)`;
  if (g.id === s.forbiddenGiftId) return "No immediate steal-backs — pick something else";
  if (s.stealsThisTurn >= s.settings.maxStealsPerTurn) return 'Steal limit reached this round — open a wrapped gift';
  return null;
}

// ---------- validation ----------

const AMAZON_SHORT_HOSTS = new Set(['a.co', 'amzn.to', 'amzn.com', 'amzn.eu', 'amzn.asia']);

function normalizeAmazonUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new GameError('Paste the Amazon link for your gift');
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new GameError("That doesn't look like a link. Copy the full Amazon URL from your browser.");
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new GameError('Link must start with https://');
  const host = u.hostname.toLowerCase();
  const isAmazon = /(^|\.)amazon\.(com|ca|co\.uk|de|fr|it|es|nl|se|pl|com\.au|com\.mx|com\.br|co\.jp|in|sg|ae|sa|com\.tr|com\.be|eg)$/.test(host);
  if (!isAmazon && !AMAZON_SHORT_HOSTS.has(host)) throw new GameError('Only Amazon links are allowed (amazon.com, a.co, amzn.to, …)');
  u.protocol = 'https:';
  u.hash = '';
  const href = u.toString();
  if (href.length > 2000) throw new GameError('That link is too long');
  return href;
}

function cleanText(v, max) {
  return String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// ---------- lobby ----------

function join(s, rawName, now = Date.now()) {
  if (s.phase !== 'lobby') throw new GameError('The game has already started');
  const name = cleanText(rawName, 24);
  if (!name) throw new GameError('Enter your name');
  if (s.players.length >= s.settings.maxPlayers) throw new GameError(`The game is full (${s.settings.maxPlayers} players)`);
  if (s.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    throw new GameError('That name is taken. If it\'s you, ask the host for your rejoin link.');
  }
  const p = { id: newId(), name, token: newToken(), joinedAt: now };
  s.players.push(p);
  addLog(s, now, 'join', `${name} joined`);
  return p;
}

function submitGift(s, playerId, input = {}, now = Date.now()) {
  if (s.phase !== 'lobby') throw new GameError('Gifts are locked once the game starts');
  const p = player(s, playerId);
  if (!p) throw new GameError('Join the game first', 401);
  const url = normalizeAmazonUrl(input.url);
  const title = cleanText(input.title, 80);
  if (!title) throw new GameError('Give your gift a short name (shown when it is opened)');
  const price = Math.round(Number(input.price) * 100) / 100;
  if (!Number.isFinite(price) || price <= 0) throw new GameError('Enter the price');
  if (price > s.settings.priceCap) throw new GameError(`Over budget! The cap is $${s.settings.priceCap}`);
  let imageUrl = '';
  if (input.imageUrl && String(input.imageUrl).trim()) {
    try {
      const iu = new URL(String(input.imageUrl).trim());
      if (iu.protocol !== 'https:') throw new Error();
      imageUrl = iu.toString().slice(0, 2000);
    } catch {
      throw new GameError('Image link must be an https:// URL (or leave it blank)');
    }
  }
  const prev = s.submissions[playerId];
  s.submissions[playerId] = {
    url,
    title,
    price,
    imageUrl,
    autoImageUrl: prev && prev.url === url ? prev.autoImageUrl || '' : '',
    submittedAt: now,
  };
  if (!prev) addLog(s, now, 'submit', `A gift went under the tree (${Object.keys(s.submissions).length}/${s.players.length})`);
  return s.submissions[playerId];
}

function removePlayer(s, playerId, now = Date.now()) {
  if (s.phase !== 'lobby') throw new GameError('Players can only be removed in the lobby');
  const p = player(s, playerId);
  if (!p) throw new GameError('No such player', 404);
  s.players = s.players.filter((x) => x.id !== playerId);
  delete s.submissions[playerId];
  addLog(s, now, 'leave', `${p.name} was removed`);
}

function updateSettings(s, patch = {}) {
  if (s.phase !== 'lobby') throw new GameError('Settings can only change in the lobby');
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    if (typeof DEFAULT_SETTINGS[k] === 'boolean') {
      s.settings[k] = Boolean(v);
    } else {
      const n = Math.round(Number(v));
      const [lo, hi] = SETTING_LIMITS[k];
      if (!Number.isFinite(n) || n < lo || n > hi) throw new GameError(`${k} must be between ${lo} and ${hi}`);
      s.settings[k] = n;
    }
  }
  if (s.players.length > s.settings.maxPlayers) throw new GameError('More players have already joined than that');
}

function startGame(s, now = Date.now(), rng = defaultRng) {
  if (s.phase !== 'lobby') throw new GameError('The game has already started');
  if (s.players.length < 2) throw new GameError('Need at least 2 players');
  const missing = s.players.filter((p) => !s.submissions[p.id]).map((p) => p.name);
  if (missing.length) throw new GameError(`Still waiting on gifts from: ${missing.join(', ')}`);

  const contents = shuffle(
    s.players.map((p) => ({ giverId: p.id, ...s.submissions[p.id] })),
    rng,
  );
  const wraps = shuffle(WRAPS, rng);
  s.gifts = contents.map((content, i) => ({
    id: newId(),
    label: i + 1,
    wrap: wraps[i % wraps.length],
    shape: SHAPES[rng(SHAPES.length)],
    tilt: rng(7) - 3,
    content,
    opened: false,
    openedBy: null,
    holderId: null,
    steals: 0,
  }));
  s.order = shuffle(s.players.map((p) => p.id), rng);
  s.phase = 'playing';
  s.turnPointer = 0;
  s.activePlayerId = s.order[0];
  s.forbiddenGiftId = null;
  s.stealsThisTurn = 0;
  s.startedAt = now;
  s.endedAt = null;
  s.turnStartedAt = now;
  s.pausedAt = null;
  s.pausedMs = 0;
  s.stealsDisabledManually = false;
  addLog(s, now, 'start', `Game on! ${nameOf(s, s.order[0])} goes first.`);
  emit(s, now, { type: 'start' });
}

// ---------- turns ----------

function endGame(s, now) {
  s.phase = 'done';
  s.activePlayerId = null;
  s.forbiddenGiftId = null;
  s.endedAt = now;
  if (s.pausedAt) {
    s.pausedMs += now - s.pausedAt;
    s.pausedAt = null;
  }
  addLog(s, now, 'done', "That's a wrap! 🎉");
}

function advanceAfterOpen(s, now) {
  s.stealsThisTurn = 0;
  s.forbiddenGiftId = null;
  s.turnPointer += 1;
  s.turnStartedAt = now;
  if (s.turnPointer >= s.order.length || wrappedGifts(s).length === 0) {
    if (s.settings.finalSwap && s.order.length > 1) {
      s.phase = 'finalSwap';
      s.activePlayerId = s.order[0];
      addLog(s, now, 'final', `Final swap: ${nameOf(s, s.order[0])} may swap with anyone, or keep their gift.`);
    } else {
      endGame(s, now);
    }
  } else {
    s.activePlayerId = s.order[s.turnPointer];
  }
}

function doOpen(s, giftId, now, rng, { auto = false } = {}) {
  const g = giftById(s, giftId);
  if (!g) throw new GameError('No such gift', 404);
  if (g.opened) throw new GameError('That gift is already open');
  const actor = s.activePlayerId;

  // Never let someone unwrap their own gift: quietly trade contents with another wrapped box.
  if (g.content.giverId === actor) {
    const others = wrappedGifts(s).filter((x) => x.id !== g.id && x.content.giverId !== actor);
    if (others.length) {
      const other = others[rng(others.length)];
      [g.content, other.content] = [other.content, g.content];
    }
  }

  g.opened = true;
  g.openedBy = actor;
  g.holderId = actor;
  addLog(s, now, 'open', `${auto ? '⏰ ' : ''}${nameOf(s, actor)} unwrapped #${g.label}: ${g.content.title}`);
  emit(s, now, { type: 'open', giftId: g.id, actorId: actor, auto });
  advanceAfterOpen(s, now);
}

function doSteal(s, giftId, now) {
  const g = giftById(s, giftId);
  const why = stealBlocker(s, g, now);
  if (why) throw new GameError(why);
  const thief = s.activePlayerId;
  const victim = g.holderId;
  g.holderId = thief;
  g.steals += 1;
  s.stealsThisTurn += 1;
  s.forbiddenGiftId = g.id;
  s.activePlayerId = victim;
  s.turnStartedAt = now;
  const lock = isLocked(s, g) ? ' 🔒 (now locked)' : '';
  addLog(s, now, 'steal', `${nameOf(s, thief)} stole ${g.content.title} from ${nameOf(s, victim)}${lock}`);
  emit(s, now, { type: 'steal', giftId: g.id, actorId: thief, victimId: victim, locked: isLocked(s, g) });
}

function doFinalSwap(s, giftId, now) {
  const g = giftById(s, giftId);
  const why = stealBlocker(s, g, now);
  if (why) throw new GameError(why);
  const me = s.activePlayerId;
  const mine = giftHeldBy(s, me);
  const victim = g.holderId;
  g.holderId = me;
  g.steals += 1;
  if (mine) mine.holderId = victim;
  addLog(s, now, 'steal', `Final swap! ${nameOf(s, me)} traded for ${g.content.title} — ${nameOf(s, victim)} gets ${mine ? mine.content.title : 'nothing'}`);
  emit(s, now, { type: 'swap', giftId: g.id, otherGiftId: mine && mine.id, actorId: me, victimId: victim });
  endGame(s, now);
}

// action: { type: 'open' | 'steal' | 'swap' | 'keep', giftId }
function act(s, { actorId, isHost }, action = {}, now = Date.now(), rng = defaultRng) {
  if (s.phase !== 'playing' && s.phase !== 'finalSwap') throw new GameError('The game is not in progress');
  if (s.pausedAt) throw new GameError('The game is paused');
  if (!isHost && actorId !== s.activePlayerId) throw new GameError("It's not your turn", 403);
  const { type, giftId } = action;
  if (s.phase === 'playing') {
    if (type === 'open') return doOpen(s, giftId, now, rng);
    if (type === 'steal') return doSteal(s, giftId, now);
  } else {
    if (type === 'swap') return doFinalSwap(s, giftId, now);
    if (type === 'keep') {
      addLog(s, now, 'final', `${nameOf(s, s.activePlayerId)} kept their gift`);
      emit(s, now, { type: 'keep', actorId: s.activePlayerId });
      return endGame(s, now);
    }
  }
  throw new GameError('That move is not available right now');
}

// Opens a random wrapped gift for the current player (timeouts / host "random pick").
function randomPick(s, now = Date.now(), rng = defaultRng, { auto = false } = {}) {
  if (s.phase === 'finalSwap') {
    addLog(s, now, 'final', `${nameOf(s, s.activePlayerId)} kept their gift`);
    emit(s, now, { type: 'keep', actorId: s.activePlayerId });
    return endGame(s, now);
  }
  if (s.phase !== 'playing') throw new GameError('The game is not in progress');
  const wrapped = wrappedGifts(s);
  doOpen(s, wrapped[rng(wrapped.length)].id, now, rng, { auto });
}

// Out of time: hand every remaining wrapped gift to the players still waiting, at random.
function forceFinish(s, now = Date.now(), rng = defaultRng) {
  if (s.phase === 'finalSwap') return endGame(s, now);
  if (s.phase !== 'playing') throw new GameError('The game is not in progress');
  const waiting = s.order.filter((id) => !giftHeldBy(s, id));
  let boxes = shuffle(wrappedGifts(s), rng);
  // Try a few shuffles so nobody ends up with their own gift.
  for (let i = 0; i < 25 && waiting.some((pid, k) => boxes[k].content.giverId === pid); i++) boxes = shuffle(boxes, rng);
  waiting.forEach((pid, k) => {
    const g = boxes[k];
    g.opened = true;
    g.openedBy = pid;
    g.holderId = pid;
  });
  addLog(s, now, 'final', `⏩ Time! The remaining ${waiting.length} gift(s) were handed out at random.`);
  emit(s, now, { type: 'forceFinish', giftIds: boxes.slice(0, waiting.length).map((g) => g.id) });
  endGame(s, now);
}

function pause(s, now = Date.now()) {
  if (s.phase !== 'playing' && s.phase !== 'finalSwap') throw new GameError('Nothing to pause');
  if (s.pausedAt) return;
  s.pausedAt = now;
  addLog(s, now, 'pause', '⏸ Paused');
}

function resume(s, now = Date.now()) {
  if (!s.pausedAt) return;
  const d = now - s.pausedAt;
  s.pausedMs += d;
  s.turnStartedAt += d;
  s.pausedAt = null;
  addLog(s, now, 'pause', '▶️ Resumed');
}

function extendTurn(s, seconds = 60, now = Date.now()) {
  if (!s.turnStartedAt) return;
  s.turnStartedAt = Math.min(s.turnStartedAt + seconds * 1000, now + seconds * 1000);
}

function setStealsDisabled(s, disabled, now = Date.now()) {
  s.stealsDisabledManually = Boolean(disabled);
  addLog(s, now, 'lightning', disabled ? '⚡ Host switched steals off — open gifts only' : 'Steals are back on');
}

function backToLobby(s, now = Date.now()) {
  const fresh = createState(s.settings);
  fresh.players = s.players;
  fresh.submissions = s.submissions;
  fresh.eventSeq = s.eventSeq + 1;
  fresh.log = [{ t: now, kind: 'reset', text: 'Host reset the game to the lobby' }];
  return fresh;
}

function isTurnExpired(s, now) {
  return (
    (s.phase === 'playing' || s.phase === 'finalSwap') &&
    !s.pausedAt &&
    turnElapsedMs(s, now) >= s.settings.turnSeconds * 1000
  );
}

// ---------- what each client is allowed to see ----------

function giftView(s, g) {
  const base = { id: g.id, label: g.label, wrap: g.wrap, shape: g.shape, tilt: g.tilt, opened: g.opened };
  if (!g.opened) return base; // nothing about the contents leaves the server
  const c = g.content;
  return {
    ...base,
    title: c.title,
    url: c.url,
    price: c.price,
    imageUrl: c.imageUrl || c.autoImageUrl || '',
    holderId: g.holderId,
    openedBy: g.openedBy,
    steals: g.steals,
    locked: isLocked(s, g),
    giverName: s.phase === 'done' && s.settings.revealGiversAtEnd ? nameOf(s, c.giverId) : undefined,
  };
}

function viewFor(s, { playerId = null, isHost = false, now = Date.now() } = {}) {
  const me = playerId ? player(s, playerId) : null;
  const inGame = s.phase === 'playing' || s.phase === 'finalSwap';
  const turn = { activePlayerId: s.activePlayerId };
  if (inGame) {
    const opened = s.gifts.filter((g) => g.opened);
    turn.stealable = opened.filter((g) => !stealBlocker(s, g, now)).map((g) => g.id);
    turn.blocked = Object.fromEntries(
      opened.map((g) => [g.id, stealBlocker(s, g, now)]).filter(([, why]) => why),
    );
    turn.isStolenFrom = s.stealsThisTurn > 0;
    turn.stealsThisTurn = s.stealsThisTurn;
    turn.forbiddenGiftId = s.forbiddenGiftId;
  }
  return {
    phase: s.phase,
    serverNow: now,
    settings: s.settings,
    isHost,
    me: me ? { id: me.id, name: me.name, submission: s.phase === 'lobby' ? s.submissions[me.id] || null : undefined } : null,
    players: s.players.map((p) => ({
      id: p.id,
      name: p.name,
      submitted: Boolean(s.submissions[p.id]),
      ...(isHost ? { token: p.token } : {}), // host-only: powers the rejoin links
    })),
    order: s.order,
    turnPointer: s.turnPointer,
    turn,
    clock: {
      startedAt: s.startedAt,
      elapsedMs: elapsedMs(s, now),
      turnElapsedMs: turnElapsedMs(s, now),
      paused: Boolean(s.pausedAt),
      lightning: s.startedAt ? isLightning(s, now) : false,
      stealsAllowed: s.startedAt ? stealsAllowed(s, now) : true,
      stealsDisabledManually: s.stealsDisabledManually,
    },
    gifts: s.gifts.map((g) => giftView(s, g)),
    submittedCount: Object.keys(s.submissions).length,
    lastEvent: s.lastEvent,
    log: s.log.slice(-60),
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  WRAPS,
  GameError,
  createState,
  normalizeAmazonUrl,
  join,
  submitGift,
  removePlayer,
  updateSettings,
  startGame,
  act,
  randomPick,
  forceFinish,
  pause,
  resume,
  extendTurn,
  setStealsDisabled,
  backToLobby,
  isTurnExpired,
  isLightning,
  viewFor,
  shuffle,
};
