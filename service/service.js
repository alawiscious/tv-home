// TV Home helper. Runs on the TV inside TizenBrew's Node sandbox, which has the `tizen`
// object the page lacks. Rules there: ES5 only, Node built-in modules only.
//
//   GET /ping            -> {ok, tizen, version}
//   GET /reload          -> replace this helper with the published copy (TizenBrew itself only
//                           starts a helper once, and keeps it until the TV is fully restarted)
//   GET /data            -> the household document from the home server (calendar, weather, ...)
//   GET /continue        -> {items: [...], sources: [{name, ok, detail}]}  Samsung's own
//                           continue-watching records, and what each app's lookup answered
//   GET /open?key=K      -> resume one of those records in its app
//   GET /apps            -> installed apps
//   GET /launch?id=ID    -> open an app
//   GET /diag            -> what each source answered (for troubleshooting)
var http = require('http');
var url = require('url');

var VERSION = 4; // raise on every change to this file; the page compares it with /ping
var PORT = 8198;
var SELF = 'http://192.168.1.84:8776/service/service.js'; // the home server's copy; the CDN's lags for hours
var HOME_SERVER = 'http://192.168.1.84:8776/home.json';
var FEED = 'http://127.0.0.1:9013/?module=EBHelper&func=GetItems';
// Store IDs key Samsung's feed; app IDs are what gets launched (IDs as listed by the
// open-source tizen-tvhome and AeroTizen projects, both MIT).
var APPS = {
  netflix: { name: 'Netflix', ids: ['org.tizen.netflix-app', 'RN1MCdNq8t.Netflix'], store: ['3201907018807', '11101200001'] },
  prime: { name: 'Prime Video', ids: ['evKhCgZelL.AmazonIgnitionLauncher2', 'org.tizen.primevideo'], store: ['3201512006785', '3201910019365'] },
  youtube: { name: 'YouTube', ids: ['com.samsung.tv.cobalt-yt', '9Ur5IzDKqV.TizenYouTube'], store: ['111299001912'] }
};
var diag = { feed: {}, data: null, origins: {}, probe: null };
var payloads = {};

function hasTizen() { return typeof tizen !== 'undefined' && tizen && tizen.application; }
function str(v, max) { return typeof v === 'string' ? v.slice(0, max) : typeof v === 'number' ? String(v) : ''; }
function num(v) { v = Number(v); return isFinite(v) ? v : 0; }
function webUrl(v) { v = str(v, 1000); return /^https?:\/\//.test(v) ? v : ''; }

function getJson(target, headers, timeout, cb) {
  var done = false, u = url.parse(target);
  function finish(err, data) { if (!done) { done = true; cb(err, data); } }
  var r = http.request({ hostname: u.hostname, port: u.port, path: u.path, method: 'GET', headers: headers || {} }, function (res) {
    var d = '';
    res.setEncoding('utf8');
    res.on('data', function (c) { d += c; if (d.length > 4000000) { r.abort(); finish(new Error('response too large')); } });
    res.on('end', function () {
      if (res.statusCode >= 400) return finish(new Error('HTTP ' + res.statusCode));
      try { finish(null, JSON.parse(d)); } catch (e) { finish(new Error('bad JSON')); }
    });
  });
  r.on('error', function (e) { finish(e); });
  r.setTimeout(timeout, function () { r.abort(); finish(new Error('timeout')); });
  r.end();
}

function feedFor(appKey, cb) {
  var app = APPS[appKey], tried = 0, answers = [], anyList = false;
  function status() { return { name: app.name, ok: anyList, detail: answers.join('; ') }; }
  function next() {
    if (tried >= app.store.length) return cb([], status());
    var storeId = app.store[tried++];
    getJson(FEED + '&_k=' + Math.floor(Math.random() * 1e9), { app_id: storeId }, 4000, function (err, records) {
      diag.feed[app.name + ' ' + storeId] = err ? err.message : Array.isArray(records) ? records.length + ' records' : 'not a list';
      if (err || !Array.isArray(records)) { answers.push(err ? err.message : 'unexpected answer'); return next(); }
      anyList = true;
      var seen = {}, out = [];
      records.slice(0, 100).forEach(function (r) {
        if (!r || typeof r !== 'object' || String(r.app_id) !== storeId) return;
        var title = str(r.content_title, 200), cid = str(r.content_id, 300), payload = str(r.payload, 16000);
        if (!title || !cid || !payload || seen[cid]) return;
        seen[cid] = true;
        var key = appKey + '|' + cid;
        payloads[key] = { app: appKey, payload: payload };
        var dur = num(r.duration), pos = num(r.playback), ts = num(r.timestamp);
        if (ts > 1e11) ts = ts / 1000;
        out.push({
          key: key, source: app.name, app: appKey, title: title,
          sub: num(r.season) && num(r.episode) ? 'Season ' + num(r.season) + ' · Episode ' + num(r.episode) : '',
          percent: dur > 0 ? Math.min(100, Math.round(pos / dur * 100)) : 0,
          minutes_left: dur > pos ? Math.round((dur - pos) / (dur > 100000 ? 60000 : 60)) : 0,
          ts: ts, image: webUrl(r.background_url) || webUrl(r.thumbnail_url) || webUrl(r.image_url)
        });
      });
      answers.push(records.length + ' listed, ' + out.length + ' usable');
      diag.feed[app.name + ' ' + storeId] += ', ' + out.length + ' usable';
      if (!out.length && tried < app.store.length) return next();
      cb(out, status());
    });
  }
  next();
}

function continueWatching(cb) {
  var keys = Object.keys(APPS), left = keys.length, all = [], sources = [];
  payloads = {};
  keys.forEach(function (k) {
    feedFor(k, function (items, source) {
      all = all.concat(items);
      sources[keys.indexOf(k)] = source;
      if (--left === 0) {
        all.sort(function (a, b) { return b.ts - a.ts; });
        if (!diag.probe && sources.every(function (s) { return !s.ok; })) probe();
        cb(all, sources);
      }
    });
  });
}

// Samsung's feed is not where it is on older models. Look once for what does listen on the TV
// itself, and ask each open port the feed question, so the report shows where (if anywhere) it lives.
function probe() {
  var net = require('net'), hosts = ['127.0.0.1'], open = [], port = 1024, active = 0, h = 0;
  diag.probe = { state: 'scanning' };
  function done() {
    var left = open.length, answers = {};
    if (!left) { diag.probe = { state: 'done', open: [], answers: {} }; return; }
    open.slice(0, 60).forEach(function (o) {
      var finished = false;
      function fin(text) { if (finished) return; finished = true; answers[o] = text; if (--left === 0 || Object.keys(answers).length >= Math.min(open.length, 60)) diag.probe = { state: 'done', open: open, answers: answers }; }
      var parts = o.split('|');
      var r = http.request({ hostname: parts[0], port: Number(parts[1]), path: '/?module=EBHelper&func=GetItems', method: 'GET', headers: { app_id: '3201907018807' } }, function (res) {
        var d = ''; res.setEncoding('utf8');
        res.on('data', function (c) { if (d.length < 200) d += c; });
        res.on('end', function () { fin(res.statusCode + ' ' + d.slice(0, 80).replace(/\s+/g, ' ')); });
      });
      r.on('error', function (e) { fin('err ' + e.message.slice(0, 40)); });
      r.setTimeout(2500, function () { r.abort(); fin('timeout'); });
      r.end();
    });
  }
  function step() {
    while (active < 25 && h < hosts.length) {
      (function (host, p) {
        active++;
        var s = net.connect({ host: host, port: p }), over = false;
        function end(ok) { if (over) return; over = true; s.destroy(); if (ok) open.push(host + '|' + p); active--; step(); }
        s.setTimeout(250, function () { end(false); });
        s.on('connect', function () { end(true); });
        s.on('error', function () { end(false); });
      })(hosts[h], port);
      if (++port > 65535) { port = 1024; h++; }
    }
    if (h >= hosts.length && active === 0 && diag.probe.state === 'scanning') { diag.probe.state = 'asking'; done(); }
  }
  step();
}

function launchFirst(ids, control, cb) {
  var i = 0;
  function next(e) {
    if (i >= ids.length) return cb(new Error(e && e.message ? e.message : 'app not installed'));
    var id = ids[i++];
    try {
      if (control) tizen.application.launchAppControl(control, id, function () { cb(null); }, next);
      else tizen.application.launch(id, function () { cb(null); }, next);
    } catch (err) { next(err); }
  }
  next();
}

function send(req, res, status, body) {
  var origin = req.headers.origin || '';
  var h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' };
  // Only pages served from the TV itself (TizenBrew) may read answers; a web page on the internet may not.
  if (!origin || origin === 'null' || /^(https?|file):\/\/(127\.0\.0\.1|localhost)?(:\d+)?$/.test(origin)) h['Access-Control-Allow-Origin'] = origin || '*';
  else diag.origins[origin] = (diag.origins[origin] || 0) + 1;
  res.writeHead(status, h);
  res.end(JSON.stringify(body));
}

function getText(target, cb) {
  var done = false;
  function finish(err, text) { if (!done) { done = true; cb(err, text); } }
  var r = require(/^https:/.test(target) ? 'https' : 'http').get(target, function (res) {
    var d = '';
    res.setEncoding('utf8');
    res.on('data', function (c) { d += c; });
    res.on('end', function () { res.statusCode === 200 ? finish(null, d) : finish(new Error('HTTP ' + res.statusCode)); });
  });
  r.on('error', finish);
  r.setTimeout(10000, function () { r.abort(); finish(new Error('timeout')); });
}

// Fetch the published helper and, if it is a different version, hand the port over to it.
function reload(cb) {
  getText(SELF + '?t=' + Date.now(), function (err, script) {
    if (err) return cb(err);
    var m = /var VERSION = (\d+);/.exec(script);
    if (!m) return cb(new Error('published helper has no version'));
    if (Number(m[1]) === VERSION) return cb(new Error('already current (version ' + VERSION + ')'));
    var start;
    try { start = new Function('require', 'tizen', script); } catch (e) { return cb(new Error('published helper does not parse: ' + e.message)); }
    cb(null);
    server.close();
    setTimeout(function () { try { start(require, typeof tizen === 'undefined' ? undefined : tizen); } catch (e) { /* nothing left to report to */ } }, 300);
  });
}

var server = http.createServer(function (req, res) {
  var q = url.parse(req.url, true), p = q.pathname;
  function reply(err) { send(req, res, 200, err ? { ok: false, error: String(err.message || err) } : { ok: true }); }
  if (req.method !== 'GET') return send(req, res, 405, { error: 'GET only' });
  if (p === '/ping') return send(req, res, 200, { ok: true, tizen: !!hasTizen(), version: VERSION });
  if (p === '/reload') return reload(reply);
  if (p === '/diag') return send(req, res, 200, diag);
  if (p === '/data') {
    // The helper's own findings ride along so they land in the home server's request log.
    var report = '?helper=' + VERSION + '&tizen=' + (hasTizen() ? 1 : 0) + '&feed=' + encodeURIComponent(JSON.stringify(diag.feed).slice(0, 800)) + '&probe=' + encodeURIComponent(JSON.stringify(diag.probe).slice(0, 5000));
    return getJson(HOME_SERVER + report, null, 8000, function (err, doc) {
      diag.data = err ? err.message : 'ok';
      send(req, res, err ? 502 : 200, err ? { error: 'home server: ' + err.message } : doc);
    });
  }
  if (p === '/continue') return continueWatching(function (items, sources) { send(req, res, 200, { items: items, sources: sources }); });
  if (!hasTizen()) return send(req, res, 503, { ok: false, error: 'tizen API not available' });
  if (p === '/apps') {
    try {
      return tizen.application.getAppsInfo(function (list) {
        send(req, res, 200, { apps: list.filter(function (a) { return a.show && a.name; }).map(function (a) { return { id: a.id, name: a.name }; }) });
      }, function (e) { send(req, res, 200, { apps: [], error: e.message }); });
    } catch (e) { return send(req, res, 200, { apps: [], error: String(e.message || e) }); }
  }
  if (p === '/launch') {
    var id = String(q.query.id || ''), known = APPS[String(q.query.app || '')];
    if (known) return launchFirst(known.ids, null, reply);
    if (!/^[A-Za-z0-9._-]{3,200}$/.test(id)) return reply(new Error('bad app id'));
    return launchFirst([id], null, reply);
  }
  if (p === '/open') {
    var t = payloads[String(q.query.key || '')];
    if (!t) return reply(new Error('That title is no longer in the list'));
    var data = [new tizen.ApplicationControlData('PAYLOAD', [JSON.stringify({ values: t.payload })])];
    var control = new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/view', null, null, null, data);
    return launchFirst(APPS[t.app].ids, control, reply);
  }
  send(req, res, 404, { error: 'no route' });
});
// The port can still be held for a moment by the copy this one replaces.
var attempts = 0;
server.on('error', function () { if (++attempts < 20) setTimeout(listen, 500); });
function listen() { server.listen(PORT, '127.0.0.1'); }
listen();
