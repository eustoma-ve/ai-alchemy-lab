/* 本地数据源 —— 把 assets/data/*.json 当成一个只读「小数据库」来查
 *
 * 为什么需要它：
 *   站点原来全部数据都走 WorkBuddy 云服务（window.cloud）。WorkBuddy 卸载后，
 *   云虽然还能读，但那份服务和随机卸载掉的应用绑在一起，随时可能停；
 *   一旦停服，站内 33 篇文章就一张都显示不出来。
 *
 * 做法：
 *   这里实现一个**与云 SDK 同形状**的查询构造器（from / select / eq / order /
 *   limit / range / or / contains …），api.js 里读数据的代码因此几乎不用改：
 *   只要把 `cloud.database` 换成 `Db()`，本地和云端就能互换。
 *
 * 边界（很重要，别把写操作也搬过来）：
 *   - 本地模式**只读**。文章增删改、评论、登录、上传、主题同步全部仍然走云端 ——
 *     这些操作本来就需要账号和写权限，JSON 文件里给不了。
 *   - 本地 JSON 里只有公开数据：已发布文章、系列、站点设置。
 *     不含 owner_id / admin_uid 这类内部标识（导出时已剔除）。
 */
(function () {
  'use strict';

  /* 三个数据文件的地址。用相对路径，保证 GitHub Pages 子路径部署也能取到。 */
  const FILES = {
    articles: 'assets/data/articles.json',
    series: 'assets/data/series.json',
    site_settings: 'assets/data/site.json',
  };

  const TABLES = {};
  let loadingPromise = null;
  let loadError = null;
  let ready = false;

  function config() {
    return (window.APP_CONFIG && window.APP_CONFIG.data) || {};
  }

  /* 数据源开关：local（默认）/ cloud
     cloud 模式下这里整个不启用，api.js 直接走云 SDK。 */
  function isLocal() {
    const c = config();
    return (c.source || 'local') !== 'cloud';
  }

  async function loadTable(name) {
    if (TABLES[name]) return TABLES[name];
    const url = FILES[name];
    if (!url) throw new Error('本地数据源没有这张表：' + name);
    let res;
    try {
      res = await fetch(url, { cache: 'no-cache' });
    } catch (err) {
      const requestUrl = new URL(url, document.baseURI).href;
      const detail = err && err.message ? '（' + err.message + '）' : '';
      throw new Error(
        '无法连接本地数据文件：' + requestUrl + detail +
        '。请确认通过 HTTP(S) 打开站点，并检查 Live Server 正在运行且服务根目录正确。'
      );
    }
    if (!res.ok) throw new Error('本地数据读取失败（HTTP ' + res.status + '）：' + url);
    const json = await res.json();
    // site.json 是对象（key -> value），转成 [{key,value}] 以便和云端表同形
    TABLES[name] = name === 'site_settings'
      ? Object.keys(json).map(function (k) { return { key: k, value: json[k] }; })
      : json;
    return TABLES[name];
  }

  /* 预加载：进首页前把三张表并行取回来，避免逐条查询各自 fetch */
  function preload() {
    if (loadingPromise) return loadingPromise;
    loadingPromise = Promise.all([
      loadTable('articles'),
      loadTable('series').catch(function () { return []; }),
      loadTable('site_settings').catch(function () { return []; }),
    ]).then(function () {
      ready = true;
      loadError = null;
      return true;
    }).catch(function (err) {
      loadError = err;
      loadingPromise = null;
      throw err;
    });
    return loadingPromise;
  }

  /* ---------------- 工具 ---------------- */

  function clone(row) {
    if (!row || typeof row !== 'object') return row;
    if (Array.isArray(row)) return row.slice();
    const o = {};
    Object.keys(row).forEach(function (k) {
      const v = row[k];
      o[k] = Array.isArray(v) ? v.slice() : v;
    });
    return o;
  }

  /* 按 select('id,title,summary') 挑选字段；不传或传 '*' 就是全字段 */
  function pick(row, cols) {
    if (!cols || cols === '*') return clone(row);
    const fields = String(cols).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (!fields.length || fields.indexOf('*') >= 0) return clone(row);
    const out = {};
    fields.forEach(function (f) { if (f in row) out[f] = clone(row[f]); });
    return out;
  }

  /* PostgREST 的 ilike 模式（% 任意、_ 单字符、反斜杠转义）→ 正则 */
  function likeToRegExp(pattern, caseInsensitive) {
    const src = String(pattern);
    let out = '';
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < src.length) { out += escapeRegExp(src[i + 1]); i++; continue; }
      if (ch === '%') { out += '.*'; continue; }
      if (ch === '_') { out += '.'; continue; }
      out += escapeRegExp(ch);
    }
    return new RegExp('^' + out + '$', caseInsensitive ? 'is' : 's');
  }

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function compare(a, b) {
    // null / undefined 排在最后，与 PostgreSQL 的默认排序近似
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    const na = typeof a === 'number' ? a : Number(a);
    const nb = typeof b === 'number' ? b : Number(b);
    if (!isNaN(na) && !isNaN(nb) && String(a).trim() !== '' && String(b).trim() !== '') {
      if (na !== nb) return na < nb ? -1 : 1;
    }
    const sa = String(a), sb = String(b);
    if (sa === sb) return 0;
    return sa < sb ? -1 : 1;
  }

  /* ---------------- 查询构造器 ---------------- */

  function Query(table) {
    this._table = table;
    this._select = '*';
    this._count = null;
    this._filters = [];
    this._orders = [];
    this._limit = null;
    this._range = null;
    this._mode = 'select';   // select | insert | update | delete | upsert
    this._payload = null;
    this._single = null;     // 'single' | 'maybe'
    this._writeError = null; // 本地模式下的写操作错误
  }

  Query.prototype.select = function (cols, opts) {
    if (cols) this._select = cols;
    if (opts && opts.count) this._count = opts.count;
    // 写操作后面接 .select() 表示「返回写入结果」，本地模式下写本来就是失败的
    return this;
  };

  Query.prototype.eq = function (col, val) { this._filters.push({ op: 'eq', col: col, val: val }); return this; };
  Query.prototype.neq = function (col, val) { this._filters.push({ op: 'neq', col: col, val: val }); return this; };
  Query.prototype.lt = function (col, val) { this._filters.push({ op: 'lt', col: col, val: val }); return this; };
  Query.prototype.lte = function (col, val) { this._filters.push({ op: 'lte', col: col, val: val }); return this; };
  Query.prototype.gt = function (col, val) { this._filters.push({ op: 'gt', col: col, val: val }); return this; };
  Query.prototype.gte = function (col, val) { this._filters.push({ op: 'gte', col: col, val: val }); return this; };
  Query.prototype.in = function (col, vals) { this._filters.push({ op: 'in', col: col, val: vals }); return this; };
  Query.prototype.contains = function (col, vals) { this._filters.push({ op: 'contains', col: col, val: vals }); return this; };
  Query.prototype.is = function (col, val) { this._filters.push({ op: 'is', col: col, val: val }); return this; };
  Query.prototype.match = function (obj) {
    const self = this;
    Object.keys(obj || {}).forEach(function (k) { self._filters.push({ op: 'eq', col: k, val: obj[k] }); });
    return this;
  };

  /* or('title.ilike.%词%,summary.ilike.%词%') —— 各分支之间取并集 */
  Query.prototype.or = function (expr) {
    this._filters.push({ op: 'or', val: parseOr(expr) });
    return this;
  };

  Query.prototype.order = function (col, opts) {
    const asc = !(opts && opts.ascending === false);
    this._orders.push({ col: col, asc: asc });
    return this;
  };

  Query.prototype.limit = function (n) { this._limit = n; return this; };
  Query.prototype.range = function (from, to) { this._range = [from, to]; return this; };
  Query.prototype.single = function () { this._single = 'single'; return this; };
  Query.prototype.maybeSingle = function () { this._single = 'maybe'; return this; };

  Query.prototype.insert = function (rows) { this._mode = 'insert'; this._payload = rows; return this; };
  Query.prototype.update = function (patch) { this._mode = 'update'; this._payload = patch; return this; };
  Query.prototype.upsert = function (rows) { this._mode = 'upsert'; this._payload = rows; return this; };
  Query.prototype.delete = function () { this._mode = 'delete'; return this; };

  /* 解析 or 表达式：支持 "field.op.pattern" 和 "field.op.value" 混排 */
  function parseOr(expr) {
    const parts = [];
    let depth = 0, cur = '';
    const s = String(expr);
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (cur) parts.push(cur);
    return parts.map(function (p) {
      const bits = p.split('.');
      return { field: bits[0], op: bits[1], value: bits.slice(2).join('.') };
    }).filter(function (c) { return c.field && c.op; });
  }

  function testFilter(row, f) {
    if (f.op === 'or') {
      return f.val.some(function (c) { return testColumn(row, c); });
    }
    const v = row[f.col];
    switch (f.op) {
      case 'eq': return String(v) === String(f.val);
      case 'neq': return String(v) !== String(f.val);
      case 'lt': return compare(v, f.val) < 0;
      case 'lte': return compare(v, f.val) <= 0;
      case 'gt': return compare(v, f.val) > 0;
      case 'gte': return compare(v, f.val) >= 0;
      case 'in': return Array.isArray(f.val) && f.val.map(String).indexOf(String(v)) >= 0;
      case 'contains': {
        const arr = Array.isArray(v) ? v.map(String) : [];
        const want = Array.isArray(f.val) ? f.val.map(String) : [String(f.val)];
        return want.every(function (w) { return arr.indexOf(w) >= 0; });
      }
      case 'is': return f.val === null ? v == null : String(v) === String(f.val);
      default: return true;
    }
  }

  function testColumn(row, c) {
    const v = row[c.field];
    switch (c.op) {
      case 'ilike': return likeToRegExp(c.value, true).test(String(v == null ? '' : v));
      case 'like': return likeToRegExp(c.value, false).test(String(v == null ? '' : v));
      case 'eq': return String(v) === String(c.value);
      case 'neq': return String(v) !== String(c.value);
      case 'gt': return compare(v, c.value) > 0;
      case 'lt': return compare(v, c.value) < 0;
      case 'gte': return compare(v, c.value) >= 0;
      case 'lte': return compare(v, c.value) <= 0;
      case 'is': return c.value === 'null' ? v == null : String(v) === String(c.value);
      default: return false;
    }
  }

  /* 真正执行一次查询，返回 { data, error, count } —— 与云 SDK 的返回同形 */
  Query.prototype._run = async function () {
    if (!isLocal()) {
      return { data: null, error: { message: '本地数据源未启用' }, count: null };
    }

    /* 写操作：本地 JSON 是只读的。返回明确的错误，让上层弹出可读的提示，
       而不是静默失败或抛一个看不懂的 TypeError。 */
    if (this._mode !== 'select') {
      return {
        data: null,
        error: { message: '当前是本地数据模式（只读），写操作请切到云端：APP_CONFIG.data.source = "cloud"' },
        count: null,
      };
    }

    let rows;
    try {
      rows = await loadTable(this._table);
    } catch (err) {
      return { data: null, error: { message: err.message }, count: null };
    }
    if (!Array.isArray(rows)) rows = [];

    let out = rows.filter(function (row) {
      return this._filters.every(function (f) { return testFilter(row, f); }.bind(this));
    }.bind(this));

    if (this._count === 'exact') {
      var total = out.length;
    }

    if (this._orders.length) {
      out = out.slice().sort(function (a, b) {
        for (let i = 0; i < this._orders.length; i++) {
          const o = this._orders[i];
          const c = compare(a[o.col], b[o.col]);
          if (c !== 0) return o.asc ? c : -c;
        }
        return 0;
      }.bind(this));
    }

    if (this._range) {
      out = out.slice(this._range[0], this._range[1] + 1);
    } else if (this._limit != null) {
      out = out.slice(0, this._limit);
    }

    out = out.map(function (r) { return pick(r, this._select); }.bind(this));

    if (this._single) {
      const one = out[0] || null;
      return { data: one, error: null, count: typeof total === 'number' ? total : null };
    }

    return { data: out, error: null, count: typeof total === 'number' ? total : null };
  };

  /* 让构造器可以直接 await（和云 SDK 的 thenable 行为一致） */
  Query.prototype.then = function (onFulfilled, onRejected) {
    return this._run().then(onFulfilled, onRejected);
  };
  Query.prototype.catch = function (onRejected) {
    return this._run().catch(onRejected);
  };

  /* ---------------- 对外接口（与 cloud.database 同形） ---------------- */

  const DataLocal = {};

  DataLocal.from = function (table) { return new Query(table); };

  /* 本地模式没有 RPC。返回结构相同的错误，避免调用方拿到 undefined 崩掉。 */
  DataLocal.rpc = function (name) {
    const q = new Query('__rpc__');
    q._mode = 'rpc';
    q._rpcName = name;
    q._run = async function () {
      return { data: null, error: { message: '本地数据模式不支持该操作：' + name }, count: null };
    };
    return q;
  };

  DataLocal.active = function () { return isLocal() && ready; };
  DataLocal.enabled = isLocal;
  DataLocal.preload = preload;
  DataLocal.ready = function () { return ready; };
  DataLocal.error = function () { return loadError; };
  /* 给测试与调试用：不经过缓存直接读一张表 */
  DataLocal.raw = function (table) { return loadTable(table); };

  window.DataLocal = DataLocal;
})();
