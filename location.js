/* ============================================================
 * 中医治疗执行系统 · 地点管理  v1.0
 *
 * 设计要点
 *  - 所有地点共用同一个 IndexedDB / 同一张云端表，不做数据隔离；
 *    地点只是记录上的一个字段，随时可按地点查询、筛选、修改。
 *  - 历史数据没有 location 字段，一律惰性视为「翠屏」，不批量改写存量数据。
 *  - 地点清单存 config.locations（随云端同步，所有电脑一致）；
 *    "当前地点"是每台电脑各自的工作状态，存 localStorage 并按设备隔离同步。
 *  - 切换地点后新建档 / 开单 / 执行都自动带上当前地点。
 * ============================================================ */
(function (global) {
    'use strict';

    var DEFAULT = '翠屏';
    var LS_CURRENT = 'tcmCurrentLocation';   // 设备级：当前工作地点
    var LS_FILTER = 'tcmLocationFilter';     // 设备级：近7日列表的地点筛选
    var state = { locations: [DEFAULT], current: DEFAULT, ready: false };

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function lsGet(k) { try { return global.localStorage.getItem(k); } catch (e) { return null; } }
    function lsSet(k, v) { try { global.localStorage.setItem(k, String(v)); } catch (e) { } }
    function norm(v) { return (v === undefined || v === null || v === '') ? DEFAULT : String(v); }

    /* 单条记录的地点（历史数据 → 翠屏） */
    function of(rec) { return rec && rec.location ? String(rec.location) : DEFAULT; }
    function list() { return state.locations.length ? state.locations.slice() : [DEFAULT]; }
    function current() { return state.current || list()[0] || DEFAULT; }
    function isOther(loc) { return norm(loc) !== current(); }
    function otherBadge(loc) {
        if (!isOther(loc)) return '';
        return '<span style="display:inline-block;margin-left:6px;padding:1px 7px;border-radius:10px;' +
            'background:#fef3c7;color:#b45309;border:1px solid #f59e0b;font-size:11px;' +
            'font-weight:700;vertical-align:middle;white-space:nowrap;">⚠ ' + esc(norm(loc)) + '开单</span>';
    }
    /* 今日明细用的纯文字地点标注：与「体检卡」「临时」标签同风格。
       开单地点与当前地点不同才显示（例如当前在翠屏执行、患者是枣山开单）。
       只显示地点名，不带「开单」二字；用紫色区别于体检卡（粉）与临时（橙）。 */
    function plainLocTag(loc, execLoc) {
        var o = norm(loc), e = norm(execLoc === undefined ? current() : execLoc);
        if (o === e) return '';
        return '<span style="color:#7c3aed; font-size:12px; font-weight:bold;">' + esc(o) + '</span>';
    }
    /* 今日明细只保留当前地点执行的记录。历史数据无 location 视为翠屏。 */
    function matchExecLocation(rec) {
        return norm(rec && rec.location) === current();
    }
    function smallBadge(loc) {
        return '<span style="display:inline-block;padding:1px 6px;border-radius:8px;background:#e0f2fe;' +
            'color:#0369a1;font-size:11px;font-weight:600;white-space:nowrap;">📍 ' + esc(norm(loc)) + '</span>';
    }

    /* 患者最近一次开单的地点（历史开单无 location → 翠屏） */
    function orderLocation(p) {
        if (!p) return DEFAULT;
        if (Array.isArray(p.orderHistory) && p.orderHistory.length) {
            var sorted = p.orderHistory.slice().sort(function (a, b) {
                return String((a && a.createDate || '') + ' ' + (a && a.createTime || ''))
                    .localeCompare(String((b && b.createDate || '') + ' ' + (b && b.createTime || '')));
            });
            var last = sorted[sorted.length - 1];
            if (last && last.location) return norm(last.location);
        }
        return of(p);
    }
    async function orderLocationOfId(pid) {
        try { if (typeof getPatientById === 'function') return orderLocation(await getPatientById(pid)); }
        catch (e) { }
        return DEFAULT;
    }

    /* 近7日列表筛选：默认只看「当前地点开单」的患者 */
    function filterMode() { return lsGet(LS_FILTER) === 'all' ? 'all' : 'current'; }
    function setFilterMode(m) { lsSet(LS_FILTER, m === 'all' ? 'all' : 'current'); }
    function matchPatient(p) {
        if (filterMode() === 'all') return true;
        if (Array.isArray(p.orderHistory) && p.orderHistory.length)
            return p.orderHistory.some(function (o) { return norm(o && o.location) === current(); });
        return of(p) === current();
    }

    /* ---------------- 按地点口径的患者进度 ----------------
       背景：患者的 projects.completed 是「全局一份」计数，而执行记录带地点。
       若在 A 地点执行却扣掉 B 地点开单的次数，两台电脑看到的进度就不一致。
       这里统一以「实际执行记录」为准重算疗程进度：
         total = 该患者全部开单（跨地点合计，同一疗程）
         done  = 该患者全部地点的实际执行次数（跨地点执行算同一疗程，不重复计数）
       这样任何地点、任何电脑看到的「已完成/剩余」都一致。
       locDone 额外给出「当前地点执行次数」，供按地点展示使用。 */
    function buildRecordIndex(records) {
        var map = {};
        (records || []).forEach(function (r) {
            if (!r || !r.patientId) return;
            if (!map[r.patientId]) map[r.patientId] = [];
            map[r.patientId].push(r);
        });
        return map;
    }
    /* ---------------- 统一计数口径（跨地点 / 跨电脑一致） ----------------
       背景：执行记录可能被「退回」「删除」「修改」。这些操作一律改成在记录行上
       打标记（revoked / deleted / modified），记录行永远保留、随云同步到所有电脑。
       计数模型改成两个「只增不减」的累加器：
         completed = 累计执行次数（只增）
         revoked   = 累计退回次数（只增）
       有效已完成 = max(0, completed - revoked)。
       两个计数器都单调递增，任何一台电脑都不会把另一台推上来的进度「改回去」，
       因此不需要时钟一致、也不会出现两台电脑各显示一个数的情况。 */
    function isActiveRecord(r) {
        return !!(r && !r.revoked && !r.deleted);
    }
    function projDone(pr) {
        if (!pr) return 0;
        var total = Number(pr.total) || 0;
        var done = Math.max(0, (Number(pr.completed) || 0) - (Number(pr.revoked) || 0));
        /* 有效完成数不能超过开单总数：退回后再次执行时 completed 会超过 total，
           但界面/进度只应显示有效完成，最多等于 total。 */
        return Math.min(total, done);
    }
    function projRemaining(pr) {
        if (!pr) return 0;
        return Math.max(0, (Number(pr.total) || 0) - projDone(pr));
    }

    function patientProgress(p, loc, recMap) {
        var L = norm(loc === undefined ? current() : loc);
        var res = { total: 0, done: 0, remaining: 0, locDone: 0, items: [], byName: {}, pct: 0, hasOrder: false };
        if (!p) return res;
        var orders = Array.isArray(p.orderHistory) ? p.orderHistory.filter(function (o) { return o && o.projects; }) : [];
        var totalBy = {}, doneBy = {};
        if (orders.length) {
            res.hasOrder = true;
            orders.forEach(function (o) {
                (o.projects || []).forEach(function (pr) {
                    if (!pr || !pr.name) return;
                    totalBy[pr.name] = (totalBy[pr.name] || 0) + (Number(pr.total) || 0);
                    /* 开单批次上已记的完成次数（跨地点执行也计入本疗程） */
                    doneBy[pr.name] = (doneBy[pr.name] || 0) + projDone(pr);
                });
            });
        } else {
            /* 老数据没有开单历史：退回到项目汇总 */
            (Array.isArray(p.projects) ? p.projects : []).forEach(function (pr) {
                if (!pr || !pr.name) return;
                totalBy[pr.name] = (totalBy[pr.name] || 0) + (Number(pr.total) || 0);
                doneBy[pr.name] = (doneBy[pr.name] || 0) + projDone(pr);
            });
        }
        /* 实际执行记录数（只算未退回、未删除的） */
        var recs = (recMap && recMap[p.id]) || [];
        var recBy = {};
        recs.forEach(function (r) {
            if (!isActiveRecord(r) || !r.project) return;
            if (totalBy[r.project] === undefined) return;   // 不属于本疗程的项目不计
            recBy[r.project] = (recBy[r.project] || 0) + 1;
            if (norm(r.location) === L) res.locDone++;
        });
        Object.keys(totalBy).forEach(function (name) {
            var t = totalBy[name];
            /* 批次计数与实际记录数取大者：某台电脑还没收到跨地点的记录时，
               批次上的计数依然是准的，不会被算小。 */
            var d = Math.min(Math.max(doneBy[name] || 0, recBy[name] || 0), t);
            res.items.push({ name: name, total: t, done: d });
            res.total += t;
            res.done += d;
            res.byName[name] = { total: t, done: d, remaining: Math.max(0, t - d) };
        });
        res.remaining = Math.max(0, res.total - res.done);
        res.pct = res.total > 0 ? Math.round(res.done * 100 / res.total) : 0;
        return res;
    }
    /* 今天在指定地点执行过（含跨地点开单的患者；已退回/已删除的不算） */
    function executedOn(p, loc, dayRecords) {
        var L = norm(loc === undefined ? current() : loc);
        return (dayRecords || []).some(function (r) {
            return isActiveRecord(r) && r.patientId === (p && p.id) && norm(r.location) === L;
        });
    }

    /* ---------------- 初始化 / 顶栏 ---------------- */
    async function init(force) {
        if (state.ready && !force) { renderHeader(); renderFilterSelect(); return; }
        try {
            if (typeof getConfig === 'function') {
                var cfg = await getConfig();
                var arr = (cfg && Array.isArray(cfg.locations) && cfg.locations.length) ? cfg.locations : [DEFAULT];
                state.locations = [];
                arr.forEach(function (n) { n = norm(n); if (state.locations.indexOf(n) < 0) state.locations.push(n); });
            }
        } catch (e) { state.locations = [DEFAULT]; }
        if (!state.locations.length) state.locations = [DEFAULT];
        var saved = lsGet(LS_CURRENT);
        state.current = (saved && state.locations.indexOf(saved) >= 0) ? saved : state.locations[0];
        state.ready = true;
        renderHeader();
        renderFilterSelect();
    }
    function refresh() { return init(true); }

    function renderHeader() {
        var el = document.getElementById('headerLocation');
        if (!el) return;
        var admin = (typeof isAdmin !== 'undefined' && isAdmin);
        var loc = current();
        el.className = 'loc-chip' + (admin ? ' is-admin' : '');
        el.innerHTML =
            '<span class="loc-chip-icon">📍</span>' +
            '<span class="loc-chip-label">当前地点</span>' +
            '<span class="loc-chip-name">' + esc(loc) + '</span>' +
            (admin ? '<span class="loc-chip-caret">▾ 切换</span>' : '');
        el.title = admin ? '点击切换当前工作地点（管理员）' : '当前工作地点：' + loc;
        el.setAttribute('aria-label', admin ? '当前地点 ' + loc + '，点击切换' : '当前地点 ' + loc);
        el.onclick = admin ? function (e) { e.stopPropagation(); openSwitchMenu(el); } : null;
        /* 管理面板里的「地点管理」卡片同步显示当前地点 */
        var cardSub = document.getElementById('tcmLocCardSub');
        if (cardSub) cardSub.textContent = '当前：' + loc;
    }
    function renderFilterSelect() {
        var sel = document.getElementById('locationFilter');
        if (!sel) return;
        sel.value = filterMode();
    }
    /* 给任意下拉填充地点选项（用于统一数据查询等面板），保留已选值 */
    function fillSelect(id, withAll) {
        var sel = document.getElementById(id);
        if (!sel) return;
        var keep = sel.value;
        var html = withAll ? '<option value="all">全部地点</option>' : '';
        list().forEach(function (n) {
            html += '<option value="' + esc(n) + '">' + esc(n) + '</option>';
        });
        sel.innerHTML = html;
        if (keep && Array.prototype.some.call(sel.options, function (o) { return o.value === keep; })) sel.value = keep;
    }
    async function onFilterChange(v) {
        setFilterMode(v);
        try { if (typeof refreshCurrentView === 'function') await refreshCurrentView(); }
        catch (e) { try { if (typeof renderAll === 'function') await renderAll(); } catch (e2) { } }
    }
    async function setCurrent(n) {
        state.current = norm(n);
        lsSet(LS_CURRENT, state.current);
        renderHeader();
        renderFilterSelect();
        try { if (typeof refreshCurrentView === 'function') await refreshCurrentView(); }
        catch (e) { try { if (typeof renderAll === 'function') await renderAll(); } catch (e2) { } }
    }

    function closeSwitchMenu() {
        var m = document.getElementById('tcmLocMenu');
        if (m && m.parentNode) m.parentNode.removeChild(m);
    }
    function openSwitchMenu(anchor) {
        closeSwitchMenu();
        var m = document.createElement('div');
        m.id = 'tcmLocMenu';
        m.style.cssText = 'position:absolute;z-index:99997;background:#fff;border:1px solid #dbeafe;' +
            'border-radius:12px;box-shadow:0 12px 32px rgba(15,23,42,.20);padding:7px;min-width:186px;';
        var tip = document.createElement('div');
        tip.innerHTML = '📍 切换当前工作地点';
        tip.style.cssText = 'padding:6px 10px 8px;font-size:11px;font-weight:600;color:#64748b;' +
            'border-bottom:1px solid #eef2f7;margin-bottom:5px;letter-spacing:.3px;';
        m.appendChild(tip);
        var cur = current();
        list().forEach(function (n) {
            var active = (n === cur);
            var b = document.createElement('div');
            b.innerHTML = '<span style="display:inline-block;width:18px;color:' +
                (active ? '#2563eb' : '#cbd5e1') + ';">' + (active ? '✓' : '○') + '</span>' + esc(n);
            b.style.cssText = 'padding:9px 12px;border-radius:8px;cursor:pointer;font-size:13px;' +
                'color:' + (active ? '#1d4ed8' : '#334155') + ';font-weight:' + (active ? '700' : '500') + ';' +
                'background:' + (active ? '#eff6ff' : 'transparent') + ';transition:background .12s ease;';
            var base = active ? '#eff6ff' : 'transparent';
            b.onmouseenter = function () { b.style.background = active ? '#dbeafe' : '#f1f5f9'; };
            b.onmouseleave = function () { b.style.background = base; };
            b.onclick = async function (e) {
                e.stopPropagation(); closeSwitchMenu(); await setCurrent(n);
            };
            m.appendChild(b);
        });
        document.body.appendChild(m);
        var r = anchor.getBoundingClientRect();
        var w = m.offsetWidth || 186;
        m.style.left = Math.max(4, Math.min(r.left, (global.innerWidth || 1200) - w - 8)) + 'px';
        m.style.top = (r.bottom + 7) + 'px';
        setTimeout(function () { document.addEventListener('click', closeSwitchMenu, { once: true }); }, 0);
    }

    /* ---------------- 管理员：地点管理 ---------------- */
    async function usage(loc) {
        var out = { patients: 0, orders: 0, records: 0, temp: 0, cards: 0, cardExec: 0 };
        try {
            var pts = (typeof getAllPatients === 'function') ? await getAllPatients() : [];
            pts.forEach(function (p) {
                if (of(p) === loc) out.patients++;
                (p.orderHistory || []).forEach(function (o) { if (norm(o && o.location) === loc) out.orders++; });
            });
            var rs = (typeof getAllRecords === 'function') ? await getAllRecords() : [];
            rs.forEach(function (r) { if (of(r) === loc) out.records++; });
            var ts = (typeof getAllTempExecuteRecords === 'function') ? await getAllTempExecuteRecords() : [];
            ts.forEach(function (r) { if (of(r) === loc) out.temp++; });
            var cs = (typeof getAllTijianCards === 'function') ? await getAllTijianCards() : [];
            cs.forEach(function (r) { if (of(r) === loc) out.cards++; });
            var es = (typeof getAllTijianExecuteRecords === 'function') ? await getAllTijianExecuteRecords() : [];
            es.forEach(function (r) { if (of(r) === loc) out.cardExec++; });
        } catch (e) { }
        return out;
    }

    async function saveLocations(arr) {
        var cfg = (typeof getConfig === 'function') ? await getConfig() : {};
        cfg.locations = arr;
        if (typeof updateConfig === 'function') await updateConfig(cfg);
        else if (typeof dbPut === 'function') await dbPut('config', Object.assign({ id: 'system' }, cfg));
        state.locations = arr.slice();
        if (arr.indexOf(state.current) < 0) { state.current = arr[0] || DEFAULT; lsSet(LS_CURRENT, state.current); }
        renderHeader();
    }

    /* 改名时同步改写所有历史记录里的地点值，避免数据变成孤儿 */
    async function renameLocation(oldName, newName) {
        var n = 0;
        async function walk(getter, table, extra) {
            var rows = await getter();
            for (var i = 0; i < rows.length; i++) {
                var r = rows[i], changed = false;
                if (norm(r.location) === oldName) { r.location = newName; changed = true; }
                if (extra) changed = extra(r, oldName, newName) || changed;
                if (changed) { await dbPut(table, r); n++; }
            }
        }
        await walk(getAllPatients, 'patients', function (r) {
            var c = false;
            (r.orderHistory || []).forEach(function (o) {
                if (norm(o && o.location) === oldName) { o.location = newName; c = true; }
            });
            return c;
        });
        await walk(getAllRecords, 'records');
        await walk(getAllTempExecuteRecords, 'tempExecuteRecords');
        await walk(getAllTijianCards, 'tijianCards');
        await walk(getAllTijianExecuteRecords, 'tijianExecuteRecords');
        return n;
    }

    async function openManager() {
        if (typeof isAdmin === 'undefined' || !isAdmin) { alert('仅管理员可管理地点'); return; }
        await refresh();
        var old = document.getElementById('tcmLocManager');
        if (old && old.parentNode) old.parentNode.removeChild(old);
        var layer = document.createElement('div');
        layer.id = 'tcmLocManager';
        layer.style.cssText = 'position:fixed;inset:0;z-index:99996;background:rgba(15,23,42,.45);' +
            'display:flex;align-items:center;justify-content:center;padding:20px;';
        var box = document.createElement('div');
        box.style.cssText = 'background:#fff;border-radius:14px;width:min(560px,96vw);max-height:86vh;' +
            'overflow:auto;box-shadow:0 20px 60px rgba(15,23,42,.3);';
        layer.appendChild(box);
        layer.onclick = function (e) { if (e.target === layer) layer.remove(); };
        document.body.appendChild(layer);

        async function render() {
            var rows = '';
            for (var i = 0; i < list().length; i++) {
                var n = list()[i], u = await usage(n);
                var total = u.patients + u.orders + u.records + u.temp + u.cards + u.cardExec;
                rows += '<div style="display:flex;align-items:center;gap:8px;padding:10px 12px;border:1px solid #e2e8f0;' +
                    'border-radius:8px;margin-bottom:8px;background:' + (n === current() ? '#f0fdf4' : '#fff') + ';">' +
                    '<div style="flex:1;min-width:0;">' +
                    '<div style="font-weight:600;font-size:14px;color:#1f2937;">📍 ' + esc(n) +
                    (n === current() ? ' <span style="font-size:11px;color:#16a34a;">（当前）</span>' : '') + '</div>' +
                    '<div style="font-size:11px;color:#94a3b8;margin-top:3px;">患者 ' + u.patients + ' · 开单 ' + u.orders +
                    ' · 执行 ' + u.records + ' · 临时 ' + u.temp + ' · 体检卡 ' + u.cards + ' · 体检执行 ' + u.cardExec + '</div>' +
                    '</div>' +
                    '<button data-act="switch" data-n="' + esc(n) + '" style="padding:5px 9px;font-size:11px;border:1px solid #cbd5e1;background:#fff;border-radius:6px;cursor:pointer;">切换</button>' +
                    '<button data-act="rename" data-n="' + esc(n) + '" style="padding:5px 9px;font-size:11px;border:1px solid #cbd5e1;background:#fff;border-radius:6px;cursor:pointer;">改名</button>' +
                    (total === 0
                        ? '<button data-act="del" data-n="' + esc(n) + '" style="padding:5px 9px;font-size:11px;border:1px solid #fecaca;background:#fff;color:#dc2626;border-radius:6px;cursor:pointer;">删除</button>'
                        : '<span style="font-size:10px;color:#94a3b8;" title="已有数据的地点不能删除，可先改名或合并">有数据</span>') +
                    '</div>';
            }
            box.innerHTML =
                '<div style="padding:16px 20px;border-bottom:1px solid #e2e8f0;display:flex;justify-content:space-between;align-items:center;">' +
                '<div><div style="font-size:16px;font-weight:700;color:#1f2937;">📍 地点管理</div>' +
                '<div style="font-size:11px;color:#94a3b8;margin-top:3px;">所有地点共用同一个数据库，可按地点查询；历史数据归为「' + DEFAULT + '」</div></div>' +
                '<span id="tcmLocMgrClose" style="cursor:pointer;font-size:24px;color:#94a3b8;">&times;</span></div>' +
                '<div style="padding:16px 20px;">' + rows +
                '<div style="display:flex;gap:8px;margin-top:14px;">' +
                '<input id="tcmLocNew" placeholder="新地点名称，如：城北院区" style="flex:1;padding:8px 10px;border:1px solid #e2e8f0;border-radius:8px;font-size:13px;">' +
                '<button id="tcmLocAdd" style="padding:8px 16px;background:#2563eb;color:#fff;border:0;border-radius:8px;cursor:pointer;font-size:13px;">＋ 添加地点</button>' +
                '</div>' +
                '<div style="margin-top:12px;font-size:11px;color:#94a3b8;line-height:1.6;">' +
                '· 切换地点后，新建档、开单、执行都会自动记为当前地点；主页「近7日开单患者」默认只显示当前地点。<br>' +
                '· 改名会自动同步改写所有历史记录的地点值，不会丢数据。<br>' +
                '· 已产生数据的地点不能删除（可改名或先迁移数据）。</div>' +
                '</div>';
            document.getElementById('tcmLocMgrClose').onclick = function () { layer.remove(); };
            document.getElementById('tcmLocAdd').onclick = async function () {
                var el = document.getElementById('tcmLocNew');
                var v = (el.value || '').trim();
                if (!v) return alert('请输入地点名称');
                var arr = list();
                if (arr.indexOf(v) >= 0) return alert('该地点已存在');
                arr.push(v);
                await saveLocations(arr);
                await render();
            };
            box.querySelectorAll('[data-act]').forEach(function (btn) {
                btn.onclick = async function () {
                    var act = btn.getAttribute('data-act'), n = btn.getAttribute('data-n'), arr = list();
                    if (act === 'switch') { await setCurrent(n); await render(); return; }
                    if (act === 'rename') {
                        var nv = prompt('把地点「' + n + '」改名为：', n);
                        if (!nv) return;
                        nv = nv.trim();
                        if (!nv || nv === n) return;
                        if (arr.indexOf(nv) >= 0) return alert('该地点名称已存在');
                        var changed = await renameLocation(n, nv);
                        arr = arr.map(function (x) { return x === n ? nv : x; });
                        await saveLocations(arr);
                        if (state.current === n) { state.current = nv; lsSet(LS_CURRENT, nv); }
                        alert('已改名为「' + nv + '」，同步更新了 ' + changed + ' 条记录。');
                        await render();
                        try { if (typeof refreshCurrentView === 'function') await refreshCurrentView(); } catch (e) { }
                        return;
                    }
                    if (act === 'del') {
                        if (arr.length <= 1) return alert('至少保留一个地点');
                        if (!confirm('确定删除地点「' + n + '」？')) return;
                        arr = arr.filter(function (x) { return x !== n; });
                        await saveLocations(arr);
                        await render();
                    }
                };
            });
        }
        await render();
    }

    /* ---------------- 导出 ---------------- */
    global.TCMLoc = {
        DEFAULT: DEFAULT,
        init: init, refresh: refresh, of: of, list: list, current: current,
        orderLocation: orderLocation, orderLocationOfId: orderLocationOfId,
        isOther: isOther, otherBadge: otherBadge, smallBadge: smallBadge,
        matchPatient: matchPatient, filterMode: filterMode, onFilterChange: onFilterChange,
        setCurrent: setCurrent, renderHeader: renderHeader, renderFilterSelect: renderFilterSelect,
        plainLocTag: plainLocTag, plainOrderTag: plainLocTag, matchExecLocation: matchExecLocation,
        fillSelect: fillSelect, esc: esc,
        isActiveRecord: isActiveRecord, projDone: projDone, projRemaining: projRemaining,
        buildRecordIndex: buildRecordIndex, patientProgress: patientProgress, executedOn: executedOn,
        openManager: openManager, renameLocation: renameLocation, usage: usage
    };
})(typeof window !== 'undefined' ? window : globalThis);
