/* TV Home page. It renders what two sources hand it and decides nothing itself:
 *   - the on-TV helper (service/service.js): /data (household document) and /continue (Samsung's feed)
 *   - TizenBrew's own socket, to open other TizenBrew modules (FlixTor TV, TizenTube)
 * Preview in a desktop browser: index.html?preview=http://127.0.0.1:8776 (sample watching tiles, marked). */
(function () {
  'use strict';
  var SERVICE = 'http://127.0.0.1:8198';
  var params = new URLSearchParams(location.search);
  var PREVIEW = params.get('preview');
  var KEY = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 10009 };
  var rows = [], pos = { row: 0, col: 0 }, ws = null, modules = [], lastKeys = {};

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function toast(text) { var t = $('toast'); t.textContent = text; t.className = 'show'; clearTimeout(toast.t); toast.t = setTimeout(function () { t.className = ''; }, 3500); }

  function getJson(target) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open('GET', target);
      x.timeout = 12000;
      x.onload = function () { try { resolve(JSON.parse(x.responseText)); } catch (e) { reject(new Error('bad answer')); } };
      x.onerror = x.ontimeout = function () { reject(new Error('no answer')); };
      x.send();
    });
  }

  // ---------- clock ----------
  function tick() {
    var d = new Date(), h = d.getHours(), m = d.getMinutes();
    var clock = $('clock');
    clock.textContent = ((h + 11) % 12 + 1) + ':' + (m < 10 ? '0' : '') + m;
    clock.appendChild(el('small', '', h < 12 ? 'am' : 'pm'));
    $('date').textContent = d.toLocaleDateString('en-CA', { weekday: 'long', month: 'long', day: 'numeric' });
  }

  // ---------- household document ----------
  function staleNote(section) { return section && section.ok === false && section.updated ? ' · not updated since ' + new Date(section.updated).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' }) : ''; }

  function renderWeather(w) {
    var box = $('weather');
    box.textContent = '';
    if (!w || w.temp == null) { box.appendChild(el('div', 'note', 'Weather unavailable')); return; }
    var days = el('div', 'wx-days');
    (w.days || []).forEach(function (d) {
      var c = el('div', 'wx-day');
      c.appendChild(el('b', '', d.day));
      var t = el('span', '', d.high + '° ');
      t.appendChild(el('em', '', d.low + '°'));
      c.appendChild(t);
      c.appendChild(el('i', '', d.text));
      days.appendChild(c);
    });
    var nowBox = el('div', 'wx-now');
    nowBox.appendChild(el('div', 'wx-temp', w.temp + '°'));
    nowBox.appendChild(el('div', 'wx-text', w.text + ' · feels ' + w.feels + '° · ' + w.label + staleNote(w)));
    box.appendChild(days);
    box.appendChild(nowBox);
  }

  // ---------- tides ----------
  // The home server resolves the predictions (curve, turns); the only thing worked out here is
  // where "now" falls on them, because that moves with the clock between refreshes.
  var tideDoc = null;
  function svg(name, attrs, text) {
    var n = document.createElementNS('http://www.w3.org/2000/svg', name);
    Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, attrs[k]); });
    if (text != null) n.textContent = text;
    return n;
  }
  function heightAt(curve, t) {
    for (var i = 1; i < curve.length; i++) {
      if (curve[i][0] >= t) { var a = curve[i - 1], b = curve[i]; return a[1] + (b[1] - a[1]) * (t - a[0]) / (b[0] - a[0]); }
    }
    return null;
  }
  function span(seconds) {
    var m = Math.round(seconds / 60);
    return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
  }
  function renderTides(t) {
    if (t) tideDoc = t;
    drawTides();
  }
  function drawTides() {
    var t = tideDoc, box = $('tides');
    box.textContent = '';
    if (!t || !t.curve || !t.marks) { if (t && t.error) { box.appendChild(el('h2', '', 'Tides')); box.appendChild(el('div', 'note', t.error)); } return; }
    var now = Date.now() / 1000, from = now - 3 * 3600, to = now + 21 * 3600;
    var pts = t.curve.filter(function (p) { return p[0] >= from - 900 && p[0] <= to + 900; });
    var level = heightAt(t.curve, now);
    var next = t.marks.filter(function (m) { return m.epoch > now; })[0];
    box.appendChild(el('h2', '', t.label + ' tides' + (t.station ? ' · ' + t.station : '') + ' · ' + t.timezone_note));
    if (pts.length < 8 || level == null || !next) { box.appendChild(el('div', 'note', 'Tide predictions are out of date' + staleNote(t))); return; }

    var head = el('div', 'tide-head');
    head.appendChild(el('strong', '', (next.kind === 'High' ? 'Rising' : 'Falling') + ' · ' + level.toFixed(1) + ' m'));
    head.appendChild(el('span', '', next.kind + ' tide at ' + next.time + ', in ' + span(next.epoch - now)));
    box.appendChild(head);

    var W = 620, H = 112, top = 38, base = 94, max = 0, min = 1e9;
    pts.forEach(function (p) { if (p[1] > max) max = p[1]; if (p[1] < min) min = p[1]; });
    function x(s) { return Math.max(0, Math.min(W, (s - from) / (to - from) * W)); }
    function y(m) { return base - (m - min) / (max - min || 1) * (base - top); }
    var g = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, 'class': 'tide-chart' });
    var line = pts.map(function (p, i) { return (i ? 'L' : 'M') + x(p[0]).toFixed(1) + ' ' + y(p[1]).toFixed(1); }).join(' ');
    g.appendChild(svg('path', { d: line + ' L' + x(pts[pts.length - 1][0]).toFixed(1) + ' ' + (H - 2) + ' L' + x(pts[0][0]).toFixed(1) + ' ' + (H - 2) + ' Z', 'class': 'water' }));
    g.appendChild(svg('path', { d: line, 'class': 'surface' }));
    t.marks.forEach(function (m) {
      if (m.epoch < from + 1800 || m.epoch > to - 1800) return;
      var mx = x(m.epoch), my = y(m.height_m), high = m.kind === 'High';
      var anchor = mx < 70 ? 'start' : mx > W - 70 ? 'end' : 'middle';
      g.appendChild(svg('circle', { cx: mx, cy: my, r: 4, 'class': 'turn' + (m.past ? ' past' : '') }));
      g.appendChild(svg('text', { x: mx, y: high ? my - 24 : my - 34, 'text-anchor': anchor, 'class': 'turn-time' + (m.past ? ' past' : '') }, m.time));
      g.appendChild(svg('text', { x: mx, y: high ? my - 8 : my - 17, 'text-anchor': anchor, 'class': 'turn-height' + (high ? '' : ' low') }, m.height_m + ' m'));
    });
    var nx = x(now), ny = y(level);
    g.appendChild(svg('line', { x1: nx, x2: nx, y1: ny, y2: H - 2, 'class': 'now-line' }));
    g.appendChild(svg('circle', { cx: nx, cy: ny, r: 7, 'class': 'now-dot' }));
    box.appendChild(g);
    if (staleNote(t)) box.appendChild(el('div', 'tide-note', 'Tides' + staleNote(t).replace(' · ', ' ')));
  }

  function renderCalendar(c) {
    var box = $('events');
    box.textContent = '';
    if (!c || !c.events) { box.appendChild(el('div', 'note problem', c && c.error ? 'Calendar not connected: ' + c.error : 'Calendar not loaded yet')); return; }
    if (!c.events.length) { box.appendChild(el('div', 'note', 'Nothing in the next ' + c.days + ' days')); return; }
    var day = null;
    c.events.forEach(function (ev) {
      if (ev.day !== day) { day = ev.day; box.appendChild(el('div', 'day-label', day)); }
      var row = el('div', 'event');
      row.appendChild(el('time', '', ev.time));
      row.appendChild(el('div', '', ev.title));
      box.appendChild(row);
    });
    if (c.total > c.shown) box.appendChild(el('div', 'more', '+ ' + (c.total - c.shown) + ' more in the next ' + c.days + ' days'));
    if (c.ok === false) box.appendChild(el('div', 'more', 'Calendar' + staleNote(c).replace(' · ', ' ')));
  }

  function renderAdguard(a) {
    var box = $('adguard');
    box.textContent = '';
    box.appendChild(el('span', 'label', 'AdGuard'));
    if (!a || a.blocked == null) { box.appendChild(el('span', '', 'Stats unavailable')); return; }
    var main = el('span');
    main.appendChild(el('strong', '', a.blocked.toLocaleString('en-CA')));
    main.appendChild(document.createTextNode('blocked of ' + a.queries.toLocaleString('en-CA') + ' lookups (' + a.percent + '%)' + (a.window_hours ? ' in the last ' + a.window_hours + ' hours' : '') + staleNote(a)));
    box.appendChild(main);
    if (a.top && a.top.length) box.appendChild(el('span', 'top', 'Most blocked: ' + a.top.slice(0, 3).map(function (t) { return (t.domain.length > 34 ? '…' + t.domain.slice(-33) : t.domain) + ' ' + t.count.toLocaleString('en-CA'); }).join('   ·   ')));
  }

  // ---------- tiles ----------
  function setRow(index, id, tiles, emptyText) {
    var box = $(id);
    box.textContent = '';
    if (!tiles.length) box.appendChild(el('div', 'empty', emptyText));
    tiles.forEach(function (t) { box.appendChild(t.node); });
    rows[index] = { box: box, tiles: tiles };
    if (pos.col >= (rows[pos.row] ? rows[pos.row].tiles.length : 0)) pos.col = 0;
    focus();
  }

  function focus() {
    var live = rows.filter(function (r) { return r && r.tiles.length; });
    if (!live.length) return;
    if (!rows[pos.row] || !rows[pos.row].tiles.length) { pos.row = rows.indexOf(live[0]); pos.col = 0; }
    rows.forEach(function (r, ri) { if (r) r.tiles.forEach(function (t, ci) { t.node.classList.toggle('focus', ri === pos.row && ci === pos.col); }); });
    var node = rows[pos.row].tiles[pos.col].node, box = rows[pos.row].box;
    box.scrollLeft = Math.max(0, node.offsetLeft - box.offsetLeft - (box.clientWidth - node.offsetWidth) / 2);
  }

  // One place decides what an empty row says: nothing to resume, or the list could not be read.
  // The helper keeps running across launches, so a newer published copy has to be swapped in.
  // The version lives in one place: the helper's own file.
  var helperNote = '';
  function checkHelper() {
    if (PREVIEW) return;
    Promise.all([
      fetch(window.HOME_BASE + '/service/service.js', { cache: 'no-store' }).then(function (r) { return r.text(); }),
      getJson(SERVICE + '/ping')
    ]).then(function (got) {
      var m = /var VERSION = (\d+);/.exec(got[0]);
      if (!m || Number(m[1]) === got[1].version) return;
      return getJson(SERVICE + '/reload').then(function (r) {
        if (!r.ok) throw new Error(r.error || 'no reload');
        setTimeout(function () { lastKeys.cw = null; loadContinue(); loadData(); }, 4000);
      }).catch(function () {
        helperNote = 'An update is waiting. Restart the TV once to finish it: hold the power button until the Samsung logo appears.';
        lastKeys.cw = null; loadContinue();
      });
    }).catch(function () { /* helper or module file not reachable; the rows say so */ });
  }

  function emptyContinue(sources) {
    if (helperNote) return helperNote;
    if (!sources) return 'Home helper is not answering, so the watch list could not be read';
    var failed = sources.filter(function (s) { return !s.ok; });
    var names = sources.map(function (s) { return s.name; }).join(', ');
    if (!failed.length) return 'Nothing in progress on ' + names;
    var why = failed.map(function (s) { return s.detail.split('; ')[0]; }).filter(function (d, i, all) { return all.indexOf(d) === i; });
    var refused = why.length === 1 && /ECONNREFUSED/.test(why[0]);
    if (failed.length === sources.length) return refused ? 'This TV is not sharing its watch list with Home yet' : "The TV's watch list could not be read (" + why.join(', ') + ')';
    return 'Nothing in progress · could not read ' + failed.map(function (s) { return s.name; }).join(', ');
  }

  function renderContinue(items, sample, sources) {
    setRow(0, 'continue', items.slice(0, 12).map(function (it) {
      var node = el('div', 'tile card'), art = el('div', 'art');
      if (it.image) art.style.backgroundImage = 'url("' + String(it.image).replace(/["\\\n]/g, '') + '")';
      node.appendChild(art);
      node.appendChild(el('div', 'badge', sample ? 'Sample · ' + it.source : it.source));
      var bar = el('div', 'bar'), fill = el('b');
      fill.style.width = (it.percent || 0) + '%';
      bar.appendChild(fill);
      node.appendChild(bar);
      var meta = el('div', 'meta');
      meta.appendChild(el('div', 'title', it.title));
      meta.appendChild(el('div', 'sub', [it.sub, it.minutes_left ? it.minutes_left + ' min left' : ''].filter(Boolean).join(' · ')));
      node.appendChild(meta);
      return { node: node, open: function () {
        if (sample) return toast('Sample tile: nothing to open in preview');
        getJson(SERVICE + '/open?key=' + encodeURIComponent(it.key)).then(function (r) { if (!r.ok) toast('Could not resume ' + it.title + ': ' + (r.error || '')); }).catch(function () { toast('Home helper is not answering'); });
      } };
    }), emptyContinue(sources));
  }

  function openShortcut(s) {
    if (PREVIEW) return toast('Preview: would open ' + s.title);
    if (s.kind === 'module') {
      var want = String(s.module || s.title).toLowerCase();
      var mdl = modules.filter(function (m) { return String(m.appName || '').toLowerCase() === want || String(m.fullName || '').toLowerCase().indexOf(want) >= 0; })[0];
      if (!mdl) return toast(s.title + ' is not installed in TizenBrew');
      if (!ws || ws.readyState !== 1) return toast('TizenBrew is not ready yet');
      if (s.path) { mdl = JSON.parse(JSON.stringify(mdl)); mdl.appPath = s.path; }
      try { (mdl.keys || []).forEach(function (k) { tizen.tvinputdevice.registerKey(k); }); } catch (e) { /* no keys to register */ }
      ws.send(JSON.stringify({ type: 5, payload: mdl }));
      if (!mdl.evaluateScriptOnDocumentStart) location.href = mdl.appPath;
      return;
    }
    var q = s.app ? 'app=' + encodeURIComponent(s.app) : 'id=' + encodeURIComponent(s.id || '');
    getJson(SERVICE + '/launch?' + q).then(function (r) { if (!r.ok) toast('Could not open ' + s.title + ': ' + (r.error || '')); }).catch(function () { toast('Home helper is not answering'); });
  }

  function renderShortcuts(section) {
    var items = section && section.items || [];
    var sig = JSON.stringify(items);
    if (sig === lastKeys.shortcuts) return;
    lastKeys.shortcuts = sig;
    setRow(1, 'shortcuts', items.map(function (s) {
      var node = el('div', 'tile short');
      node.appendChild(el('div', 'title', s.title));
      if (s.sub) node.appendChild(el('div', 'sub', s.sub));
      return { node: node, open: function () { openShortcut(s); } };
    }), 'No shortcuts set up');
  }

  // ---------- loading ----------
  function loadData() {
    getJson(PREVIEW ? PREVIEW + '/home.json' : SERVICE + '/data').then(function (doc) {
      if (doc.error) throw new Error(doc.error);
      // The home server stamps its copy of this screen; a new stamp means reload to pick it up.
      if (doc.app && lastKeys.app && doc.app !== lastKeys.app) return location.reload();
      lastKeys.app = doc.app;
      checkHelper();
      renderWeather(doc.weather); renderTides(doc.tides); renderCalendar(doc.calendar); renderAdguard(doc.adguard); renderShortcuts(doc.shortcuts);
    }).catch(function (e) {
      if (!lastKeys.loaded) { renderCalendar({ error: 'home server unreachable (' + e.message + ')' }); renderWeather(null); renderAdguard(null); }
    }).then(function () { lastKeys.loaded = true; });
  }

  var SAMPLE = [
    { source: 'Netflix', title: 'Sample series', sub: 'Season 2 · Episode 4', percent: 38, minutes_left: 31 },
    { source: 'Prime Video', title: 'Sample film', sub: '', percent: 71, minutes_left: 34 },
    { source: 'YouTube', title: 'Sample video', sub: '', percent: 12, minutes_left: 18 }
  ];
  function loadContinue() {
    if (PREVIEW) return renderContinue(SAMPLE, true, []);
    getJson(SERVICE + '/continue').then(function (r) {
      var sig = JSON.stringify([(r.items || []).map(function (i) { return [i.title, i.sub, i.percent]; }), r.sources]);
      if (sig !== lastKeys.cw) { lastKeys.cw = sig; renderContinue(r.items || [], false, r.sources || []); }
    }).catch(function () { if (!rows[0] || !rows[0].tiles.length) { lastKeys.cw = null; renderContinue([], false, null); } });
  }

  function connect() {
    if (PREVIEW) return;
    try { ws = new WebSocket('ws://127.0.0.1:8081'); } catch (e) { return; }
    ws.onopen = function () { ws.send(JSON.stringify({ type: 4 })); };
    ws.onmessage = function (event) {
      var msg; try { msg = JSON.parse(event.data); } catch (e) { return; }
      if (msg.type !== 4) return;
      if (!msg.payload) return setTimeout(function () { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 4 })); }, 500);
      modules = msg.payload;
    };
    ws.onclose = function () { setTimeout(connect, 3000); };
  }

  document.addEventListener('keydown', function (e) {
    var r = rows[pos.row];
    switch (e.keyCode) {
      case KEY.LEFT: if (pos.col > 0) pos.col--; break;
      case KEY.RIGHT: if (r && pos.col < r.tiles.length - 1) pos.col++; break;
      case KEY.UP: case KEY.DOWN: {
        var step = e.keyCode === KEY.UP ? -1 : 1, next = pos.row + step;
        while (rows[next] && !rows[next].tiles.length) next += step;
        if (rows[next]) { pos.row = next; pos.col = Math.min(pos.col, rows[next].tiles.length - 1); }
        break;
      }
      case KEY.ENTER: if (r && r.tiles[pos.col]) r.tiles[pos.col].open(); return;
      case KEY.BACK: e.preventDefault(); return;
      default: return;
    }
    e.preventDefault();
    focus();
  });

  tick(); setInterval(tick, 5000);
  setInterval(drawTides, 60000);
  loadData(); setInterval(loadData, 60000);
  loadContinue(); setInterval(loadContinue, 60000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { loadData(); loadContinue(); } });
  connect();
  checkHelper();
})();
