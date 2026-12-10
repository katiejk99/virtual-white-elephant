'use strict';
(() => {
  // ---------------- tiny DOM helper ----------------
  const $ = (sel, el = document) => el.querySelector(sel);
  const SVG_TAGS = new Set(['svg', 'circle']);
  function h(tag, props, ...kids) {
    const svg = SVG_TAGS.has(tag);
    const el = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (svg) el.setAttribute(k, v);
      else if (k === 'class') el.className = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  // ---------------- identity ----------------
  const LS = window.localStorage;
  let token = LS.getItem('we.token') || '';
  let hostKey = LS.getItem('we.hostKey') || '';
  {
    const q = new URLSearchParams(location.search);
    if (q.get('key')) LS.setItem('we.hostKey', (hostKey = q.get('key')));
    if (q.get('t')) LS.setItem('we.token', (token = q.get('t')));
    if (q.toString()) history.replaceState(null, '', location.pathname);
  }

  // ---------------- state ----------------
  let view = null;
  let recvAt = 0;
  let seenSeq = null;
  const ui = { mounted: null, sigs: {}, editing: false, peek: false };

  const nameOf = (id) => (view.players.find((p) => p.id === id) || { name: '???' }).name;
  const giftById = (id) => view.gifts.find((g) => g.id === id);
  const giftOf = (pid) => view.gifts.find((g) => g.opened && g.holderId === pid);
  const isMe = (id) => view.me && view.me.id === id;
  const inGame = () => view.phase === 'playing' || view.phase === 'finalSwap';
  const canAct = () => inGame() && !view.clock.paused && (view.isHost || isMe(view.turn.activePlayerId));
  const money = (n) => `$${Number(n).toFixed(2)}`;
  const fmt = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  function hue(str) {
    let x = 0;
    for (const ch of str) x = (x * 31 + ch.charCodeAt(0)) % 360;
    return x;
  }
  const avatar = (name, cls = '') =>
    h('span', { class: `avatar ${cls}`, style: `--h:${hue(name)}`, 'aria-hidden': 'true' }, (name[0] || '?').toUpperCase());

  // ---------------- network ----------------
  let es = null;
  function connect() {
    if (es) es.close();
    es = new EventSource(`/api/events?token=${encodeURIComponent(token)}&key=${encodeURIComponent(hostKey)}`);
    es.onmessage = (e) => {
      setConn(true);
      onView(JSON.parse(e.data));
    };
    es.onerror = () => setConn(false);
  }
  function setConn(ok) {
    document.body.classList.toggle('offline', !ok);
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, key: hostKey, ...body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(data.error || 'Something went wrong', 'error');
      throw new Error(data.error);
    }
    return data;
  }
  const host = (cmd, extra) => api('/api/host', { cmd, ...extra });
  const move = (type, giftId) => api('/api/action', { type, giftId });

  function onView(v) {
    const prev = view;
    view = v;
    recvAt = Date.now();
    if (token && !v.me) {
      token = '';
      LS.removeItem('we.token');
    }
    if (hostKey && !v.isHost) {
      hostKey = '';
      LS.removeItem('we.hostKey');
      toast("That host link isn't valid any more", 'error');
    }
    render();
    handleEvents(prev);
  }

  // ---------------- toasts & modals ----------------
  function toast(msg, kind = '') {
    const t = h('div', { class: `toast ${kind}` }, msg);
    $('#toasts').append(t);
    setTimeout(() => t.classList.add('out'), 3600);
    setTimeout(() => t.remove(), 4200);
  }

  function confirmModal({ title, body, ok = 'Yes', cancel = 'Cancel', danger = false }) {
    return new Promise((resolve) => {
      const close = (val) => {
        root.replaceChildren();
        document.removeEventListener('keydown', onKey);
        resolve(val);
      };
      const onKey = (e) => e.key === 'Escape' && close(false);
      const root = $('#modal-root');
      const okBtn = h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, onclick: () => close(true) }, ok);
      root.replaceChildren(
        h(
          'div',
          { class: 'modal-backdrop', onclick: (e) => e.target === e.currentTarget && close(false) },
          h(
            'div',
            { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
            h('h3', {}, title),
            body ? h('div', { class: 'modal-body' }, body) : null,
            h('div', { class: 'modal-actions' }, h('button', { class: 'btn ghost', onclick: () => close(false) }, cancel), okBtn),
          ),
        ),
      );
      document.addEventListener('keydown', onKey);
      okBtn.focus();
    });
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied!');
    } catch {
      window.prompt('Copy this link:', text);
    }
  }

  // ---------------- gift visuals ----------------
  const MYSTERY_WRAP = { pattern: 'kraft', c1: '#c08a52', c2: '#a8743f', rib: '#e63946' };

  function giftBox(g, { tag = 'div', onclick, cls = '', label } = {}) {
    const w = g.wrap || MYSTERY_WRAP;
    return h(
      tag,
      {
        class: `gift ${g.shape || 'square'} pat-${w.pattern} ${cls}`,
        style: `--c1:${w.c1};--c2:${w.c2};--rib:${w.rib};--tilt:${g.tilt || 0}deg;--delay:${((g.label || 1) * 0.37) % 2.8}s`,
        onclick,
        type: tag === 'button' ? 'button' : null,
        'aria-label': label,
      },
      h(
        'div',
        { class: 'box' },
        h('div', { class: 'body' }, h('i', { class: 'rib-v' }), h('i', { class: 'rib-h' })),
        h('div', { class: 'lid' }, h('i', { class: 'rib-v' })),
        h('div', { class: 'bow' }, h('i', { class: 'loop l' }), h('i', { class: 'loop r' }), h('i', { class: 'knot' })),
      ),
      g.label ? h('span', { class: 'tag' }, `#${g.label}`) : null,
    );
  }

  function thumb(g) {
    const w = g.wrap || MYSTERY_WRAP;
    const fallback = () =>
      h(
        'div',
        { class: `thumb-fallback pat-${w.pattern}`, style: `--c1:${w.c1};--c2:${w.c2};--rib:${w.rib}` },
        h('span', {}, '🎁'),
      );
    const wrap = h('div', { class: 'thumb' });
    if (g.imageUrl) {
      const img = h('img', { src: g.imageUrl, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.onerror = () => wrap.replaceChildren(fallback());
      wrap.append(img);
    } else wrap.append(fallback());
    return wrap;
  }

  const amazonLink = (g, text = 'View on Amazon ↗') =>
    h('a', { class: 'amz', href: g.url, target: '_blank', rel: 'noopener noreferrer' }, text);

  function stealPips(g) {
    const max = view.settings.maxStealsPerGift;
    if (!max) return null;
    return h(
      'span',
      { class: 'pips', title: `Stolen ${g.steals} of ${max} times` },
      Array.from({ length: max }, (_, i) => h('i', { class: i < g.steals ? 'on' : '' })),
    );
  }

  const mount = (el, ...kids) => el.replaceChildren(...kids.filter(Boolean));

  // ---------------- render root ----------------
  function render() {
    const app = $('#app');
    if (view.phase === 'lobby') renderLobby(app);
    else if (view.phase === 'done') renderDone(app);
    else renderGame(app);
    tick();
  }

  // Only rebuild a region when its signature changes (keeps form inputs intact while others join).
  function region(id, sig, build) {
    const el = document.getElementById(id);
    if (!el || ui.sigs[id] === sig) return;
    ui.sigs[id] = sig;
    el.replaceChildren(...[build()].flat().filter(Boolean));
  }

  // ---------------- lobby ----------------
  function renderLobby(app) {
    if (ui.mounted !== 'lobby') {
      ui.mounted = 'lobby';
      ui.sigs = {};
      mount(app, 
        h('header', { class: 'hero', id: 'hero' }),
        h(
          'div',
          { class: 'lobby-grid' },
          h('section', { class: 'panel', id: 'me' }),
          h('section', { class: 'panel', id: 'tree' }),
        ),
        h('section', { class: 'panel rules', id: 'rules' }),
        h('div', { id: 'host-lobby' }),
      );
    }
    const s = view.settings;
    region('hero', JSON.stringify(s), heroBlock);
    region('rules', JSON.stringify(s), rulesBlock);
    region(
      'me',
      JSON.stringify([view.me && view.me.id, view.me && view.me.submission, ui.editing, ui.peek, view.players.length >= s.maxPlayers]),
      meBlock,
    );
    region('tree', JSON.stringify([view.players, view.me && view.me.id]), treeBlock);
    region('host-lobby', JSON.stringify([view.isHost, s, view.players, view.publicUrl]), hostLobbyBlock);
  }

  function heroBlock() {
    const s = view.settings;
    return [
      h('div', { class: 'hero-gift' }, giftBox({ wrap: { pattern: 'stripes', c1: '#d62839', c2: '#f7f3e3', rib: '#ffd166' }, shape: 'square' })),
      h('h1', {}, 'White Elephant'),
      h('p', { class: 'tagline' }, 'Bring a mystery gift. Open, steal, and scheme your way to the good stuff.'),
      h(
        'div',
        { class: 'chips' },
        h('span', { class: 'chip' }, `👥 up to ${s.maxPlayers} players`),
        h('span', { class: 'chip' }, `💵 $${s.priceCap} cap · Amazon links`),
        h('span', { class: 'chip' }, `⏱ ${s.gameMinutes} min max`),
        h('span', { class: 'chip' }, '🕵️ 100% anonymous until unwrapped'),
      ),
    ];
  }

  function rulesBlock() {
    const s = view.settings;
    return h(
      'details',
      { open: true },
      h('summary', {}, 'How it works'),
      h(
        'ol',
        { class: 'rules-list' },
        h('li', {}, h('b', {}, 'Add a gift. '), `Paste an Amazon link (≤ $${s.priceCap}). It's wrapped instantly — nobody, not even the host, can see what it is or who brought it.`),
        h('li', {}, h('b', {}, 'Random order. '), 'On your turn, open a wrapped gift ', h('i', {}, 'or'), ' steal one that’s already open.'),
        h('li', {}, h('b', {}, 'Got robbed? '), 'You go again right away: steal something else (no instant steal-backs) or open a new one.'),
        h('li', {}, h('b', {}, 'Locks. '), `A gift is locked after ${s.maxStealsPerGift} steal${s.maxStealsPerGift === 1 ? '' : 's'}. At most ${s.maxStealsPerTurn} steals per round, then someone has to open.`),
        h('li', {}, h('b', {}, '⚡ Lightning round. '), `At minute ${s.lightningAtMinute}, steals switch off so we finish inside ${s.gameMinutes} minutes.`),
        s.finalSwap ? h('li', {}, h('b', {}, 'Final swap. '), 'Whoever went first gets one last chance to swap with anyone.') : null,
        s.revealGiversAtEnd ? h('li', {}, h('b', {}, 'The big reveal. '), 'Who brought what is revealed when the game ends.') : null,
      ),
    );
  }

  function meBlock() {
    const s = view.settings;
    if (!view.me) {
      if (view.players.length >= s.maxPlayers) {
        return [h('h2', {}, 'The game is full'), h('p', { class: 'muted' }, 'You can still watch along here once it starts.')];
      }
      const input = h('input', { name: 'name', maxlength: 24, placeholder: 'Your name', autocomplete: 'nickname', required: true });
      const form = h(
        'form',
        {
          class: 'stack',
          onsubmit: async (e) => {
            e.preventDefault();
            const btn = form.querySelector('button');
            btn.disabled = true;
            try {
              const r = await api('/api/join', { name: input.value });
              token = r.token;
              LS.setItem('we.token', token);
              ui.sigs = {};
              connect();
            } catch {
              btn.disabled = false;
            }
          },
        },
        h('label', {}, 'What should we call you?', input),
        h('button', { class: 'btn primary big' }, 'Join the game 🎄'),
      );
      setTimeout(() => input.focus(), 0);
      return [h('h2', {}, 'Join the party'), form];
    }

    const sub = view.me.submission;
    if (sub && !ui.editing) {
      return [
        h('h2', {}, `Hi ${view.me.name}! 👋`),
        h(
          'div',
          { class: 'wrapped-ok' },
          giftBox({ wrap: MYSTERY_WRAP, shape: 'square' }, { cls: 'bounce' }),
          h('div', {}, h('strong', {}, 'Your gift is wrapped and under the tree.'), h('p', { class: 'muted' }, 'Its contents stay secret until someone unwraps it.')),
        ),
        ui.peek
          ? h(
              'div',
              { class: 'peek' },
              h('p', { class: 'warn-text' }, '👀 Only you can see this — careful if you’re screen sharing!'),
              h('div', { class: 'peek-row' }, thumb({ ...sub, imageUrl: sub.imageUrl || sub.autoImageUrl, wrap: MYSTERY_WRAP }), h('div', {}, h('strong', {}, sub.title), h('div', {}, money(sub.price)), amazonLink(sub, 'Check the link ↗'))),
            )
          : null,
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'btn ghost', onclick: () => ((ui.peek = !ui.peek), render()) }, ui.peek ? '🙈 Hide' : '👀 Peek at my gift'),
          h('button', { class: 'btn ghost', onclick: () => ((ui.editing = true), (ui.peek = false), render()) }, '✏️ Change gift'),
        ),
      ];
    }

    // Gift form
    const f = {
      url: h('input', { name: 'url', type: 'url', placeholder: 'https://www.amazon.com/dp/…', required: true, value: sub ? sub.url : '' }),
      title: h('input', { name: 'title', maxlength: 80, placeholder: 'e.g. Cat-shaped butter dish', required: true, value: sub ? sub.title : '' }),
      price: h('input', { name: 'price', type: 'number', min: '0.01', step: '0.01', max: String(s.priceCap), placeholder: '0.00', required: true, value: sub ? sub.price : '' }),
      imageUrl: h('input', { name: 'imageUrl', type: 'url', placeholder: 'optional — https://m.media-amazon.com/…', value: sub ? sub.imageUrl : '' }),
    };
    const err = h('p', { class: 'form-error', role: 'alert' });
    const form = h(
      'form',
      {
        class: 'stack',
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          const price = Number(f.price.value);
          if (price > s.priceCap) return (err.textContent = `Over budget — the cap is $${s.priceCap}.`);
          const btn = form.querySelector('button[type=submit]');
          btn.disabled = true;
          try {
            await api('/api/submit', { url: f.url.value, title: f.title.value, price, imageUrl: f.imageUrl.value });
            ui.editing = false;
            toast('🎀 Wrapped! Your gift is under the tree.');
            render();
          } catch (ex) {
            err.textContent = ex.message;
            btn.disabled = false;
          }
        },
      },
      h('label', {}, 'Amazon link', f.url),
      h('label', {}, 'Gift name ', h('span', { class: 'muted' }, '(shown when it’s unwrapped)'), f.title),
      h('div', { class: 'row two' }, h('label', {}, `Price (≤ $${s.priceCap})`, f.price), h('label', {}, 'Product image link', f.imageUrl)),
      h('p', { class: 'hint' }, 'Image tip: right-click the product photo on Amazon → “Copy image address”. Leave blank and we’ll try to grab it automatically.'),
      err,
      h('p', { class: 'secret-note' }, '🔒 Nobody — not even the host — sees this until it’s unwrapped.'),
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'btn primary big', type: 'submit' }, sub ? 'Re-wrap it 🎀' : 'Wrap it! 🎀'),
        sub ? h('button', { class: 'btn ghost', type: 'button', onclick: () => ((ui.editing = false), render()) }, 'Cancel') : null,
      ),
    );
    return [h('h2', {}, sub ? 'Change your gift' : `Hi ${view.me.name}! Add your gift`), form];
  }

  function treeBlock() {
    const n = view.players.filter((p) => p.submitted).length;
    const s = view.settings;
    const pile = h('div', { class: 'pile' });
    for (let i = 0; i < n; i++) {
      pile.append(giftBox({ wrap: MYSTERY_WRAP, shape: ['square', 'tall', 'wide'][i % 3], tilt: ((i * 7) % 9) - 4 }, { cls: 'mini' }));
    }
    if (!n) pile.append(h('p', { class: 'muted empty' }, 'No gifts yet…'));
    return [
      h('h2', {}, 'Under the tree'),
      h('p', { class: 'count' }, h('strong', {}, `${n}`), ` gift${n === 1 ? '' : 's'} wrapped · `, h('strong', {}, `${view.players.length}`), ` / ${s.maxPlayers} players`),
      pile,
      h(
        'ul',
        { class: 'roster' },
        view.players.map((p) =>
          h('li', { class: p.submitted ? 'done' : '' }, avatar(p.name), h('span', { class: 'nm' }, p.name, isMe(p.id) ? h('em', {}, ' (you)') : null), h('span', { class: 'st' }, p.submitted ? '🎁 ready' : '⏳ shopping…')),
        ),
      ),
    ];
  }

  function shareBlock() {
    const url = view.publicUrl || location.origin;
    const isLocal = !view.publicUrl && /localhost|127\.0\.0\.1/.test(location.host);
    return h(
      'div',
      { class: 'share' },
      h('div', { class: 'share-label' }, '📣 Send everyone this link'),
      h('div', { class: 'share-row' }, h('code', { class: 'share-url' }, url), h('button', { class: 'btn small primary', onclick: () => copy(url) }, 'Copy')),
      isLocal
        ? h('p', { class: 'warn-text' }, '⚠️ This is a localhost link, so only this computer can open it. Restart with “npm run share” to get a public link.')
        : h('p', { class: 'muted' }, 'Screen-sharing? You can also click gifts on behalf of whoever’s turn it is.'),
    );
  }

  function hostLobbyBlock() {
    if (!view.isHost) return null;
    const s = view.settings;
    const ready = view.players.length >= 2 && view.players.every((p) => p.submitted);
    const missing = view.players.filter((p) => !p.submitted).map((p) => p.name);

    const num = (key, label, min, max, suffix = '') =>
      h('label', { class: 'set' }, h('span', {}, label), h('span', { class: 'set-in' }, h('input', { type: 'number', name: key, min, max, value: s[key] }), suffix));
    const chk = (key, label) => h('label', { class: 'set chk' }, h('input', { type: 'checkbox', name: key, checked: s[key] }), h('span', {}, label));
    const form = h(
      'form',
      {
        class: 'settings',
        onsubmit: async (e) => {
          e.preventDefault();
          const patch = {};
          for (const el of form.elements) if (el.name) patch[el.name] = el.type === 'checkbox' ? el.checked : el.value;
          await host('settings', { settings: patch });
          toast('Settings saved');
        },
      },
      h(
        'div',
        { class: 'set-grid' },
        num('maxPlayers', 'Players', 2, 30),
        num('priceCap', 'Price cap', 1, 500, '$'),
        num('maxStealsPerGift', 'Steals before a gift locks', 0, 10),
        num('maxStealsPerTurn', 'Max steals per round', 1, 10),
        num('turnSeconds', 'Turn timer', 15, 900, 'sec'),
        num('lightningAtMinute', 'Steals switch off at', 0, 240, 'min'),
        num('gameMinutes', 'Time budget', 10, 240, 'min'),
      ),
      h('div', { class: 'set-checks' }, chk('autoPickOnTimeout', 'Auto-open a random gift when a turn runs out'), chk('finalSwap', 'Final swap for player #1'), chk('revealGiversAtEnd', 'Reveal who brought what at the end')),
      h('button', { class: 'btn ghost', type: 'submit' }, 'Save settings'),
    );

    const estimate = Math.round(view.players.length * 2.5 + 8);
    return h(
      'section',
      { class: 'panel host' },
      h('h2', {}, '🎩 Host controls'),
      shareBlock(),
      h(
        'table',
        { class: 'host-roster' },
        h('tbody', {}, view.players.map((p) =>
          h(
            'tr',
            {},
            h('td', {}, avatar(p.name), ' ', p.name),
            h('td', {}, p.submitted ? '🎁 gift in' : '⏳ no gift yet'),
            h(
              'td',
              { class: 'acts' },
              h('button', { class: 'btn tiny ghost', title: 'Copy a link that logs this person back in (e.g. if they switch devices)', onclick: () => copy(`${view.publicUrl || location.origin}/?t=${p.token}`) }, '🔗 rejoin link'),
              h('button', { class: 'btn tiny ghost danger-text', onclick: async () => (await confirmModal({ title: `Remove ${p.name}?`, body: 'Their gift is removed too.', ok: 'Remove', danger: true })) && host('kick', { playerId: p.id }) }, '✕'),
            ),
          ),
        )),
      ),
      h(
        'div',
        { class: 'start-row' },
        h(
          'button',
          {
            class: 'btn primary huge',
            disabled: !ready,
            onclick: async () => {
              const ok = await confirmModal({
                title: `Start with ${view.players.length} players?`,
                body: 'Gifts get shuffled and locked in. Turn order is random.',
                ok: 'Let’s go! 🎬',
              });
              if (ok) host('start');
            },
          },
          '🎬 Start the game',
        ),
        h(
          'p',
          { class: 'muted' },
          ready
            ? `Everyone's in. Expect roughly ${estimate} min with chatter; steals stop at minute ${s.lightningAtMinute}.`
            : view.players.length < 2
              ? 'Waiting for players to join…'
              : `Waiting on gifts from: ${missing.join(', ')}`,
        ),
      ),
      h('details', { class: 'settings-wrap' }, h('summary', {}, '⚙️ Game settings'), form),
    );
  }

  // ---------------- game ----------------
  function renderGame(app) {
    ui.mounted = 'game';
    ui.sigs = {};
    mount(app, 
      topBar(),
      h(
        'div',
        { class: 'game-grid' },
        h('div', { class: 'main-col' }, turnBanner(), wrappedSection(), openedSection()),
        h('aside', { class: 'side-col' }, orderPanel(), logPanel()),
      ),
      view.isHost ? hostDock() : null,
    );
  }

  function topBar() {
    const s = view.settings;
    const c = view.clock;
    return h(
      'header',
      { class: 'topbar' },
      h('div', { class: 'brand' }, '🎁 White Elephant'),
      h(
        'div',
        { class: 'clock' },
        h('div', { class: 'clock-text' }, '⏱ ', h('b', { 'data-clock': 'game' }, '0:00'), ` / ${s.gameMinutes}:00`, h('span', { class: 'pace', 'data-clock': 'pace' })),
        h(
          'div',
          { class: 'bar' },
          h('i', { class: 'fill', 'data-clock': 'bar' }),
          h('i', { class: 'mark', style: `left:${Math.min(100, (s.lightningAtMinute / s.gameMinutes) * 100)}%`, title: `Steals switch off at minute ${s.lightningAtMinute}` }, '⚡'),
        ),
      ),
      h(
        'div',
        { class: 'badges' },
        c.paused ? h('span', { class: 'badge paused' }, '⏸ Paused') : null,
        view.phase === 'finalSwap'
          ? h('span', { class: 'badge final' }, '🔄 Final swap')
          : c.stealsAllowed
            ? h('span', { class: 'badge ok' }, '😈 Steals on')
            : h('span', { class: 'badge lightning' }, '⚡ Lightning round'),
        soundToggle(),
      ),
    );
  }

  function turnBanner() {
    const t = view.turn;
    const active = t.activePlayerId;
    const name = nameOf(active);
    const mine = isMe(active);
    const final = view.phase === 'finalSwap';
    let title;
    let sub;
    if (final) {
      title = mine ? 'Final swap — your call!' : `Final swap: ${name}`;
      sub = `${mine ? 'You' : name} can swap with any unlocked gift, or keep ${mine ? 'yours' : 'theirs'}.`;
    } else {
      const canSteal = t.stealable.length > 0;
      title = mine ? 'Your turn! 🎯' : `${name}’s turn`;
      if (t.isStolenFrom) sub = `${mine ? 'You got' : `${name} got`} robbed! ${canSteal ? 'Steal something else or open a new gift.' : 'Open a new gift.'}`;
      else sub = canSteal ? 'Open a wrapped gift, or steal one that’s already open.' : 'Pick a wrapped gift to open.';
      if (!view.clock.stealsAllowed) sub = '⚡ Lightning round — open a wrapped gift.';
    }
    const R = 34;
    return h(
      'section',
      { class: `turn ${mine ? 'mine' : ''} ${final ? 'final' : ''}` },
      avatar(name, 'xl pulse'),
      h(
        'div',
        { class: 'turn-text' },
        h('div', { class: 'kicker' }, final ? 'Last move of the game' : t.isStolenFrom ? `Steal #${t.stealsThisTurn} this round` : `Turn ${view.turnPointer + 1} of ${view.order.length}`),
        h('h2', {}, title),
        h('p', {}, sub),
        view.isHost && !mine ? h('p', { class: 'host-note' }, `🎩 Host: click a gift to play it for ${name}.`) : null,
        final && canAct() ? h('button', { class: 'btn ghost', onclick: () => move('keep') }, `Keep ${mine ? 'my' : 'their'} gift`) : null,
      ),
      h(
        'div',
        { class: 'timer', title: 'Turn timer' },
        h(
          'svg',
          { viewBox: '0 0 80 80' },
          h('circle', { cx: 40, cy: 40, r: R, class: 'track' }),
          h('circle', { cx: 40, cy: 40, r: R, class: 'prog', 'data-clock': 'ring', 'stroke-dasharray': (2 * Math.PI * R).toFixed(1) }),
        ),
        h('span', { 'data-clock': 'turn' }, ''),
      ),
    );
  }

  function wrappedSection() {
    const wrapped = view.gifts.filter((g) => !g.opened);
    if (!wrapped.length) return null;
    const clickable = canAct() && view.phase === 'playing';
    return h(
      'section',
      { class: 'panel board' },
      h('h3', {}, `Under the tree `, h('span', { class: 'muted' }, `· ${wrapped.length} wrapped`)),
      h(
        'div',
        { class: `tree-grid ${clickable ? 'live' : ''}` },
        wrapped.map((g) =>
          giftBox(g, {
            tag: 'button',
            cls: clickable ? 'can' : 'idle',
            label: `Wrapped gift number ${g.label}`,
            onclick: clickable ? () => confirmOpen(g) : null,
          }),
        ),
      ),
    );
  }

  async function confirmOpen(g) {
    const who = isMe(view.turn.activePlayerId) ? '' : ` for ${nameOf(view.turn.activePlayerId)}`;
    const ok = await confirmModal({
      title: `Open gift #${g.label}${who}?`,
      body: h('div', { class: 'modal-gift' }, giftBox(g)),
      ok: 'Unwrap it! ✨',
    });
    if (ok) move('open', g.id).catch(() => {});
  }

  function openedSection() {
    const opened = view.gifts.filter((g) => g.opened);
    const t = view.turn;
    return h(
      'section',
      { class: 'panel board' },
      h('h3', {}, 'Opened ', h('span', { class: 'muted' }, `· ${opened.length}`)),
      opened.length
        ? h('div', { class: 'open-grid' }, opened.map((g) => openedCard(g, t)))
        : h('p', { class: 'muted empty' }, 'Nothing opened yet — the first pick is always a surprise.'),
    );
  }

  function openedCard(g, t) {
    const stealable = canAct() && t.stealable.includes(g.id);
    const why = t.blocked && t.blocked[g.id];
    const final = view.phase === 'finalSwap';
    const holder = nameOf(g.holderId);
    return h(
      'article',
      { class: `ocard ${isMe(g.holderId) ? 'mine' : ''} ${g.locked ? 'locked' : ''} ${g.id === t.forbiddenGiftId ? 'forbidden' : ''}` },
      thumb(g),
      g.locked ? h('span', { class: 'lock-badge' }, '🔒 Locked') : null,
      h('span', { class: 'num' }, `#${g.label}`),
      h(
        'div',
        { class: 'ocard-body' },
        h('h4', { title: g.title }, g.title),
        h('div', { class: 'meta' }, h('span', {}, money(g.price)), stealPips(g), amazonLink(g, 'Amazon ↗')),
        h('div', { class: 'holder' }, avatar(holder), h('span', {}, isMe(g.holderId) ? 'You' : holder)),
        stealable
          ? h(
              'button',
              {
                class: `btn steal ${final ? 'swap' : ''}`,
                onclick: async () => {
                  const who = isMe(t.activePlayerId) ? '' : ` (for ${nameOf(t.activePlayerId)})`;
                  const ok = await confirmModal({
                    title: final ? `Swap for “${g.title}”?${who}` : `Steal “${g.title}” from ${holder}?${who}`,
                    body: final ? `${holder} gets ${isMe(t.activePlayerId) ? 'your' : 'their'} current gift.` : `${holder} will have to pick again.${g.steals + 1 >= view.settings.maxStealsPerGift ? ' This steal locks it 🔒' : ''}`,
                    ok: final ? 'Swap 🔄' : 'Steal it 😈',
                  });
                  if (ok) move(final ? 'swap' : 'steal', g.id).catch(() => {});
                },
              },
              final ? '🔄 Swap' : '😈 Steal',
            )
          : canAct() && why && g.holderId !== t.activePlayerId
            ? h('div', { class: 'why' }, why)
            : null,
      ),
    );
  }

  function orderPanel() {
    return h(
      'section',
      { class: 'panel order' },
      h('h3', {}, 'Turn order'),
      h(
        'ol',
        {},
        view.order.map((pid, i) => {
          const g = giftOf(pid);
          const active = pid === view.turn.activePlayerId;
          const status = active ? h('span', { class: 'st now' }, '🎯 up now') : g ? h('span', { class: 'st has', title: g.title }, `🎁 ${g.title}`) : h('span', { class: 'st wait' }, i > view.turnPointer ? 'waiting' : '—');
          return h('li', { class: active ? 'active' : g ? 'has' : '' }, h('span', { class: 'n' }, i + 1), avatar(nameOf(pid)), h('span', { class: 'nm' }, nameOf(pid), isMe(pid) ? h('em', {}, ' (you)') : null), status);
        }),
      ),
    );
  }

  function logPanel() {
    return h(
      'section',
      { class: 'panel log' },
      h('h3', {}, 'Play-by-play'),
      h('ul', {}, view.log.slice(-25).reverse().map((l) => h('li', { class: `k-${l.kind}` }, l.text))),
    );
  }

  function showRejoinLinks() {
    confirmModal({
      title: '🔗 Rejoin links',
      body: h(
        'div',
        {},
        h('p', {}, 'If someone lost their spot (new device, or you restarted and the public link changed), send them their personal link.'),
        h('ul', { class: 'rejoin-list' }, view.players.map((p) =>
          h('li', {}, avatar(p.name), h('span', {}, p.name), h('button', { class: 'btn tiny primary', onclick: () => copy(`${view.publicUrl || location.origin}/?t=${p.token}`) }, 'Copy link')),
        )),
      ),
      ok: 'Done',
      cancel: 'Close',
    });
  }

  function hostDock() {
    const c = view.clock;
    const confirmThen = (opts, fn) => async () => (await confirmModal(opts)) && fn();
    return h(
      'div',
      { class: 'dock' },
      h('span', { class: 'dock-title' }, '🎩 Host'),
      c.paused ? h('button', { class: 'btn small primary', onclick: () => host('resume') }, '▶ Resume') : h('button', { class: 'btn small', onclick: () => host('pause') }, '⏸ Pause'),
      h('button', { class: 'btn small', onclick: () => host('extend'), title: 'Add a minute to the turn timer' }, '+1 min'),
      h('button', { class: 'btn small', disabled: c.paused, onclick: confirmThen({ title: `Pick a random gift for ${nameOf(view.turn.activePlayerId)}?`, ok: '🎲 Random' }, () => host('random')) }, '🎲 Random pick'),
      view.phase === 'playing'
        ? h('button', { class: 'btn small', onclick: () => host('steals', { disabled: !c.stealsDisabledManually }) }, c.stealsDisabledManually ? '😈 Steals back on' : '⚡ Steals off')
        : null,
      h('button', { class: 'btn small', onclick: () => host('undo') }, '↩ Undo'),
      h('button', { class: 'btn small', onclick: showRejoinLinks, title: 'Personal links that log each player back in' }, '🔗 Rejoin links'),
      h(
        'button',
        { class: 'btn small', onclick: confirmThen({ title: 'Out of time?', body: 'Everyone still waiting gets one of the remaining wrapped gifts at random, and the game ends.', ok: '⏩ Finish now', danger: true }, () => host('finish')) },
        '⏩ Finish now',
      ),
      h(
        'button',
        { class: 'btn small ghost', onclick: confirmThen({ title: 'Back to the lobby?', body: 'This abandons the current game. Players and their gifts are kept.', ok: 'Back to lobby', danger: true }, () => host('lobby')) },
        '🏠',
      ),
    );
  }

  // ---------------- done ----------------
  function renderDone(app) {
    ui.mounted = 'done';
    ui.sigs = {};
    const totalSteals = view.gifts.reduce((a, g) => a + g.steals, 0);
    const hottest = view.gifts.slice().sort((a, b) => b.steals - a.steals)[0];
    mount(app, 
      h(
        'header',
        { class: 'hero done' },
        h('h1', {}, 'That’s a wrap! 🎉'),
        h('p', { class: 'tagline' }, `Finished in ${fmt(view.clock.elapsedMs)} · ${totalSteals} steal${totalSteals === 1 ? '' : 's'}`, hottest && hottest.steals ? ` · Most wanted: ${hottest.title}` : ''),
        h('div', { class: 'row center' }, soundToggle()),
      ),
      h(
        'section',
        { class: 'results' },
        view.order.map((pid) => {
          const g = giftOf(pid);
          if (!g) return null;
          return h(
            'article',
            { class: `rcard ${isMe(pid) ? 'mine' : ''}` },
            h('div', { class: 'rhead' }, avatar(nameOf(pid)), h('strong', {}, isMe(pid) ? `${nameOf(pid)} (you)` : nameOf(pid)), h('span', { class: 'muted' }, 'takes home')),
            thumb(g),
            h('h4', {}, g.title),
            h('div', { class: 'meta' }, h('span', {}, money(g.price)), g.steals ? h('span', {}, `😈 stolen ${g.steals}×`) : h('span', {}, 'never stolen')),
            g.giverName ? h('div', { class: 'giver' }, '🎁 from ', h('strong', {}, g.giverName)) : null,
            amazonLink(g),
          );
        }),
      ),
      view.isHost
        ? h(
            'div',
            { class: 'row center host-end' },
            h('button', { class: 'btn ghost', onclick: async () => (await confirmModal({ title: 'Back to the lobby?', body: 'Players and gifts are kept, so you can replay.', ok: 'Back to lobby' })) && host('lobby') }, '🏠 Back to lobby'),
            h('button', { class: 'btn ghost danger-text', onclick: async () => (await confirmModal({ title: 'Start completely fresh?', body: 'Removes all players and gifts.', ok: 'Wipe everything', danger: true })) && host('wipe') }, '🧹 New game (wipe all)'),
          )
        : null,
    );
  }

  // ---------------- clocks ----------------
  function tick() {
    if (!view) return;
    const live = inGame() && !view.clock.paused;
    const d = live ? Date.now() - recvAt : 0;
    const el = view.clock.elapsedMs + d;
    const s = view.settings;
    const budget = s.gameMinutes * 60000;
    for (const n of document.querySelectorAll('[data-clock]')) {
      const kind = n.dataset.clock;
      if (kind === 'game') n.textContent = fmt(el);
      else if (kind === 'bar') {
        n.style.width = `${Math.min(100, (el / budget) * 100)}%`;
        n.classList.toggle('late', el > budget * 0.85);
      } else if (kind === 'pace') {
        const opened = view.gifts.filter((g) => g.opened).length;
        if (view.phase !== 'playing' || opened < 2) n.textContent = '';
        else {
          const proj = (el / opened) * view.gifts.length;
          n.textContent = ` · projected finish ≈ ${Math.round(proj / 60000)} min`;
          n.classList.toggle('warn', proj > budget * 0.95);
        }
      } else if (kind === 'turn' || kind === 'ring') {
        const total = s.turnSeconds * 1000;
        const remain = total - (view.clock.turnElapsedMs + d);
        if (kind === 'turn') {
          n.textContent = view.clock.paused ? '⏸' : remain >= 0 ? fmt(remain + 999) : `+${fmt(-remain)}`;
          n.parentElement.classList.toggle('over', remain < 0);
          n.parentElement.classList.toggle('soon', remain >= 0 && remain < 20000);
        } else {
          const len = 2 * Math.PI * 34;
          n.setAttribute('stroke-dashoffset', (len * (1 - Math.max(0, remain) / total)).toFixed(1));
        }
      }
    }
  }
  setInterval(tick, 250);

  // ---------------- sound ----------------
  let soundOn = LS.getItem('we.sound') !== 'off';
  let actx = null;
  function soundToggle() {
    return h(
      'button',
      {
        class: 'btn tiny ghost',
        title: 'Sound effects',
        onclick: (e) => {
          soundOn = !soundOn;
          LS.setItem('we.sound', soundOn ? 'on' : 'off');
          e.currentTarget.textContent = soundOn ? '🔊' : '🔇';
        },
      },
      soundOn ? '🔊' : '🔇',
    );
  }
  function tones(notes, type = 'triangle', vol = 0.12) {
    if (!soundOn) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const t0 = actx.currentTime + 0.02;
      for (const [f, dur, at] of notes) {
        const o = actx.createOscillator();
        const g = actx.createGain();
        o.type = type;
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t0 + at);
        g.gain.exponentialRampToValueAtTime(vol, t0 + at + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
        o.connect(g).connect(actx.destination);
        o.start(t0 + at);
        o.stop(t0 + at + dur + 0.05);
      }
    } catch {}
  }
  const sfx = {
    rattle: () => tones([[180, 0.08, 0], [200, 0.08, 0.15], [170, 0.08, 0.3], [210, 0.08, 0.45], [190, 0.08, 0.6]], 'square', 0.04),
    reveal: () => tones([[523, 0.25, 0], [659, 0.25, 0.1], [784, 0.25, 0.2], [1047, 0.6, 0.3]]),
    steal: () => tones([[392, 0.25, 0], [330, 0.25, 0.22], [262, 0.6, 0.44]], 'sawtooth', 0.05),
    fanfare: () => tones([[523, 0.2, 0], [523, 0.2, 0.2], [523, 0.2, 0.4], [698, 0.8, 0.6]]),
  };

  // ---------------- confetti ----------------
  const cv = $('#confetti');
  const ctx = cv.getContext('2d');
  let bits = [];
  let raf = 0;
  function confetti(n = 180, originY = 0.45) {
    cv.width = innerWidth;
    cv.height = innerHeight;
    const colors = ['#ffd166', '#ef476f', '#06d6a0', '#118ab2', '#f78c6b', '#ffffff', '#e63946'];
    for (let i = 0; i < n; i++) {
      bits.push({
        x: cv.width / 2 + (Math.random() - 0.5) * 160,
        y: cv.height * originY,
        vx: (Math.random() - 0.5) * 18,
        vy: -Math.random() * 16 - 4,
        r: Math.random() * 6,
        vr: (Math.random() - 0.5) * 0.4,
        w: 6 + Math.random() * 6,
        h: 8 + Math.random() * 10,
        c: colors[(Math.random() * colors.length) | 0],
      });
    }
    if (!raf) raf = requestAnimationFrame(frame);
  }
  function frame() {
    ctx.clearRect(0, 0, cv.width, cv.height);
    for (const b of bits) {
      b.vy += 0.38;
      b.vx *= 0.99;
      b.x += b.vx;
      b.y += b.vy;
      b.r += b.vr;
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.rotate(b.r);
      ctx.fillStyle = b.c;
      ctx.fillRect(-b.w / 2, -b.h / 2, b.w, b.h * Math.abs(Math.cos(b.r * 2)));
      ctx.restore();
    }
    bits = bits.filter((b) => b.y < cv.height + 40);
    raf = bits.length ? requestAnimationFrame(frame) : 0;
    if (!raf) ctx.clearRect(0, 0, cv.width, cv.height);
  }

  // ---------------- big moments (overlay) ----------------
  const ov = $('#overlay');
  const queue = [];
  let busy = false;
  function enqueue(scene) {
    queue.push(scene);
    if (!busy) next();
  }
  function next() {
    const scene = queue.shift();
    if (!scene) {
      busy = false;
      ov.hidden = true;
      ov.replaceChildren();
      return;
    }
    busy = true;
    let finished = false;
    const timers = [];
    const finish = () => {
      if (finished) return;
      finished = true;
      timers.forEach(clearTimeout);
      ov.onclick = null;
      next();
    };
    const later = (ms, fn) => timers.push(setTimeout(fn, ms));
    ov.hidden = false;
    scene({ finish, later });
  }

  function handleEvents(prev) {
    const ev = view.lastEvent;
    const seq = ev ? ev.seq : 0;
    if (seenSeq === null || seq < seenSeq) {
      seenSeq = seq; // first load (or server reset): don't replay old animations
      return;
    }
    if (seq === seenSeq) return;
    seenSeq = seq;
    if (ev.type === 'undo') {
      queue.length = 0;
      if (busy) next();
      toast('↩️ Host undid the last move');
      return;
    }
    if (ev.type === 'start') enqueue(startScene);
    if (ev.type === 'open') enqueue((ctl) => revealScene(ctl, ev));
    if (ev.type === 'steal') enqueue((ctl) => stealScene(ctl, ev));
    if (ev.type === 'swap') enqueue((ctl) => swapScene(ctl, ev));
    if (ev.type === 'keep') toast(`${nameOf(ev.actorId)} kept their gift`);
    if (prev && prev.phase !== 'done' && view.phase === 'done') enqueue(finaleScene);
  }

  function startScene({ finish, later }) {
    const first = nameOf(view.order[0]);
    ov.replaceChildren(
      h(
        'div',
        { class: 'ov-scene start' },
        h('div', { class: 'ov-pile' }, view.gifts.slice(0, 5).map((g) => giftBox(g))),
        h('h2', {}, 'Let the games begin!'),
        h('p', {}, isMe(view.order[0]) ? 'You go first 🎯' : `${first} goes first`),
      ),
    );
    sfx.fanfare();
    ov.onclick = finish;
    later(3200, finish);
  }

  function revealCard(g, line) {
    return h(
      'div',
      { class: 'reveal-card' },
      thumb(g),
      h('div', { class: 'rc-body' }, h('div', { class: 'kicker' }, line), h('h2', {}, g.title), h('div', { class: 'meta' }, h('span', { class: 'price' }, money(g.price)), amazonLink(g))),
    );
  }

  function revealScene({ finish, later }, ev) {
    const g = giftById(ev.giftId);
    if (!g || !g.opened) return finish();
    const actor = isMe(ev.actorId) ? 'You' : nameOf(ev.actorId);
    const box = giftBox(g, { cls: 'big' });
    const card = revealCard(g, `${actor} unwrapped gift #${g.label}${ev.auto ? ' (time ran out!)' : ''}`);
    const scene = h(
      'div',
      { class: 'ov-scene reveal' },
      h('div', { class: 'ov-kicker' }, `${actor} ${isMe(ev.actorId) ? 'are' : 'is'} opening gift #${g.label}…`),
      h('div', { class: 'stage' }, h('div', { class: 'rays' }), box, h('div', { class: 'flash' })),
      card,
      h('div', { class: 'ov-hint' }, 'click anywhere to continue'),
    );
    ov.replaceChildren(scene);
    let shown = false;
    const show = () => {
      if (shown) return;
      shown = true;
      scene.classList.add('popped');
      confetti();
      sfx.reveal();
    };
    sfx.rattle();
    requestAnimationFrame(() => box.classList.add('shake'));
    later(1600, show);
    later(12000, finish);
    ov.onclick = (e) => {
      if (e.target.closest('a')) return;
      shown ? finish() : show();
    };
  }

  function stealScene({ finish, later }, ev) {
    const g = giftById(ev.giftId);
    if (!g) return finish();
    const thief = isMe(ev.actorId) ? 'You' : nameOf(ev.actorId);
    const victim = isMe(ev.victimId) ? 'you' : nameOf(ev.victimId);
    ov.replaceChildren(
      h(
        'div',
        { class: 'ov-scene steal' },
        h('div', { class: 'steal-row' }, h('div', { class: 'who' }, avatar(nameOf(ev.victimId), 'xl'), h('span', {}, nameOf(ev.victimId))), h('div', { class: 'steal-card' }, thumb(g), h('strong', {}, g.title)), h('div', { class: 'who' }, avatar(nameOf(ev.actorId), 'xl'), h('span', {}, nameOf(ev.actorId)))),
        h('div', { class: 'stamp' }, 'STOLEN!'),
        h('h2', {}, `${thief} stole it from ${victim} 😈`),
        ev.locked ? h('p', { class: 'locked-note' }, `🔒 That was steal #${view.settings.maxStealsPerGift} — it’s locked with ${thief === 'You' ? 'you' : thief} now.`) : null,
        h('p', { class: 'next-up' }, isMe(ev.victimId) ? 'Your turn again — steal something else or open a new gift.' : `${nameOf(ev.victimId)}, you’re up!`),
      ),
    );
    sfx.steal();
    ov.onclick = finish;
    later(5000, finish);
  }

  function swapScene({ finish, later }, ev) {
    const g = giftById(ev.giftId);
    const other = ev.otherGiftId && giftById(ev.otherGiftId);
    if (!g) return finish();
    ov.replaceChildren(
      h(
        'div',
        { class: 'ov-scene steal' },
        h('div', { class: 'steal-row' }, h('div', { class: 'steal-card' }, thumb(g), h('strong', {}, g.title), h('span', {}, `→ ${nameOf(ev.actorId)}`)), h('div', { class: 'swap-arrows' }, '⇄'), other ? h('div', { class: 'steal-card' }, thumb(other), h('strong', {}, other.title), h('span', {}, `→ ${nameOf(ev.victimId)}`)) : null),
        h('div', { class: 'stamp swap' }, 'FINAL SWAP!'),
      ),
    );
    sfx.steal();
    ov.onclick = finish;
    later(5000, finish);
  }

  function finaleScene({ finish, later }) {
    const mine = view.me && giftOf(view.me.id);
    ov.replaceChildren(
      h(
        'div',
        { class: 'ov-scene finale' },
        h('h2', {}, 'That’s a wrap! 🎉'),
        mine ? h('p', {}, 'You’re taking home:') : h('p', {}, 'Everyone’s got a gift.'),
        mine ? revealCard(mine, 'Yours to keep') : null,
        h('div', { class: 'ov-hint' }, 'click to see everyone’s haul'),
      ),
    );
    ov.querySelector('.reveal-card') && ov.querySelector('.reveal-card').classList.add('static');
    sfx.fanfare();
    confetti(260, 0.3);
    later(700, () => confetti(200, 0.5));
    ov.onclick = (e) => !e.target.closest('a') && finish();
    later(10000, finish);
  }

  connect();
})();
