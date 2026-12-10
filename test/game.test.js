'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('../game');

// Deterministic "random": always picks index 0 (so shuffles are a fixed permutation).
const rng0 = () => 0;
const T0 = 1_700_000_000_000;
const MIN = 60_000;

function lobby(n = 4, settings = {}) {
  const s = g.createState(settings);
  const players = [];
  for (let i = 0; i < n; i++) {
    const p = g.join(s, `P${i}`, T0);
    g.submitGift(s, p.id, { url: `https://www.amazon.com/dp/B00000000${i}`, title: `Gift ${i}`, price: 10 + i }, T0);
    players.push(p);
  }
  return { s, players };
}

function started(n = 4, settings = {}) {
  const ctx = lobby(n, settings);
  g.startGame(ctx.s, T0, rng0);
  return ctx;
}

const active = (s) => s.activePlayerId;
const wrapped = (s) => s.gifts.filter((x) => !x.opened);
const open = (s, now = T0) => g.act(s, { actorId: active(s) }, { type: 'open', giftId: wrapped(s)[0].id }, now, rng0);
const steal = (s, gift, now = T0) => g.act(s, { actorId: active(s) }, { type: 'steal', giftId: gift.id }, now, rng0);

test('accepts Amazon links (incl. short links) and rejects everything else', () => {
  assert.match(g.normalizeAmazonUrl('https://www.amazon.com/dp/B0ABC'), /^https:\/\/www\.amazon\.com\/dp\/B0ABC/);
  assert.match(g.normalizeAmazonUrl('http://amazon.co.uk/x'), /^https:\/\/amazon\.co\.uk\/x/);
  assert.ok(g.normalizeAmazonUrl('https://a.co/d/abc123'));
  assert.ok(g.normalizeAmazonUrl('https://amzn.to/3xyz'));
  for (const bad of ['', 'not a url', 'https://evil.com/amazon.com', 'https://amazon.com.evil.io/x', 'javascript:alert(1)', 'https://www.ebay.com/itm/1']) {
    assert.throws(() => g.normalizeAmazonUrl(bad), g.GameError, bad);
  }
});

test('enforces the price cap and player cap', () => {
  const s = g.createState();
  const p = g.join(s, 'Ann', T0);
  assert.throws(() => g.submitGift(s, p.id, { url: 'https://amazon.com/dp/1', title: 'x', price: 20.01 }), /Over budget/);
  assert.throws(() => g.submitGift(s, p.id, { url: 'https://amazon.com/dp/1', title: 'x', price: 0 }), /price/);
  g.submitGift(s, p.id, { url: 'https://amazon.com/dp/1', title: 'x', price: 20 });
  assert.throws(() => g.join(s, 'ann', T0), /taken/);
  for (let i = 1; i < 10; i++) g.join(s, `P${i}`, T0);
  assert.throws(() => g.join(s, 'Eleventh', T0), /full/);
});

test('cannot start until everyone has submitted', () => {
  const s = g.createState();
  const a = g.join(s, 'A');
  g.join(s, 'B');
  g.submitGift(s, a.id, { url: 'https://amazon.com/dp/1', title: 'x', price: 5 });
  assert.throws(() => g.startGame(s, T0, rng0), /waiting on gifts from: B/);
});

test('wrapped gift contents and givers never reach clients', () => {
  const { s, players } = started(4);
  for (const viewer of [...players.map((p) => ({ playerId: p.id })), { isHost: true }, {}]) {
    const v = g.viewFor(s, { ...viewer, now: T0 });
    const blob = JSON.stringify(v);
    assert.ok(!blob.includes('amazon.com/dp'), 'no URLs while everything is wrapped');
    assert.ok(!blob.includes('Gift '), 'no titles while everything is wrapped');
    assert.equal(v.me ? v.me.submission : undefined, undefined, 'own submission hidden once the game starts');
    for (const gift of v.gifts) assert.deepEqual(Object.keys(gift).sort(), ['id', 'label', 'opened', 'shape', 'tilt', 'wrap']);
  }
  // Tokens (login secrets) go to the host only, never to players.
  assert.ok(JSON.stringify(g.viewFor(s, { isHost: true, now: T0 })).includes(players[0].token));
  for (const p of players) assert.ok(!JSON.stringify(g.viewFor(s, { playerId: p.id, now: T0 })).includes(players[1].token));
});

test('opening reveals only that gift; the giver stays hidden until the end', () => {
  const { s } = started(4);
  open(s);
  const v = g.viewFor(s, { now: T0 });
  const opened = v.gifts.filter((x) => x.opened);
  assert.equal(opened.length, 1);
  assert.ok(opened[0].url && opened[0].title);
  assert.equal(opened[0].giverName, undefined);
  assert.equal(v.gifts.filter((x) => !x.opened && x.url).length, 0);
});

test('a player never unwraps their own gift', () => {
  for (let trial = 0; trial < 50; trial++) {
    const { s } = lobby(5);
    g.startGame(s, T0); // real randomness
    while (s.phase === 'playing') {
      const me = active(s);
      const own = wrapped(s).find((x) => x.content.giverId === me);
      const pick = own || wrapped(s)[0];
      const onlyOwnLeft = wrapped(s).every((x) => x.content.giverId === me);
      g.act(s, { actorId: me }, { type: 'open', giftId: pick.id }, T0);
      const got = s.gifts.find((x) => x.id === pick.id);
      if (!onlyOwnLeft) assert.notEqual(got.content.giverId, me);
    }
  }
});

test('steals: victim goes next, no immediate steal-back, locks, per-round cap', () => {
  const { s } = started(6, { maxStealsPerGift: 2, maxStealsPerTurn: 2 });
  const [p0, p1, p2] = s.order;
  open(s); // p0 opens
  const giftA = s.gifts.find((x) => x.holderId === p0);
  assert.equal(active(s), p1);

  steal(s, giftA); // p1 steals from p0
  assert.equal(giftA.holderId, p1);
  assert.equal(active(s), p0, 'victim is up');
  assert.throws(() => steal(s, giftA), /steal-back/);
  open(s); // p0 opens a new one
  assert.equal(active(s), p2);

  steal(s, giftA); // p2 steals from p1 — 2nd steal locks it
  assert.equal(giftA.steals, 2);
  const v = g.viewFor(s, { now: T0 });
  assert.equal(v.gifts.find((x) => x.id === giftA.id).locked, true);
  assert.equal(active(s), p1);
  // p1 can steal p0's gift (steal #2 this round, hits per-round cap)
  const giftB = s.gifts.find((x) => x.holderId === p0);
  steal(s, giftB);
  assert.equal(active(s), p0);
  assert.throws(() => steal(s, giftA), /locked|steal-back|limit/);
  const anyOther = s.gifts.find((x) => x.opened && x.holderId !== p0);
  assert.throws(() => steal(s, anyOther), /limit|locked/);
  open(s);
  assert.equal(s.stealsThisTurn, 0, 'cap resets after an open');
});

test('only the active player (or host) can move', () => {
  const { s, players } = started(3);
  const notActive = players.find((p) => p.id !== active(s));
  assert.throws(() => g.act(s, { actorId: notActive.id }, { type: 'open', giftId: wrapped(s)[0].id }, T0, rng0), /not your turn/);
  g.act(s, { actorId: null, isHost: true }, { type: 'open', giftId: wrapped(s)[0].id }, T0, rng0);
  assert.equal(s.gifts.filter((x) => x.opened).length, 1);
});

test('lightning round switches steals off at the configured minute; pause freezes the clock', () => {
  const { s } = started(4, { lightningAtMinute: 40 });
  open(s, T0);
  const target = s.gifts.find((x) => x.opened);
  g.pause(s, T0 + 30 * MIN);
  g.resume(s, T0 + 45 * MIN); // 15 paused minutes don't count
  assert.equal(g.isLightning(s, T0 + 50 * MIN), false); // 35 effective minutes
  assert.equal(g.isLightning(s, T0 + 56 * MIN), true); // 41 effective minutes
  assert.throws(() => steal(s, target, T0 + 56 * MIN), /Steals are off/);
  open(s, T0 + 56 * MIN);
});

test('full game ends with final swap and everyone holding exactly one gift', () => {
  const { s } = started(5);
  while (s.phase === 'playing') open(s);
  assert.equal(s.phase, 'finalSwap');
  assert.equal(active(s), s.order[0]);
  const target = s.gifts.find((x) => x.holderId !== s.order[0]);
  const victim = target.holderId;
  const mine = s.gifts.find((x) => x.holderId === s.order[0]);
  g.act(s, { actorId: s.order[0] }, { type: 'swap', giftId: target.id }, T0);
  assert.equal(s.phase, 'done');
  assert.equal(target.holderId, s.order[0]);
  assert.equal(mine.holderId, victim);
  const holders = s.gifts.map((x) => x.holderId).sort();
  assert.deepEqual(holders, [...s.order].sort());
  const v = g.viewFor(s, { now: T0 });
  assert.ok(v.gifts.every((x) => x.giverName), 'givers revealed at the end');
});

test('force finish hands out remaining gifts and ends the game', () => {
  const { s } = started(6);
  open(s);
  open(s);
  g.forceFinish(s, T0 + 59 * MIN);
  assert.equal(s.phase, 'done');
  assert.ok(s.gifts.every((x) => x.opened && x.holderId));
  assert.equal(new Set(s.gifts.map((x) => x.holderId)).size, 6);
});

test('back to lobby keeps players and gifts', () => {
  const { s } = started(3);
  open(s);
  const fresh = g.backToLobby(s, T0);
  assert.equal(fresh.phase, 'lobby');
  assert.equal(fresh.players.length, 3);
  assert.equal(Object.keys(fresh.submissions).length, 3);
  assert.equal(fresh.gifts.length, 0);
});
