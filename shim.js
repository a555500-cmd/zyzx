/* ============================================================
 * 中医治疗执行系统 - 桌面壳数据垫片（v2：分表 WAL 版）
 *
 * 存储模型（与宿主 Program.cs 约定）：
 *   data\tables\<表名>.json         每表一个全量快照
 *   data\wal\<表名>.wal.jsonl       追加式操作日志（每行一个 op）
 *   data\wal\<表名>.wal.bak         上次压缩归档未完成时的旧日志
 *   data\kv\settings.json           键值设置（增量维护，防抖落盘）
 *   data\kv\actionlog.json          操作日志（独立存放，不污染设置）
 *
 * 规则：
 *   - 启动：宿主读快照 + 重放 wal.bak + wal，合成 __boot.json 同步注入
 *   - 运行：每个读写事务完成后，只把“本事务实际改动”按表分组发宿主，
 *           宿主向对应 WAL 追加文本行（与总数据量无关，O(改动量)）
 *   - 压缩：WAL 超阈值后宿主请求全量表快照，原子替换快照并归档旧日志
 *   - 内存索引：by_date / by_patientId / by_doctor 等，随写增量维护，
 *           支持标准 IDB index + IDBKeyRange 子集查询（毫秒级）
 *
 * 在普通浏览器中打开页面时本垫片不生效（无 chrome.webview 宿主）。
 * ============================================================ */
(function () {
    'use strict';

    var host = null;
    try { host = window.chrome && window.chrome.webview ? window.chrome.webview : null; } catch (e) { host = null; }
    /* 桌面壳标记：必须最先设置，网页版据此跳过手机样式、采用移动端布局 */
    window.__tcmShimActive = true;

    var booted = false;
    if (host) {
        /* 同步 XHR 必须成功；失败重试一次。宿主存在但取数失败时绝不静默回退到
           真 IndexedDB——那会造成页面数据与宿主 WAL 数据分叉（刷新后看似有数据）。 */
        for (var attempt = 0; attempt < 2 && !booted; attempt++) {
            try {
                var x = new XMLHttpRequest();
                x.open('GET', 'https://app.local/__boot.json', false); /* 同步：必须在页面脚本前完成 */
                x.send(null);
                window.__BOOT__ = JSON.parse(x.responseText);
                booted = true;
            } catch (e) {
                window.__BOOT__ = { v: 2, db: {}, kv: {}, al: null };
            }
            if (!booted && attempt === 0) {
                var __t0 = Date.now(); while (Date.now() - __t0 < 120) { } /* 忙等 120ms 后重试 */
            }
        }
    }
    if (!booted) return;

    var boot = window.__BOOT__ || { v: 2, db: {}, kv: {}, al: null };

    /* ================= 操作日志 / 运行日志内存镜像（纯本地持久化） ================= */
    var _devFiles = {};
    var _alogArr = [];
    try { _alogArr = JSON.parse(boot.al || '[]') || []; } catch (e) { _alogArr = []; }
    if (!Array.isArray(_alogArr)) _alogArr = [];

    window.__tcmGetActionLog = function () { return _alogArr.slice(); };
    window.__tcmSetActionLog = function (arr) {
        if (!Array.isArray(arr)) return;
        var seen = {};
        _alogArr.forEach(function (e) { try { seen[JSON.stringify(e)] = 1; } catch (x) { } });
        arr.forEach(function (e) {
            var s; try { s = JSON.stringify(e); } catch (x) { return; }
            if (seen[s]) return;
            seen[s] = 1;
            _alogArr.push(e);
            try { postRaw({ __tcm: 'alappend', line: s }); } catch (x) { }
        });
    };
    window.__tcmGetDevFiles = function () { return _devFiles; };
    window.__tcmSetDevFile = function (name, text) {
        if (!name || name.indexOf('..') >= 0 || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0) return;
        _devFiles[name] = String(text || '');
        try { rpc('saveDataLog', { name: name, text: _devFiles[name] }); } catch (x) { }
    };

    /* ---------------- 内存数据表 ---------------- */
    var stores = {};      // storeName -> Map<keyString, record>
    var defs = {};        // storeName -> { keyPath, autoIncrement, seq, indexes:{name->keyPath} }

    function defOf(name) {
        if (!defs[name]) defs[name] = { keyPath: 'id', autoIncrement: false, seq: 0, indexes: {} };
        return defs[name];
    }

    /* 用磁盘数据预填（宿主已完成 快照+WAL 重放） */
    Object.keys(boot.db || {}).forEach(function (name) {
        var m = new Map();
        (boot.db[name] || []).forEach(function (rec) {
            if (rec && typeof rec === 'object') m.set(String(rec.id !== undefined ? rec.id : JSON.stringify(rec)), rec);
        });
        stores[name] = m;
    });

    /* 内置完整 schema：磁盘预填后 contains 为真，页面 initDB 会跳过建库段，
       索引定义必须在此预置（与页面 initDB 建库语句保持同步）。
       页面重复 createIndex 同名索引时幂等，无副作用。 */
    var BOOT_SCHEMA = {
        config: { keyPath: 'id', indexes: {} },
        patients: { keyPath: 'id', indexes: {
            by_createDate: 'createDate', by_lastOrderDate: 'lastOrderDate',
            by_name: 'name', by_phone: 'phone',
            by_idCard: 'idCard', by_syncId: 'syncId'
        } },
        records: { keyPath: 'id', indexes: {
            by_patientId: 'patientId', by_date: 'date', by_doctor: 'doctor', by_syncId: 'syncId'
        } },
        tempExecuteRecords: { keyPath: 'id', indexes: {
            by_date: 'date', by_doctor: 'doctor', by_patientName: 'patientName', by_syncId: 'syncId'
        } },
        tijianCards: { keyPath: 'id', indexes: {
            by_createDate: 'createDate', by_name: 'name', by_phone: 'phone',
            by_idcard: 'idcard', by_expireDate: 'expireDate', by_syncId: 'syncId'
        } },
        tijianExecuteRecords: { keyPath: 'id', indexes: {
            by_patientId: 'patientId', by_date: 'date', by_executor: 'executor', by_syncId: 'syncId'
        } },
        treatItems: { keyPath: 'id', autoIncrement: true, indexes: {
            by_name: 'name', by_syncId: 'syncId'
        } }
    };
    Object.keys(BOOT_SCHEMA).forEach(function (name) {
        var s = BOOT_SCHEMA[name];
        defs[name] = {
            keyPath: s.keyPath,
            autoIncrement: !!s.autoIncrement,
            seq: 0,
            indexes: {}
        };
        Object.keys(s.indexes).forEach(function (iname) {
            defs[name].indexes[iname] = s.indexes[iname];
        });
        /* 注意：空表不在 stores 中预建 Map，objectStoreNames.contains 才能正确
           返回 false，页面才会执行默认 config / 默认治疗项目的初始化。 */
    });

    /* ---------------- 内存索引 ----------------
     * indexes[table][indexName] = Map<indexValue, Set<primaryKeyStr>>
     * 定义来自建库时的 createIndex（与页面 4047-4087 行声明一致）。 */
    var indexes = {};
    function ensureIndexMaps(table) {
        if (!indexes[table]) indexes[table] = {};
        var def = defOf(table);
        Object.keys(def.indexes).forEach(function (iname) {
            if (!indexes[table][iname]) indexes[table][iname] = new Map();
        });
    }
    function indexRemove(table, iname, value, keyStr) {
        var im = indexes[table] && indexes[table][iname];
        if (!im) return;
        var set = im.get(value);
        if (set) {
            set.delete(keyStr);
            if (set.size === 0) im.delete(value);
        }
    }
    function indexAdd(table, iname, value, keyStr) {
        if (value === undefined || value === null || value === '') return;
        var im = indexes[table] && indexes[table][iname];
        if (!im) return;
        var set = im.get(value);
        if (!set) { set = new Set(); im.set(value, set); }
        set.add(keyStr);
    }
    function indexApplyPut(table, keyStr, rec, oldRec) {
        var def = defOf(table);
        Object.keys(def.indexes).forEach(function (iname) {
            var kp = def.indexes[iname];
            if (oldRec) indexRemove(table, iname, oldRec[kp], keyStr);
            indexAdd(table, iname, rec[kp], keyStr);
        });
    }
    function indexApplyDelete(table, keyStr, oldRec) {
        if (!oldRec) return;
        var def = defOf(table);
        Object.keys(def.indexes).forEach(function (iname) {
            indexRemove(table, iname, oldRec[def.indexes[iname]], keyStr);
        });
    }
    function indexApplyClear(table) {
        var def = defOf(table);
        Object.keys(def.indexes).forEach(function (iname) {
            if (indexes[table] && indexes[table][iname]) indexes[table][iname].clear();
        });
    }
    function buildAllIndexes() {
        Object.keys(stores).forEach(function (table) {
            ensureIndexMaps(table);
            var def = defOf(table);
            if (def.autoIncrement) {
                var max = 0;
                stores[table].forEach(function (r) {
                    if (typeof r[def.keyPath] === 'number' && r[def.keyPath] > max) max = r[def.keyPath];
                });
                def.seq = max;
            }
            stores[table].forEach(function (rec, keyStr) {
                Object.keys(def.indexes).forEach(function (iname) {
                    indexAdd(table, iname, rec[def.indexes[iname]], keyStr);
                });
            });
        });
    }

    /* ---------------- WAL 操作日志通道 ---------------- */
    var pendingOps = 0;

    function jsString(s) {
        /* 宿主按行解析 JSON，key 统一为字符串，直接走 JSON.stringify 最稳 */
        return JSON.stringify(String(s));
    }

    /* txOps: [{t,k?,...}] 同事务保序；按表分组后整体一条消息发出 */
    function flushTxOps(txOps) {
        if (!txOps || !txOps.length) return;
        /* 通知云同步引擎：本地有写操作，需要扫描并补传 */
        try { if (typeof window.__tcmMarkDirty === 'function') window.__tcmMarkDirty(); } catch (e) { }
        var lines = {};
        for (var i = 0; i < txOps.length; i++) {
            var op = txOps[i];
            var line;
            if (op.op === 'clear') {
                line = '{"op":"clear"}\n';
            } else if (op.op === 'del') {
                line = '{"op":"del","k":' + jsString(op.k) + '}\n';
            } else {
                line = '{"op":"put","k":' + jsString(op.k) + ',"r":' + JSON.stringify(op.r) + '}\n';
            }
            lines[op.t] = (lines[op.t] || '') + line;
        }
        pendingOps++;
        try {
            host.postMessage({ __tcm: 'ops', lines: lines });
        } catch (e) { pendingOps = Math.max(0, pendingOps - 1); }
        /* 宿主写队列真正落盘后回 opsAck；关窗前用 __tcmPending() 等待归零 */
    }

    /* ---------------- 异步请求 / 事务的微型实现 ---------------- */
    function FakeRequest() {
        this.onsuccess = null;
        this.onerror = null;
        this.result = undefined;
        this.error = null;
        this.readyState = 'pending';
    }
    function fire(req, result) {
        setTimeout(function () {
            req.result = result;
            req.readyState = 'done';
            if (typeof req.onsuccess === 'function') {
                try { req.onsuccess({ target: req }); } catch (e) { setTimeout(function () { throw e; }, 0); }
            }
        }, 0);
    }

    function FakeTx(names, mode, dbRef, versionChange) {
        this._names = names;
        this.mode = mode;
        this.db = dbRef;
        this.pending = 0;
        this.finished = false;
        this.oncomplete = null;
        this.onerror = null;
        this.onabort = null;
        this.error = null;
        this._versionChange = !!versionChange;
        this._ops = [];
    }
    FakeTx.prototype.objectStore = function (name) {
        if (!stores[name]) stores[name] = new Map();
        return new FakeStore(name, this);
    };
    FakeTx.prototype._tick = function () {
        var self = this;
        this.pending--;
        if (this.pending <= 0 && !self.finished) {
            self.finished = true;
            var ops = self._ops;
            setTimeout(function () {
                /* 请求回调期间可能又向同一事务发起新请求（典型：dbDelete 的
                   get→delete 链——delete 是在 get.onsuccess 里发起的）。
                   此时事务并未真正结束：收回 finished 标记，由最后一个请求的
                   _tick 重新排定完成。否则完成回调会带着空 ops 提前触发，
                   delete 的落盘消息被冲掉——会话内记录消失、刷新后又“复活”。 */
                if (self.pending > 0) { self.finished = false; return; }
                if (typeof self.oncomplete === 'function') {
                    try { self.oncomplete({ target: self }); } catch (e) { setTimeout(function () { throw e; }, 0); }
                }
                /* 事务回调（如 oncomplete 里又开新事务）先跑，落盘消息紧随其后 */
                if (self.mode === 'readwrite' && !self._versionChange) flushTxOps(ops);
            }, 0);
        }
    };

    function FakeStore(name, tx) {
        this._name = name;
        this._tx = tx;
        this.transaction = tx;   /* 对应真实 IDBObjectStore.transaction */
        this.keyPath = defOf(name).keyPath;
        this.autoIncrement = defOf(name).autoIncrement;
        this.indexNames = {
            contains: function (i) { return !!defOf(name).indexes[i]; }
        };
    }
    FakeStore.prototype._enqueue = function (action) {
        var req = new FakeRequest();
        var tx = this._tx;
        tx.pending++;
        setTimeout(function () {
            var out;
            try { out = action(); }
            catch (e) {
                req.error = e;
                if (typeof req.onerror === 'function') { try { req.onerror({ target: req }); } catch (_) {} }
                tx._tick();
                return;
            }
            fire(req, out);
            tx._tick();
        }, 0);
        return req;
    };
    FakeStore.prototype.put = function (record) {
        var name = this._name;
        var tx = this._tx;
        return this._enqueue(function () {
            var def = defOf(name);
            var k = record[def.keyPath];
            if ((k === undefined || k === null) && def.autoIncrement) {
                k = ++def.seq;
                record[def.keyPath] = k;
            }
            var keyStr = String(k);
            var old = stores[name].get(keyStr) || null;
            stores[name].set(keyStr, record);
            indexApplyPut(name, keyStr, record, old);
            if (tx.mode === 'readwrite' && !tx._versionChange) tx._ops.push({ t: name, op: 'put', k: keyStr, r: record });
            return k;
        });
    };
    FakeStore.prototype.add = FakeStore.prototype.put;
    FakeStore.prototype.get = function (key) {
        var name = this._name;
        var keyStr = String(key);
        return this._enqueue(function () {
            if (stores[name].has(keyStr)) return stores[name].get(keyStr);
            var hit;
            stores[name].forEach(function (r) {
                if (String(r[defOf(name).keyPath]) === keyStr) hit = r;
            });
            return hit;
        });
    };
    FakeStore.prototype.getAll = function () {
        var name = this._name;
        return this._enqueue(function () {
            return Array.from(stores[name].values());
        });
    };
    FakeStore.prototype.getAllKeys = function () {
        var name = this._name;
        return this._enqueue(function () {
            return Array.from(stores[name].keys());
        });
    };
    FakeStore.prototype.delete = function (key) {
        var name = this._name;
        var tx = this._tx;
        var keyStr = String(key);
        return this._enqueue(function () {
            var old = stores[name].get(keyStr) || null;
            stores[name].delete(keyStr);
            if (old) indexApplyDelete(name, keyStr, old);
            if (tx.mode === 'readwrite' && !tx._versionChange) tx._ops.push({ t: name, op: 'del', k: keyStr });
            return undefined;
        });
    };
    FakeStore.prototype.clear = function () {
        var name = this._name;
        var tx = this._tx;
        return this._enqueue(function () {
            stores[name].clear();
            indexApplyClear(name);
            if (tx.mode === 'readwrite' && !tx._versionChange) tx._ops.push({ t: name, op: 'clear' });
            return undefined;
        });
    };
    FakeStore.prototype.createIndex = function (indexName, keyPath, opts) {
        defOf(this._name).indexes[indexName] = keyPath;
        if (indexes[this._name]) {
            if (!indexes[this._name][indexName]) indexes[this._name][indexName] = new Map();
        }
        return { name: indexName, keyPath: keyPath, unique: !!(opts && opts.unique) };
    };
    FakeStore.prototype.count = function () {
        var name = this._name;
        return this._enqueue(function () { return stores[name].size; });
    };
    FakeStore.prototype.index = function (indexName) {
        return new FakeIndex(this._name, indexName, this._tx);
    };

    /* ---------------- 索引查询（标准 IDB 子集） ---------------- */
    function rangeMatch(value, range) {
        if (!range) return true;
        if (range.lower !== undefined && range.lower !== null) {
            if (range.lowerOpen ? !(value > range.lower) : !(value >= range.lower)) return false;
        }
        if (range.upper !== undefined && range.upper !== null) {
            if (range.upperOpen ? !(value < range.upper) : !(value <= range.upper)) return false;
        }
        return true;
    }
    function FakeIndex(table, indexName, tx) {
        this._t = table;
        this._i = indexName;
        this._tx = tx;
        this.keyPath = defOf(table).indexes[indexName];
        this.name = indexName;
        this.objectStore = new FakeStore(table, tx);
        this.unique = false;
    }
    FakeIndex.prototype._collectKeys = function (range) {
        var im = indexes[this._t] && indexes[this._t][this._i];
        var keys = [];
        if (!im) return keys;
        /* 快速路径：only(value)（含裸 get）直接哈希命中，O(结果集) */
        if (range && !range.lowerOpen && !range.upperOpen &&
            range.lower !== undefined && range.lower !== null &&
            range.lower === range.upper) {
            var exact = im.get(range.lower);
            if (exact) exact.forEach(function (k) { keys.push(k); });
            return keys;
        }
        im.forEach(function (set, val) {
            if (rangeMatch(val, range)) {
                set.forEach(function (k) { keys.push(k); });
            }
        });
        return keys;
    };
    FakeIndex.prototype._enqueue = function (action) {
        var req = new FakeRequest();
        var tx = this._tx;
        tx.pending++;
        setTimeout(function () {
            var out;
            try { out = action(); }
            catch (e) {
                req.error = e;
                if (typeof req.onerror === 'function') { try { req.onerror({ target: req }); } catch (_) {} }
                tx._tick();
                return;
            }
            fire(req, out);
            tx._tick();
        }, 0);
        return req;
    };
    FakeIndex.prototype.getAllKeys = function (range) {
        var self = this;
        return this._enqueue(function () { return self._collectKeys(range); });
    };
    FakeIndex.prototype.getAll = function (range) {
        var self = this;
        var t = this._t;
        return this._enqueue(function () {
            var out = [];
            self._collectKeys(range).forEach(function (k) {
                var r = stores[t].get(k);
                if (r) out.push(r);
            });
            return out;
        });
    };
    FakeIndex.prototype.count = function (range) {
        var self = this;
        return this._enqueue(function () { return self._collectKeys(range).length; });
    };
    FakeIndex.prototype.get = function (query) {
        var self = this;
        var t = this._t;
        return this._enqueue(function () {
            /* query 既可以是裸 key，也可以是 IDBKeyRange（与真实 IDB 一致） */
            var range;
            if (query === null || query === undefined) range = null;
            else if (typeof query === 'object') range = query;
            else range = { lower: query, upper: query, lowerOpen: false, upperOpen: false };
            var keys = self._collectKeys(range);
            if (!keys.length) return undefined;
            return stores[t].get(keys[0]);
        });
    };
    /* 基础游标（页面当前未使用，预留兼容）：一次性取结果后顺序遍历 */
    FakeIndex.prototype.openCursor = function (range) {
        var self = this;
        var req = new FakeRequest();
        var tx = this._tx;
        tx.pending++;
        setTimeout(function () {
            var rows = [];
            self._collectKeys(range).forEach(function (k) {
                var r = stores[self._t].get(k);
                if (r) rows.push({ key: r[self.keyPath], primaryKey: k, value: r });
            });
            var pos = 0;
            function makeCursor() {
                if (pos >= rows.length) return null;
                var row = rows[pos++];
                return {
                    key: row.key, primaryKey: row.primaryKey, value: row.value,
                    continue: function () {
                        var c = makeCursor();
                        setTimeout(function () {
                            req.result = c;
                            if (c && typeof req.onsuccess === 'function') { try { req.onsuccess({ target: req }); } catch (e) {} }
                        }, 0);
                    },
                    continuePrimaryKey: function () { this.continue(); },
                    advance: function (n) { pos += (n || 1) - 1; this.continue(); },
                    delete: function () { stores[self._t].delete(row.primaryKey); },
                    update: function (v) { stores[self._t].set(row.primaryKey, v); }
                };
            }
            req.result = makeCursor();
            if (typeof req.onsuccess === 'function') { try { req.onsuccess({ target: req }); } catch (e) { setTimeout(function () { throw e; }, 0); } }
            tx._tick();
        }, 0);
        return req;
    };

    /* ---------------- fake indexedDB ---------------- */
    var currentVersionTx = null;
    var indexesBuilt = false;
    var fakeDB = {
        name: 'TCM_Treatment_Local_Full',
        version: 5,
        objectStoreNames: {
            contains: function (n) { return Object.prototype.hasOwnProperty.call(stores, n); }
        },
        createObjectStore: function (name, opts) {
            if (!stores[name]) stores[name] = new Map();
            defs[name] = {
                keyPath: (opts && opts.keyPath) || 'id',
                autoIncrement: !!(opts && opts.autoIncrement),
                seq: defs[name] ? defs[name].seq : 0,
                indexes: defs[name] ? defs[name].indexes : {}
            };
            return new FakeStore(name, currentVersionTx);
        },
        transaction: function (storeNames, mode) {
            var arr = Array.isArray(storeNames) ? storeNames : [storeNames];
            arr.forEach(function (n) { if (!stores[n]) stores[n] = new Map(); });
            return new FakeTx(arr, mode || 'readonly', fakeDB, false);
        },
        close: function () {}
    };

    function fakeOpen(name, version) {
        fakeDB.name = name;
        fakeDB.version = version || 5;
        var req = new FakeRequest();
        req.result = fakeDB;
        req.transaction = null;
        setTimeout(function () {
            /* 每次启动都走一次升级流程：应用对建库语句均有 contains 保护，
               已存在的 store 不会被清空，磁盘预填数据得以保留。 */
            var vtx = new FakeTx([], 'versionchange', fakeDB, true);
            req.transaction = vtx;
            currentVersionTx = vtx;
            if (typeof req.onupgradeneeded === 'function') {
                try {
                    req.onupgradeneeded({
                        target: req,
                        oldVersion: 0,
                        newVersion: version || 5,
                        transaction: vtx
                    });
                } catch (e) { setTimeout(function () { throw e; }, 0); }
            }
            currentVersionTx = null;
            /* 首次升级完成后批量建立内存索引（仅一次） */
            if (!indexesBuilt) {
                try { buildAllIndexes(); } catch (e) { setTimeout(function () { throw e; }, 0); }
                indexesBuilt = true;
            }
            /* 真实 IDB 顺序：upgradeneeded -> versionchange oncomplete -> open onsuccess */
            setTimeout(function () {
                vtx.finished = true;
                if (typeof vtx.oncomplete === 'function') {
                    try { vtx.oncomplete({ target: vtx }); } catch (e) { setTimeout(function () { throw e; }, 0); }
                }
                setTimeout(function () {
                    if (typeof req.onsuccess === 'function') {
                        try { req.onsuccess({ target: req }); } catch (e) { setTimeout(function () { throw e; }, 0); }
                    }
                }, 0);
            }, 0);
        }, 0);
        return req;
    }

    var fakeIndexedDB = {
        open: function (name, version) { return fakeOpen(name, version); },
        deleteDatabase: function () { return new FakeRequest(); },
        cmp: function (a, b) { return a === b ? 0 : (a > b ? 1 : -1); }
    };
    try {
        Object.defineProperty(window, 'indexedDB', { value: fakeIndexedDB, writable: true, configurable: true });
    } catch (e) { window.indexedDB = fakeIndexedDB; }

    /* ---------------- 快照（备份兼容 / 自检 / 压缩请求） ---------------- */
    function snapshotTable(name) {
        return stores[name] ? Array.from(stores[name].values()) : [];
    }
    function snapshotDb() {
        var out = {};
        Object.keys(stores).forEach(function (name) { out[name] = snapshotTable(name); });
        return out;
    }

    /* ---------------- kv 增量通道（settings.json） ---------------- */
    var kv = boot.kv || {};
    function postRaw(obj) {
        try { host.postMessage(obj); } catch (e) {}
    }
    var memStorage = {
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(kv, String(k)) ? kv[String(k)] : null; },
        setItem: function (k, v) {
            k = String(k); v = String(v);
            kv[k] = v;
            postRaw({ __tcm: 'kvset', k: k, v: v });
        },
        removeItem: function (k) {
            k = String(k);
            delete kv[k];
            postRaw({ __tcm: 'kvdel', k: k });
        },
        clear: function () {
            Object.keys(kv).forEach(function (k) { delete kv[k]; });
            postRaw({ __tcm: 'kvclear' });
        },
        key: function (i) { var ks = Object.keys(kv); return i >= 0 && i < ks.length ? ks[i] : null; },
        get length() { return Object.keys(kv).length; }
    };
    try {
        Object.defineProperty(window, 'localStorage', { value: memStorage, writable: true, configurable: true });
    } catch (e) { window.localStorage = memStorage; }
    try { window.sessionStorage = memStorage; } catch (e) {}

    /* ---------------- 宿主消息：RPC 回执 + 压缩请求 ---------------- */
    var rpcSeq = 0;
    var rpcWaiting = {};
    host.addEventListener('message', function (ev) {
        var m = ev.data;
        if (!m) return;
        if (m.__tcmOpsAck) {
            pendingOps = Math.max(0, pendingOps - (m.n || 1));
            return;
        }
        if (m.__tcmRpc && rpcWaiting[m.id]) {
            var cb = rpcWaiting[m.id];
            delete rpcWaiting[m.id];
            if (m.error) cb[1](new Error(m.error));
            else cb[0](m.result);
            return;
        }
        /* 宿主请求某表全量快照用于压缩合并（在独立 turn 中完成，避免阻塞事务回调） */
        if (m.__tcmCompactReq) {
            var t = m.t;
            var done = false;
            /* 压缩要把整表序列化后回传宿主，数据量大时会顿住数百毫秒到数秒。
               改为等浏览器空闲再做，8 秒兜底保证不会被无限推迟。
               一致性不受影响：快照是在真正执行时才采集的，采集时刻之前的全部
               事务 ops 都已先于 compactData 入队，截断 WAL 不会丢数据。 */
            var run = function () {
                if (done) return;
                done = true;
                var json;
                try { json = JSON.stringify(snapshotTable(t)); }
                catch (e) { json = null; }
                postRaw({ __tcm: 'compactData', t: t, json: json, token: m.token });
            };
            if (typeof window.requestIdleCallback === 'function') {
                var to = setTimeout(run, 8000);
                window.requestIdleCallback(function () { clearTimeout(to); run(); }, { timeout: 10000 });
            } else {
                setTimeout(run, 3000); /* 不支持 requestIdleCallback 时的降级路径 */
            }
        }
    });
    function rpc(method, args) {
        return new Promise(function (resolve, reject) {
            var id = ++rpcSeq;
            rpcWaiting[id] = [resolve, reject];
            postRaw({ __tcm: 'rpc', id: id, method: method, args: args || {} });
            setTimeout(function () {
                if (rpcWaiting[id]) {
                    delete rpcWaiting[id];
                    reject(new Error('宿主无响应: ' + method));
                }
            }, 180000);
        });
    }

    /* ---------------- 兼容页面已预埋的 pywebview 桌面端接口 ---------------- */
    window.pywebview = {
        api: {
            save_file: function (fullPath, content) {
                return rpc('saveFile', { path: fullPath, content: content });
            },
            save_backup: function (fullPath, dataJson) {
                /* 宿主后台线程做 zlib 压缩并写盘，返回 {success,originalSize,compressedSize} */
                return rpc('saveBackup', { path: fullPath, json: dataJson });
            },
            select_save_path: function (defaultFileName) {
                return rpc('selectSavePath', { defaultName: defaultFileName || '' });
            },
            select_folder: function () {
                return rpc('selectFolder', {});
            },
            /* 远程更新：联网检查并下载新版前端文件（只读下载，不上传任何数据） */
            check_update: function () {
                return rpc('checkUpdate', {});
            },
            /* 数据已由 WAL 实时持久化；无参形式返回全量镜像信封（备份兼容） */
            save_local_data: function (a, b) {
                if (b === undefined) {
                    return Promise.resolve('ok');
                }
                /* 两参形式：操作日志独立存放，其余文件键走 kv */
                if (a === 'actionLog') {
                    try { postRaw({ __tcm: 'alog', json: String(b) }); } catch (e) {}
                    return Promise.resolve('ok');
                }
                kv['file:' + a] = b;
                postRaw({ __tcm: 'kvset', k: 'file:' + a, v: String(b) });
                return Promise.resolve('ok');
            },
            load_local_data: function (key) {
                if (key === undefined) {
                    var snap = snapshotDb();
                    snap.timestamp = new Date().toISOString();
                    snap.version = '2.6';
                    return Promise.resolve(JSON.stringify(snap));
                }
                if (key === 'actionLog') return Promise.resolve(boot.al !== undefined && boot.al !== null ? boot.al : null);
                return Promise.resolve(Object.prototype.hasOwnProperty.call(kv, 'file:' + key) ? kv['file:' + key] : null);
            },
            /* 操作日志逐条追加（宿主 actionlog.jsonl，永久存储不截断） */
            append_action_log: function (entry) {
                try { _alogArr.push(entry); } catch (e) { }
                try { postRaw({ __tcm: 'alappend', line: JSON.stringify(entry) }); } catch (e) {}
                return Promise.resolve('ok');
            },
            /* 清空全部操作日志；marker 非空时保留该条留痕记录 */
            clear_action_log: function (marker) {
                _alogArr = marker ? [marker] : [];
                try { postRaw({ __tcm: 'alclear', line: marker ? JSON.stringify(marker) : null }); } catch (e) {}
                return Promise.resolve('ok');
            }
        }
    };

    /* 当前已建立的数据表名（自检用） */
    window.__tcmStoreNames = function () { return Object.keys(stores); };
    /* 自检用：直接走内部 RPC 通道 */
    window.__tcmRpc = function (method, args) { return rpc(method, args); };

    /* 宿主关闭窗口前调用：同步确认所有事务产生的消息已发出 */
    window.__tcmPending = function () { return pendingOps; };
    window.__tcmPack = function (kind) {
        try {
            if (kind === 'kv') return JSON.stringify(kv);
            return JSON.stringify(snapshotDb());
        } catch (e) { return null; }
    };
    window.__tcmReady = true;
})();
