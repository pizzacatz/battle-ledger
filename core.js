/* PASRS-Fast core: pure parsing + stats. No DOM. Works in browser and Node. */
(function (root) {
  'use strict';
  const PARSER_VERSION = 3;

  const toID = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

  // In-battle forms that should count as the species the player actually registered.
  const BATTLE_FORMS = {
    'Palafin-Hero': 'Palafin', 'Aegislash-Blade': 'Aegislash', 'Mimikyu-Busted': 'Mimikyu',
    'Morpeko-Hangry': 'Morpeko', 'Eiscue-Noice': 'Eiscue', 'Cramorant-Gulping': 'Cramorant',
    'Cramorant-Gorging': 'Cramorant', 'Wishiwashi-School': 'Wishiwashi', 'Meloetta-Pirouette': 'Meloetta',
    'Cherrim-Sunshine': 'Cherrim', 'Terapagos-Terastal': 'Terapagos', 'Terapagos-Stellar': 'Terapagos',
    'Darmanitan-Zen': 'Darmanitan', 'Darmanitan-Galar-Zen': 'Darmanitan-Galar',
    'Castform-Sunny': 'Castform', 'Castform-Rainy': 'Castform', 'Castform-Snowy': 'Castform',
    'Zygarde-Complete': 'Zygarde', 'Shaymin-Sky': 'Shaymin-Sky',
  };

  /** Canonical species name: strips Mega/Primal/Tera forms so a mon is one row everywhere. */
  function canon(species) {
    let s = String(species || '').trim();
    if (!s) return '';
    s = s.replace(/-(Mega(-[XYZ])?|Primal)$/, '');
    s = s.replace(/^(Ogerpon(-\w+)?)-Tera$/, '$1');
    if (/^Minior/.test(s)) s = 'Minior';
    if (BATTLE_FORMS[s]) s = BATTLE_FORMS[s];
    return s;
  }

  /** Extract a replay id from any replay link or bare id. Returns null if invalid. */
  function replayIdFromUrl(input) {
    const s = String(input || '').trim();
    if (!s) return null;
    let m = s.match(/replay\.pokemonshowdown\.com\/(?:[a-z0-9]+\/)?([a-z0-9]+-[a-z0-9]+-\d+(?:-[a-z0-9]+pw)?|[a-z0-9]+-\d+(?:-[a-z0-9]+pw)?)/i);
    if (m) return m[1].toLowerCase();
    m = s.match(/^([a-z0-9]+-\d+(?:-[a-z0-9]+pw)?)$/i);
    return m ? m[1].toLowerCase() : null;
  }

  function parseDetails(details) {
    return String(details || '').split(',')[0].trim();
  }

  function newSide() {
    return {
      name: '', preview: [], brought: [], leads: [], mega: null, tera: null,
      moves: {}, ratingBefore: null, ratingAfter: null, sheet: null, fainted: 0,
    };
  }

  /** Parse a Showdown battle log into a compact game record. */
  function parseReplay(json) {
    const log = json.log || '';
    const lines = log.split('\n');
    const g = {
      v: PARSER_VERSION, id: json.id, format: json.format || '', formatid: json.formatid || '',
      uploadtime: json.uploadtime || 0, time: 0, winner: null, tie: false, turns: 0,
      ots: false, bo3: null, sides: { p1: newSide(), p2: newSide() },
    };
    const keyToSpecies = {}; // 'p1: Nick' -> canon species
    const slotKey = {};      // 'p1a' -> key
    const stintNew = {};     // 'p1a' -> bool, was the key created this stint (for Zoroark)
    let started = false, turnSeen = false;

    const identKey = ident => {           // 'p1a: Nick' -> ['p1', 'p1a', 'p1: Nick']
      const m = ident.match(/^(p[12])([a-d]?):\s*(.*)$/);
      if (!m) return null;
      return [m[1], m[1] + m[2], m[1] + ': ' + m[3]];
    };
    const speciesOf = ident => { const k = identKey(ident); return k ? keyToSpecies[k[2]] : undefined; };

    for (const line of lines) {
      if (line.charAt(0) !== '|') continue;
      const p = line.split('|');
      const cmd = p[1];
      switch (cmd) {
        case 'player':
          if (p[3] && g.sides[p[2]]) g.sides[p[2]].name = p[3];
          break;
        case 'poke':
          if (g.sides[p[2]]) g.sides[p[2]].preview.push(canon(parseDetails(p[3])));
          break;
        case 't:':
          if (!g.time) g.time = +p[2] || 0;
          break;
        case 'uhtml':
          if (p[2] === 'bestof') {
            const m = line.match(/Game (\d+)<\/strong> of <a href="\/(game-bestof\d+-[^"]+)"/);
            if (m) g.bo3 = { game: +m[1], set: m[2] };
          }
          break;
        case 'showteam': {
          g.ots = true;
          const side = g.sides[p[2]];
          if (!side) break;
          const packed = p.slice(3).join('|');
          side.sheet = packed.split(']').map(mon => {
            const f = mon.split('|');
            return {
              species: canon(f[1] || f[0]), item: f[2] || '', ability: f[3] || '',
              moves: (f[4] || '').split(',').filter(Boolean), tera: (f[11] || '').split(',')[5] || '',
            };
          }).filter(m => m.species);
          break;
        }
        case 'start':
          started = true;
          break;
        case 'switch': case 'drag': {
          const k = identKey(p[2]);
          if (!k) break;
          const side = g.sides[k[0]];
          const sp = canon(parseDetails(p[3]));
          const isNew = !(k[2] in keyToSpecies);
          if (isNew) { keyToSpecies[k[2]] = sp; side.brought.push(sp); }
          slotKey[k[1]] = k[2];
          stintNew[k[1]] = isNew;
          if (started && !turnSeen && side.leads.length < 2) side.leads.push(sp);
          break;
        }
        case 'replace': { // Illusion broken: the mon in this slot is really Zoroark
          const k = identKey(p[2]);
          if (!k) break;
          const side = g.sides[k[0]];
          const real = canon(parseDetails(p[3]));
          const oldKey = slotKey[k[1]];
          if (oldKey && stintNew[k[1]] && oldKey !== k[2]) {
            const fake = keyToSpecies[oldKey];
            const i = side.brought.lastIndexOf(fake);
            if (i >= 0) side.brought.splice(i, 1);
            const li = side.leads.indexOf(fake);
            if (li >= 0 && !turnSeen) side.leads[li] = real;
            const mv = side.moves[fake];
            delete keyToSpecies[oldKey];
            if (mv && !side.brought.includes(fake)) {
              side.moves[real] = side.moves[real] || {};
              for (const m in mv) side.moves[real][m] = (side.moves[real][m] || 0) + mv[m];
              delete side.moves[fake];
            }
          }
          if (!(k[2] in keyToSpecies)) { keyToSpecies[k[2]] = real; if (!side.brought.includes(real)) side.brought.push(real); }
          slotKey[k[1]] = k[2];
          break;
        }
        case 'move': {
          if (line.includes('[from]')) break; // Dancer, Magic Bounce, etc.
          const k = identKey(p[2]);
          if (!k) break;
          const sp = keyToSpecies[slotKey[k[1]] || k[2]] || keyToSpecies[k[2]];
          if (!sp) break;
          const mv = g.sides[k[0]].moves;
          (mv[sp] = mv[sp] || {})[p[3]] = (mv[sp][p[3]] || 0) + 1;
          break;
        }
        case '-mega': {
          const k = identKey(p[2]);
          if (k && !g.sides[k[0]].mega) g.sides[k[0]].mega = speciesOf(p[2]) || canon(p[3]);
          break;
        }
        case '-terastallize': {
          const k = identKey(p[2]);
          if (k && !g.sides[k[0]].tera) g.sides[k[0]].tera = { species: speciesOf(p[2]) || '', type: p[3] };
          break;
        }
        case 'faint': {
          const k = identKey(p[2]);
          if (k) g.sides[k[0]].fainted++;
          break;
        }
        case 'turn':
          turnSeen = true;
          g.turns = +p[2] || g.turns;
          break;
        case 'win':
          g.winner = p[2];
          break;
        case 'tie':
          g.tie = true;
          break;
        case 'raw': {
          const m = line.match(/\|raw\|(.+?)'s rating: (\d+) &rarr; <strong>(\d+)<\/strong>/);
          if (m) {
            for (const s of ['p1', 'p2']) {
              if (toID(g.sides[s].name) === toID(m[1])) {
                g.sides[s].ratingBefore = +m[2]; g.sides[s].ratingAfter = +m[3];
              }
            }
          }
          break;
        }
      }
    }
    if (!g.sides.p1.name && json.players) { g.sides.p1.name = json.players[0]; g.sides.p2.name = json.players[1]; }
    // Resolve preview wildcards (e.g. Urshifu-*) with the form actually seen.
    for (const s of ['p1', 'p2']) {
      const side = g.sides[s];
      side.preview = side.preview.map(sp => {
        if (!sp.endsWith('-*')) return sp;
        const base = sp.slice(0, -2);
        return side.brought.find(b => b.startsWith(base)) || (side.sheet || []).map(x => x.species).find(b => b.startsWith(base)) || base;
      });
      // Anything brought but missing from preview (rare) gets added.
      for (const b of side.brought) if (!side.preview.includes(b) && side.preview.length < 6) side.preview.push(b);
    }
    return g;
  }

  /** Parse a Showdown team export (pokepast.es text). */
  function parsePaste(text) {
    const blocks = String(text || '').replace(/\r/g, '').split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);
    const team = [];
    for (const b of blocks) {
      const ls = b.split('\n').map(l => l.trim());
      let first = ls[0];
      const mon = { species: '', nickname: '', item: '', ability: '', tera: '', nature: '', evs: '', moves: [] };
      const at = first.lastIndexOf(' @ ');
      if (at >= 0) { mon.item = first.slice(at + 3).trim(); first = first.slice(0, at).trim(); }
      first = first.replace(/\s*\((M|F)\)\s*$/, '');
      const m = first.match(/^(.*?)\s*\(([^()]+)\)$/);
      if (m) { mon.nickname = m[1].trim(); mon.species = m[2].trim(); } else mon.species = first.trim();
      for (const l of ls.slice(1)) {
        if (l.startsWith('- ')) mon.moves.push(l.slice(2).replace(/\s*\/.*$/, '').trim());
        else if (/^Ability:/i.test(l)) mon.ability = l.replace(/^Ability:\s*/i, '');
        else if (/^Tera Type:/i.test(l)) mon.tera = l.replace(/^Tera Type:\s*/i, '');
        else if (/^EVs:/i.test(l)) mon.evs = l.replace(/^EVs:\s*/i, '');
        else if (/Nature$/.test(l)) mon.nature = l.replace(/\s*Nature$/, '');
      }
      if (mon.species) { mon.canon = canon(mon.species); team.push(mon); }
    }
    return team;
  }

  /** Re-orient a game from the player's perspective. Returns null-safe view with error codes. */
  function view(g, myIds, notes) {
    let me = null;
    if (myIds.has(toID(g.sides.p1.name))) me = 'p1';
    else if (myIds.has(toID(g.sides.p2.name))) me = 'p2';
    const v = { g, id: g.id, error: null };
    if (!me) { v.error = 'name'; return v; }
    const op = me === 'p1' ? 'p2' : 'p1';
    const M = g.sides[me], O = g.sides[op];
    v.me = M; v.opp = O;
    v.oppName = O.name;
    v.result = g.tie ? 'Tie' : g.winner == null ? 'Unknown' : (toID(g.winner) === toID(M.name) ? 'Win' : 'Loss');
    v.win = v.result === 'Win';
    v.myBack = M.brought.filter(x => !M.leads.includes(x)).slice(0, 2);
    v.oppBack = O.brought.filter(x => !O.leads.includes(x)).slice(0, 2);
    v.myElo = M.ratingBefore; v.myEloAfter = M.ratingAfter; v.oppElo = O.ratingBefore;
    v.note = (notes && notes[g.id]) || '';
    return v;
  }

  /** Apply Game-by-Game style filters. */
  function filterViews(views, f) {
    const any = x => !x || x === '-any-';
    return views.filter(v => {
      if (v.error) return false;
      if (!any(f.result) && v.result !== f.result) return false;
      if (!any(f.format) && v.g.format !== f.format) return false;
      if (!any(f.oppTeam) && !v.opp.preview.includes(f.oppTeam)) return false;
      if (!any(f.oppBrought) && !v.opp.brought.includes(f.oppBrought)) return false;
      if (!any(f.oppLead) && !v.opp.leads.includes(f.oppLead)) return false;
      if (!any(f.oppBack) && !v.oppBack.includes(f.oppBack)) return false;
      if (!any(f.myUsed) && !v.me.brought.includes(f.myUsed)) return false;
      if (!any(f.myLead) && !v.me.leads.includes(f.myLead)) return false;
      if (!any(f.myBack) && !v.myBack.includes(f.myBack)) return false;
      if (!any(f.gimmick)) {
        const gm = v.me.mega || (v.me.tera && v.me.tera.species) || 'None';
        if (gm !== f.gimmick) return false;
      }
      if (f.ots === 'OTS' && !v.g.ots) return false;
      if (f.ots === 'CTS' && v.g.ots) return false;
      if (f.minElo && !(v.oppElo >= +f.minElo)) return false;
      if (f.text) {
        const t = f.text.toLowerCase();
        if (!(v.oppName.toLowerCase().includes(t) || v.note.toLowerCase().includes(t))) return false;
      }
      return true;
    });
  }

  const rate = (w, n) => (n ? w / n : null);

  /** All the aggregate reports from a list of views. */
  function stats(views, team, opts) {
    opts = opts || {};
    const minN = opts.minSample || 4;
    const n = views.length;
    const wins = views.filter(v => v.win).length;
    const ots = views.filter(v => v.g.ots), cts = views.filter(v => !v.g.ots);
    const out = {
      games: n, wins, losses: views.filter(v => v.result === 'Loss').length, winRate: rate(wins, n),
      ots: { n: ots.length, w: ots.filter(v => v.win).length },
      cts: { n: cts.length, w: cts.filter(v => v.win).length },
      avgTurnsWin: avg(views.filter(v => v.win).map(v => v.g.turns)),
      avgTurnsLoss: avg(views.filter(v => v.result === 'Loss').map(v => v.g.turns)),
    };
    // Per own mon
    const names = team.map(t => t.canon);
    for (const v of views) for (const b of v.me.brought) if (!names.includes(b)) names.push(b);
    out.mons = names.map(name => {
      const used = views.filter(v => v.me.brought.includes(name));
      const led = views.filter(v => v.me.leads.includes(name));
      const mega = views.filter(v => v.me.mega === name);
      const tera = views.filter(v => v.me.tera && v.me.tera.species === name);
      return {
        name, onTeam: team.some(t => t.canon === name),
        used: used.length, usedW: used.filter(v => v.win).length,
        led: led.length, ledW: led.filter(v => v.win).length,
        mega: mega.length, megaW: mega.filter(v => v.win).length,
        tera: tera.length, teraW: tera.filter(v => v.win).length,
      };
    }).filter(m => m.onTeam || m.used);
    // Lead pairs
    const pairs = {};
    for (const v of views) {
      if (v.me.leads.length < 2) continue;
      const key = [...v.me.leads].sort().join(' + ');
      const p = pairs[key] || (pairs[key] = { a: [...v.me.leads].sort()[0], b: [...v.me.leads].sort()[1], n: 0, w: 0 });
      p.n++; if (v.win) p.w++;
    }
    const pl = Object.values(pairs);
    out.leadsCommon = [...pl].sort((x, y) => y.n - x.n || y.w - x.w);
    out.leadsBest = pl.filter(p => p.n >= Math.min(minN, 2)).sort((x, y) => rate(y.w, y.n) - rate(x.w, x.n) || y.n - x.n);
    // Back pairs (what you brought behind which lead)
    // Opponent matchup table
    const opp = {};
    for (const v of views) {
      const seen = new Set(v.opp.preview);
      for (const sp of seen) {
        const o = opp[sp] || (opp[sp] = { name: sp, present: 0, presentW: 0, faced: 0, facedW: 0, led: 0, ledW: 0, mega: 0, teras: {} });
        o.present++; if (v.win) o.presentW++;
        if (v.opp.brought.includes(sp)) { o.faced++; if (v.win) o.facedW++; }
        if (v.opp.leads.includes(sp)) { o.led++; if (v.win) o.ledW++; }
        if (v.opp.mega === sp) o.mega++;
        if (v.opp.tera && v.opp.tera.species === sp) o.teras[v.opp.tera.type] = (o.teras[v.opp.tera.type] || 0) + 1;
      }
    }
    out.opp = Object.values(opp).sort((a, b) => b.present - a.present || a.name.localeCompare(b.name));
    const enough = out.opp.filter(o => o.faced >= minN);
    out.oppBest = [...enough].sort((a, b) => rate(b.facedW, b.faced) - rate(a.facedW, a.faced) || b.faced - a.faced).slice(0, 8);
    out.oppWorst = [...enough].sort((a, b) => rate(a.facedW, a.faced) - rate(b.facedW, b.faced) || b.faced - a.faced).slice(0, 8);
    const enoughP = out.opp.filter(o => o.present >= minN);
    out.oppHighAtt = [...enoughP].sort((a, b) => rate(b.faced, b.present) - rate(a.faced, a.present) || b.present - a.present).slice(0, 8);
    out.oppLowAtt = [...enoughP].sort((a, b) => rate(a.faced, a.present) - rate(b.faced, b.present) || b.present - a.present).slice(0, 8);
    // Opp lead pairs
    const oLeads = {};
    for (const v of views) {
      if (v.opp.leads.length < 2) continue;
      const s = [...v.opp.leads].sort(); const key = s.join(' + ');
      const p = oLeads[key] || (oLeads[key] = { a: s[0], b: s[1], n: 0, w: 0 });
      p.n++; if (v.win) p.w++;
    }
    out.oppLeads = Object.values(oLeads).sort((x, y) => y.n - x.n);
    // Moves
    out.moves = {};
    for (const name of names) {
      const tm = team.find(t => t.canon === name);
      const counts = {};
      if (tm) for (const m of tm.moves) counts[m] = 0;
      let games = 0;
      for (const v of views) {
        const mv = v.me.moves[name];
        if (v.me.brought.includes(name)) games++;
        if (mv) for (const m in mv) counts[m] = (counts[m] || 0) + mv[m];
      }
      out.moves[name] = { games, list: Object.entries(counts).sort((a, b) => b[1] - a[1]) };
    }
    return out;
  }

  function avg(a) { return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; }

  /** Group views into Bo3 sets. Uses the log's best-of tag, falls back to consecutive games. */
  function sets(views) {
    const by = new Map();
    const ordered = [...views].filter(v => !v.error).sort((a, b) => (a.g.time || a.g.uploadtime) - (b.g.time || b.g.uploadtime));
    let fallback = null, fbN = 0;
    for (const v of ordered) {
      let key;
      if (v.g.bo3) key = v.g.bo3.set;
      else if (/bo3/i.test(v.g.format)) {
        const st = fallback && by.get(fallback);
        const w = st ? st.games.filter(x => x.win).length : 0, l = st ? st.games.length - w : 0;
        if (st && toID(st.opp) === toID(v.oppName) && w < 2 && l < 2) key = fallback;
        else key = fallback = 'fb-' + (++fbN);
      } else continue;
      const s = by.get(key) || { key, opp: v.oppName, games: [] };
      s.games.push(v);
      by.set(key, s);
    }
    const out = [...by.values()];
    for (const s of out) {
      s.games.sort((a, b) => ((a.g.bo3 && a.g.bo3.game) || 0) - ((b.g.bo3 && b.g.bo3.game) || 0) || (a.g.time - b.g.time));
      const w = s.games.filter(x => x.win).length, l = s.games.filter(x => x.result === 'Loss').length;
      s.w = w; s.l = l;
      s.result = w > l ? 'Win' : l > w ? 'Loss' : 'Incomplete';
      s.complete = w >= 2 || l >= 2;
      s.string = s.games.map(x => x.result[0]).join(' ');
      s.oppTeam = s.games[s.games.length - 1].opp.preview;
      s.time = s.games[0].g.time || s.games[0].g.uploadtime;
    }
    return out.sort((a, b) => b.time - a.time);
  }

  /** Showdown sprite URL for a species name. */
  const SPECIAL_IDS = { 'Ho-Oh': 'hooh', 'Porygon-Z': 'porygonz', 'Jangmo-o': 'jangmoo', 'Hakamo-o': 'hakamoo', 'Kommo-o': 'kommoo',
    'Chi-Yu': 'chiyu', 'Ting-Lu': 'tinglu', 'Chien-Pao': 'chienpao', 'Wo-Chien': 'wochien', 'Type: Null': 'typenull' };
  function spriteId(species) {
    const s = String(species || '');
    for (const k in SPECIAL_IDS) if (s === k || s.startsWith(k + '-')) return SPECIAL_IDS[k] + (s.length > k.length ? '-' + toID(s.slice(k.length + 1)) : '');
    const i = s.indexOf('-');
    return i < 0 ? toID(s) : toID(s.slice(0, i)) + '-' + toID(s.slice(i + 1));
  }

  const api = { PARSER_VERSION, toID, canon, replayIdFromUrl, parseReplay, parsePaste, view, filterViews, stats, sets, spriteId, rate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PASRS = api;
})(typeof self !== 'undefined' ? self : this);
