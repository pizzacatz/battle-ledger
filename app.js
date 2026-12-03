/* Battle Ledger — UI layer. Data lives in IndexedDB; everything is computed in memory. */
(function () {
  'use strict';
  const P = window.PASRS;
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (w, n) => (n ? (100 * w / n).toFixed(1) + '%' : '—');
  const CONCURRENCY = 6;

  /* ---------------- IndexedDB ---------------- */
  let db;
  function openDB() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('pasrs-fast', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('games', { keyPath: 'id' });
        d.createObjectStore('logs', { keyPath: 'id' });
        d.createObjectStore('kv');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  const tx = (store, mode, fn) => new Promise((res, rej) => {
    const t = db.transaction(store, mode); const s = t.objectStore(store);
    const out = fn(s); t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out); t.onerror = () => rej(t.error);
  });
  const getAll = store => tx(store, 'readonly', s => s.getAll());
  const put = (store, val, key) => tx(store, 'readwrite', s => (key === undefined ? s.put(val) : s.put(val, key)));
  const kvGet = key => tx('kv', 'readonly', s => s.get(key));

  /* ---------------- State ---------------- */
  const S = {
    tab: 'home', profiles: [], pid: null, games: new Map(), errors: new Map(), busy: 0, done: 0, total: 0,
    sort: {}, cache: null,
  };
  const prof = () => S.profiles.find(p => p.id === S.pid);
  function newProfile(name) {
    return { id: 'p' + Date.now().toString(36), name: name || 'My Team', names: [], pasteUrl: '', pasteText: '', pasteTitle: '',
      pasteFormat: '', team: [], replays: [], notes: {}, filters: {}, minSample: 4, archetypes: [], archMatch: 5 };
  }
  let saveT;
  function saveProfiles() {
    clearTimeout(saveT);
    saveT = setTimeout(() => { put('kv', S.profiles, 'profiles'); put('kv', S.pid, 'pid'); }, 150);
  }
  function invalidate() { S.cache = null; }

  /** Views + filtered views, memoised until data/filters change. */
  function data() {
    if (S.cache) return S.cache;
    const p = prof();
    const ids = new Set(p.names.map(P.toID).filter(Boolean));
    const all = [];
    p.replays.forEach((r, i) => {
      const g = S.games.get(r.id);
      if (!g) return;
      const v = P.view(g, ids, p.notes);
      v.n = i + 1; v.url = r.url;
      all.push(v);
    });
    const ok = all.filter(v => !v.error);
    const filtered = P.filterViews(ok, p.filters);
    S.cache = { all, ok, filtered, stats: P.stats(filtered, p.team, { minSample: p.minSample }) };
    return S.cache;
  }

  /* ---------------- Sprites ---------------- */
  const spriteURL = sp => 'https://play.pokemonshowdown.com/sprites/gen5/' + P.spriteId(sp) + '.png';
  const ic = (sp, cls) => sp ? `<img class="ic ${cls || ''}" loading="lazy" src="${spriteURL(sp)}" alt="${esc(sp)}" title="${esc(sp)}">` : '';
  const mons = list => `<span class="mons">${(list || []).map(x => ic(x)).join('')}</span>`;
  document.addEventListener('error', e => {
    const t = e.target;
    if (t.tagName === 'IMG' && t.classList.contains('ic')) {
      const s = document.createElement('span'); s.className = 'ict'; s.textContent = t.alt; s.title = t.alt; t.replaceWith(s);
    }
  }, true);

  /* ---------------- Fetching ---------------- */
  const queue = [];
  let running = 0;
  function enqueue(ids) {
    for (const id of ids) if (!S.games.has(id) && !queue.includes(id)) queue.push(id);
    S.total = S.done + queue.length + running;
    pump();
  }
  function pump() {
    while (running < CONCURRENCY && queue.length) {
      const id = queue.shift(); running++;
      fetchReplay(id).catch(err => { S.errors.set(id, String(err.message || err)); })
        .finally(() => { running--; S.done++; status(); if (!queue.length && !running) { S.done = S.total = 0; invalidate(); render(); status(); } else if (S.done % 10 === 0) { invalidate(); render(); } pump(); });
    }
    status();
  }
  async function fetchReplay(id) {
    const r = await fetch('https://replay.pokemonshowdown.com/' + id + '.json');
    if (!r.ok) throw new Error(r.status === 404 ? 'Replay not found (404)' : 'HTTP ' + r.status);
    const json = await r.json();
    const g = P.parseReplay(json);
    g.id = id;
    S.games.set(id, g); S.errors.delete(id);
    await put('logs', { id, json: { id, log: json.log, format: json.format, formatid: json.formatid, uploadtime: json.uploadtime, players: json.players } });
    await put('games', g);
  }
  function status() {
    const el = $('#status');
    if (S.total) el.innerHTML = `Fetching ${S.done}/${S.total} <span class="prog"><i style="width:${100 * S.done / S.total}%"></i></span>`;
    else el.textContent = navigator.onLine ? `${S.games.size} replays cached` : `Offline · ${S.games.size} replays cached`;
  }

  async function loadPaste(p) {
    const m = p.pasteUrl.match(/pokepast\.es\/([0-9a-f]+)/i);
    if (!m) throw new Error('That does not look like a pokepast.es link');
    const r = await fetch('https://pokepast.es/' + m[1] + '/json');
    if (!r.ok) throw new Error('pokepast.es returned HTTP ' + r.status);
    const j = await r.json();
    p.pasteText = j.paste; p.pasteTitle = j.title || '';
    const f = (j.notes || '').match(/Format:\s*(\S+)/i); p.pasteFormat = f ? f[1] : '';
    p.team = P.parsePaste(j.paste);
  }

  async function importFromShowdown(user, format, max) {
    const found = [];
    let before = '';
    for (let page = 0; page < 40 && found.length < max; page++) {
      const u = 'https://replay.pokemonshowdown.com/search.json?user=' + encodeURIComponent(user) + (format ? '&format=' + encodeURIComponent(format) : '') + (before ? '&before=' + before : '');
      const r = await fetch(u);
      if (!r.ok) throw new Error('Showdown search returned HTTP ' + r.status);
      const list = await r.json();
      for (const x of list.slice(0, 50)) found.push(x);
      if (list.length < 51) break;
      before = list[49].uploadtime;
    }
    return found.slice(0, max);
  }

  /* ---------------- Tabs ---------------- */
  const TABS = [
    ['home', 'Home'], ['replays', 'Replays'], ['games', 'Game by Game'], ['sets', 'Match by Match'],
    ['usage', 'Usage'], ['matchups', 'Matchups'], ['plans', 'Game Plans'], ['moves', 'Move Usage'], ['data', 'Data & FAQ'],
  ];
  function renderTabs() {
    $('#tabs').innerHTML = TABS.map(([k, l]) => `<button data-tab="${k}" class="${S.tab === k ? 'on' : ''}">${l}</button>`).join('');
    $('#profileSel').innerHTML = S.profiles.map(p => `<option value="${p.id}" ${p.id === S.pid ? 'selected' : ''}>${esc(p.name)}</option>`).join('') + '<option value="__new">+ New team profile…</option>';
  }
  $('#tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { S.tab = b.dataset.tab; location.hash = S.tab; render(); } });
  $('#profileSel').addEventListener('change', e => {
    if (e.target.value === '__new') {
      const name = prompt('Name for the new team profile:', 'New Team');
      if (name) { const p = newProfile(name); p.names = [...prof().names]; S.profiles.push(p); S.pid = p.id; S.tab = 'home'; }
    } else S.pid = e.target.value;
    saveProfiles(); invalidate(); render();
  });

  function render() {
    renderTabs();
    const fn = R[S.tab] || R.home;
    const main = $('#main');
    const y = window.scrollY;
    // Preserve focus on filter text input while re-rendering
    const active = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.keep : null;
    const selStart = active ? document.activeElement.selectionStart : 0;
    main.innerHTML = fn();
    if (active) { const el = main.querySelector(`[data-keep="${active}"]`); if (el) { el.focus(); try { el.setSelectionRange(selStart, selStart); } catch (_) {} } }
    window.scrollTo(0, y);
  }

  /* ---------------- Shared widgets ---------------- */
  function errorsBanner() {
    const p = prof(); const d = data(); const msgs = [];
    if (!p.names.length) msgs.push('Add your Showdown name(s) on the Home tab.');
    if (p.team.length && p.team.length < 6) msgs.push('Your paste has fewer than 6 Pokémon.');
    const nameErr = d.all.filter(v => v.error === 'name').length;
    if (nameErr) msgs.push(`${nameErr} replay(s) don't include any of your Showdown names. Check the Home tab for typos or missing alts.`);
    const fetchErr = p.replays.filter(r => S.errors.has(r.id)).length;
    if (fetchErr) msgs.push(`${fetchErr} replay(s) failed to load. See the Replays tab.`);
    return msgs.map(m => `<div class="err">${esc(m)}</div>`).join('');
  }

  function options(list, cur, anyLabel) {
    return `<option value="-any-">${anyLabel || '-any-'}</option>` + list.map(x => `<option ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');
  }
  function filterBar() {
    const p = prof(); const f = p.filters; const d = data();
    const uniq = fn => [...new Set(d.ok.flatMap(fn))].filter(Boolean).sort();
    const myMons = [...new Set([...p.team.map(t => t.canon), ...uniq(v => v.me.brought)])];
    const oppMons = uniq(v => v.opp.preview);
    const gimmicks = uniq(v => [v.me.mega || (v.me.tera && v.me.tera.species) || 'None']);
    const formats = uniq(v => [v.g.format]);
    const sel = (k, label, list) => `<label class="f">${label}<select data-filter="${k}">${options(list, f[k])}</select></label>`;
    const desc = describeFilters(f);
    return `<div class="filters">
      <label class="f">Result<select data-filter="result">${options(['Win', 'Loss'], f.result)}</select></label>
      ${sel('oppTeam', 'Opp has on team', oppMons)}${sel('oppBrought', 'Opp brought', oppMons)}${sel('oppLead', 'Opp lead', oppMons)}${sel('oppBack', 'Opp back', oppMons)}
      ${sel('myUsed', 'I brought', myMons)}${sel('myLead', 'My lead', myMons)}${sel('myBack', 'My back', myMons)}${sel('gimmick', 'My Mega/Tera', gimmicks)}
      <label class="f">Sheets<select data-filter="ots">${options(['OTS', 'CTS'], f.ots)}</select></label>
      ${formats.length > 1 ? sel('format', 'Format', formats) : ''}
      <label class="f">Min opp Elo<input type="number" data-filter="minElo" data-keep="minElo" value="${esc(f.minElo || '')}" style="width:90px"></label>
      <label class="f">Search opp / notes<input type="text" data-filter="text" data-keep="ftext" value="${esc(f.text || '')}" style="width:150px"></label>
      <button class="btn sec" data-act="clearFilters">Clear</button>
      <div class="desc">${desc ? esc(desc) + ' · ' : ''}<b>${d.filtered.length}</b> of ${d.ok.length} games</div>
    </div>`;
  }
  function describeFilters(f) {
    const parts = [];
    const a = (k, t) => { if (f[k] && f[k] !== '-any-') parts.push(t.replace('$', f[k])); };
    a('result', 'Every $'); a('oppTeam', '$ on opposing team'); a('oppBrought', 'opponent brought $'); a('oppLead', 'opponent led $');
    a('oppBack', 'opponent had $ in back'); a('myUsed', 'I brought $'); a('myLead', 'I led $'); a('myBack', 'I had $ in back');
    a('gimmick', 'my Mega/Tera was $'); a('ots', '$ games'); a('format', '$');
    if (f.minElo) parts.push('opponent Elo ≥ ' + f.minElo);
    if (f.text) parts.push(`matching "${f.text}"`);
    return parts.join(', ');
  }
  document.addEventListener('change', e => {
    const k = e.target.dataset.filter;
    if (k && e.target.tagName === 'SELECT') { prof().filters[k] = e.target.value; saveProfiles(); invalidate(); render(); }
  });
  let filtT;
  document.addEventListener('input', e => {
    const k = e.target.dataset.filter;
    if (k && e.target.tagName === 'INPUT') {
      prof().filters[k] = e.target.value.trim();
      clearTimeout(filtT); filtT = setTimeout(() => { saveProfiles(); invalidate(); render(); }, 120);
    }
    if (e.target.classList.contains('note')) {
      const id = e.target.dataset.id; prof().notes[id] = e.target.value; saveProfiles(); invalidate();
    }
  });

  function bar(w, n, label) {
    const r = n ? w / n : 0;
    return `<div class="bar" title="${esc(label || '')}${w} of ${n}"><div class="track"><div class="fill" style="width:${(r * 100).toFixed(1)}%"></div></div><span class="v">${pct(w, n)} <span class="muted">(${w}/${n})</span></span></div>`;
  }

  function sortable(key, cols, rows) {
    const s = S.sort[key] || { i: -1, d: 1 };
    if (s.i >= 0) {
      const get = cols[s.i].sort;
      rows = [...rows].sort((a, b) => { const x = get(a), y = get(b); return (x > y ? 1 : x < y ? -1 : 0) * s.d; });
    }
    return `<table><thead><tr>${cols.map((c, i) => `<th class="${c.cls || ''}" ${c.sort ? `data-sort="${key}:${i}"` : ''}>${c.h}${s.i === i ? (s.d > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${cols.map(c => `<td class="${c.cls || ''}">${c.td(r)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }
  document.addEventListener('click', e => {
    const th = e.target.closest('th[data-sort]');
    if (th) {
      const [key, i] = th.dataset.sort.split(':'); const s = S.sort[key] || { i: -1, d: 1 };
      S.sort[key] = s.i === +i ? { i: +i, d: -s.d } : { i: +i, d: -1 };
      render(); return;
    }
    const b = e.target.closest('[data-act]');
    if (b) ACT[b.dataset.act] && ACT[b.dataset.act](b, e);
  });

  /* ---------------- Pages ---------------- */
  const R = {};

  R.home = () => {
    const p = prof();
    return `${errorsBanner()}
    <div class="grid g2">
      <div class="panel">
        <h2>1 · Team profile</h2>
        <div class="row">
          <label class="f">Profile name<input type="text" id="pName" value="${esc(p.name)}" style="width:240px"></label>
          <button class="btn sec" data-act="saveSetup">Save</button>
          <button class="btn danger" data-act="deleteProfile" ${S.profiles.length < 2 ? 'disabled' : ''}>Delete profile</button>
        </div>
        <p class="small muted">One profile per team. When you change your team, make a new profile instead of a new spreadsheet copy. Replays you've already downloaded are shared between profiles, so nothing is fetched twice.</p>
        <h2>2 · Your Showdown name(s)</h2>
        <label class="f">Comma-separated, include alts<input type="text" id="pNames" value="${esc(p.names.join(', '))}" style="width:100%"></label>
        <h2 style="margin-top:14px">3 · Your team paste</h2>
        <div class="row">
          <label class="f" style="flex:1">pokepast.es link<input type="url" id="pUrl" value="${esc(p.pasteUrl)}" style="width:100%" placeholder="https://pokepast.es/…"></label>
          <button class="btn" data-act="loadPaste">Load paste</button>
        </div>
        <details style="margin-top:8px"><summary class="small">…or paste the team text directly</summary>
          <textarea id="pText" placeholder="Showdown export text">${esc(p.pasteText)}</textarea>
          <button class="btn sec" data-act="useText">Use this text</button>
        </details>
        <h2 style="margin-top:14px">4 · Add replays</h2>
        <p class="small">Go to the <a href="#replays" data-act="go" data-tab="replays">Replays</a> tab and paste links, or pull your public replays straight from Showdown. Everything else is automatic.</p>
      </div>
      <div class="panel">
        <h2>${esc(p.pasteTitle || 'Team')}</h2>
        ${p.pasteFormat ? `<div class="small muted" style="margin:-6px 0 10px">${esc(p.pasteFormat)}</div>` : ''}
        ${p.team.length ? `<div class="grid g3">${p.team.map(t => `<div class="mon-card">${ic(t.canon, 'lg')}<div><b>${esc(t.species)}</b>${t.nickname ? ` <span class="muted">"${esc(t.nickname)}"</span>` : ''}<div class="small muted">${esc(t.item)}${t.ability ? ' · ' + esc(t.ability) : ''}${t.tera ? ' · Tera ' + esc(t.tera) : ''}</div><ul>${t.moves.map(m => `<li>${esc(m)}</li>`).join('')}</ul></div></div>`).join('')}</div>` : '<p class="muted">No team loaded yet.</p>'}
      </div>
    </div>`;
  };

  R.replays = () => {
    const p = prof(); const d = data();
    const byId = new Map(d.all.map(v => [v.id, v]));
    const counts = {};
    p.replays.forEach(r => { counts[r.id] = (counts[r.id] || 0) + 1; });
    const rows = p.replays.map((r, i) => {
      const v = byId.get(r.id); const err = S.errors.get(r.id);
      let st;
      if (err) st = `<span class="pill L" title="${esc(err)}">Error</span>`;
      else if (!v) st = `<span class="muted">${navigator.onLine ? 'loading…' : 'offline'}</span>`;
      else if (v.error) st = `<span class="pill T" title="None of your names are in this replay">Name?</span>`;
      else st = `<span class="pill ${v.result[0]}">${v.result[0]}</span>`;
      return `<tr><td class="num muted">${i + 1}</td><td><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.id)}</a>${counts[r.id] > 1 ? ' <span class="pill T">DUPE</span>' : ''}</td><td>${st}</td>
        <td>${v && !v.error ? esc(v.oppName) : ''}</td><td>${v && !v.error ? mons(v.opp.preview) : ''}</td>
        <td><input class="note" data-id="${esc(r.id)}" value="${esc(p.notes[r.id] || '')}" placeholder="notes"></td>
        <td><button class="btn sec" data-act="removeReplay" data-i="${i}" title="Remove">✕</button></td></tr>`;
    }).reverse().join('');
    return `${errorsBanner()}
    <div class="grid g2">
      <div class="panel">
        <h2>Add replay links</h2>
        <textarea id="links" placeholder="One or more replay links: separate them with spaces, commas or new lines"></textarea>
        <div class="row" style="margin-top:8px"><button class="btn" data-act="addLinks">Add replays</button><span class="small muted">Private replay links (ending in …pw) work too.</span></div>
      </div>
      <div class="panel">
        <h2>Import from Showdown</h2>
        <p class="small muted" style="margin-top:-4px">Finds your <b>public</b> saved replays by username.</p>
        <div class="row">
          <label class="f">Username<input type="text" id="impUser" value="${esc(p.names[0] || '')}" style="width:160px"></label>
          <label class="f">Format id<input type="text" id="impFormat" value="${esc(p.pasteFormat || '')}" placeholder="e.g. gen9championsvgc2026regma" style="width:230px"></label>
          <label class="f">Max<input type="number" id="impMax" value="200" style="width:80px"></label>
          <button class="btn" data-act="importSD">Import</button>
        </div>
        <div id="impMsg" class="small" style="margin-top:6px"></div>
      </div>
    </div>
    <div class="panel"><h2>Replays (${p.replays.length})</h2>
      <div class="row" style="margin-bottom:8px"><button class="btn sec" data-act="retry">Retry failed</button><button class="btn sec" data-act="removeDupes">Remove dupes</button></div>
      <div class="scroll"><table><thead><tr><th>#</th><th>Replay</th><th>Result</th><th>Opponent</th><th>Opposing team</th><th>Notes</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan=7 class="muted">No replays yet.</td></tr>'}</tbody></table></div>
    </div>`;
  };

  R.games = () => {
    const d = data();
    const cols = [
      { h: '#', cls: 'num', td: v => `<a href="${esc(v.url)}" target="_blank" rel="noopener">${v.n}</a>`, sort: v => v.n },
      { h: 'Result', td: v => `<span class="pill ${v.result[0]}">${v.result}</span>`, sort: v => v.result },
      { h: 'Opponent', td: v => esc(v.oppName), sort: v => v.oppName.toLowerCase() },
      { h: 'Opposing team', td: v => mons(v.opp.preview) },
      { h: 'My leads', td: v => mons(v.me.leads), sort: v => v.me.leads.join() },
      { h: 'My back', td: v => mons(v.myBack), sort: v => v.myBack.join() },
      { h: 'Opp leads', td: v => mons(v.opp.leads), sort: v => v.opp.leads.join() },
      { h: 'Opp back', td: v => mons(v.oppBack), sort: v => v.oppBack.join() },
      { h: 'My Mega/Tera', td: v => gim(v.me), sort: v => gimTxt(v.me) },
      { h: 'Opp Mega/Tera', td: v => gim(v.opp), sort: v => gimTxt(v.opp) },
      { h: 'OTS', td: v => v.g.ots ? (sheetTip(v) || 'OTS') : '', sort: v => v.g.ots ? 1 : 0 },
      { h: 'Turns', cls: 'num', td: v => v.g.turns, sort: v => v.g.turns },
      { h: 'My Elo', cls: 'num', td: v => v.myElo ? `${v.myElo} → ${v.myEloAfter}` : '', sort: v => v.myElo || 0 },
      { h: 'Opp Elo', cls: 'num', td: v => v.oppElo || '', sort: v => v.oppElo || 0 },
      { h: 'Notes', td: v => `<input class="note" data-id="${esc(v.id)}" value="${esc(v.note)}">` },
    ];
    const rows = [...d.filtered].reverse();
    return `${errorsBanner()}${filterBar()}<div class="panel"><div class="row" style="justify-content:space-between;margin-bottom:6px"><h2>Game by Game</h2><button class="btn sec" data-act="csv">Export CSV</button></div><div class="scroll">${sortable('games', cols, rows)}</div></div>`;
  };
  const gimTxt = s => s.mega ? s.mega + ' (Mega)' : s.tera ? s.tera.species + ' (' + s.tera.type + ')' : '';
  const gim = s => s.mega ? `${ic(s.mega)}<span class="small muted">Mega</span>` : s.tera ? `${ic(s.tera.species)}<span class="small muted">${esc(s.tera.type)}</span>` : '';
  const sheetTip = v => v.opp.sheet ? `<details><summary>OTS</summary><div class="sheet">${v.opp.sheet.map(m => `<b>${esc(m.species)}</b> @ ${esc(m.item)} · ${esc(m.ability)}: ${esc(m.moves.join(', '))}`).join('<br>')}</div></details>` : '';

  R.sets = () => {
    const d = data(); const sets = P.sets(d.ok);
    const done = sets.filter(s => s.complete); const w = done.filter(s => s.result === 'Win').length;
    const gw = sets.reduce((a, s) => a + s.w, 0), gn = sets.reduce((a, s) => a + s.games.length, 0);
    const g1 = sets.filter(s => s.games[0]); const g1w = g1.filter(s => s.games[0].win).length;
    const afterG1Loss = sets.filter(s => s.games[0] && s.games[0].result === 'Loss' && s.complete);
    return `${errorsBanner()}
    <div class="tiles" style="margin-bottom:14px">
      ${tile('Sets won', pct(w, done.length), `${w} of ${done.length} completed sets`)}
      ${tile('Games won in sets', pct(gw, gn), `${gw} of ${gn}`)}
      ${tile('Game 1 win rate', pct(g1w, g1.length), `${g1w} of ${g1.length}`)}
      ${tile('Comebacks after losing G1', pct(afterG1Loss.filter(s => s.result === 'Win').length, afterG1Loss.length), `${afterG1Loss.filter(s => s.result === 'Win').length} of ${afterG1Loss.length}`)}
    </div>
    <div class="panel"><h2>Match by Match (Bo3)</h2>
    ${sets.length ? `<div class="scroll"><table><thead><tr><th>Set</th><th>Result</th><th>Games</th><th>Opponent</th><th>Opposing team</th><th>Replays</th></tr></thead><tbody>
      ${sets.map((s, i) => `<tr><td class="num muted">${sets.length - i}</td><td><span class="pill ${s.result[0]}">${s.result}</span></td><td><b>${esc(s.string)}</b></td><td>${esc(s.opp)}</td><td>${mons(s.oppTeam)}</td>
        <td>${s.games.map(g => `<a href="${esc(g.url)}" target="_blank" rel="noopener">G${(g.g.bo3 && g.g.bo3.game) || '?'}</a>`).join(' ')}</td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted">No best-of-3 replays found. Sets are detected automatically from Showdown Bo3 logs.</p>'}</div>`;
  };
  const tile = (lbl, big, sub) => `<div class="tile"><div class="lbl">${lbl}</div><div class="big">${big}</div><div class="sub">${sub || ''}</div></div>`;

  R.usage = () => {
    const d = data(); const st = d.stats; const p = prof();
    const leadRow = l => `<tr><td>${ic(l.a)}${ic(l.b)}</td><td style="width:100%">${bar(l.w, l.n)}</td></tr>`;
    return `${errorsBanner()}${filterBar()}
    <div class="tiles" style="margin-bottom:14px">
      ${tile('Win rate', pct(st.wins, st.games), `${st.wins}W – ${st.losses}L`)}
      ${tile('OTS win rate', pct(st.ots.w, st.ots.n), `${st.ots.w} of ${st.ots.n}`)}
      ${tile('CTS win rate', pct(st.cts.w, st.cts.n), `${st.cts.w} of ${st.cts.n}`)}
      ${tile('Avg turns', st.avgTurnsWin ? st.avgTurnsWin.toFixed(1) + ' / ' + (st.avgTurnsLoss ? st.avgTurnsLoss.toFixed(1) : '—') : '—', 'in wins / in losses')}
    </div>
    <div class="panel"><h2>Your Pokémon</h2><div class="scroll">
      ${sortable('mons', [
        { h: '', td: m => ic(m.name) },
        { h: 'Pokémon', td: m => esc(m.name) + (m.onTeam ? '' : ' <span class="muted small">(not in paste)</span>'), sort: m => m.name },
        { h: 'Brought', cls: 'num', td: m => `${m.used} <span class="muted small">(${pct(m.used, st.games)})</span>`, sort: m => m.used },
        { h: 'Win % when brought', td: m => bar(m.usedW, m.used), sort: m => P.rate(m.usedW, m.used) || 0 },
        { h: 'Led', cls: 'num', td: m => `${m.led} <span class="muted small">(${pct(m.led, st.games)})</span>`, sort: m => m.led },
        { h: 'Win % when led', td: m => bar(m.ledW, m.led), sort: m => P.rate(m.ledW, m.led) || 0 },
        { h: 'Mega/Tera', cls: 'num', td: m => m.mega + m.tera, sort: m => m.mega + m.tera },
        { h: 'Win % with Mega/Tera', td: m => (m.mega + m.tera) ? bar(m.megaW + m.teraW, m.mega + m.tera) : '<span class="muted">—</span>', sort: m => P.rate(m.megaW + m.teraW, m.mega + m.tera) || 0 },
      ], st.mons)}</div></div>
    <div class="grid g3">
      <div class="panel"><h2>Most common leads</h2><table>${st.leadsCommon.slice(0, 10).map(leadRow).join('') || '<tr><td class="muted">—</td></tr>'}</table></div>
      <div class="panel"><h2>Best leads <span class="muted small">(≥ ${Math.min(p.minSample, 2)} games)</span></h2><table>${st.leadsBest.slice(0, 10).map(leadRow).join('') || '<tr><td class="muted">—</td></tr>'}</table></div>
      <div class="panel"><h2>Opponent leads you face most</h2><table>${st.oppLeads.slice(0, 10).map(leadRow).join('') || '<tr><td class="muted">—</td></tr>'}</table><p class="small muted">Win % is <i>your</i> win rate against that lead.</p></div>
    </div>`;
  };

  R.matchups = () => {
    const d = data(); const st = d.stats; const p = prof();
    const list = (title, arr, w, n, verb) => `<div class="panel"><h2>${title}</h2><table>${arr.map(o => `<tr><td>${ic(o.name)}</td><td>${esc(o.name)}</td><td style="width:55%">${bar(o[w], o[n], verb)}</td></tr>`).join('') || `<tr><td class="muted">Needs at least ${p.minSample} games against a Pokémon.</td></tr>`}</table></div>`;
    return `${errorsBanner()}${filterBar()}
    <div class="row" style="margin-bottom:10px"><label class="f">Min games for top lists<input type="number" id="minSample" value="${p.minSample}" min="1" style="width:90px"></label><button class="btn sec" data-act="setMin">Apply</button></div>
    <div class="grid g4">
      ${list('Best matchups', st.oppBest, 'facedW', 'faced', 'won ')}
      ${list('Worst matchups', st.oppWorst, 'facedW', 'faced', 'won ')}
      ${list('Highest attendance', st.oppHighAtt, 'faced', 'present', 'brought ')}
      ${list('Lowest attendance', st.oppLowAtt, 'faced', 'present', 'brought ')}
    </div>
    <div class="panel"><h2>Every opposing Pokémon (${st.opp.length})</h2><div class="scroll">
    ${sortable('opp', [
      { h: '', td: o => ic(o.name) },
      { h: 'Pokémon', td: o => esc(o.name), sort: o => o.name },
      { h: 'On team', cls: 'num', td: o => o.present, sort: o => o.present },
      { h: 'Win % vs team', td: o => bar(o.presentW, o.present), sort: o => P.rate(o.presentW, o.present) },
      { h: 'Brought', cls: 'num', td: o => o.faced, sort: o => o.faced },
      { h: 'Attendance', td: o => bar(o.faced, o.present, 'brought '), sort: o => P.rate(o.faced, o.present) },
      { h: 'Win % when brought', td: o => o.faced ? bar(o.facedW, o.faced) : '<span class="muted">—</span>', sort: o => P.rate(o.facedW, o.faced) || -1 },
      { h: 'Led', cls: 'num', td: o => o.led, sort: o => o.led },
      { h: 'Mega', cls: 'num', td: o => o.mega || '', sort: o => o.mega },
      { h: 'Tera types', td: o => esc(Object.entries(o.teras).sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t} ×${c}`).join(', ')) },
    ], st.opp)}</div></div>`;
  };

  R.moves = () => {
    const d = data(); const st = d.stats; const p = prof();
    const names = Object.keys(st.moves).filter(n => st.moves[n].games || p.team.some(t => t.canon === n));
    return `${errorsBanner()}${filterBar()}<div class="grid g3">${names.map(n => {
      const m = st.moves[n]; const max = Math.max(1, ...m.list.map(x => x[1]));
      const tm = p.team.find(t => t.canon === n);
      return `<div class="panel"><div class="mon-card" style="margin-bottom:8px">${ic(n, 'lg')}<div><b>${esc(n)}</b><div class="small muted">brought in ${m.games} game${m.games === 1 ? '' : 's'}</div></div></div>
      <table>${m.list.map(([mv, c]) => `<tr title="${esc(mv)}: used ${c} time${c === 1 ? '' : 's'}${m.games ? ` (${(c / m.games).toFixed(2)} per game)` : ''}"><td style="width:35%">${esc(mv)}${tm && !tm.moves.includes(mv) ? ' <span class="muted small">*</span>' : ''}</td><td><div class="bar"><div class="track"><div class="fill" style="width:${(100 * c / max).toFixed(1)}%"></div></div><span class="v">${c} <span class="muted">${m.games ? '(' + (c / m.games).toFixed(1) + '/g)' : ''}</span></span></div></td></tr>`).join('') || '<tr><td class="muted">No moves recorded.</td></tr>'}</table></div>`;
    }).join('')}</div><p class="small muted">* = move not in your paste (older set, Metronome, etc.). Moves triggered by other effects (Dancer, Magic Bounce) aren't counted.</p>`;
  };

  R.data = () => {
    const p = prof();
    return `<div class="grid g2">
      <div class="panel"><h2>Backup &amp; restore</h2>
        <p class="small">Everything is stored in this browser (IndexedDB). Export a backup to move it to another device.</p>
        <div class="row"><button class="btn" data-act="export">Export backup (.json)</button>
        <label class="btn sec" style="cursor:pointer">Import backup<input type="file" id="importFile" accept=".json" class="hidden"></label></div>
        <h2 style="margin-top:16px">Maintenance</h2>
        <div class="row"><button class="btn sec" data-act="reparse">Re-parse all cached replays</button>
        <button class="btn danger" data-act="clearProfile">Clear this profile's replays</button></div>
        <p class="small muted">${S.games.size} replays cached · parser v${P.PARSER_VERSION}</p>
      </div>
      <div class="panel"><h2>FAQ</h2>
        <p class="small"><b>What is this?</b> A fast, offline-capable Showdown VGC replay tracker. The reports are modelled on the PALKIA Academy Showdown Reporting Spreadsheet (PASRS) by Bauerdad and v0Lt, and the Game Plans tab on Sableye's Planning and Analysis of Matchups Spreadsheet (SPAMS) by SableyeVGC. Credit for those designs is theirs. Replays are parsed in your browser instead of through spreadsheet formulas.</p>
        <p class="small"><b>Offline?</b> Once loaded, the app and every replay you've added work with no connection. Only adding <i>new</i> replays or pastes needs the internet.</p>
        <p class="small"><b>Tips.</b> Use one profile per team, and keep your paste consistent with what you actually played. Add every alt name you play on. Bo3 sets are grouped automatically.</p>
        <p class="small"><b>Better than the sheet:</b> no 500-replay cap, Urshifu and Ditto/Zoroark handled, games with fewer than 6 Pokémon work, OTS sets are captured, and filters apply instantly to every report.</p>
        <p class="small"><b>Keyboard:</b> <kbd>1</kbd>–<kbd>9</kbd> switch tabs.</p>
        <p class="small"><b>Game Plans.</b> Save an opposing archetype (from a paste or a team you've faced), write plans with your leads, back line, notes and replays, and see your actual record with each plan. Games count toward an archetype when the opposing team shares enough Pokémon with it.</p>
      </div>
    </div>`;
  };

  /* ---------------- Actions ---------------- */
  const ACT = {};
  ACT.go = b => { S.tab = b.dataset.tab; render(); };
  ACT.saveSetup = () => {
    const p = prof();
    p.name = $('#pName').value.trim() || p.name;
    p.names = $('#pNames').value.split(',').map(s => s.trim()).filter(Boolean);
    saveProfiles(); invalidate(); render();
  };
  ACT.loadPaste = async b => {
    const url = $('#pUrl').value.trim();
    ACT.saveSetup();
    const p = prof(); p.pasteUrl = url;
    b = $('[data-act=loadPaste]'); b.disabled = true; b.textContent = 'Loading…';
    try { await loadPaste(p); saveProfiles(); invalidate(); render(); }
    catch (e) { alert(e.message); b.disabled = false; b.textContent = 'Load paste'; }
  };
  ACT.useText = () => {
    const text = $('#pText').value;
    ACT.saveSetup();
    const p = prof(); p.pasteText = text; p.team = P.parsePaste(p.pasteText);
    saveProfiles(); invalidate(); render();
  };
  ACT.deleteProfile = () => {
    if (S.profiles.length < 2 || !confirm('Delete this profile? Cached replays stay available to other profiles.')) return;
    S.profiles = S.profiles.filter(p => p.id !== S.pid); S.pid = S.profiles[0].id; saveProfiles(); invalidate(); render();
  };
  function addIds(pairs) {
    const p = prof(); let added = 0;
    const have = new Set(p.replays.map(r => r.id));
    for (const [id, url] of pairs) { if (have.has(id)) continue; have.add(id); p.replays.push({ id, url }); added++; }
    saveProfiles(); invalidate(); enqueue(pairs.map(x => x[0])); render();
    return added;
  }
  ACT.addLinks = () => {
    const raw = $('#links').value.split(/[\s,]+/).filter(Boolean);
    const pairs = [], bad = [];
    for (const s of raw) { const id = P.replayIdFromUrl(s); if (id) pairs.push([id, 'https://replay.pokemonshowdown.com/' + id]); else bad.push(s); }
    const n = addIds(pairs);
    if (bad.length) alert(`Added ${n}. Skipped ${bad.length} invalid link(s):\n` + bad.slice(0, 10).join('\n'));
  };
  ACT.importSD = async () => {
    const user = $('#impUser').value.trim(), fmt = P.toID($('#impFormat').value), max = +$('#impMax').value || 200;
    const msg = $('#impMsg');
    if (!user) { msg.textContent = 'Enter a username.'; return; }
    msg.textContent = 'Searching…';
    try {
      const list = await importFromShowdown(user, fmt, max);
      list.sort((a, b) => a.uploadtime - b.uploadtime);
      const n = addIds(list.map(x => [x.id, 'https://replay.pokemonshowdown.com/' + x.id]));
      const m = $('#impMsg'); if (m) m.textContent = `Found ${list.length} replay(s); added ${n} new.`;
    } catch (e) { msg.textContent = e.message; }
  };
  ACT.removeReplay = b => { const p = prof(); p.replays.splice(+b.dataset.i, 1); saveProfiles(); invalidate(); render(); };
  ACT.removeDupes = () => { const p = prof(); const seen = new Set(); p.replays = p.replays.filter(r => !seen.has(r.id) && seen.add(r.id)); saveProfiles(); invalidate(); render(); };
  ACT.retry = () => { const ids = prof().replays.map(r => r.id).filter(id => !S.games.has(id)); ids.forEach(id => S.errors.delete(id)); enqueue(ids); render(); };
  ACT.clearFilters = () => { prof().filters = {}; saveProfiles(); invalidate(); render(); };
  ACT.setMin = () => { prof().minSample = Math.max(1, +$('#minSample').value || 4); saveProfiles(); invalidate(); render(); };
  ACT.clearProfile = () => { if (confirm('Remove all replays from this profile?')) { prof().replays = []; saveProfiles(); invalidate(); render(); } };
  ACT.reparse = async () => {
    const logs = await getAll('logs');
    for (const l of logs) { const g = P.parseReplay(l.json); g.id = l.id; S.games.set(l.id, g); }
    await tx('games', 'readwrite', s => { for (const g of S.games.values()) s.put(g); });
    invalidate(); render(); alert(`Re-parsed ${logs.length} replays.`);
  };
  ACT.export = async () => {
    const logs = await getAll('logs');
    const blob = new Blob([JSON.stringify({ app: 'pasrs-fast', v: 1, profiles: S.profiles, logs })], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'battle-ledger-backup-' + new Date().toISOString().slice(0, 10) + '.json'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  document.addEventListener('change', async e => {
    if (e.target.id !== 'importFile' || !e.target.files[0]) return;
    try {
      const j = JSON.parse(await e.target.files[0].text());
      if (j.app !== 'pasrs-fast') throw new Error('Not a PASRS Fast backup');
      for (const l of j.logs || []) { const g = P.parseReplay(l.json); g.id = l.id; S.games.set(l.id, g); }
      await tx('logs', 'readwrite', s => { for (const l of j.logs || []) s.put(l); });
      await tx('games', 'readwrite', s => { for (const g of S.games.values()) s.put(g); });
      for (const p of j.profiles || []) { const i = S.profiles.findIndex(x => x.id === p.id); if (i >= 0) S.profiles[i] = p; else S.profiles.push(p); }
      saveProfiles(); invalidate(); render(); alert('Backup imported.');
    } catch (err) { alert('Import failed: ' + err.message); }
  });
  ACT.csv = () => {
    const d = data();
    const head = ['#', 'Result', 'Opponent', 'Opp1', 'Opp2', 'Opp3', 'Opp4', 'Opp5', 'Opp6', 'MyLead1', 'MyLead2', 'MyBack1', 'MyBack2', 'OppLead1', 'OppLead2', 'OppBack1', 'OppBack2', 'MyMegaTera', 'OppMegaTera', 'OTS', 'Turns', 'MyElo', 'OppElo', 'Replay', 'Notes'];
    const pad = (a, n) => [...a, ...Array(n).fill('')].slice(0, n);
    const rows = d.filtered.map(v => [v.n, v.result, v.oppName, ...pad(v.opp.preview, 6), ...pad(v.me.leads, 2), ...pad(v.myBack, 2), ...pad(v.opp.leads, 2), ...pad(v.oppBack, 2), gimTxt(v.me), gimTxt(v.opp), v.g.ots ? 'YES' : '', v.g.turns, v.myElo || '', v.oppElo || '', v.url, v.note]);
    const csv = [head, ...rows].map(r => r.map(c => /[",\n]/.test(String(c)) ? '"' + String(c).replace(/"/g, '""') + '"' : c).join(',')).join('\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'game-by-game.csv'; a.click();
  };

  document.addEventListener('keydown', e => {
    if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
    const i = +e.key - 1;
    if (i >= 0 && i < TABS.length) { S.tab = TABS[i][0]; location.hash = S.tab; render(); }
  });
  window.addEventListener('online', status); window.addEventListener('offline', status);

  /* ---------------- Game Plans (matchup planner, inspired by SPAMS) ---------------- */
  async function fetchPaste(url) {
    const m = String(url).match(/pokepast\.es\/([0-9a-f]+)/i);
    if (!m) throw new Error('That does not look like a pokepast.es link');
    const r = await fetch('https://pokepast.es/' + m[1] + '/json');
    if (!r.ok) throw new Error('pokepast.es returned HTTP ' + r.status);
    const j = await r.json();
    const f = (j.notes || '').match(/Format:\s*(\S+)/i);
    return { title: j.title || '', text: j.paste, format: f ? f[1] : '', team: P.parsePaste(j.paste) };
  }
  const archs = () => { const p = prof(); return p.archetypes || (p.archetypes = []); };
  const overlap = (a, b) => a.filter(x => b.includes(x)).length;
  /** Games whose opposing team shares at least `need` Pokémon with the archetype. */
  function archGames(a) {
    const need = Math.min(a.team.length, prof().archMatch || 5);
    return data().ok.filter(v => overlap(v.opp.preview, a.team) >= need);
  }
  const sameSet = (x, y) => x.length === y.length && x.every(m => y.includes(m));
  function planGames(games, pl) {
    const lead = pl.lead.filter(Boolean), back = pl.back.filter(Boolean);
    if (!lead.length && !back.length) return [];
    return games.filter(v => (!lead.length || sameSet(lead, v.me.leads)) && (!back.length || sameSet(back, v.myBack)));
  }
  const rec = gs => { const w = gs.filter(v => v.win).length; return `${w}–${gs.length - w}` + (gs.length ? ` <span class="muted">(${pct(w, gs.length)})</span>` : ''); };

  R.plans = () => {
    const p = prof(); const list = archs();
    if (!list.some(a => a.id === S.arch)) S.arch = list[0] && list[0].id;
    const a = list.find(x => x.id === S.arch);
    // Opponent teams you've seen, for one-click archetype creation
    const seen = {};
    for (const v of data().ok) { const k = [...v.opp.preview].sort().join('|'); (seen[k] = seen[k] || { team: v.opp.preview, n: 0, name: v.oppName }).n++; }
    const seenList = Object.values(seen).sort((x, y) => y.n - x.n).slice(0, 40);
    const myMons = p.team.map(t => t.canon);
    const monSel = (ai, pi, field, idx, cur) => `<select data-plan="${ai}:${pi}:${field}:${idx}"><option value="">—</option>${myMons.map(m => `<option ${m === cur ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select>`;
    let detail = '<div class="panel muted">Add an archetype on the left to start planning.</div>';
    if (a) {
      const ai = list.indexOf(a); const games = archGames(a);
      const combos = {};
      for (const v of games) {
        const k = [...v.me.leads].sort().join('+') + ' / ' + [...v.myBack].sort().join('+');
        const c = combos[k] || (combos[k] = { lead: [...v.me.leads].sort(), back: [...v.myBack].sort(), gs: [] }); c.gs.push(v);
      }
      const comboList = Object.values(combos).sort((x, y) => y.gs.length - x.gs.length);
      detail = `<div class="panel">
        <div class="row" style="justify-content:space-between">
          <div><input type="text" data-arch="${ai}:name" value="${esc(a.name)}" style="font-size:16px;font-weight:600;width:280px"><div style="margin-top:6px">${mons(a.team)}</div></div>
          <div class="small" style="text-align:right">Your record vs this archetype: <b>${rec(games)}</b><br><span class="muted">${games.length} matching game(s), ≥ ${Math.min(a.team.length, p.archMatch || 5)} of 6 Pokémon shared</span>
          ${a.pasteUrl ? `<br><a href="${esc(a.pasteUrl)}" target="_blank" rel="noopener">paste</a>` : ''}</div>
        </div></div>
        ${myMons.length ? '' : '<div class="err">Load your own team on the Home tab to pick Pokémon for plans.</div>'}
        <div class="grid g3">${a.plans.map((pl, pi) => {
          const pg = planGames(games, pl);
          return `<div class="panel"><div class="row" style="justify-content:space-between"><h2>Plan ${pi + 1}</h2><button class="btn sec" data-act="delPlan" data-a="${ai}" data-p="${pi}" title="Delete plan">✕</button></div>
            <div class="row"><label class="f">Lead${monSel(ai, pi, 'lead', 0, pl.lead[0])}</label><label class="f">&nbsp;${monSel(ai, pi, 'lead', 1, pl.lead[1])}</label></div>
            <div class="row" style="margin-top:6px"><label class="f">Back${monSel(ai, pi, 'back', 0, pl.back[0])}</label><label class="f">&nbsp;${monSel(ai, pi, 'back', 1, pl.back[1])}</label></div>
            <div style="margin:8px 0">${mons(pl.lead.filter(Boolean))} <span class="muted">/</span> ${mons(pl.back.filter(Boolean))}</div>
            <div class="small">Record when you played this plan: <b>${rec(pg)}</b> ${pg.map(v => `<a href="${esc(v.url)}" target="_blank" rel="noopener" class="pill ${v.result[0]}">${v.result[0]}</a>`).join(' ')}</div>
            <label class="f" style="margin-top:8px">Game plan / notes<textarea data-plantext="${ai}:${pi}:notes" placeholder="Turn 1: …">${esc(pl.notes)}</textarea></label>
            <label class="f" style="margin-top:6px">Reference replays (one per line)<textarea data-plantext="${ai}:${pi}:replays" style="min-height:50px">${esc(pl.replays)}</textarea></label>
            ${pl.replays.trim() ? `<div class="small">${pl.replays.split(/\s+/).filter(Boolean).map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">replay ${i + 1}</a>`).join(' · ')}</div>` : ''}
          </div>`;
        }).join('')}
        <div class="panel" style="display:flex;align-items:center;justify-content:center"><button class="btn sec" data-act="addPlan" data-a="${ai}">+ Add plan</button></div></div>
        <div class="panel"><h2>What you've actually brought vs this archetype</h2>
          ${comboList.length ? `<table><thead><tr><th>Lead</th><th>Back</th><th>Record</th><th></th></tr></thead><tbody>${comboList.map((c, ci) => `<tr><td>${mons(c.lead)}</td><td>${mons(c.back)}</td><td style="width:40%">${bar(c.gs.filter(v => v.win).length, c.gs.length)}</td><td><button class="btn sec" data-act="comboToPlan" data-a="${ai}" data-c="${esc(c.lead.join('|') + '/' + c.back.join('|'))}">Save as plan</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted small">No replays against this archetype yet.</p>'}
        </div>
        <div class="row"><button class="btn danger" data-act="delArch" data-a="${ai}">Delete archetype</button></div>`;
    }
    return `${errorsBanner()}<div class="grid" style="grid-template-columns:minmax(280px,340px) 1fr;align-items:start">
      <div>
        <div class="panel"><h2>Archetypes (${list.length})</h2>
          <table>${list.map(x => { const gs = archGames(x); return `<tr data-act="pickArch" data-id="${x.id}" style="cursor:pointer;${x.id === S.arch ? 'background:var(--accent-soft)' : ''}"><td><b>${esc(x.name)}</b><br>${mons(x.team)}</td><td class="num small">${rec(gs)}</td></tr>`; }).join('') || '<tr><td class="muted">None yet.</td></tr>'}</table>
        </div>
        <div class="panel"><h2>New archetype</h2>
          <label class="f">Name<input type="text" id="archName" placeholder="e.g. Sun, Trick Room, That One GC Team"></label>
          <label class="f" style="margin-top:6px">pokepast.es link<input type="url" id="archUrl" placeholder="https://pokepast.es/…"></label>
          <button class="btn" data-act="addArch" style="margin-top:8px">Add from paste</button>
          ${seenList.length ? `<label class="f" style="margin-top:12px">…or from a team you've played against<select id="archSeen"><option value="">Choose…</option>${seenList.map((s, i) => `<option value="${i}">${esc(s.team.join(', '))} (${s.n}×)</option>`).join('')}</select></label><button class="btn sec" data-act="addArchSeen" style="margin-top:6px">Add selected</button>` : ''}
          <label class="f" style="margin-top:12px">Count a game as this archetype when it shares at least<select id="archMatch">${[3, 4, 5, 6].map(n => `<option ${n === (p.archMatch || 5) ? 'selected' : ''} value="${n}">${n} of 6 Pokémon</option>`).join('')}</select></label>
        </div>
      </div>
      <div>${detail}</div></div>`;
  };
  const newPlan = (lead, back) => ({ lead: lead || ['', ''], back: back || ['', ''], notes: '', replays: '' });
  function addArchetype(name, team, pasteUrl) {
    const a = { id: 'a' + Date.now().toString(36), name: name || team.slice(0, 2).join(' / '), team, pasteUrl: pasteUrl || '', plans: [newPlan(), newPlan(), newPlan()] };
    archs().push(a); S.arch = a.id; saveProfiles(); render();
  }
  ACT.pickArch = b => { S.arch = b.dataset.id; render(); };
  ACT.addArch = async () => {
    const name = $('#archName').value.trim(), url = $('#archUrl').value.trim();
    if (!url) { alert('Paste a pokepast.es link, or pick a team you played against.'); return; }
    try { const pz = await fetchPaste(url); addArchetype(name || pz.title, pz.team.map(t => t.canon), url); }
    catch (e) { alert(e.message); }
  };
  ACT.addArchSeen = () => {
    const i = $('#archSeen').value; if (i === '') return;
    const seen = {};
    for (const v of data().ok) { const k = [...v.opp.preview].sort().join('|'); (seen[k] = seen[k] || { team: v.opp.preview, n: 0 }).n++; }
    const s = Object.values(seen).sort((x, y) => y.n - x.n)[+i];
    if (s) addArchetype($('#archName').value.trim(), [...s.team]);
  };
  ACT.delArch = b => { if (confirm('Delete this archetype and its plans?')) { archs().splice(+b.dataset.a, 1); saveProfiles(); render(); } };
  ACT.addPlan = b => { archs()[+b.dataset.a].plans.push(newPlan()); saveProfiles(); render(); };
  ACT.delPlan = b => { if (confirm('Delete this plan?')) { archs()[+b.dataset.a].plans.splice(+b.dataset.p, 1); saveProfiles(); render(); } };
  ACT.comboToPlan = b => {
    const [l, bk] = b.dataset.c.split('/');
    archs()[+b.dataset.a].plans.push(newPlan(l.split('|').concat('').slice(0, 2), bk.split('|').concat('', '').slice(0, 2)));
    saveProfiles(); render();
  };
  document.addEventListener('change', e => {
    const t = e.target;
    if (t.dataset.plan) {
      const [ai, pi, field, idx] = t.dataset.plan.split(':');
      archs()[+ai].plans[+pi][field][+idx] = t.value; saveProfiles(); render();
    } else if (t.id === 'archMatch') { prof().archMatch = +t.value; saveProfiles(); render(); }
    else if (t.dataset.arch) { const [ai, k] = t.dataset.arch.split(':'); archs()[+ai][k] = t.value.trim() || archs()[+ai][k]; saveProfiles(); render(); }
  });
  document.addEventListener('input', e => {
    const t = e.target;
    if (t.dataset.plantext) { const [ai, pi, k] = t.dataset.plantext.split(':'); archs()[+ai].plans[+pi][k] = t.value; saveProfiles(); }
  });

  /* ---------------- Boot ---------------- */
  (async function boot() {
    db = await openDB();
    S.profiles = (await kvGet('profiles')) || [];
    if (!S.profiles.length) S.profiles.push(newProfile('My Team'));
    S.pid = (await kvGet('pid')) || S.profiles[0].id;
    if (!prof()) S.pid = S.profiles[0].id;
    const games = await getAll('games');
    const stale = games.filter(g => g.v !== P.PARSER_VERSION);
    for (const g of games) S.games.set(g.id, g);
    const h = location.hash.slice(1); if (TABS.some(t => t[0] === h)) S.tab = h;
    render(); status();
    if (stale.length) { // Parser improved since these were stored: rebuild from raw logs.
      const logs = await getAll('logs'); const byId = new Map(logs.map(l => [l.id, l]));
      for (const g of stale) { const l = byId.get(g.id); if (l) { const ng = P.parseReplay(l.json); ng.id = g.id; S.games.set(g.id, ng); } }
      await tx('games', 'readwrite', s => { for (const g of stale) s.put(S.games.get(g.id)); });
      invalidate(); render();
    }
    const missing = [...new Set(S.profiles.flatMap(p => p.replays.map(r => r.id)))].filter(id => !S.games.has(id));
    if (missing.length && navigator.onLine) enqueue(missing);
    if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  })();
})();
