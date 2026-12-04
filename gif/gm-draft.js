// GIF 메이커(워크스페이스 내장) — 임시 저장 (카드뉴스·배너 공용, 2026-12-04)
//  · 작업 중인 내용을 '이 컴퓨터의 이 브라우저'(IndexedDB)에만 둔다. 서버로는 아무것도 보내지 않는다.
//  · 로그인한 계정별로 따로 둔다 (한 컴퓨터를 여럿이 써도 서로의 작업이 보이지 않게).
//  · 마지막으로 열거나 저장한 지 30일이 넘은 임시 저장은 저절로 지운다 (쌓이지 않게, 2026-12-04 사용자 요청).
//  · 사진은 한 번만 파일로 바꿔 따로 넣어 두고(바뀐 사진만 새로 씀), 내용(글자·위치 등)은 바뀔 때마다 덮어쓴다.
//  쓰는 법:
//    const D = GMDraft.open('cardnews');
//    const packed = await D.pack(value);            // 값 안의 사진(ImageBitmap·canvas)을 번호로 바꾼다
//    await D.save(packed);                          // { at } 을 돌려준다. 내용이 같으면 쓰지 않는다
//    const got = await D.load();                    // { at, data } 또는 null — data 안의 사진은 ImageBitmap 으로 되살린다
//    await D.clear();
(function () {
  'use strict';
  var DB = 'gm_drafts', VER = 1;
  var MAX_AGE = 30 * 24 * 60 * 60 * 1000;   // 30일 넘게 열지도 저장하지도 않은 임시 저장은 지운다 (purge)
  var dbp = null;
  function db() {
    if (!dbp) {
      dbp = new Promise(function (res, rej) {
        var rq;
        try { rq = indexedDB.open(DB, VER); } catch (e) { rej(e); return; }
        rq.onupgradeneeded = function () {
          var d = rq.result;
          if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs');
          if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs');
        };
        rq.onsuccess = function () { res(rq.result); };
        rq.onerror = function () { rej(rq.error || new Error('idb')); };
        rq.onblocked = function () { rej(new Error('idb_blocked')); };
      });
      dbp.catch(function () { dbp = null; });
    }
    return dbp;
  }
  function tx(stores, mode, fn) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var t = d.transaction(stores, mode), out;
        t.oncomplete = function () { res(out); };
        t.onerror = t.onabort = function () { rej(t.error || new Error('idb_tx')); };
        out = fn(t);
      });
    });
  }
  var rq = function (r) { return new Promise(function (res, rej) { r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); }; }); };

  function userId() {
    // (아이디에 구분 글자 ':' '|' 가 들어 있어도 다른 계정의 자리와 겹치지 않게 바꿔 적는다)
    try { var s = window.GMWS && GMWS.session && GMWS.session(); return (s && s.id) ? encodeURIComponent(String(s.id)) : '_'; } catch (e) { return '_'; }
  }

  var isImg = function (v) {
    return (typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap) ||
      (typeof HTMLCanvasElement !== 'undefined' && v instanceof HTMLCanvasElement) ||
      (typeof OffscreenCanvas !== 'undefined' && v instanceof OffscreenCanvas);
  };
  // 사진 → 파일. 투명한 곳이 있으면 PNG, 없으면 JPEG(용량이 훨씬 작다). 같은 사진은 한 번만 바꾼다.
  var ids = new WeakMap(), blobs = new WeakMap();
  var uid = function () { return Date.now().toString(36) + Math.random().toString(36).slice(2, 9); };
  function hasAlpha(src) {
    try {
      var c = document.createElement('canvas'); c.width = c.height = 48;
      var x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(src, 0, 0, 48, 48);
      var d = x.getImageData(0, 0, 48, 48).data;
      for (var i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
    } catch (e) { return true; }
    return false;
  }
  function toBlob(src) {
    var w = src.width, h = src.height;
    if (!w || !h) return Promise.reject(new Error('closed'));   // 이미 닫힌 사진
    var png = hasAlpha(src);
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(src, 0, 0);
    return new Promise(function (res, rej) {
      c.toBlob(function (b) { c.width = c.height = 1; b ? res(b) : rej(new Error('toBlob')); }, png ? 'image/png' : 'image/jpeg', 0.95);
    });
  }

  function open(tool) {
    var key = tool + ':' + userId();
    var written = null;      // 이미 넣어 둔 사진 번호 (처음 저장·불러오기 때 채운다)
    var lastJson = null;
    var bkey = function (id) { return key + '|' + id; };
    var range = function () { return IDBKeyRange.bound(key + '|', key + '|￿'); };

    function knownIds() {
      if (written) return Promise.resolve(written);
      return tx(['blobs'], 'readonly', function (t) { return rq(t.objectStore('blobs').getAllKeys(range())); })
        .then(function (k) { written = new Set((k || []).map(function (x) { return String(x).slice(key.length + 1); })); return written; });
    }

    // 값 안의 사진을 { __img: 번호 } 로 바꾼 사본을 만든다. (함수·undefined 는 버린다)
    function pack(value) {
      var imgs = new Map();   // 번호 → 사진
      var walk = function (v) {
        if (v == null || typeof v === 'function') return null;
        if (isImg(v)) { var id = ids.get(v); if (!id) { id = uid(); ids.set(v, id); } imgs.set(id, v); return { __img: id }; }
        if (Array.isArray(v)) return v.map(walk);
        if (typeof v === 'object') {
          if (v instanceof Blob || v instanceof Date) return null;
          var o = {};
          Object.keys(v).forEach(function (k) { var x = v[k]; if (x !== undefined && typeof x !== 'function') o[k] = walk(x); });
          return o;
        }
        return v;
      };
      var data = walk(value);
      return { data: data, imgs: imgs };
    }

    function save(packed) {
      var json = JSON.stringify(packed.data);
      if (json === lastJson) return Promise.resolve({ same: true });
      return knownIds().then(function (have) {
        // 아직 안 넣은 사진만 파일로 바꾼다
        var need = [];
        packed.imgs.forEach(function (src, id) { if (!have.has(id)) need.push([id, src]); });
        return Promise.all(need.map(function (p) {
          var cached = blobs.get(p[1]);
          return (cached ? Promise.resolve(cached) : toBlob(p[1])).then(function (b) { blobs.set(p[1], b); return [p[0], b]; }, function () { return null; });
        })).then(function (fresh) {
          fresh = fresh.filter(Boolean);
          var at = Date.now();
          var gone = [];
          have.forEach(function (id) { if (!packed.imgs.has(id)) gone.push(id); });
          return tx(['docs', 'blobs'], 'readwrite', function (t) {
            var bs = t.objectStore('blobs');
            fresh.forEach(function (f) { bs.put(f[1], bkey(f[0])); });
            gone.forEach(function (id) { bs.delete(bkey(id)); });
            t.objectStore('docs').put({ at: at, seen: at, v: 1, json: json }, key);
          }).then(function () {
            fresh.forEach(function (f) { have.add(f[0]); });
            gone.forEach(function (id) { have.delete(id); });
            lastJson = json;
            return { at: at };
          });
        });
      });
    }

    function load() {
      return tx(['docs', 'blobs'], 'readonly', function (t) {
        var out = { doc: null, keys: [], vals: [] };
        t.objectStore('docs').get(key).onsuccess = function (e) { out.doc = e.target.result || null; };
        var bs = t.objectStore('blobs');
        bs.getAllKeys(range()).onsuccess = function (e) { out.keys = e.target.result || []; };
        bs.getAll(range()).onsuccess = function (e) { out.vals = e.target.result || []; };
        return out;
      }).then(function (out) {
        written = new Set(out.keys.map(function (x) { return String(x).slice(key.length + 1); }));
        if (!out.doc) return null;
        // 열어 본 때를 적어 둔다 (30일 넘게 안 연 것을 가려내려고)
        var seenDoc = { at: out.doc.at, seen: Date.now(), v: out.doc.v, json: out.doc.json };
        tx(['docs'], 'readwrite', function (t) { t.objectStore('docs').put(seenDoc, key); }).catch(function () {});
        var data; try { data = JSON.parse(out.doc.json); } catch (e) { return null; }
        var byId = new Map(); out.keys.forEach(function (k, i) { byId.set(String(k).slice(key.length + 1), out.vals[i]); });
        // 쓰인 사진만 되살린다 (같은 번호는 같은 사진 하나로)
        var want = new Set();
        (function scan(v) { if (!v || typeof v !== 'object') return; if (v.__img) { want.add(v.__img); return; } (Array.isArray(v) ? v : Object.values(v)).forEach(scan); })(data);
        var bmps = new Map(), missing = 0;
        return Promise.all(Array.from(want).map(function (id) {
          var b = byId.get(id);
          if (!b) { missing++; return null; }
          return createImageBitmap(b).then(function (bmp) { ids.set(bmp, id); blobs.set(bmp, b); bmps.set(id, bmp); }).catch(function () { missing++; });
        })).then(function () {
          var revive = function (v) {
            if (!v || typeof v !== 'object') return v;
            if (v.__img) return bmps.get(v.__img) || null;
            if (Array.isArray(v)) return v.map(revive);
            var o = {}; Object.keys(v).forEach(function (k) { o[k] = revive(v[k]); }); return o;
          };
          lastJson = out.doc.json;
          return { at: out.doc.at, data: revive(data), missing: missing };
        });
      });
    }

    function clear() {
      return tx(['docs', 'blobs'], 'readwrite', function (t) {
        t.objectStore('docs').delete(key);
        t.objectStore('blobs').delete(range());
      }).then(function () { written = new Set(); lastJson = null; });
    }

    return { pack: pack, save: save, load: load, clear: clear };
  }

  // '오늘 15:20' · '12/3 15:20'
  function when(ts) {
    var d = new Date(ts), n = new Date(), p = function (x) { return String(x).padStart(2, '0'); };
    var hm = d.getHours() + ':' + p(d.getMinutes());
    return d.toDateString() === n.toDateString() ? '오늘 ' + hm : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
  }

  // 오래된 임시 저장 지우기: 마지막으로 열거나 저장한 지 30일이 넘은 것(모든 도구·모든 계정)을 사진과 함께 지운다.
  // 도구 화면을 열 때마다 한 번 돈다. (now 는 시험용)
  function purge(now) {
    var limit = (now || Date.now()) - MAX_AGE, n = 0;
    return tx(['docs', 'blobs'], 'readwrite', function (t) {
      var docs = t.objectStore('docs'), bs = t.objectStore('blobs');
      docs.openCursor().onsuccess = function (e) {
        var c = e.target.result; if (!c) return;
        var d = c.value || {}, last = Math.max(+d.at || 0, +d.seen || 0), k = String(c.key);
        if (last < limit) { n++; c.delete(); bs.delete(IDBKeyRange.bound(k + '|', k + '|\uffff')); }
        c.continue();
      };
    }).then(function () { return n; });
  }
  if (typeof indexedDB !== 'undefined') setTimeout(function () { purge().catch(function () {}); }, 4000);

  window.GMDraft = { open: open, when: when, purge: purge, supported: typeof indexedDB !== 'undefined' };
})();
