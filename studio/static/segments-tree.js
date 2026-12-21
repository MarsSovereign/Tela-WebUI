/* Local: 多段 故事板树谱 — every route of the project as one tree, in the stage area (成片 | 故事板树谱).
 * The idea of a storyboard tree comes from ComfyUI-MiniMaxH3-PrefixStream (MIT); this is our own code.
 * segments.js owns the project and every action; this file only places the cards, draws them and passes clicks on.
 */
(function () {
  'use strict';
  const W = 176, HT = 158, GX = 52, GY = 20, PAD = 24;
  const ON_KEY = 'tela.seqTree';

  /** Where every card goes. routes: [{id, ids: [card ids in order]}]. A card used by several routes is placed once, so
   *  routes split and join again; column = longest way to it, every route that brings cards of its own puts them on the
   *  first free row below the route it leaves. Returns {nodes: [{key, id, rid, i, col, row}], edges: [{from, to, rids}], ends: {rid: key}}. */
  function layout(routes) {
    const next = new Map(), prev = new Map(), nodes = new Map(), edges = new Map(), ends = {}, paths = [];
    const reaches = (a, b) => {
      const todo = [a], seen = new Set();
      while (todo.length) { const k = todo.pop(); if (k === b) return true; if (seen.has(k)) continue; seen.add(k); todo.push(...(next.get(k) || [])); }
      return false;
    };
    routes.forEach(r => {
      const path = [];
      r.ids.forEach((id, i) => {
        const p = path[i - 1];
        // the same two cards the other way round on another route: a card of its own, or the drawing would run in a circle
        const key = p != null && nodes.has(id) && reaches(id, p) ? `${id}@${r.id}` : id;
        if (!nodes.has(key)) { nodes.set(key, { key, id, rid: r.id, i, col: 0, row: 0 }); next.set(key, new Set()); prev.set(key, new Set()); }
        if (p != null) {
          next.get(p).add(key); prev.get(key).add(p);
          const e = `${p}>${key}`;
          if (!edges.has(e)) edges.set(e, { from: p, to: key, rids: [] });
          edges.get(e).rids.push(r.id);
        }
        path.push(key);
      });
      ends[r.id] = path[path.length - 1];
      paths.push(path);
    });
    // columns
    const wait = new Map([...nodes.keys()].map(k => [k, prev.get(k).size]));
    const ready = [...nodes.keys()].filter(k => !wait.get(k));
    while (ready.length) {
      const k = ready.shift();
      next.get(k).forEach(n => {
        nodes.get(n).col = Math.max(nodes.get(n).col, nodes.get(k).col + 1);
        wait.set(n, wait.get(n) - 1); if (!wait.get(n)) ready.push(n);
      });
    }
    // rows: routes in the order of the tree, the latest fork nearest to its parent
    const kids = new Map(), roots = [];
    routes.forEach((r, k) => {
      const at = paths[k].findIndex(key => nodes.get(key).rid === r.id);
      if (at < 0) return;                     // no card of its own: it runs along the others
      const by = paths[k][at - 1] ?? paths[k].find(key => nodes.get(key).rid !== r.id);
      const item = { id: r.id, col: nodes.get(paths[k][at]).col };
      if (by == null) roots.push(item);
      else { const o = nodes.get(by).rid; kids.set(o, [...(kids.get(o) || []), item]); }
    });
    const row = {}, taken = [];               // taken: [row, first column, last column] of the routes placed so far
    const put = (it, above) => {
      const cols = [...nodes.values()].filter(x => x.rid === it.id).map(x => x.col), a = Math.min(...cols), b = Math.max(...cols);
      let r = above + 1;
      while (taken.some(t => t[0] === r && t[1] <= b + 1 && t[2] >= a - 1)) r += 1;   // an empty column apart, so they never look joined
      row[it.id] = r; taken.push([r, a, b]);
      (kids.get(it.id) || []).sort((x, y) => y.col - x.col).forEach(k => put(k, r));
    };
    roots.forEach(it => put(it, it === roots[0] ? -1 : 0));
    nodes.forEach(x => { x.row = row[x.rid]; });
    return { nodes: [...nodes.values()], edges: [...edges.values()], ends };
  }

  function create(ctx) {
    const { H, FPS, fmtS } = ctx;
    let query = '', hearts = false, cardsOn = false, join = '';   // search box, only 收藏, 卡片 view, card the join starts from
    const view = { x: 0, y: 0, z: 1, tag: '', at: '' };
    let on = false, sel = '', root = null, big = false, last = {}, hover = 0;
    try { on = localStorage.getItem(ON_KEY) === '1'; } catch (e) { /* private mode */ }
    const $ = q => root.querySelector(q);

    function mount() {
      const host = document.getElementById('seqTree');
      if (!host) { root = null; return false; }
      if (root !== host || !host.firstElementChild) {
        root = host; last = {}; view.tag = view.at = '';
        const b = (act, label, tip) => `<button type="button" class="btn btn-sm" data-act="${act}" title="${tip}">${label}</button>`;
        host.innerHTML = `<div class="sqt-bar"><b>故事板树谱</b><select class="sq-mini sqt-routes" title="正在编辑的路线（蓝线）"></select>${b('rename', '改名', '给这条路线改名')}${b('delroute', '删除路线', '删掉这条路线；和别的路线共用的段不受影响')}
          <span class="sq-grow"></span><input class="sq-mini sqt-find" type="search" placeholder="搜提示词、段名" title="不匹配的卡片会变淡" /></div>
          <div class="sqt-bar">${b('hearts', '♡ 只看收藏', '只突出收藏过的版本')}${b('cards', '▦ 所有版本', '把每一段的所有版本平铺出来挑；再点一次回到树')}
          ${b('here', '看这条路线', '把正在编辑的路线放到画面里')}${b('fit', '看全部', '缩放到能看见所有卡片')}<span class="sqt-zoom">${b('out', '−', '缩小')}<span class="sq-sub mono sqt-z" data-i18n-skip></span>${b('in', '+', '放大')}${b('big', '铺满窗口', '故事板树谱铺满整个窗口（Esc 退出）')}</span></div>
          <div class="sqt-view"><div class="sqt-world"><svg class="sqt-lines"></svg><div class="sqt-cards"></div></div></div>
          <div class="sqt-grid hidden"></div>
          <div class="sqt-info"></div>`;
        bind();
      }
      return true;
    }

    // ---- drawing
    const xOf = n => PAD + n.col * (W + GX), yOf = n => PAD + n.row * (HT + GY);
    let plan = null;
    function paint() {
      document.body.classList.toggle('seq-tree-on', on);
      document.querySelectorAll('.stage-view-seg .seg-item').forEach(b => b.classList.toggle('active', (b.dataset.view === 'tree') === on));
      if (!mount() || !on) { if (big) setBig(false); return; }
      if (!root.offsetParent && !big) return;   // another task or mode is showing
      const P = ctx.project(), cur = P.rid;
      plan = layout(P.routes.map(r => ({ id: r.id, ids: ctx.segsOf(r).map(s => s.id) })));
      const route = id => P.routes.find(r => r.id === id);
      const line = new Map(ctx.segsOf(route(cur)).map((s, i) => [s.id, i]));
      const onLine = n => line.has(n.id) && (!n.key.includes('@') || n.rid === cur);
      const byKey = new Map(plan.nodes.map(n => [n.key, n]));
      if (!line.has(sel)) sel = '';
      const names = {};
      Object.entries(plan.ends).forEach(([rid, key]) => { (names[key] = names[key] || []).push(rid); });
      const live = ctx.live();
      if (join && !line.has(join)) join = '';
      root.classList.toggle('joining', !!join);
      $('.sqt-view').classList.toggle('hidden', cardsOn); $('.sqt-grid').classList.toggle('hidden', !cardsOn);
      ['here', 'fit', 'in', 'out'].forEach(a => { $(`[data-act=${a}]`).disabled = cardsOn; });
      $('[data-act=hearts]').textContent = hearts ? '♥ 只看收藏' : '♡ 只看收藏'; $('[data-act=hearts]').classList.toggle('btn-blue', hearts);
      $('[data-act=cards]').textContent = cardsOn ? '⑂ 回到树' : '▦ 所有版本';
      const cards = plan.nodes.map(n => {
        const act = onLine(n), rid = act ? cur : n.rid, r = route(rid), list = ctx.segsOf(r), i = list.findIndex(s => s.id === n.id), s = list[i];
        const t = ctx.routeTake(r, s), cnt = ctx.takesOf(s).length, sp = t?.span || t?.span0;
        const busy = live?.running && live.current === n.id && live.segs?.[n.id]?.state === 'running';
        const stale = act && t && ctx.chainStale(s, i);
        const pic = t ? `<img draggable="false" loading="lazy" alt="" src="/api/seq/poster?project_id=${encodeURIComponent(P.projectId)}&seg_id=${encodeURIComponent(n.id)}&key=${encodeURIComponent(t.key)}">` : `<div class="sqt-none">${busy ? '正在生成' : '还没出片'}</div>`;
        const dim = !matches(s) || (hearts && !(t && P.stars[t.key]));
        return `<div class="sqt-card ${act ? 'on' : ''} ${dim ? 'dim' : ''} ${t ? '' : 'ghost'} ${cnt > 1 ? 'pile' : ''} ${stale ? 'stale' : ''} ${act && n.id === sel ? 'sel' : ''}" data-key="${H(n.key)}" data-url="${H(t?.body_url ? t.body_url + (sp ? '?v=' + sp.join('-') : '') : '')}" style="left:${xOf(n)}px;top:${yOf(n)}px">
          <div class="sqt-pic">${pic}${busy ? `<i class="sqt-prog" style="width:${Math.round(100 * ctx.hud())}%"></i>` : ''}</div>
          <div class="sqt-l1"><b>第 ${i + 1} 段</b>${t && P.stars[t.key] ? '<i class="sqt-heart">♥</i>' : ''}${ctx.loopOn(i, list) ? '<span title="结尾接回第 1 段的开头">⟳</span>' : ''}${t ? `<span class="mono" data-i18n-skip>#${t.n}</span>` : ''}${cnt > 1 ? `<span class="sq-sub">共 ${cnt} 版</span>` : ''}<span class="sq-grow"></span><span class="sq-sub mono" data-i18n-skip>${fmtS(sp ? (sp[1] - sp[0]) / FPS : s.seconds)}s</span></div>
          <div class="sqt-l2">${s.name ? `<b data-i18n-skip>${H(s.name)}</b> ` : ''}${s.type === 'clip' ? '导入的视频' : H((s.prompt || '').trim().slice(0, 60)) || '（还没写提示词）'}</div>
          ${names[n.key] ? `<div class="sqt-names">${names[n.key].map(id => `<button type="button" class="${id === cur ? 'on' : ''}" data-route="${H(id)}" title="切到这条路线">${H(route(id).name)}</button>`).join('')}</div>` : ''}</div>`;
      });
      // the next card of the current route, not made yet
      const cl = ctx.segsOf(route(cur)), lastSeg = cl[cl.length - 1], endN = byKey.get(plan.ends[cur]);
      let more = '';
      if (lastSeg && ctx.mainTake(lastSeg) && endN) {
        const at = { col: endN.col + 1, row: endN.row };
        while (plan.nodes.some(n => n.col === at.col && n.row === at.row)) at.row += 1;
        more = `<button type="button" class="sqt-card ghost sqt-more" data-act="more" style="left:${xOf(at)}px;top:${yOf(at)}px" title="在这条路线最后加一段"><b>+ 续写下一段</b></button>`;
        plan.more = at;
      }
      const path = (a, b) => { const x1 = xOf(a) + W, y1 = yOf(a) + 50, x2 = xOf(b), y2 = yOf(b) + 50, m = Math.max(20, Math.min(60, (x2 - x1) / 2)); return `M${x1} ${y1}C${x1 + m} ${y1} ${x2 - m} ${y2} ${x2} ${y2}`; };
      const lines = plan.edges.map(e => {
        const act = e.rids.includes(cur), r = route(act ? cur : e.rids[0]), list = ctx.segsOf(r);
        const a = byKey.get(e.from), b = byKey.get(e.to), i = list.findIndex(s => s.id === b.id);
        const dir = ctx.seamDir(i, list), pt = ctx.routeTake(r, list[i - 1]);
        const out = act ? ctx.effOut(pt) : (dir === 'fwd' && r.trims?.[a.id]?.[1]) || null;
        const label = dir === 'fwd' && out ? `<text x="${xOf(b) - GX / 2}" y="${(yOf(a) + yOf(b)) / 2 + 44}" text-anchor="middle">✂ ${fmtS(out / FPS)}s</text>` : '';
        return { act, html: `<path class="${act ? 'on' : ''} ${dir ? '' : 'cut'} ${dir === 'back' ? 'back' : ''}" d="${path(a, b)}"/>${label}` };
      }).sort((a, b) => a.act - b.act).map(x => x.html).join('') + (more ? `<path class="next" d="${path(endN, plan.more)}"/>` : '');
      const cols = Math.max(0, ...plan.nodes.map(n => n.col), plan.more?.col ?? 0) + 1, rows = Math.max(0, ...plan.nodes.map(n => n.row), plan.more?.row ?? 0) + 1;
      plan.w = PAD * 2 + cols * (W + GX) - GX; plan.h = PAD * 2 + rows * (HT + GY) - GY;
      put('.sqt-lines', lines); put('.sqt-cards', cards.join('') + more);
      $('.sqt-lines').setAttribute('width', plan.w); $('.sqt-lines').setAttribute('height', plan.h);
      put('.sqt-routes', P.routes.map(r => `<option value="${H(r.id)}" ${r.id === cur ? 'selected' : ''}>${H(r.name)}</option>`).join(''));
      $('.sqt-routes').value = cur;
      $('[data-act=delroute]').disabled = P.routes.length < 2 || !!live?.running;
      if (cardsOn) grid();
      info(cl);
      // new project or new cards: show the whole tree again while it stays readable; another route: just bring it into view
      const tag = `${P.projectId}/${plan.nodes.map(n => n.key).sort().join()}`, at = tag + '/' + cur, r = box();
      if (view.tag !== tag && Math.min(r.width / plan.w, r.height / plan.h) >= 0.55) fit();
      else if (view.at !== at) reveal();
      view.tag = tag; view.at = at;
      move();
    }
    const matches = s => { const q = query.trim().toLowerCase(); return !q || `${s.name || ''}\n${s.prompt || ''}\n${s.clip?.name || ''}`.toLowerCase().includes(q); };
    /** 所有版本: every version of every card, larger, in the order of the tree. */
    function grid() {
      const P = ctx.project(), out = [];
      plan.nodes.slice().sort((a, b) => a.row - b.row || a.col - b.col).forEach(n => {
        const r = P.routes.find(x => x.id === (n.rid === P.rid || !ctx.segsOf(P.routes.find(x => x.id === P.rid)).some(s => s.id === n.id) ? n.rid : P.rid));
        const list = ctx.segsOf(r), i = list.findIndex(s => s.id === n.id), s = list[i]; if (!s || n.key.includes('@')) return;
        const main = ctx.routeTake(r, s), ts = ctx.takesOf(s).filter(t => !hearts || P.stars[t.key]); if (!matches(s) || !ts.length) return;
        out.push(`<div class="sqt-gh"><b>第 ${i + 1} 段</b>${s.name ? ` <b data-i18n-skip>${H(s.name)}</b>` : ''} <span class="sq-sub">${H(r.name)}</span></div>`,
          ...ts.map(t => `<div class="sqt-tile ${t === main ? 'main' : ''}" data-key="${H(n.key)}" data-take="${H(t.key)}" data-url="${H(t.body_url || '')}">
            <div class="sqt-pic"><img draggable="false" loading="lazy" alt="" src="/api/seq/poster?project_id=${encodeURIComponent(P.projectId)}&seg_id=${encodeURIComponent(n.id)}&key=${encodeURIComponent(t.key)}"></div>
            <div class="sqt-l1"><b class="mono" data-i18n-skip>#${t.n}</b>${t === main ? '<span class="sq-badge">主线</span>' : ''}<span class="sq-grow"></span><span class="sq-sub" data-i18n-skip>${ctx.fmtTime(t.at)}</span><button type="button" class="sqt-hb ${P.stars[t.key] ? 'on' : ''}" data-heart="${H(t.key)}" title="收藏 / 取消收藏">${P.stars[t.key] ? '♥' : '♡'}</button></div></div>`));
      });
      put('.sqt-grid', out.join('') || '<div class="sq-sub">没有符合条件的版本</div>');
    }
    function put(q, html) { if (last[q] === html) return; last[q] = html; $(q).innerHTML = html; }

    function info(list) {
      const i = list.findIndex(s => s.id === sel), s = list[i];
      if (join) return put('.sqt-info', `<div class="sqt-tip sqt-join">点一下要接上去的那一段：中间会加一段新的，结尾接上它的开头。点第 1 段就是首尾闭环。 <button type="button" class="btn btn-sm" data-act="joinStop">取消（Esc）</button></div>`);
      if (!s) return put('.sqt-info', '<div class="sq-sub sqt-tip">点一张卡看详情；点别的路线上的卡，会切到那条路线。双击逐帧看，鼠标停在卡上会播放。拖动空白处平移，滚轮缩放。</div>');
      const t = ctx.mainTake(s), b = (act, label, tip, cls) => `<button type="button" class="btn btn-sm ${cls || ''}" data-act="${act}" title="${tip}">${label}</button>`;
      const up = !!ctx.seamDir(i, list), down = i + 1 < list.length && !!ctx.seamDir(i + 1, list);
      put('.sqt-info', `<div class="sq-row"><b>第 ${i + 1} 段</b>${s.name ? `<b data-i18n-skip>${H(s.name)}</b>` : ''}<span class="sqt-st"></span><span class="sq-grow"></span>
          ${b('edit', '改这一段', '在左边打开这一段的提示词和设置')}
          ${t ? b('fork', '⑂ 从结尾分叉', '新开一条路线，从这一段的结尾接着拍别的；想从中间分叉就双击卡片，在逐帧窗口里选一帧') : ''}
          ${t ? b('join', '↪ 接到已有的段…', '从这一段的结尾，拍一段过去接上另一段的开头（任何路线上的都行），或者接回第 1 段变成循环') : ''}
          ${t && s.type !== 'clip' && (up || down) ? b('retake', up && down ? '两头锁住重做' : '锁住接缝重做', '新开一条路线重做这一段：和前后接着的画面锁住，前后的片都不动') : ''}
          ${t ? b('play', '▶ 从头播到这里', '不导出，连着播放第 1 段到这一段') + b('export', '导出到这里', '把第 1 段到这一段拼成片') : ''}</div>
        <div class="sqt-prompt">${H((s.prompt || '').trim()) || '（还没写提示词）'}</div>${s.out ? ctx.outHtml(s, i) : ''}`);
      const st = $('.sqt-st'), html = ctx.statusChip(s);
      if (st && st.dataset.v !== html) { st.dataset.v = html; st.innerHTML = html; }
    }

    // ---- camera
    const box = () => $('.sqt-view').getBoundingClientRect();
    function move() {
      $('.sqt-world').style.transform = `translate(${view.x}px,${view.y}px) scale(${view.z})`;
      $('.sqt-z').textContent = Math.round(view.z * 100) + '%';
    }
    function show(x0, y0, x1, y1, max) {
      const r = box(); if (!r.width) return;
      view.z = Math.max(0.25, Math.min(max, r.width / (x1 - x0), r.height / (y1 - y0)));
      view.x = Math.max(0, (r.width - (x1 - x0) * view.z) / 2) - x0 * view.z;
      view.y = Math.max(0, (r.height - (y1 - y0) * view.z) / 2) - y0 * view.z;
      move();
    }
    const fit = () => plan && show(0, 0, plan.w, plan.h, 1);
    function fitRoute() {
      const P = ctx.project(), ids = new Set(ctx.segsOf(P.routes.find(r => r.id === P.rid)).map(s => s.id));
      const ns = plan.nodes.filter(n => ids.has(n.id)); if (!ns.length) return;
      show(Math.min(...ns.map(xOf)) - PAD, Math.min(...ns.map(yOf)) - PAD, Math.max(...ns.map(xOf)) + W + PAD, Math.max(...ns.map(yOf)) + HT + PAD, 1);
    }
    /** Bring the selected card (or the end of the route) into the picture, without changing the zoom. */
    function reveal() {
      const P = ctx.project(), n = plan?.nodes.find(x => x.id === sel) || plan?.nodes.find(x => x.key === plan.ends[P.rid]); if (!n) return;
      const r = box(), x = xOf(n) * view.z + view.x, y = yOf(n) * view.z + view.y, w = W * view.z, h = HT * view.z;
      if (x < 8) view.x += 24 - x; else if (x + w > r.width - 8) view.x -= x + w - r.width + 24;
      if (y < 8) view.y += 24 - y; else if (y + h > r.height - 8) view.y -= y + h - r.height + 24;
      move();
    }
    function zoom(k, cx, cy) {
      const r = box(), z = Math.max(0.25, Math.min(1.6, view.z * k)), x = cx ?? r.width / 2, y = cy ?? r.height / 2;
      view.x = x - (x - view.x) * z / view.z; view.y = y - (y - view.y) * z / view.z; view.z = z; move();
    }
    function setBig(v) {
      big = v; root?.classList.toggle('big', v);
      if (root && last) { const b = root.querySelector('[data-act=big]'); if (b) b.textContent = v ? '退出铺满' : '铺满窗口'; }
      if (v && root && plan) fit();
    }

    // ---- input
    async function pick(key) {
      const n = plan.nodes.find(x => x.key === key); if (!n) return false;
      if (join) {
        const from = join, P0 = ctx.project(), onCur = ctx.segsOf(P0.routes.find(r => r.id === P0.rid)).some(s => s.id === n.id) && (!key.includes('@') || n.rid === P0.rid);
        if (await ctx.api().joinTo(from, onCur ? P0.rid : n.rid, n.id)) join = '';
        paint(); return false;
      }
      const P = ctx.project(), has = r => ctx.segsOf(r).some(s => s.id === n.id);
      const here = has(P.routes.find(r => r.id === P.rid)) && (!n.key.includes('@') || n.rid === P.rid);
      const was = sel; sel = n.id;
      if (!here && !(await ctx.api().goRoute(n.rid))) { sel = was; paint(); return false; }
      paint(); return true;
    }
    function acts(a) {
      const api = ctx.api(), P = ctx.project();
      ({ hearts: () => { hearts = !hearts; paint(); }, cards: () => { cardsOn = !cardsOn; paint(); if (!cardsOn) reveal(); }, join: () => { join = sel; paint(); }, joinStop: () => { join = ''; paint(); },
        rename: () => api.renameRoute(P.rid), delroute: () => api.delRoute(P.rid), here: fitRoute, fit, in: () => zoom(1.25), out: () => zoom(0.8), big: () => setBig(!big),
        more: () => { api.addSeg(); sel = ctx.segsOf(P.routes.find(r => r.id === P.rid)).slice(-1)[0].id; paint(); reveal(); },
        edit: () => { if (big) setBig(false); api.editCard(sel); }, fork: () => { if (big) setBig(false); api.fork(sel, null); }, retake: () => { if (big) setBig(false); api.retake(sel); },
        play: () => api.playFilm([0, ctx.segsOf(P.routes.find(r => r.id === P.rid)).findIndex(s => s.id === sel)]), export: () => api.exportTo(sel) })[a]?.();
    }
    function stopHover() { clearTimeout(hover); root?.querySelectorAll('.sqt-pic video').forEach(v => { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); }); }
    function bind() {
      const v = $('.sqt-view');
      let drag = null;
      v.addEventListener('pointerdown', e => { if (e.button) return; drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false, id: e.pointerId }; });
      v.addEventListener('pointermove', e => {
        if (!drag) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 5) return;
        if (!drag.moved) { drag.moved = true; v.setPointerCapture(drag.id); v.classList.add('drag'); stopHover(); }
        view.x = drag.vx + dx; view.y = drag.vy + dy; move();
      });
      let dragged = false;
      ['pointerup', 'pointercancel'].forEach(t => v.addEventListener(t, () => { dragged = !!drag?.moved; drag = null; v.classList.remove('drag'); if (dragged) setTimeout(() => { dragged = false; }, 0); }));
      v.addEventListener('wheel', e => { e.preventDefault(); const r = box(); zoom(Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) / 500), e.clientX - r.left, e.clientY - r.top); }, { passive: false });
      root.addEventListener('click', e => {
        if (dragged) return;
        const rt = e.target.closest('[data-route]'); if (rt) return void ctx.api().goRoute(rt.dataset.route);
        const a = e.target.closest('[data-act]'); if (a) return acts(a.dataset.act);
        const h = e.target.closest('[data-heart]'); if (h) return ctx.api().star(h.dataset.heart);
        const c = e.target.closest('.sqt-card, .sqt-tile'); if (c) pick(c.dataset.key);
      });
      $('.sqt-find').addEventListener('input', e => { query = e.target.value; paint(); });
      const gridEl = $('.sqt-grid');
      gridEl.addEventListener('pointerover', hoverIn); gridEl.addEventListener('pointerout', hoverOut);
      root.addEventListener('dblclick', async e => {
        const c = e.target.closest('.sqt-card[data-key], .sqt-tile'); if (!c || join || e.target.closest('[data-route],[data-heart]')) return;
        if (!(await pick(c.dataset.key))) return;
        const s = ctx.segsOf(ctx.project().routes.find(r => r.id === ctx.project().rid)).find(x => x.id === sel), t = s && ctx.mainTake(s);
        if (t) ctx.api().editTake(s.id, c.dataset.take || t.key); else ctx.api().editCard(sel);
      });
      $('.sqt-routes').addEventListener('change', async e => { if (!(await ctx.api().goRoute(e.target.value))) paint(); });
      v.addEventListener('pointerover', hoverIn);
      function hoverIn(e) {
        const c = e.target.closest('.sqt-card, .sqt-tile'); if (!c || c.contains(e.relatedTarget) || !c.dataset.url || drag) return;
        stopHover();
        hover = setTimeout(() => {
          if (!c.isConnected) return;
          const m = document.createElement('video'); m.muted = m.loop = m.playsInline = true; m.src = c.dataset.url;
          m.addEventListener('playing', () => m.classList.add('on')); c.querySelector('.sqt-pic').appendChild(m); m.play().catch(() => {});
        }, 250);
      }
      function hoverOut(e) { const c = e.target.closest('.sqt-card, .sqt-tile'); if (c && !c.contains(e.relatedTarget)) stopHover(); }
      v.addEventListener('pointerout', hoverOut);
      // a poster that cannot be made leaves the plain card
      v.addEventListener('error', e => { if (e.target.tagName === 'IMG') e.target.style.visibility = 'hidden'; }, true);
    }
    document.addEventListener('keydown', e => {
      if (join && on && e.key === 'Escape' && !document.querySelector('.sq-modal')) { e.stopImmediatePropagation(); join = ''; paint(); }
    });
    document.addEventListener('keydown', e => { if (big && e.key === 'Escape' && !document.querySelector('.sq-modal')) setBig(false); });
    window.addEventListener('resize', () => { if (root && plan && on) move(); });
    return {
      paint,
      select(id) { sel = id; paint(); if (plan && on && root?.offsetParent) reveal(); },
      show(v) { on = !!v; try { localStorage.setItem(ON_KEY, on ? '1' : '0'); } catch (e) { /* private mode */ } if (on) globalThis.pauseAllStageVideos?.(); paint(); },
    };
  }
  window.SeqTree = { layout, create };
})();
