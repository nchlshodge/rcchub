// Room layouts: shared logic for the layout planner (room-layouts.html) and the room map (rooms.html).
// Pure functions only (no page, no Firebase), so they can be tested in Node.
//
// A "setup" is one room's standard arrangement: { w, h, items } in feet.
// An item: { id, type: 'round'|'rect'|'chairrow'|'block', x, y, rot, w, h, seats, label, fill?, guests? }
// An event layout is a copy of the standard with the SAME item ids, so the two can be compared
// to list the steps for setting up for the event and for putting the room back.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; else root.RoomLayoutLogic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CHAIR = 1.5;          // chair footprint, feet
  const CHAIR_GAP = 0.15;     // gap between table edge and chair
  const MOVE_EPSILON = 0.25;  // ignore moves smaller than this many feet
  const MAX_ITEMS = 400;

  // Rough placeholder sizes in feet, keyed by room id (ids match room-logic.js). Real sizes get entered by staff.
  const DEFAULT_SIZES = {
    sanctuary: [70, 50], fellowship: [50, 36], kitchen: [24, 16], meeting: [30, 20], prayer: [20, 16], living: [24, 18],
    nursingmom: [12, 10], missions: [24, 18], green: [24, 18], cafe: [30, 24], kidssanct: [40, 30], kidsgame: [30, 24],
    preschool: [24, 18], kinder: [24, 18], nursery: [20, 16], kidswork: [20, 14], kids214: [20, 16], kids215: [20, 16]
  };
  const sizeFor = roomId => { const s = DEFAULT_SIZES[roomId] || [40, 30]; return { w: s[0], h: s[1] }; };

  const CATALOG = [
    { key: 'round60', label: 'Round table 60" (8)', type: 'round', w: 5, h: 5, seats: 8, name: 'Table' },
    { key: 'round72', label: 'Round table 72" (10)', type: 'round', w: 6, h: 6, seats: 10, name: 'Table' },
    { key: 'rect6', label: 'Rect table 6 ft (6)', type: 'rect', w: 6, h: 2.5, seats: 6, name: 'Table' },
    { key: 'rect8', label: 'Rect table 8 ft (8)', type: 'rect', w: 8, h: 2.5, seats: 8, name: 'Table' },
    { key: 'cocktail', label: 'Cocktail table', type: 'round', w: 2.5, h: 2.5, seats: 0, name: 'High-top' },
    { key: 'chairrow', label: 'Row of chairs (10)', type: 'chairrow', w: 15, h: CHAIR, seats: 10, name: 'Row' },
    { key: 'stage', label: 'Stage / platform', type: 'block', w: 20, h: 8, seats: 0, name: 'Stage', fill: '#b9a98a' },
    { key: 'podium', label: 'Podium', type: 'block', w: 2, h: 2, seats: 0, name: 'Podium', fill: '#8a7a5a' },
    { key: 'buffet', label: 'Buffet / serving table', type: 'block', w: 8, h: 2.5, seats: 0, name: 'Buffet', fill: '#d8c79a' },
    { key: 'door', label: 'Door', type: 'block', w: 3, h: 0.6, seats: 0, name: 'Door', fill: '#7aa37a' },
    { key: 'box', label: 'Other (label it)', type: 'block', w: 4, h: 4, seats: 0, name: 'Item', fill: '#c9d3e8' }
  ];

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const keyOf = s => String(s).trim().toLowerCase().replace(/\s+/g, ' ');
  const newId = () => 'i' + Math.random().toString(36).slice(2, 9);
  const round05 = v => Math.round(v * 2) / 2;

  // ---------------------------------------------------------------- geometry & drawing
  function chairPositions(it) { // [{x,y,a}] relative to the item's centre, before the item's rotation
    const n = Math.max(0, it.seats | 0);
    if (!n) return [];
    if (it.type === 'round') {
      const r = it.w / 2 + CHAIR_GAP + CHAIR / 2;
      return Array.from({ length: n }, (_, k) => { const a = (k / n) * 2 * Math.PI - Math.PI / 2;
        return { x: r * Math.cos(a), y: r * Math.sin(a), a: a * 180 / Math.PI + 90 }; });
    }
    if (it.type === 'rect') {
      const top = Math.ceil(n / 2), bot = n - top, out = [];
      const side = (count, y, a) => { for (let k = 0; k < count; k++) out.push({ x: -it.w / 2 + (k + 0.5) * it.w / count, y, a }); };
      const off = it.h / 2 + CHAIR_GAP + CHAIR / 2;
      side(top, -off, 0); side(bot, off, 180);
      return out;
    }
    if (it.type === 'chairrow') return Array.from({ length: n }, (_, k) => ({ x: -it.w / 2 + (k + 0.5) * CHAIR, y: 0, a: 0 }));
    return [];
  }
  function footprint(it) {
    const pad = it.seats > 0 && it.type !== 'chairrow' ? CHAIR + CHAIR_GAP : 0;
    return { w: it.w + 2 * pad, h: it.h + 2 * pad };
  }
  function sticksOut(it, room) {
    const f = footprint(it), r = it.rot * Math.PI / 180;
    const ex = Math.abs(f.w / 2 * Math.cos(r)) + Math.abs(f.h / 2 * Math.sin(r));
    const ey = Math.abs(f.w / 2 * Math.sin(r)) + Math.abs(f.h / 2 * Math.cos(r));
    return it.x - ex < -0.01 || it.y - ey < -0.01 || it.x + ex > room.w + 0.01 || it.y + ey > room.h + 0.01;
  }

  // One item as SVG markup. Every dynamic value goes through esc().
  function itemSvg(it, opts) {
    opts = opts || {};
    const selected = !!opts.selected;
    const chairs = chairPositions(it).map(c =>
      `<rect x="${-CHAIR / 2 + 0.1}" y="${-CHAIR / 2 + 0.1}" width="${CHAIR - 0.2}" height="${CHAIR - 0.2}" rx=".35" fill="#fff" stroke="#8a8478" stroke-width=".12" transform="translate(${c.x} ${c.y}) rotate(${c.a})"/>`).join('');
    let body = '';
    if (it.type === 'round') body = `<circle class="body" r="${it.w / 2}" fill="#fff" stroke="#6b655b" stroke-width=".18"/>`;
    else if (it.type !== 'chairrow') body = `<rect class="body" x="${-it.w / 2}" y="${-it.h / 2}" width="${it.w}" height="${it.h}" rx="${it.type === 'rect' ? .3 : .2}" fill="${esc(it.fill || '#fff')}" stroke="#6b655b" stroke-width=".18"/>`;
    const hit = it.type === 'chairrow' ? `<rect x="${-it.w / 2}" y="${-it.h / 2}" width="${it.w}" height="${it.h}" fill="transparent"/>` : '';
    let label = '';
    if (!opts.noLabels) {
      const seated = (it.guests || []).length;
      const sub = it.seats > 0 ? `${seated ? seated + '/' : ''}${it.seats}` : '';
      const fs = clamp(it.w / 5, 0.7, 1.4);
      label = it.type === 'chairrow'
        ? (selected ? `<text y="-1.2" font-size="1" text-anchor="middle" fill="#1d1b17" transform="rotate(${-it.rot})">${esc(it.label)}</text>` : '')
        : `<g transform="rotate(${-it.rot})" pointer-events="none"><text y="${sub ? -0.1 : 0.35}" font-size="${fs}" text-anchor="middle" font-weight="600" fill="#1d1b17">${esc(it.label)}</text>${sub ? `<text y="${fs + 0.1}" font-size="${fs * .8}" text-anchor="middle" fill="#57514a">${esc(sub)}</text>` : ''}</g>`;
    }
    return `<g class="item${selected ? ' sel' : ''}" data-id="${esc(it.id)}" transform="translate(${it.x} ${it.y}) rotate(${it.rot})">${chairs}${body}${hit}${label}</g>`;
  }

  // A small preview of a setup, for the room map. Returns a full <svg> string.
  function thumbSvg(setup) {
    const w = setup.w, h = setup.h;
    const items = (setup.items || []).map(i => itemSvg(i, { noLabels: true })).join('');
    return `<svg viewBox="-1 -1 ${w + 2} ${h + 2}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Standard setup">` +
      `<rect x="0" y="0" width="${w}" height="${h}" fill="#fffdf7" stroke="#3a352c" stroke-width=".5"/>${items}</svg>`;
  }

  // ---------------------------------------------------------------- items
  const cloneItems = items => (items || []).map(i => ({ ...i, guests: [] }));   // same ids on purpose
  function describeItem(it) {
    if (it.type === 'round') return `${Math.round(it.w * 12)}" round table${it.seats > 0 ? ` (${it.seats} seats)` : ''}`;
    if (it.type === 'rect') return `${it.w} ft table${it.seats ? ` (${it.seats} seats)` : ''}`;
    if (it.type === 'chairrow') return `row of ${it.seats} chairs`;
    return it.label || 'item';
  }

  // Steps to go from one arrangement to another (items matched by id).
  // diffItems(standard, event) = setting up for the event; diffItems(event, standard) = resetting the room.
  function diffItems(fromItems, toItems) {
    const from = new Map((fromItems || []).map(i => [i.id, i]));
    const to = new Map((toItems || []).map(i => [i.id, i]));
    const steps = [];
    to.forEach((t, id) => {
      const f = from.get(id);
      if (!f) { steps.push({ kind: 'add', id, text: `Add ${t.label}: ${describeItem(t)}` }); return; }
      const parts = [];
      const dx = t.x - f.x, dy = t.y - f.y;
      if (Math.abs(dx) >= MOVE_EPSILON) parts.push(`${round05(Math.abs(dx))} ft ${dx > 0 ? 'right' : 'left'}`);
      if (Math.abs(dy) >= MOVE_EPSILON) parts.push(`${round05(Math.abs(dy))} ft ${dy > 0 ? 'down' : 'up'} on the plan`);
      const dr = ((t.rot - f.rot) % 360 + 360) % 360;
      const moved = parts.length > 0 || dr !== 0;
      if (dr !== 0) parts.push(dr === 180 ? 'turn around' : `rotate ${dr > 180 ? dr - 360 : dr}°`);
      const changes = [];
      if (t.seats !== f.seats) changes.push(`${t.seats} ${t.type === 'chairrow' ? 'chairs' : 'seats'} (was ${f.seats})`);
      if (t.w !== f.w || t.h !== f.h) changes.push(`size ${t.w} × ${t.h} ft`);
      if (!moved && !changes.length) return;
      steps.push({ kind: moved ? 'move' : 'change', id, text: `${f.label}: ${[...(parts.length ? ['move ' + parts.join(', ').replace(/^move /, '')] : []), ...changes].join('; ')}` });
    });
    from.forEach((f, id) => { if (!to.has(id)) steps.push({ kind: 'remove', id, text: `Remove ${f.label}: ${describeItem(f)}` }); });
    return steps;
  }
  function summarizeSteps(steps) {
    const n = k => steps.filter(s => s.kind === k).length;
    const parts = [];
    if (n('add')) parts.push(`${n('add')} to add`);
    if (n('remove')) parts.push(`${n('remove')} to remove`);
    if (n('move')) parts.push(`${n('move')} to move`);
    if (n('change')) parts.push(`${n('change')} to change`);
    return parts.length ? parts.join(', ') : 'Same as the standard setup';
  }
  function totalsOf(items) {
    const list = items || [];
    return {
      tables: list.filter(i => i.type === 'round' || i.type === 'rect').length,
      rows: list.filter(i => i.type === 'chairrow').length,
      seats: list.reduce((s, i) => s + (i.seats || 0), 0)
    };
  }

  // ---------------------------------------------------------------- furniture inventory & storage
  // inventory = { [cat]: { total, stored: [{ location, qty }] } }  (set by admins; "stored" = where the ones not in use live)
  const INVENTORY_CATS = [
    { cat: 'round60', name: '60" round tables' }, { cat: 'round72', name: '72" round tables' },
    { cat: 'rect6', name: '6 ft tables' }, { cat: 'rect8', name: '8 ft tables' },
    { cat: 'cocktail', name: 'Cocktail tables' }, { cat: 'chairs', name: 'Chairs' }
  ];
  const catName = cat => (INVENTORY_CATS.find(c => c.cat === cat) || { name: cat }).name;
  const near = (a, b) => Math.abs(a - b) < 0.01;
  function catOf(it) { // which inventory type an item is, or null when it is not counted (stage, custom sizes, ...)
    if (it.type === 'round') { if (near(it.w, 5)) return 'round60'; if (near(it.w, 6)) return 'round72'; if (near(it.w, 2.5)) return 'cocktail'; }
    if (it.type === 'rect' && near(it.h, 2.5)) { if (near(it.w, 6)) return 'rect6'; if (near(it.w, 8)) return 'rect8'; }
    return null;
  }
  function countByCat(items) { // chairs = every seat on a table plus every chair in a row
    const c = {};
    (items || []).forEach(i => { const k = catOf(i); if (k) c[k] = (c[k] || 0) + 1; if (i.seats > 0) c.chairs = (c.chairs || 0) + i.seats; });
    return c;
  }
  const storedTotal = rec => ((rec && rec.stored) || []).reduce((s, x) => s + (Number(x.qty) || 0), 0);

  // Where everything is supposed to be: owned, in each room's standard setup, in storage, and what is unaccounted for.
  // setups = { [roomId]: { items } } (standard setups).
  function ledger(inventory, setups) {
    const perRoom = Object.entries(setups || {}).map(([roomId, s]) => [roomId, countByCat(s.items)]);
    return INVENTORY_CATS.map(({ cat, name }) => {
      const rec = (inventory || {})[cat];
      const inRooms = perRoom.map(([roomId, c]) => ({ roomId, qty: c[cat] || 0 })).filter(r => r.qty > 0);
      const roomsTotal = inRooms.reduce((s, r) => s + r.qty, 0);
      const stored = ((rec && rec.stored) || []).filter(x => x.location && x.qty > 0);
      const total = rec ? Number(rec.total) || 0 : null;
      return { cat, name, configured: !!rec, total, inRooms, roomsTotal, stored, storedTotal: storedTotal(rec),
               unaccounted: rec ? total - roomsTotal - storedTotal(rec) : null };
    });
  }

  // What to fetch from storage / send back for one event layout, compared with the room's standard setup.
  // Returns text lines: { setup:[...], reset:[...], short:[...] }.
  function stockPlan(inventory, stdItems, layoutItems) {
    const S = countByCat(stdItems), L = countByCat(layoutItems);
    const out = { setup: [], reset: [], short: [] };
    INVENTORY_CATS.forEach(({ cat, name }) => {
      const delta = (L[cat] || 0) - (S[cat] || 0);
      if (!delta) return;
      const rec = (inventory || {})[cat];
      const stored = ((rec && rec.stored) || []).filter(x => x.location && x.qty > 0);
      if (delta > 0) { // the event needs more than the room normally has: fetch from storage
        let need = delta; const from = [];
        stored.forEach(x => { if (need > 0) { const q = Math.min(need, x.qty); from.push({ location: x.location, qty: q, have: x.qty }); need -= q; } });
        if (from.length) {
          out.setup.push(`Take ${delta - need} ${name.toLowerCase()} from ${from.map(f => `${f.location} (${f.qty} of ${f.have} there)`).join(' and ')}`);
          out.reset.push(`Put ${delta - need} ${name.toLowerCase()} back in ${from.map(f => `${f.location} (${f.qty})`).join(' and ')}`);
        }
        if (need > 0) {
          const where = rec ? `only ${storedTotal(rec)} in storage` : 'no storage location recorded yet';
          out.short.push(`${need} ${name.toLowerCase()} short (${where}). Check with an admin where more can come from.`);
          if (!from.length) { out.setup.push(`Bring ${need} ${name.toLowerCase()} (${where})`); out.reset.push(`Return ${need} ${name.toLowerCase()} to where they came from`); }
        }
      } else { // the event needs fewer than the room normally has: send the extras to their storage spot
        const n = -delta, home = stored.length ? stored[0].location : null;
        out.setup.push(`Move ${n} ${name.toLowerCase()} out of the room${home ? ` to ${home}` : ' (no storage location recorded yet)'}`);
        out.reset.push(`Bring ${n} ${name.toLowerCase()} back into the room${home ? ` from ${home}` : ''}`);
      }
    });
    return out;
  }

  // ---------------------------------------------------------------- guests & seating
  const seatableItems = items => (items || []).filter(i => i.seats > 0 && i.type !== 'chairrow');

  function parseGuests(text) {
    const seen = new Set();
    return String(text || '').split('\n').map(line => {
      const [name, tags] = line.split('|');
      return { name: (name || '').trim(), tags: (tags || '').split(',').map(t => t.trim()).filter(Boolean) };
    }).filter(g => g.name && !seen.has(keyOf(g.name)) && seen.add(keyOf(g.name)));
  }
  function parseGroups(text, known) { // each line -> array of known guest keys (groups of 2+)
    return String(text || '').split('\n')
      .map(line => line.split(',').map(keyOf).filter(k => known.has(k)))
      .filter(g => g.length > 1);
  }
  function clusters(keys, togetherGroups) {
    const parent = new Map(keys.map(k => [k, k]));
    const find = k => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
    togetherGroups.forEach(g => g.slice(1).forEach(k => parent.set(find(k), find(g[0]))));
    const map = new Map();
    keys.forEach(k => { const r = find(k); map.set(r, [...(map.get(r) || []), k]); });
    return [...map.values()];
  }
  function apartPairs(groups) {
    const pairs = new Set();
    groups.forEach(g => g.forEach((a, i) => g.slice(i + 1).forEach(b => pairs.add([a, b].sort().join('||')))));
    return pairs;
  }
  const isApart = (pairs, a, b) => pairs.has([a, b].sort().join('||'));

  // l = { items, guests, together, apart }. Returns { byKey, tables:[{id,cap,keys}], unseated:[names] }.
  function computeSeating(l) {
    const guests = parseGuests(l.guests);
    const byKey = new Map(guests.map(g => [keyOf(g.name), g]));
    const known = new Set(byKey.keys());
    const keys = guests.map(g => keyOf(g.name));
    const apart = apartPairs(parseGroups(l.apart, known));
    const groups = clusters(keys, parseGroups(l.together, known)).sort((a, b) => b.length - a.length);
    const tables = seatableItems(l.items).map(t => ({ id: t.id, cap: t.seats, keys: [] }));
    const conflicts = (t, k) => t.keys.some(o => isApart(apart, o, k));
    const unseated = [];
    groups.forEach(group => {
      const whole = tables.find(t => t.cap - t.keys.length >= group.length && !group.some(k => conflicts(t, k)));
      if (whole) { whole.keys.push(...group); return; }
      group.forEach(k => { // group too big or blocked: split, one guest at a time
        const t = tables.filter(x => x.cap - x.keys.length > 0 && !conflicts(x, k))
                        .sort((a, b) => (b.cap - b.keys.length) - (a.cap - a.keys.length))[0];
        if (t) t.keys.push(k); else unseated.push(k);
      });
    });
    return { byKey, tables, unseated: unseated.map(k => byKey.get(k).name) };
  }
  function findConflicts(l) { // pairs at one table that should be apart
    const known = new Set(parseGuests(l.guests).map(g => keyOf(g.name)));
    const apart = apartPairs(parseGroups(l.apart, known));
    const out = [];
    seatableItems(l.items).forEach(t => {
      const names = t.guests || [], ks = names.map(keyOf);
      ks.forEach((a, i) => ks.slice(i + 1).forEach((b, j) => { if (isApart(apart, a, b)) out.push(`${names[i]} & ${names[i + 1 + j]} at ${t.label}`); }));
    });
    return out;
  }
  function findSplitGroups(l) { // keep-together groups at different tables
    const guests = parseGuests(l.guests);
    const known = new Set(guests.map(g => keyOf(g.name)));
    const tableOf = new Map();
    seatableItems(l.items).forEach(t => (t.guests || []).forEach(n => tableOf.set(keyOf(n), t.id)));
    return parseGroups(l.together, known).filter(g => new Set(g.map(k => tableOf.get(k) || 'none')).size > 1)
      .map(g => g.map(k => guests.find(x => keyOf(x.name) === k).name).join(', '));
  }

  // ---------------------------------------------------------------- validation of data read from storage
  function cleanItems(raw) {
    return (Array.isArray(raw) ? raw : []).slice(0, MAX_ITEMS).map(i => ({
      id: String(i.id || newId()).slice(0, 40),
      type: ['round', 'rect', 'chairrow', 'block'].includes(i.type) ? i.type : 'block',
      x: Number(i.x) || 0, y: Number(i.y) || 0, rot: Number(i.rot) || 0,
      w: clamp(Number(i.w) || 2, 0.5, 100), h: clamp(Number(i.h) || 2, 0.5, 100),
      seats: clamp(i.seats | 0, 0, 60), label: String(i.label || '').slice(0, 40),
      fill: /^#[0-9a-f]{3,6}$/i.test(i.fill || '') ? i.fill : undefined,
      guests: Array.isArray(i.guests) ? i.guests.slice(0, 60).map(s => String(s).slice(0, 60)) : []
    }));
  }

  return { CHAIR, CHAIR_GAP, MAX_ITEMS, DEFAULT_SIZES, CATALOG, sizeFor, esc, clamp, keyOf, newId,
    chairPositions, footprint, sticksOut, itemSvg, thumbSvg, cloneItems, describeItem, diffItems, summarizeSteps, totalsOf,
    seatableItems, parseGuests, parseGroups, computeSeating, findConflicts, findSplitGroups, cleanItems,
    INVENTORY_CATS, catName, catOf, countByCat, ledger, stockPlan };
});
