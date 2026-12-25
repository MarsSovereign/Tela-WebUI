/* Local: 多段 (mixed) video editor — Director-style per-segment t2v/i2v/fl2v/r2v with tail continuation.
 * Backend: studio/segments.py (video_submode = "seq"). Kept in its own file so upstream merges stay small.
 * Globals used from index.html: state, esc, toast, apiJson, appStatus, previewBySrc, submitGeneration, schedulePreview.
 */
(function () {
  'use strict';
  const FPS = 24;
  const CTX = [5, 22, 39, 56];
  const TYPES = [
    { v: 't2v', label: '文生', tip: '只用文字（可加参考素材）' },
    { v: 'i2v', label: '首帧', tip: '指定开场画面' },
    { v: 'fl2v', label: '首尾帧', tip: '指定开场和收尾画面' },
    { v: 'r2v', label: '多参考', tip: '图片/视频/音频参考，提示词里用 <Picture 1> 等引用' },
  ];
  const KIND = {
    image: { tag: 'Picture', short: '图', accept: 'image/*' },
    video: { tag: 'Video', short: '视', accept: 'video/*' },
    audio: { tag: 'Audio', short: '音', accept: '.wav,.mp3,.m4a,.flac,.ogg,audio/*' },
  };
  const LIMIT = { image: 9, video: 3, audio: 3 };
  const LS_KEY = 'tela_seq_project_v1';

  const uid = () => Math.random().toString(36).slice(2, 10);
  const frames = (sec) => { const s = Math.max(0.5, Number(sec) || 0); const k = Math.max(1, Math.round((s * 24 - 5) / 17)); return 17 * k + 5; };
  const fmtS = (v) => (Math.round((Number(v) || 0) * 100) / 100).toFixed(2).replace(/\.?0+$/, '') || '0';
  const H = (s) => (typeof esc === 'function' ? esc(s) : String(s ?? ''));

  // ------------------------------------------------------------------ state
  function newSeg(over) {
    return Object.assign({
      id: uid(), type: 't2v', seconds: 5, prompt: '', neg: '', usePublic: true, run: true,
      cont: { on: true, ctx: 22, mode: 'guide', redraw: 0.1 },
      first: null, last: null, assets: [], pubTrim: {}, tagMap: {},
      audio: { mode: 'generate', src: '', start: 0 },
      refmods: [], ov: {}, upscaleOff: false, collapsed: false, advOpen: false, lastSig: '', name: '',
    }, over || {});
  }
  function defaultProject() {
    return {
      projectId: 'p' + Date.now().toString(36), name: '多段视频', contEnabled: true, keepTail: true, seamColor: true, seamRife: false,
      pub: { prompt: '', assets: [], open: true }, segs: [newSeg()],
    };
  }
  let P = null;
  function load() {
    try { P = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { P = null; }
    setProject(P && Array.isArray(P.segs) && P.segs.length ? P : defaultProject());
  }
  /** P.segs is the route being edited; P.routes lists every route in order, the others with their own copy of the
   *  cards (segs), their versions (active: card id -> key) and in/out points (trims: card id -> [in, out]).
   *  Cards with the same id in several routes are one card on the tree: they share its versions, not its settings. */
  function setProject(d) {
    P = Object.assign(defaultProject(), d);
    P.pub = Object.assign({ prompt: '', assets: [], open: true }, d.pub || {});
    delete P.seamBridge;  // was on by default; continued seams already line up, so the redraw is now opt-in (seamRife)
    P.segs = d.segs.map(s => newSeg(s));
    const rs = (Array.isArray(P.routes) ? P.routes : []).filter(r => r && r.id && (r.id === P.rid || (Array.isArray(r.segs) && r.segs.length)));
    if (!rs.some(r => r.id === P.rid)) { P.rid = uid(); rs.unshift({ id: P.rid, name: '主线' }); }
    rs.forEach(r => { if (r.id === P.rid) delete r.segs; else r.segs = r.segs.map(s => newSeg(s)); });
    P.routes = rs;
    P.stars = P.stars && typeof P.stars === 'object' ? P.stars : {};
  }
  let saveT = 0;
  const aiBusy = {};
  let packBusy = false;   // segment id → AI 写词 running
  function save() {
    clearTimeout(saveT);
    saveT = setTimeout(() => { try { localStorage.setItem(LS_KEY, JSON.stringify(P)); } catch (e) { /* quota */ } }, 300);
    clearTimeout(diskT); diskT = setTimeout(saveDisk, 2000);
    if (typeof schedulePreview === 'function') schedulePreview();
  }

  /** 工程列表: the project also lives on disk (outputs/seq_projects/<id>/project.json), so opening another one loses nothing. */
  let diskT = 0;
  const worthKeeping = () => P.segs.length > 1 || P.routes.length > 1 || P.pub.assets.length > 0 || P.segs.some(s => s.out || s.clip || (s.prompt || '').trim());
  async function saveDisk() {
    clearTimeout(diskT);
    if (!worthKeeping()) return true;
    const ui = clone(P);
    [...ui.segs, ...ui.routes.flatMap(r => r.segs || [])].forEach(s => { delete s.out; delete s._runSaved; });
    try { await apiJson('/api/seq/project', { method: 'POST', body: JSON.stringify({ ui }) }); return true; } catch (e) { return false; }
  }
  /** Put another project on the page; the one that was open is on disk first. */
  async function openProject(d) {
    if (!(await saveDisk()) && !confirm('当前工程没能存盘，继续的话它可能会丢。要继续吗？')) return false;
    hidePop(); Object.keys(viewTake).forEach(k => delete viewTake[k]);
    outs = {}; live = null; film = null;
    setProject(d); save(); render(); await refreshStatus(); await ensureClips();
    return true;
  }

  // ------------------------------------------------------------------ numbering (F3/F4/F8)
  function lockAssetId(seg) { return seg.audio.mode === 'lock' ? seg.audio.src : ''; }
  /** Ordered refs of one segment: public first (when enabled), then own; numbered per kind. Lock-drive audio is not a ref. */
  function refsOf(seg) {
    const out = [];
    const count = { image: 0, video: 0, audio: 0 };
    const lockId = lockAssetId(seg);
    const push = (a, pub) => {
      if (a.id === lockId) return;
      count[a.kind] += 1;
      out.push({ a, pub, n: count[a.kind], tag: `<${KIND[a.kind].tag} ${count[a.kind]}>`, label: KIND[a.kind].short + count[a.kind] });
    };
    if (seg.usePublic) P.pub.assets.forEach(a => push(a, true));
    seg.assets.forEach(a => push(a, false));
    return out;
  }
  // ------------------------------------------------------------------ per-segment AI 写词 (plan D14)
  /** What one segment sends to the global「AI 写词」endpoints. Picked from the segment's own type, and the images go
   *  in this segment's numbering order (public first), so the <Picture n> tags the LLM writes match what tela gets.
   *  A continued segment's first frame is the previous tail (not sent to tela), so it is not sent here either. */
  function aiRequest(s, i) {
    const cont = contFwd(i);
    const bwd = contBack(i);
    const nextSeg = bwd ? P.segs[i + 1] : null;
    const refs = refsOf(s);
    const pics = refs.filter(r => r.a.kind === 'image').map(r => r.a.path);
    const others = refs.filter(r => r.a.kind !== 'image').map(r => r.tag);
    const prev = i > 0 ? P.segs[i - 1] : null;
    let notes = (s.prompt || '').trim();
    const ctx = [];
    if (s.usePublic && P.pub.prompt.trim()) ctx.push(`公共设定（出片时会自动加在本段前面，不用重复写）：${P.pub.prompt.trim().slice(0, 300)}`);  // i18n: data (sent to the prompt LLM, not shown)
    if (cont && prev && prev.prompt.trim()) ctx.push(`本段紧接上一段，开头画面就是上一段的结尾，动作和声音要顺着接下去。上一段：${prev.prompt.trim().slice(0, 400)}`);  // i18n: data (sent to the prompt LLM, not shown)
    if (cont && bwd) ctx.push('本段是夹在两段之间的过渡段：开头画面是上一段的结尾，结尾画面必须变成下一段的开头。只写从前一个状态走到后一个状态的动作；如果两个状态差不多，就写一个小动作再回到同一状态。不要引入新场景、新物体、新人物，不要换镜头。');  // i18n: data (sent to the prompt LLM, not shown)
    if (bwd) ctx.push(`本段是下一段之前发生的事：本段的最后画面会被直接换成下一段的开头，所以结尾的人物位置、动作、景别和镜头角度都要自然地走到下一段开头的样子（写清楚最后一两秒怎么过渡过去，不要在结尾换镜头）。${nextSeg?.prompt?.trim() ? '下一段：' + nextSeg.prompt.trim().slice(0, 400) : ''}`);  // i18n: data (sent to the prompt LLM, not shown)
    if (loopOn(i)) ctx.push(`本段是整片的最后一段，结尾必须回到第一段的开场画面，让整片首尾相连循环播放。第一段：${(P.segs[0].prompt || '').trim().slice(0, 400)}`);  // i18n: data (sent to the prompt LLM, not shown)
    if (s.audio.mode === 'lock') ctx.push('本段的声音已经由程序直接锁定（对白或歌曲已经定好），它不是参考素材：不要用 <Audio n> 之类的标签指代它，不要写 audio reuse / fully_copy 之类的音频说明，也不要编写台词或歌词内容，只写人物的口型、表情和动作跟着正在播放的声音走');  // i18n: data (sent to the prompt LLM, not shown)
    else if (s.audio.mode === 'mute') ctx.push('本段静音，不要写台词、对白、音效和音乐');  // i18n: data (sent to the prompt LLM, not shown)
    if (ctx.length) notes = [notes, ...ctx.map(t => `（${t}）`)].filter(Boolean).join('\n');
    const sec = Number(s.seconds) || 5;
    const firstOk = !cont && !bwd && s.first?.path;
    const write = (mode, images, role, label) => ({ url: '/api/ai-write-prompt', label,
      body: { mode, images, frame_role: role || '', other_refs: role ? [] : others, user_text: notes, seconds: sec, window_beats: 1 } });
    if (s.type === 'i2v' && firstOk) return write('video_standard', [s.first.path], '', '首帧图');
    if (s.type === 'fl2v' && !loopOn(i)) {
      if (firstOk && s.last?.path && !bwd) return write('video_fl2va', [s.first.path, s.last.path], '', '首帧 + 尾帧');
      if (s.last?.path && !bwd) return write('video_fl2va', [s.last.path], 'last', '尾帧图');
      if (firstOk) return write('video_fl2va', [s.first.path], 'first', '首帧图');
    }
    if (pics.length) return write('video_multiref', pics, '', `${pics.length} 张参考图${others.length ? ' + ' + others.join(' ') : ''}`);
    if (!notes.trim()) return { error: '这段没有图，先写几句草稿再点「AI 写词」' };
    return { url: '/api/polish-prompt', label: '只按文字扩写',
      body: { mode: others.length ? 'video_multiref' : 'video_base', raw_text: notes, seconds: sec, window_beats: 1 } };
  }

  /** Rewrite <Picture n>/<Video n>/<Audio n> in the prompt when numbering moved (asset added/removed/public toggled). */
  function reconcileTags(seg) {
    const now = {};
    refsOf(seg).forEach(r => { now[r.a.id] = r.tag; });
    const old = seg.tagMap || {};
    const moves = Object.keys(now).filter(id => old[id] && old[id] !== now[id]).map(id => [old[id], now[id]]);
    if (moves.length && seg.prompt) {
      let p = seg.prompt;
      moves.forEach(([from], i) => { p = p.split(from).join(`\u0000${i}\u0000`); });
      moves.forEach(([, to], i) => { p = p.split(`\u0000${i}\u0000`).join(to); });
      seg.prompt = p;
    }
    seg.tagMap = now;
  }
  function badTags(seg) {
    const valid = new Set(refsOf(seg).map(r => r.tag));
    const found = (seg.prompt || '').match(/<(Picture|Video|Audio) \d+>/g) || [];
    return [...new Set(found.filter(t => !valid.has(t)))];
  }

  // ------------------------------------------------------------------ public A/V chaining (F5/F6)
  function chainPublicTrims() {
    P.pub.assets.filter(a => a.kind !== 'image').forEach(a => {
      let prevEnd = 0;
      P.segs.forEach(seg => {
        const usesAsRef = seg.usePublic;
        const usesAsLock = seg.usePublic && seg.audio.mode === 'lock' && seg.audio.src === a.id;
        if (!usesAsRef && !usesAsLock) return;
        const dur = Number(a.dur) || 0;
        let t = seg.pubTrim[a.id];
        if (!t || !t.manual) {
          let start = prevEnd;
          if (dur > 0 && start >= dur - 0.05) start = 0;
          let end = start + Number(seg.seconds || 0);
          if (dur > 0) end = Math.min(end, dur);
          t = { start: +start.toFixed(3), end: +end.toFixed(3), manual: false };
          seg.pubTrim[a.id] = t;
        }
        prevEnd = t.end;
      });
    });
  }

  // ------------------------------------------------------------------ uploads
  function pickFiles(accept, multiple) {
    return new Promise(resolve => {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = accept; inp.multiple = !!multiple;
      inp.onchange = () => resolve(Array.from(inp.files || []));
      inp.click();
    });
  }
  async function uploadOne(f) {
    const fd = new FormData();
    fd.append('file', f);
    const r = await fetch('/api/upload', { method: 'POST', body: fd });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || '上传失败');
    return {
      id: uid(), kind: d.media_type, path: d.path, url: d.url, name: d.orig_name || d.filename,
      dur: Number(d.meta?.duration || 0), size: 'match', start: 0, end: null,
    };
  }
  async function addAssets(target, files) {
    for (const f of files) {
      try {
        const a = await uploadOne(f);
        const have = target.filter(x => x.kind === a.kind).length;
        if (have >= LIMIT[a.kind]) { toast(`${KIND[a.kind].short}素材最多 ${LIMIT[a.kind]} 个`); continue; }
        target.push(a);
      } catch (e) { toast(e.message); }
    }
  }

  // ------------------------------------------------------------------ render
  const box = () => document.getElementById('pv-seq-box');
  function segById(id) { return P.segs.find(s => s.id === id); }
  /** The seam above card i (i > 0): 'fwd' = card i continues card i-1; 'back' = card i-1 is a Before of card i
   *  (it is made after card i and ends on card i's opening); '' = hard cut. */
  function seamDir(i, L = P.segs) {
    const s = L[i];
    if (!(i > 0 && s && P.contEnabled && s.cont.on)) return '';
    const back = s.cont.dir === 'back';
    if ((back ? L[i - 1] : s).type === 'clip') return '';   // an imported clip hangs on nothing
    return back ? 'back' : 'fwd';
  }
  /** Card i closes the circle: it is the last one and ends on the first card's opening. */
  const loopOn = (i, L = P.segs) => !!(P.contEnabled && i > 0 && i === L.length - 1 && L[i].loop?.on && L[i].type !== 'clip');
  const loopCtx = s => Number(s.loop?.ctx) || 22;
  /** Frames at the end of card i that belong to the card it ends on (the next one, or the first one of a circle). */
  const tailCtx = (i, L = P.segs) => (contBack(i, L) ? Number(L[i + 1].cont.ctx) || 22 : loopOn(i, L) ? loopCtx(L[i]) : 0);
  const contFwd = (i, L = P.segs) => seamDir(i, L) === 'fwd';
  const contBack = (i, L = P.segs) => i + 1 < L.length && seamDir(i + 1, L) === 'back';
  /** Cards that must be re-made when card i's main version changes (forward successors, Befores in front). */
  function dependents(i) {
    const out = [];
    for (let j = i + 1; j < P.segs.length && seamDir(j) === 'fwd'; j++) out.push(j);
    for (let j = i - 1; j >= 0 && seamDir(j + 1) === 'back'; j--) out.push(j);
    const z = P.segs.length - 1;   // the card that closes the circle ends on the first one
    if (i !== z && loopOn(z) && (i === 0 || out.includes(0)) && !out.includes(z)) out.push(z);
    return out;
  }
  function totalSeconds() {
    let t = 0;
    P.segs.forEach((s, i) => { if (s.run || s.lastSig) t += Number(s.seconds) || 0; });
    return t;
  }
  function render() {
    const el = box();
    if (!el) return;
    P.segs.forEach(reconcileTags);
    chainPublicTrims();
    const segsHtml = P.segs.map((s, i) => (i > 0 ? seamHtml(s, i) : '') + cardHtml(s, i)).join('');
    el.innerHTML = `
      <div class="sq-head">
        <input class="sq-name" value="${H(P.name)}" title="工程名（成片文件名）" onchange="SeqUI.set('name', this.value)" />
        ${P.routes.length > 1 ? `<select class="sq-mini sq-route" title="正在编辑哪条路线；在右边的「故事板树谱」里能看到所有路线" onchange="SeqUI.goRoute(this.value)">${P.routes.map(r => `<option value="${r.id}" ${r.id === P.rid ? 'selected' : ''}>${H(r.name)}</option>`).join('')}</select>` : ''}
        <span class="sq-sum">${P.segs.length} 段 · 约 ${fmtS(totalSeconds())} 秒</span>
        <span class="sq-grow"></span>
        <label class="sq-chk" title="关掉后所有段都硬切，不承接上一段"><input type="checkbox" ${P.contEnabled ? 'checked' : ''} onchange="SeqUI.set('contEnabled', this.checked)" /> 段间承接</label>
        <label class="sq-chk" title="连着承接的几段，颜色整体对齐这一串的第一段（防止越往后越亮、越艳），接缝处剩下的差距在前后各 1 秒内抹平。硬切的段不动。"><input type="checkbox" ${P.seamColor !== false ? 'checked' : ''} onchange="SeqUI.set('seamColor', this.checked)" /> 接缝调色</label>
        <label class="sq-chk" title="把第 1 段的一帧画面当参考图，加给每个续写段（排在这一段自己的参考图后面），防止越往后越走样。所有段都在同一个场景时再开；中间换了场景或人物就别开。开关后续写段要重跑"><input type="checkbox" ${P.anchor ? 'checked' : ''} onchange="SeqUI.set('anchor', this.checked)" /> 首段锚点</label>
        <label class="sq-chk" title="一般不用开：承接的接缝动作本来就连着，补帧会重画前后各 2 帧，画面会变糊，看着像顿了一下。只在接缝处动作明显突跳时再试（需要 ComfyUI 的 RIFE）。"><input type="checkbox" ${!!P.seamRife ? 'checked' : ''} onchange="SeqUI.set('seamRife', this.checked)" /> 接缝补帧</label>
        <label class="sq-chk" title="勾选：承接段多出来的尾巴也保留（成片稍长）；不勾：每段严格按设定秒数裁剪"><input type="checkbox" ${P.keepTail ? 'checked' : ''} onchange="SeqUI.set('keepTail', this.checked)" /> 保留尾帧</label>
        <button type="button" class="btn btn-sm btn-blue" onclick="SeqUI.playFilm()" title="不导出，直接连着播放各段的主线版本；可以选范围、单独试看接缝">▶ 串播</button>
        <button type="button" class="btn btn-sm" onclick="SeqUI.exportFilm()" title="把每段当前的主线版本拼成整片（按勾选的接缝设置处理），不重跑任何段">导出整片</button>
        <button type="button" class="btn btn-sm" onclick="SeqUI.menu(event)">工程 ▾</button>
      </div>
      <div class="sq-live-slot">${liveBar()}</div>
      ${pubHtml()}
      <div class="sq-list">${segsHtml}${loopHtml()}</div>
      <div class="sq-foot">
        <button type="button" class="btn btn-sm btn-blue" onclick="SeqUI.addSeg()">+ 添加一段</button>
        <button type="button" class="btn btn-sm" onclick="SeqUI.addBefore()" title="在第 1 段前面加一段：新段的结尾接上第 1 段的开头（倒着往前补剧情）">+ 往前加一段</button>
        <button type="button" class="btn btn-sm" onclick="SeqUI.addClip()" title="把现成的视频放进来当一段：后面可以续写，前面也可以倒接上来">+ 导入视频</button>
        <button type="button" class="btn btn-sm" onclick="SeqUI.addLoop()" title="加一段把最后一段接回第 1 段，整片首尾相连，可以无限循环播放">${loopOn(P.segs.length - 1) ? '取消闭环' : '⟳ 首尾闭环'}</button>
        <button type="button" class="btn btn-sm" onclick="SeqUI.openScript()" title="贴一段剧本或故事，用设置好的大模型拆成一段段的提示词">📜 剧本拆段</button>
        <span class="sq-hint">生成只跑勾选「运行」的段（参数没变直接用缓存），每段单独出片，不拼接；满意后点「导出整片」把各段的主线版本拼成整片。</span>
      </div>`;
    // long LoRA lists: same in-list search as the main LoRA dropdowns
    if (typeof enhanceSearchSelect === 'function') el.querySelectorAll('.sq-lora-sel').forEach(sel => enhanceSearchSelect(sel));
    paintTree();
  }

  /** One asset chip. In a segment (seg != null) public assets are read-only except their per-segment trim;
   *  in the public panel (seg == null) assets are editable and show their full length. */
  function assetChip(r, seg, ctx) {
    const a = r.a;
    const sid = seg ? seg.id : '';
    const editable = !seg || !r.pub;
    let trim = null;
    if (a.kind !== 'image') trim = seg && r.pub ? seg.pubTrim[a.id] : (seg ? { start: a.start || 0, end: a.end } : null);
    const thumb = a.kind === 'image'
      ? `<img src="${H(a.url)}" onclick="previewBySrc('${H(a.url)}','${H(a.name)}')" title="点击放大" />`
      : `<div class="sq-av" onclick="SeqUI.trim('${ctx}','${a.id}','${sid}')" title="${seg ? '播放 / 裁切' : '播放'}">${a.kind === 'video' ? '▶' : '♪'}</div>`;
    let range = '';
    if (trim) range = `<span class="sq-trim ${trim.manual ? 'man' : ''}" onclick="SeqUI.trim('${ctx}','${a.id}','${sid}')" title="点击裁切${r.pub ? '本段使用的部分' : ''}">${fmtS(trim.start)}–${trim.end == null ? '尾' : fmtS(trim.end)}s</span>`;
    else if (!seg && a.kind !== 'image') range = `<span class="sq-sub">${fmtS(a.dur)}s</span>`;
    const size = a.kind === 'image' && editable
      ? `<select class="sq-mini" title="参考图尺寸" onchange="SeqUI.assetSet('${ctx}','${sid}','${a.id}','size',this.value)">${['match', '512', '768', '1024', 'max'].map(v => `<option ${a.size === v ? 'selected' : ''}>${v}</option>`).join('')}</select>` : '';
    const del = editable ? `<button type="button" class="sq-x" title="移除" onclick="SeqUI.delAsset('${ctx}','${a.id}','${sid}')">×</button>` : '';
    const insert = seg ? `onclick="SeqUI.insertTag('${sid}','${r.tag}')" title="点击把 ${r.tag} 插入提示词"` : `title="在每段里的编号：${r.tag}（关闭「使用公共参数」的段不占这个编号）"`;
    const drag = editable
      ? `draggable="true" ondragstart="SeqUI.aDragStart(event,'${ctx}','${sid}','${a.id}')" ondragover="SeqUI.aDragOver(event,'${ctx}','${sid}')" ondrop="SeqUI.aDrop(event,'${ctx}','${sid}','${a.id}')" ondragend="SeqUI.aDragEnd()"`
      : '';
    return `<div class="sq-asset ${r.pub || !seg ? 'pub' : ''} ${editable ? 'sq-dragable' : ''}" data-aid="${a.id}" title="${H(a.name)}${editable ? '（可拖动调整顺序，提示词里的编号会跟着改）' : ''}" ${drag}>${thumb}<span class="sq-tag" ${insert}>${r.label}${seg && r.pub ? '·公' : ''}</span>${range}${size}${del}</div>`;
  }

  function pubHtml() {
    const refs = [];
    const c = { image: 0, video: 0, audio: 0 };
    P.pub.assets.forEach(a => { c[a.kind] += 1; refs.push({ a, pub: false, n: c[a.kind], label: KIND[a.kind].short + c[a.kind], tag: `<${KIND[a.kind].tag} ${c[a.kind]}>` }); });
    const users = P.segs.filter(s => s.usePublic).length;
    return `
      <div class="sq-pub ${P.pub.open ? '' : 'closed'}">
        <div class="sq-pub-h" onclick="SeqUI.set('pubOpen', ${!P.pub.open})">
          <b>公共参数</b><span class="sq-sub">${P.pub.assets.length} 个素材 · ${users}/${P.segs.length} 段在用 · 公共素材在每段里排在最前面</span>
          <span class="sq-grow"></span><span>${P.pub.open ? '收起 ▴' : '展开 ▾'}</span>
        </div>
        ${P.pub.open ? `
        <textarea class="sq-ta" rows="2" placeholder="公共提示词（可选）：加在每个「使用公共参数」段的提示词前面，例如人物外貌、画风" oninput="SeqUI.set('pubPrompt', this.value, true)">${H(P.pub.prompt)}</textarea>
        <div class="sq-assets">
          ${refs.map(r => assetChip(r, null, 'pub')).join('')}
          <button type="button" class="sq-add" onclick="SeqUI.addPub()">+ 素材</button>
        </div>
        <div class="sq-sub">公共音频/视频在每段里默认接着上一段用到的位置往后取，长度 = 该段时长；在段里点时间可单独改。</div>
        ${contLoraRow()}` : ''}
      </div>`;
  }

  // Local: a LoRA only the continued segments get (e.g. H3 Anti-Burn against "burn" building up clip after clip)
  function contLoraRow() {
    const cl = P.pub.contLora || { file: '', strength: 0.5 };
    const loras = (appStatus?.models?.available_loras || []).filter(l => l.role !== 'codecopsd' && l.role !== 'dwd_adapter');
    return `<div class="sq-row" title="只挂在接着上一段（或下一段）续写的段上，第一段和硬切的段不挂。用来压长视频越接越「烧」：脸部纹理越来越粗、画面越来越生硬。抗烧 LoRA 建议从 0.5 开始试">
          <span class="sq-sub" style="white-space:nowrap;">续写段额外 LoRA</span>
          <select class="sq-mini sq-lora-sel" style="flex:1;min-width:0;" onchange="SeqUI.set('contLoraFile', this.value, true)"><option value="">不挂</option>${loras.map(l => `<option value="${H(l.filename)}" ${cl.file === l.filename ? 'selected' : ''}>${H(l.filename)}</option>`).join('')}</select>
          <input type="number" class="sq-mini mono" style="width:64px;" step="0.05" value="${H(cl.strength ?? 0.5)}" title="强度" onchange="SeqUI.set('contLoraStr', this.value, true)" />
        </div>`;
  }

  function seamHtml(s, i) {
    const on = P.contEnabled && s.cont.on;
    const ins = `<button type="button" class="sq-seam-btn sq-ins" onclick="SeqUI.insertBridge('${s.id}')" title="在第 ${i} 段和第 ${i + 1} 段中间插一段过渡：开头接第 ${i} 段的结尾，结尾接第 ${i + 1} 段的开头">⊕ 插入过渡段</button>`;
    if (!P.contEnabled) return `<div class="sq-seam off"><span>✂ 硬切（段间承接总开关已关）</span>${ins}</div>`;
    const clipUp = (s.cont.dir === 'back' ? P.segs[i - 1] : s).type === 'clip';
    if (on && clipUp) return `<div class="sq-seam off"><span>✂ 硬切（导入的视频不会重画，接不了别的段）</span>${ins}</div>`;
    if (!on) return `<div class="sq-seam off"><button type="button" class="sq-seam-btn" onclick="SeqUI.cont('${s.id}','on',true)" title="点一下改成承接上一段">✂ 硬切 · 不承接上段</button>${ins}</div>`;
    const back = s.cont.dir === 'back';
    return `<div class="sq-seam ${back ? 'back' : ''}">
      <button type="button" class="sq-seam-btn on" onclick="SeqUI.cont('${s.id}','on',false)" title="点一下改成硬切">${back ? '⟲ 倒接' : '⛓ 承接上段'}</button>
      <select class="sq-mini" title="承接：第 ${i + 1} 段的开头接第 ${i} 段的结尾（第 ${i} 段先出）。倒接：第 ${i} 段的结尾接第 ${i + 1} 段的开头（第 ${i + 1} 段先出，第 ${i} 段倒着往前补）" onchange="SeqUI.cont('${s.id}','dir',this.value)">
        <option value="fwd" ${back ? '' : 'selected'}>第 ${i + 1} 段接第 ${i} 段 ↓</option>
        <option value="back" ${back ? 'selected' : ''}>第 ${i} 段倒接第 ${i + 1} 段 ↑</option>
      </select>
      <select class="sq-mini" title="${back ? '锁住下一段开头几帧放在上一段结尾' : '接上一段最后几帧'}（越多越连贯，但新内容越少）" onchange="SeqUI.cont('${s.id}','ctx',+this.value)">${CTX.map(n => `<option value="${n}" ${s.cont.ctx === n ? 'selected' : ''}>${n} 帧 · ${fmtS(n / FPS)}s</option>`).join('')}</select>
      <select class="sq-mini" title="引导：承接的帧原样锁住；引导+重绘：承接帧也轻微重画，接缝更自然" onchange="SeqUI.cont('${s.id}','mode',this.value)">
        <option value="guide" ${s.cont.mode === 'guide' ? 'selected' : ''}>原样锁住</option>
        <option value="redraw" ${s.cont.mode === 'redraw' ? 'selected' : ''}>锁住+轻重绘</option>
      </select>
      ${s.cont.mode === 'redraw' ? `<label class="sq-sub">重绘 <input type="number" class="sq-num" min="0.02" max="0.95" step="0.02" value="${s.cont.redraw}" onchange="SeqUI.cont('${s.id}','redraw',+this.value)" /></label>` : ''}
      <span class="sq-sub">声音也一起接上</span>
      ${ins}
    </div>`;
  }

  /** The seam from the last card back to the first one. */
  function loopHtml() {
    const z = P.segs.length - 1, s = P.segs[z];
    if (!loopOn(z)) return '';
    return `<div class="sq-seam back"><button type="button" class="sq-seam-btn on" onclick="SeqUI.loop('${s.id}','on',false)" title="点一下取消闭环">⟳ 闭环：第 ${z + 1} 段的结尾 → 第 1 段的开头</button>
      <select class="sq-mini" title="锁住第 1 段开头几帧放在这一段结尾（越多越连贯，但新内容越少）" onchange="SeqUI.loop('${s.id}','ctx',+this.value)">${CTX.map(n => `<option value="${n}" ${loopCtx(s) === n ? 'selected' : ''}>${n} 帧 · ${fmtS(n / FPS)}s</option>`).join('')}</select></div>`;
  }

  function frameSlot(seg, which, label, disabledText) {
    const f = seg[which];
    if (disabledText) return `<div class="sq-slot dis"><div class="sq-slot-l">${label}</div><div class="sq-sub">${disabledText}</div></div>`;
    if (f) return `<div class="sq-slot has" data-seg="${seg.id}" data-which="${which}"><img src="${H(f.url)}" onclick="previewBySrc('${H(f.url)}','${H(f.name || '')}')" title="点击放大" /><div class="sq-slot-l">${label}</div><button type="button" class="sq-x" onclick="SeqUI.frame('${seg.id}','${which}',null)">×</button></div>`;
    return `<div class="sq-slot" data-seg="${seg.id}" data-which="${which}" onclick="SeqUI.frame('${seg.id}','${which}')"><div class="sq-slot-l">${label}</div><div class="sq-sub">点击上传</div></div>`;
  }

  const mmss = (t) => { t = Math.max(0, Math.round(t)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
  // tela's HUD line → one short phrase; anything unrecognised (perf warnings, exit codes) keeps the last phrase
  let hudLast = { txt: '', frac: 0 };
  function hudInfo(txt) {
    const t = String(txt || '');
    const m = /step\s+(\d+)\s*\/\s*(\d+)/i.exec(t);
    if (m) hudLast = { txt: `采样 ${m[1]}/${m[2]} 步`, frac: 0.1 + 0.8 * (+m[1] / Math.max(1, +m[2])) };
    else if (/decode/i.test(t)) hudLast = { txt: '解码成视频', frac: 0.92 };
    else if (/encode|calibrate/i.test(t)) hudLast = { txt: '编码素材', frac: Math.max(hudLast.frac, 0.05) };
    else if (/loading|load\b/i.test(t) && !hudLast.txt) hudLast = { txt: '加载模型', frac: 0.02 };
    return hudLast;
  }
  const hudStep = (txt) => hudInfo(txt).txt;
  function liveChip(seg) {
    const e = live?.segs?.[seg.id];
    if (!e) return '';
    const ago = live.now - (live.updated || live.now);
    if (live.running) {
      if (e.state === 'running' && live.current !== seg.id) return '';
      if (e.state === 'running') return `<span class="sq-st run" title="正在生成这一段">⏳ 生成中 · ${hudStep(live.hud) || '准备'} · ${mmss(live.now - e.t0)}</span>`;
      if (e.state === 'queued') return `<span class="sq-st" title="这一轮会跑，排在后面">排队中</span>`;
      if (e.state === 'rendered') return `<span class="sq-st ok" title="这一轮刚生成完">✓ 本轮已出片 · ${mmss(e.secs || 0)}</span>`;
      if (e.state === 'cached') return `<span class="sq-st ok" title="参数没变，这一轮直接用缓存">✓ 用缓存</span>`;
      return '';
    }
    if (e.state === 'canceled' && ago < 3600) return `<span class="sq-st warn" title="这一轮被手动停止，这段没生成完">■ 已停止</span>`;
    if (e.state === 'error' && ago < 3600) return `<span class="sq-st bad" title="${H(live.error || '')}">✗ 这段出错了</span>`;
    return '';
  }
  function liveBar() {
    if (!live) return '';
    const segs = P.segs.filter(x => live.segs?.[x.id]);
    const busy = segs.filter(x => ['running', 'rendered', 'cached', 'queued'].includes(live.segs[x.id].state));
    const done = segs.filter(x => ['rendered', 'cached', 'skipped'].includes(live.segs[x.id].state)).length;
    const total = live.now - (live.started || live.now);
    if (live.running) {
      const cur = P.segs.findIndex(x => x.id === live.current);
      const stage = { join: '拼接各段', level: '接缝调色', bridge: '接缝补帧（RIFE）' }[live.stage];
      const what = stage ? `正在${stage}` : (cur >= 0 ? `第 ${cur + 1} 段生成中 · ${hudStep(live.hud) || '准备'}` : '准备中');
      const inSeg = cur >= 0 && live.segs[live.current]?.state === 'running' ? hudInfo(live.hud).frac : 0;
      const pct = segs.length ? Math.round(100 * (stage ? 0.97 : (done + inSeg) / segs.length)) : 0;
      return `<div class="sq-live"><span>▶ ${what}</span><span class="sq-grow"></span><span>${done}/${segs.length} 段完成 · 已用 ${mmss(total)}</span><div class="sq-live-bar"><i style="width:${pct}%"></i></div></div>`;
    }
    if (live.updated && live.now - live.updated < 120) {
      if (live.error === 'canceled') return `<div class="sq-live">■ 这一轮已手动停止（已完成的段都存进缓存了，下次直接用）</div>`;
      if (live.stage === 'error') return `<div class="sq-live bad" title="${H(live.error || '')}">✗ 这一轮没跑完：${H(live.error === 'interrupted' ? '任务被中断（Studio 重启或崩溃）' : (live.error || '').slice(0, 80))}</div>`;
      return `<div class="sq-live ok">✓ 这一轮完成：${H(live.final || '')}（${busy.length} 段 · 用时 ${mmss((live.updated || 0) - (live.started || 0))}）</div>`;
    }
    return '';
  }
  function paintLive() {
    const el = box(); if (!el) return;
    const bar = el.querySelector('.sq-live-slot'); if (bar) bar.innerHTML = liveBar();
    P.segs.forEach(seg => { const c = el.querySelector(`.sq-card[data-id="${seg.id}"] .sq-st`); if (c) c.outerHTML = statusChip(seg); });
    paintTree();
  }

  function statusChip(seg) {
    const lc = liveChip(seg);
    if (lc) return lc;
    const sig = sigOf(seg);
    if (seg.reroll) return `<span class="sq-st warn" title="下次运行会换个种子再出一版">待再抽</span>`;
    const si = P.segs.indexOf(seg);
    if (chainStale(seg, si)) return `<span class="sq-st warn" title="上一段的主线换了版本，本段要重跑才能接上">需重跑</span>`;
    if (seg.out && seg.lastSig && seg.lastSig === sig) return `<span class="sq-st ok" title="上次出片的参数和现在一样">已出片</span>`;
    if (seg.out && !seg.lastSig) return `<span class="sq-st ok" title="有上次的成片；参数没变的话运行时会直接用缓存">已出片</span>`;
    if (seg.out) return `<span class="sq-st warn" title="改过参数，勾选运行后会重跑">参数已改</span>`;
    return `<span class="sq-st">未出片</span>`;
  }

  function cardHtml(s, i) {
    const n = i + 1;
    const cont = contFwd(i);
    const bwd = contBack(i);
    const nx = bwd ? P.segs[i + 1] : null;
    const fr = frames(s.seconds);
    const refs = refsOf(s);
    const bad = badTags(s);
    const loras = (appStatus?.models?.available_loras || []).filter(l => l.role !== 'codecopsd' && l.role !== 'dwd_adapter');
    const rms = appStatus?.models?.available_refmods || [];
    const audios = [...(s.usePublic ? P.pub.assets : []), ...s.assets].filter(a => a.kind === 'audio');
    const head = `
      <div class="sq-card-h">
        <span class="sq-drag" draggable="true" ondragstart="SeqUI.dragStart(event,'${s.id}')" title="拖动排序">⋮⋮</span>
        <b>第 ${n} 段</b><input class="sq-segname" value="${H(s.name || '')}" placeholder="起个名" maxlength="40" title="给这一段起个名字，树上也会显示（不影响出片）" onchange="SeqUI.nameSeg('${s.id}',this.value)" />
        ${loopOn(i) ? '<span class="sq-badge" title="结尾接第 1 段的开头，整片可以循环播放">闭环</span>' : ''}${cont && bwd ? `<span class="sq-badge" title="开头接第 ${n - 1} 段的结尾，结尾接第 ${n + 1} 段的开头；那两段都出片后才出这一段">过渡段</span>` : ''}
        ${statusChip(s)}
        <span class="sq-grow"></span>
        ${s.type === 'clip' ? '' : `<label class="sq-chk" title="勾选：这次生成会跑这一段（参数没变用缓存）"><input type="checkbox" ${s.run ? 'checked' : ''} onchange="SeqUI.seg('${s.id}','run',this.checked)" /> 运行</label>
        <button type="button" class="sq-ico" title="只跑这一段（其它段用上次的成片拼接）" onclick="SeqUI.runOnly('${s.id}')">▶</button>`}
        <button type="button" class="sq-ico" title="复制这一段" onclick="SeqUI.dup('${s.id}')">⧉</button>
        <button type="button" class="sq-ico" title="删除这一段" onclick="SeqUI.del('${s.id}')">🗑</button>
        <button type="button" class="sq-ico" title="${s.collapsed ? '展开' : '折叠'}" onclick="SeqUI.seg('${s.id}','collapsed',${!s.collapsed})">${s.collapsed ? '▾' : '▴'}</button>
      </div>
      ${s.type === 'clip' ? '' : `<div class="sq-card-h2">
        <div class="seg sq-types">${TYPES.map(t => `<button type="button" class="seg-item ${s.type === t.v ? 'active' : ''}" title="${t.tip}" onclick="SeqUI.seg('${s.id}','type','${t.v}')">${t.label}</button>`).join('')}</div>
        <label class="sq-sub" title="H3 帧数按 17k+5 对齐">时长 <input type="number" class="sq-num" min="1" max="30" step="0.5" value="${s.seconds}" onchange="SeqUI.seg('${s.id}','seconds',+this.value)" /> 秒 <span class="mono">→ ${fr} 帧${cont ? ` + 承接 ${s.cont.ctx}` : ''}${bwd ? ` + 倒接 ${nx.cont.ctx}` : ''}${loopOn(i) ? ` + 闭环 ${loopCtx(s)}` : ''}</span></label>
      </div>`}`;
    if (s.type === 'clip') {
      const c = s.clip || {};
      return `<div class="sq-card ${s.collapsed ? 'collapsed' : ''}" data-id="${s.id}" ondragover="SeqUI.dragOver(event)" ondrop="SeqUI.drop(event,'${s.id}')">${head}
        <div class="sq-row"><span class="sq-badge">导入的视频</span><span class="sq-sub sq-clipname" title="${H(c.name || '')}">${H(c.name || '')}</span><span class="sq-sub mono" data-i18n-skip>${fmtS(c.start || 0)}–${fmtS(c.end ?? c.dur)}s</span>
          ${clipBusy[s.id] ? '<span class="sq-sub">正在转成工程的尺寸和帧率…</span>' : `<button type="button" class="sq-add" onclick="SeqUI.trimClip('${s.id}')" title="选用这个视频的哪一段；会按工程的画面尺寸裁满，不留黑边">✂ 裁切</button>`}</div>
        ${!s.collapsed && s.out ? `<div class="sq-body">${outHtml(s, i)}</div>` : ''}</div>`;
    }
    if (s.collapsed) {
      return `<div class="sq-card collapsed" data-id="${s.id}" ondragover="SeqUI.dragOver(event)" ondrop="SeqUI.drop(event,'${s.id}')">${head}<div class="sq-sub sq-peek">${H((s.prompt || '（还没写提示词）').slice(0, 90))}</div></div>`;
    }
    const showFirst = s.type === 'i2v' || s.type === 'fl2v';
    const showLast = s.type === 'fl2v';
    const frameRow = (showFirst || showLast) ? `<div class="sq-frames">
        ${showFirst ? frameSlot(s, 'first', '首帧', cont ? `开头由上一段最后 ${s.cont.ctx} 帧接上，不用首帧` : (bwd ? '倒接段不用首帧（结尾锁着下一段的开头）' : '')) : ''}
        ${showLast ? frameSlot(s, 'last', '尾帧', loopOn(i) ? '结尾接回第 1 段的开头，不用尾帧' : bwd ? `结尾由第 ${n + 1} 段开头 ${nx.cont.ctx} 帧接上，不用尾帧` : '') : ''}
      </div>` : '';
    const lockSel = s.audio.mode === 'lock' ? `
        <select class="sq-mini" onchange="SeqUI.audio('${s.id}','src',this.value)">
          <option value="">选择驱动音频…</option>
          ${audios.map(a => `<option value="${a.id}" ${s.audio.src === a.id ? 'selected' : ''}>${H(a.name)}${P.pub.assets.includes(a) ? '（公共）' : ''}</option>`).join('')}
        </select>
        ${s.audio.src ? `<button type="button" class="btn btn-sm" onclick="SeqUI.trim('${P.pub.assets.some(a => a.id === s.audio.src) ? 'pub' : 'seg'}','${s.audio.src}','${s.id}')">播放/裁切</button>` : ''}
        <button type="button" class="btn btn-sm" onclick="SeqUI.addAudio('${s.id}')">+ 上传音频</button>` : '';
    const ov = s.ov || {};
    return `<div class="sq-card" data-id="${s.id}" ondragover="SeqUI.dragOver(event)" ondrop="SeqUI.drop(event,'${s.id}')">
      ${head}
      <div class="sq-body">
        <div class="sq-row">
          <label class="sq-chk" title="关掉：本段不用公共提示词和公共素材，素材编号也不给公共素材留位置"><input type="checkbox" ${s.usePublic ? 'checked' : ''} onchange="SeqUI.seg('${s.id}','usePublic',this.checked)" /> 使用公共参数</label>
          ${s.usePublic && P.pub.prompt ? `<span class="sq-sub" title="${H(P.pub.prompt)}">（会加上公共提示词）</span>` : ''}
        </div>
        <textarea class="sq-ta" rows="3" data-seg="${s.id}" placeholder="第 ${n} 段画面与声音描述。输入 @ 可插入素材编号" oninput="SeqUI.prompt('${s.id}', this)" onkeydown="SeqUI.promptKey(event,'${s.id}')">${H(s.prompt)}</textarea>
        <div class="sq-row sq-ai">
          <button type="button" class="sq-add" ${aiBusy[s.id] ? 'disabled' : ''} onclick="SeqUI.ai('${s.id}')" title="用「设置」里的大模型，按本段的类型和素材写成 H3 提示词（会替换上面的文字，可以还原）">${aiBusy[s.id] ? '写词中…' : '✨ AI 写词'}</button>
          <button type="button" class="sq-add" onclick="telaInsertDialog(this.closest('.sq-card').querySelector('textarea.sq-ta[data-seg]'))" title="插入一句台词：(S1) says: <d>[Chinese] …</d>，再点一次换下一个说话人">+ 台词</button>
          <span class="sq-sub">${H(aiRequest(s, i).label || '')}</span>
          ${s.aiPrev != null && !aiBusy[s.id] ? `<button type="button" class="sq-add" onclick="SeqUI.aiUndo('${s.id}')" title="换回 AI 写词前的文字">↶ 还原</button>` : ''}
        </div>
        ${bad.length ? `<div class="sq-warn">提示词里的 ${bad.map(H).join('、')} 没有对应的素材</div>` : ''}
        ${frameRow}
        <div class="sq-assets">
          ${refs.map(r => assetChip(r, s, r.pub ? 'pub' : 'seg')).join('')}
          <button type="button" class="sq-add" onclick="SeqUI.addOwn('${s.id}')">+ 本段素材</button>
          ${s.type !== 'r2v' && refs.length ? `<span class="sq-sub">非「多参考」段也会把这些素材作为参考送进去</span>` : ''}
        </div>
        <div class="sq-row">
          <span class="sq-lbl">声音</span>
          <div class="seg sq-types">
            ${[['generate', 'AI 生成'], ['lock', '锁定音频驱动'], ['mute', '静音']].map(([v, l]) => `<button type="button" class="seg-item ${s.audio.mode === v ? 'active' : ''}" onclick="SeqUI.audio('${s.id}','mode','${v}')">${l}</button>`).join('')}
          </div>
          ${lockSel}
        </div>
        ${s.audio.mode === 'lock' && cont ? `<div class="sq-sub">承接段：开头 ${fmtS(s.cont.ctx / FPS)}s 用上一段的尾音，之后接驱动音频（从裁切起点开始）。</div>` : ''}
        ${s.audio.mode === 'lock' && bwd ? `<div class="sq-sub">倒接段：先放驱动音频（从裁切起点开始），最后 ${fmtS(nx.cont.ctx / FPS)}s 是下一段开头的声音。</div>` : ''}
        <div class="sq-row">
          <span class="sq-lbl">RefMod</span>
          ${(s.refmods || []).map((rm, k) => `<span class="sq-rm">${H(rm.name)} <input type="number" class="sq-num" min="0" max="1" step="0.05" value="${rm.strength}" title="强度" onchange="SeqUI.refmod('${s.id}',${k},'strength',+this.value)" /><button type="button" class="sq-x" onclick="SeqUI.refmod('${s.id}',${k},'del')">×</button></span>`).join('')}
          <select class="sq-mini" onchange="SeqUI.refmod('${s.id}',-1,'add',this.value);this.value=''">
            <option value="">${rms.length ? '+ 添加 RefMod' : '没有已编译的 RefMod'}</option>
            ${rms.map(r => `<option value="${H(r.name)}">${H(r.name)}</option>`).join('')}
          </select>
        </div>
        <details class="sq-adv" ${s.advOpen ? 'open' : ''} ontoggle="SeqUI.segQuiet('${s.id}','advOpen',this.open)">
          <summary>本段单独设置（留空 = 跟随全局）${Object.keys(ov).filter(k => ov[k] !== '' && ov[k] != null).length || s.neg || s.upscaleOff ? ' · 已改' : ''}</summary>
          <div class="sq-grid">
            <div class="sq-loras">
              <div class="sq-lora-row"><span class="sq-lbl">LoRA</span>
                <select class="sq-mini sq-lora-sel" onchange="SeqUI.ov('${s.id}','lora',this.value)"><option value="">跟随全局</option><option value="none" ${ov.lora === 'none' ? 'selected' : ''}>不用 LoRA</option>${loras.map(l => `<option value="${H(l.filename)}" ${ov.lora === l.filename ? 'selected' : ''}>${H(l.filename)}</option>`).join('')}</select>
                <input type="number" class="sq-num" step="0.05" value="${ov.lora_strength ?? ''}" placeholder="强度" title="强度" onchange="SeqUI.ov('${s.id}','lora_strength',this.value)" /></div>
              ${ov.lora === 'none' ? '' : (ov.extra_loras || []).map((x, k) => `<div class="sq-lora-row"><span class="sq-lbl">+ ${k + 2}</span>
                <select class="sq-mini sq-lora-sel" onchange="SeqUI.lora('${s.id}',${k},'file',this.value)"><option value="">（选一个 LoRA）</option>${loras.map(l => `<option value="${H(l.filename)}" ${x.file === l.filename ? 'selected' : ''}>${H(l.filename)}</option>`).join('')}</select>
                <input type="number" class="sq-num" step="0.05" value="${x.strength ?? 1}" title="强度" onchange="SeqUI.lora('${s.id}',${k},'strength',this.value)" />
                <button type="button" class="sq-x" title="去掉" onclick="SeqUI.lora('${s.id}',${k},'del')">×</button></div>`).join('')}
              ${ov.lora === 'none' ? '' : `<button type="button" class="sq-add" onclick="SeqUI.lora('${s.id}',-1,'add')">+ 加 LoRA</button>
              <span class="sq-sub">${(ov.extra_loras || []).length ? '本段的附加 LoRA 替换全局的附加 LoRA' : '不加就沿用全局的附加 LoRA'}</span>`}
            </div>
            <label>步数 <input type="number" class="sq-num" value="${ov.steps ?? ''}" onchange="SeqUI.ov('${s.id}','steps',this.value)" /></label>
            <label>CFG <input type="number" class="sq-num" step="0.1" value="${ov.cfg ?? ''}" onchange="SeqUI.ov('${s.id}','cfg',this.value)" /></label>
            <label>shift <input class="sq-txt" value="${H(ov.shift ?? '')}" onchange="SeqUI.ov('${s.id}','shift',this.value)" /></label>
            <label>knots <input class="sq-txt" value="${H(ov.knots ?? '')}" onchange="SeqUI.ov('${s.id}','knots',this.value)" /></label>
            <label>种子 <input type="number" class="sq-num" value="${ov.seed ?? ''}" placeholder="全局" onchange="SeqUI.ov('${s.id}','seed',this.value)" /></label>
            <label class="sq-chk"><input type="checkbox" ${s.upscaleOff ? 'checked' : ''} onchange="SeqUI.seg('${s.id}','upscaleOff',this.checked)" /> 本段不超分</label>
          </div>
          <textarea class="sq-ta" rows="2" placeholder="本段负面提示词（CFG>1 才生效；留空用全局）" oninput="SeqUI.segQuiet('${s.id}','neg',this.value)">${H(s.neg)}</textarea>
        </details>
        ${s.out ? outHtml(s, i) : ''}
      </div>
    </div>`;
  }

  // ------------------------------------------------------------------ versions (每次出片都保留，可切主线)
  const viewTake = {};   // segment id → take key being previewed (not necessarily the main line)
  function fmtTime(sec) {
    const d = new Date((sec || 0) * 1000);
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  /** A continued segment whose main-line version was made from another version of the previous segment. */
  /** The versions a version was made from: [{key, sid, no, dir, gone}] (old versions recorded one, as prev_*). */
  function tSrcs(t) {
    if (!t) return [];
    if (Array.isArray(t.srcs) && t.srcs.length) return t.srcs;
    return t.prev_key ? [{ key: t.prev_key, sid: t.prev_sid, no: t.prev_no, gone: !!t.prev_gone }] : [];
  }
  /** The neighbours card i hangs on now: the previous card (↓ seam) and/or the next one (↑ seam). */
  function needSrcs(i) {
    return [contFwd(i) ? P.segs[i - 1] : null, contBack(i) ? P.segs[i + 1] : loopOn(i) ? P.segs[0] : null].filter(Boolean);
  }
  /** The name other versions know this one by: a version with a moment redrawn stands in for the one it was made from. */
  const nameOf = t => t?.like || t?.key;
  /** The frame a version is cut at for the next segment to continue from (null = its own end). */
  function effOut(t) {
    if (!t || t.out_f == null || t.locks?.[1] || !t.span || !t.span0) return null;
    return t.span[1] < t.span0[1] ? t.span[1] : null;
  }
  /** 出入点 line under the thumbnail; the points themselves are set in the frame editor (openEditor). */
  function trimHtml(s, t) {
    if (!t || !t.span0) return '';
    const sp = t.span || t.span0, cut = sp[0] !== t.span0[0] || sp[1] !== t.span0[1];
    return `<span class="sq-sub">出入点：${cut ? `第 ${sp[0] + 1}–${sp[1]} 帧（原本第 ${t.span0[0] + 1}–${t.span0[1]} 帧）` : '用整段'} · ${fmtS((sp[1] - sp[0]) / FPS)} 秒</span>`;
  }
  /** The main version of card i was not made from the current main versions of the cards it hangs on. */
  function chainStale(s, i) {
    if (!s.out) return false;
    const t = (s.out.takes || []).find(x => x.key === s.out.active);
    const have = tSrcs(t);
    if (!t || !have.length) return false;  // unknown (made before sources were recorded)
    return needSrcs(i).some(nb => {
      const x = have.find(h => h.sid === nb.id);
      if (!x || x.gone || x.key !== nameOf(mainTake(nb))) return true;
      // the version is right, but its out point moved since this one was made from it
      return x.dir === 'prev' && (x.out ?? null) !== effOut((nb.out.takes || []).find(k => k.key === nb.out.active));
    });
  }
  /** Which versions of which segments a version continues from, and whether that still holds. */
  function lineage(t) {
    const list = tSrcs(t);
    if (!list.length) return null;
    const selfIdx = P.segs.findIndex(x => x.out?.takes?.some(k => k.key === t.key));
    const parts = list.map(x => {
      const j = P.segs.findIndex(sg => sg.id === x.sid);
      const seg = j >= 0 ? `第 ${j + 1} 段` : '相邻段';
      const no = x.no ? `#${x.no}` : '某个版本';
      const verb = x.dir ? (x.dir === 'next' ? '倒接' : '接自') : j >= 0 && selfIdx >= 0 && j > selfIdx ? '倒接' : '接自';
      // the seam was changed since (hard cut / other direction / cards moved): history only, nothing to warn about
      const linked = selfIdx < 0 || j < 0 || (j === selfIdx - 1 && contFwd(selfIdx)) || (j === selfIdx + 1 && contBack(selfIdx)) || (j === 0 && loopOn(selfIdx));
      if (!linked) return { short: no, warn: false, txt: `当初${verb}${seg} ${no}（现在已经不接它了）` };
      if (x.gone) return { short: no + '已删', warn: true, txt: `${verb}${seg} ${no}（这个版本已删除，接缝对不上了，建议重跑）` };
      const mainKey = P.segs[j]?.out?.active;
      if (mainKey && nameOf(mainTake(P.segs[j])) !== x.key) {
        const mainNo = (P.segs[j].out.takes || []).find(k => k.key === mainKey)?.n;
        return { short: no, warn: true, txt: `${verb}${seg} ${no}，但${seg}主线现在是 #${mainNo ?? '?'}，要重跑才接得上` };
      }
      return { short: no, warn: false, txt: `${verb}${seg} ${no}${mainKey ? '（主线）' : ''}${verb === '倒接' ? '：本段结尾接它的开头' : ''}` };
    });
    // a seam turned on after this version was made: it does not hang on that neighbour yet
    if (selfIdx >= 0) needSrcs(selfIdx).forEach(nb => {
      if (!list.some(x => x.sid === nb.id)) parts.push({ short: '', warn: true, txt: `还没接第 ${P.segs.indexOf(nb) + 1} 段（接缝是后来设的），要重跑` });
    });
    return { short: parts.map(p => p.short).filter(Boolean).join('·'), warn: parts.some(p => p.warn), txt: parts.map(p => p.txt).join('；') };
  }
  /** Versions (any card of any route) made by continuing from one of `keys`, recursively: [{seg, i, t, rid}]. */
  function childrenOf(keys) {
    const out = [], seen = new Set(keys);
    const cards = allCards();
    let front = new Set(keys);
    while (front.size) {
      const nxt = new Set();
      cards.forEach(({ seg, i, rid }) => takesOf(seg).forEach(t => {
        if (!seen.has(t.key) && tSrcs(t).some(x => front.has(x.key))) { seen.add(t.key); nxt.add(t.key); out.push({ seg, i, t, rid }); }
      }));
      front = nxt;
    }
    return out;
  }
  function listTakes(items) {
    const by = new Map();
    items.forEach(({ i, t, rid }) => { const k = (rid === P.rid ? 0 : P.routes.findIndex(r => r.id === rid) + 1) * 1000 + i; if (!by.has(k)) by.set(k, { i, rid, ns: [] }); by.get(k).ns.push('#' + t.n); });
    return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([, { i, rid, ns }]) => (rid === P.rid ? '' : `「${P.routes.find(r => r.id === rid)?.name || ''}」`) + `第 ${i + 1} 段 ${ns.join('、')}`).join('；');
  }
  /** Small dialog with several answers; resolves with the chosen value (null = closed). */
  function askChoice(title, html, buttons) {
    return new Promise(resolve => {
      const ov = document.createElement('div');
      ov.className = 'sq-modal';
      ov.innerHTML = `<div class="sq-modal-in sq-ask">
        <div class="sq-modal-h"><b>${H(title)}</b></div><div class="sq-ask-body">${html}</div>
        <div class="sq-row"><span class="sq-grow"></span>${buttons.map((b, k) => `<button type="button" class="btn btn-sm ${b.cls || ''}" data-k="${k}">${H(b.label)}</button>`).join('')}</div></div>`;
      const done = v => { ov.remove(); resolve(v); };
      ov.addEventListener('click', e => { const k = e.target?.dataset?.k; if (k != null) done(buttons[+k].value); else if (e.target === ov) done(null); });
      document.body.appendChild(ov);
    });
  }
  /** Where a redrawn version came from, for its tooltip. */
  const redoText = t => (!t.redo ? '' : t.redo.whole ? ` · 精修自 #${t.redo.from}` : ` · 重拍自 #${t.redo.from}`);
  function outHtml(s, i) {
    const takes = s.out.takes || [];
    const act = s.out.active;
    const showKey = viewTake[s.id] && takes.some(t => t.key === viewTake[s.id]) ? viewTake[s.id] : act;
    const shown = takes.find(t => t.key === showKey) || s.out;
    const src = shown.body_url || shown.raw_url;
    const isMain = showKey === act;
    const chips = takes.map(t => {
      const ln = lineage(t);
      return `<button type="button" class="sq-take ${t.key === act ? 'main' : ''} ${t.key === showKey ? 'view' : ''} ${ln?.warn ? 'stale' : ''}"
        onclick="SeqUI.viewTake('${s.id}','${H(t.key)}')" title="${fmtTime(t.at)}${t.seed != null ? ' · 种子 ' + t.seed : ''}${t.reroll ? ' · 再抽' : ''}${redoText(t)}${t.key === act ? ' · 主线' : ''}${ln ? ' · ' + H(ln.txt) : ''}">#${t.n}${t.key === act ? ' ★' : ''}${P.stars[t.key] ? ' ♥' : ''}${ln && ln.short ? `<small class="sq-take-from"> ←${H(ln.short)}</small>` : ''}<span class="sq-take-x" title="删除这个版本" onclick="event.stopPropagation();SeqUI.delTake('${s.id}','${H(t.key)}')">✕</span></button>`;
    }).join('');
    const shownT = takes.find(t => t.key === showKey);
    const ln = lineage(shownT);
    const unknownFrom = !ln && shownT && (contFwd(i) || contBack(i)) && shownT.prev_key == null && !shownT.srcs;
    const kids = shownT ? childrenOf([nameOf(shownT)]).filter(c => tSrcs(c.t).some(x => x.key === nameOf(shownT))) : [];
    return `<div class="sq-out">
        <div class="sq-thumb" onclick="SeqUI.editTake('${s.id}','${H(showKey || '')}')" title="点开大窗口：逐帧看、设入点和出点">
          <video src="${H(src)}${shownT?.span ? '?v=' + shownT.span.join('-') : ''}" preload="metadata" muted playsinline tabindex="-1"></video><span>▶ 逐帧剪</span></div>
        <div class="sq-takes">
          ${takes.length ? `<span class="sq-lbl">版本</span>${chips}` : ''}
          ${takes.length > 1 && !isMain ? `<button type="button" class="btn btn-sm btn-blue" onclick="SeqUI.pickTake('${s.id}','${H(showKey)}')">设为主线</button>` : ''}
          ${s.type === 'clip' ? '' : `<button type="button" class="btn btn-sm ${s.reroll ? 'btn-blue' : ''}" onclick="SeqUI.reroll('${s.id}')" title="参数不变，换个种子再出一版（旧版本都保留，可以随时切回来）">${s.reroll ? '✓ 下次运行再抽一次' : '🎲 再抽一次'}</button>`}
          ${showKey ? `<button type="button" class="btn btn-sm ${P.stars[showKey] ? 'sq-hearted' : ''}" onclick="SeqUI.star('${H(showKey)}')" title="给这个版本做个记号；故事板树谱上可以只看收藏的">${P.stars[showKey] ? '♥ 已收藏' : '♡ 收藏'}</button>` : ''}
        </div>
        ${trimHtml(s, shownT)}
        <span class="sq-sub">${isMain ? '主线' : `正在看 #${(takes.find(t => t.key === showKey) || {}).n} · 不是主线`}${shown.ctx ? `（已去掉开头 ${shown.ctx} 帧承接部分）` : ''}</span>
        ${ln ? `<span class="sq-sub sq-from ${ln.warn ? 'sq-warn' : ''}">↖ ${H(ln.txt)}</span>` : ''}
        ${unknownFrom ? `<span class="sq-sub sq-from">↖ 接自上一段哪个版本：不清楚（旧版本没有记录）</span>` : ''}
        ${kids.length ? `<span class="sq-sub sq-from">↘ ${H(listTakes(kids))} 是接着这个版本出的</span>` : ''}
      </div>`;
  }

  // ------------------------------------------------------------------ signature (for 已出片/参数已改)
  /** What a version remembers of its card, so switching to it brings its prompt/settings back. */
  const SNAP_KEYS = ['clip', 'loop', 'type', 'seconds', 'prompt', 'neg', 'usePublic', 'first', 'last', 'assets', 'pubTrim', 'audio', 'refmods', 'ov', 'upscaleOff', 'cont'];
  function snapOf(seg) {
    const o = {};
    SNAP_KEYS.forEach(k => { o[k] = JSON.parse(JSON.stringify(seg[k] ?? null)); });
    return o;
  }
  /** Neighbour pairs (above id + card id) before cards are deleted / moved. */
  function seamPairs() { return new Set(P.segs.slice(1).map((s, k) => P.segs[k].id + '>' + s.id)); }
  /** Seams between cards that were not neighbours before become hard cuts (never silently join unrelated clips). */
  function cutNewSeams(pairs) {
    const cut = [];
    P.segs.forEach((s, i) => {
      if (i > 0 && s.cont.on && !pairs.has(P.segs[i - 1].id + '>' + s.id)) { s.cont.on = false; cut.push(`${i}/${i + 1}`); }
    });
    if (cut.length) toast(`第 ${cut.join('、')} 段之间原来不相邻，接缝先改成硬切，需要的话再打开`);
  }
  function sigLinks(idx, seg, prev) {
    const f = contFwd(idx) ? [seg.cont, prev?.lastSig] : null;
    const b = contBack(idx) ? ['back', P.segs[idx + 1].cont, P.segs[idx + 1].lastSig] : null;
    if (loopOn(idx)) return [f, ['loop', loopCtx(seg), P.segs[0].lastSig]];
    return f && b ? [f, b] : (f || b || 0);
  }
  function sigOf(seg) {
    const idx = P.segs.indexOf(seg);
    const prev = idx > 0 ? P.segs[idx - 1] : null;
    if (seg.type === 'clip') return JSON.stringify(['clip', seg.clip?.path, seg.clip?.start || 0, seg.clip?.end ?? null]);
    return JSON.stringify([seg.type, seg.seconds, seg.prompt, seg.neg, seg.usePublic, seg.usePublic ? P.pub.prompt : '',
      seg.first?.path, seg.last?.path, refsOf(seg).map(r => [r.a.path, r.a.size, r.pub ? seg.pubTrim[r.a.id] : [r.a.start, r.a.end]]),
      seg.audio, seg.refmods, seg.ov, seg.upscaleOff, sigLinks(idx, seg, prev)]);
  }

  // ------------------------------------------------------------------ trim modal (F2/F5)
  function findAsset(ctx, id, segId) {
    if (ctx === 'pub') return P.pub.assets.find(a => a.id === id);
    const s = segById(segId);
    if (ctx === 'clip') return s?.clip;
    return s ? s.assets.find(a => a.id === id) : null;
  }
  function openTrim(ctx, id, segId) {
    const a = findAsset(ctx, id, segId);
    if (!a) return;
    const seg = segId ? segById(segId) : null;
    const isPubInSeg = ctx === 'pub' && seg;
    const cur = isPubInSeg ? (seg.pubTrim[id] || { start: 0, end: a.dur }) : { start: a.start || 0, end: a.end };
    const dur = Number(a.dur) || 0;
    let st = Number(cur.start) || 0;
    let en = cur.end == null ? dur : Number(cur.end);
    const ov = document.createElement('div');
    ov.className = 'sq-modal';
    const tag = a.kind === 'video' ? 'video' : 'audio';
    const title = isPubInSeg ? `第 ${P.segs.indexOf(seg) + 1} 段使用「${a.name}」的哪一部分` : (ctx === 'pub' ? `公共素材「${a.name}」（只播放；每段用哪部分在段里裁）` : `裁切「${a.name}」`);
    const canTrim = !(ctx === 'pub' && !seg);
    ov.innerHTML = `<div class="sq-modal-in" onclick="event.stopPropagation()">
      <div class="sq-modal-h"><b>${H(title)}</b><span class="sq-grow"></span><button type="button" class="btn btn-sm" data-act="close">关闭</button></div>
      <${tag} src="${H(a.url)}" controls preload="auto" class="sq-media"></${tag}>
      ${canTrim ? `<div class="sq-bar"><div class="sq-bar-sel"></div><input type="range" class="sq-r a" min="0" max="${dur}" step="0.01" value="${st}" /><input type="range" class="sq-r b" min="0" max="${dur}" step="0.01" value="${en}" /></div>
      <div class="sq-row">
        <label>起点 <input type="number" class="sq-num st" step="0.01" min="0" max="${dur}" value="${fmtS(st)}" /> s</label>
        <label>终点 <input type="number" class="sq-num en" step="0.01" min="0" max="${dur}" value="${fmtS(en)}" /> s</label>
        <span class="sq-sub len"></span><span class="sq-grow"></span>
        <button type="button" class="btn btn-sm" data-act="play">▶ 播放选段</button>
        ${isPubInSeg ? `<button type="button" class="btn btn-sm" data-act="auto" title="恢复：接着上一段用到的位置往后取">恢复自动</button>` : ''}
        <button type="button" class="btn btn-sm btn-blue" data-act="ok">确定</button>
      </div>
      ${isPubInSeg ? `<div class="sq-sub">${seg.pubTrim[id]?.manual ? '已手动设置，后面的段会接着这里的终点往后取。' : '当前是自动：接着上一段的终点往后取，长度 = 本段时长。'}</div>` : ''}` : ''}
    </div>`;
    document.body.appendChild(ov);
    const media = ov.querySelector('.sq-media');
    const close = () => { media.pause(); ov.remove(); };
    ov.addEventListener('click', close);
    ov.querySelector('[data-act=close]').onclick = close;
    if (!canTrim) return;
    const ra = ov.querySelector('.sq-r.a'), rb = ov.querySelector('.sq-r.b');
    const ia = ov.querySelector('.st'), ib = ov.querySelector('.en');
    const sel = ov.querySelector('.sq-bar-sel'), len = ov.querySelector('.len');
    const sync = (from) => {
      if (from === 'r') { st = +ra.value; en = +rb.value; }
      if (from === 'i') { st = +ia.value; en = +ib.value; }
      st = Math.max(0, Math.min(st, dur)); en = Math.max(0, Math.min(en, dur));
      if (en < st + 0.05) { if (from === 'r' && document.activeElement === ra) st = Math.max(0, en - 0.05); else en = Math.min(dur, st + 0.05); }
      ra.value = st; rb.value = en; ia.value = fmtS(st); ib.value = fmtS(en);
      const pa = dur ? st / dur * 100 : 0, pb = dur ? en / dur * 100 : 100;
      sel.style.left = pa + '%'; sel.style.width = Math.max(0, pb - pa) + '%';
      len.textContent = `选中 ${fmtS(en - st)} 秒` + (seg && ctx !== 'clip' ? `（本段 ${fmtS(seg.seconds)} 秒）` : '');
    };
    [ra, rb].forEach(r => r.addEventListener('input', () => { sync('r'); media.currentTime = r === ra ? st : Math.max(st, en - 1); }));
    [ia, ib].forEach(r => r.addEventListener('change', () => sync('i')));
    sync();
    let stopAt = null;
    media.addEventListener('timeupdate', () => { if (stopAt != null && media.currentTime >= stopAt) { media.pause(); stopAt = null; } });
    ov.querySelector('[data-act=play]').onclick = () => { media.currentTime = st; stopAt = en; media.play(); };
    const auto = ov.querySelector('[data-act=auto]');
    if (auto) auto.onclick = () => { delete seg.pubTrim[id]; close(); save(); render(); };
    ov.querySelector('[data-act=ok]').onclick = () => {
      if (isPubInSeg) seg.pubTrim[id] = { start: +st.toFixed(3), end: +en.toFixed(3), manual: true };
      else { a.start = +st.toFixed(3); a.end = en >= dur - 0.01 ? null : +en.toFixed(3); }
      close(); save(); render();
      if (ctx === 'clip') importClip(seg);
    };
  }

  // ------------------------------------------------------------------ routes (故事板树谱: several ways through the cards)
  let outs = {};          // card id -> its entry from /api/seq/status, also for cards of other routes
  let switching = false;  // a route change is being applied
  const clone = o => JSON.parse(JSON.stringify(o));
  const segsOf = r => (r.id === P.rid ? P.segs : r.segs);
  const curRoute = () => P.routes.find(r => r.id === P.rid);
  const outOf = s => s.out || outs[s.id] || null;
  const takesOf = s => outOf(s)?.takes || [];
  const mainTake = s => { const o = outOf(s); return (o?.takes || []).find(t => t.key === o.active) || null; };
  /** The version card s shows on route r (the current route's are the main versions; a deleted one falls back). */
  const routeTake = (r, s) => (r.id !== P.rid && takesOf(s).find(t => t.key === r.active?.[s.id])) || mainTake(s);
  /** Every card once, with its place: on the current route if it is there, else on the first route that has it. */
  function allCards() {
    const seen = new Set(), out = [];
    [curRoute(), ...P.routes.filter(r => r.id !== P.rid)].forEach(r => segsOf(r).forEach((seg, i) => {
      if (!seen.has(seg.id)) { seen.add(seg.id); out.push({ seg, i, rid: r.id }); }
    }));
    return out;
  }
  const bare = s => { const c = clone(s); delete c.out; delete c._runSaved; return c; };
  /** What the current route has to remember when another one takes over the main line. */
  function marks() {
    const active = {}, trims = {};
    P.segs.forEach(s => { const t = mainTake(s); if (t) { active[s.id] = t.key; trims[s.id] = [t.in_f ?? null, t.out_f ?? null]; } });
    return { active, trims };
  }
  /** Backend: these cards, in this order and with these versions, are the main line now. */
  function applyRoute(list, active, trims) {
    const segments = list.map((s, i) => ({ id: s.id, key: active?.[s.id] || '', seconds: Number(s.seconds) || 5,
      continue_prev: contFwd(i, list), continue_next: contBack(i, list), ctx: s.cont.ctx, ctx_next: tailCtx(i, list), type: s.type,
      ...(loopOn(i, list) ? { continue_loop: true } : {}),
      ...(trims?.[s.id] ? { trim: trims[s.id] } : {}) }));
    return apiJson('/api/seq/route/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: P.projectId, segments, keep_tail: !!P.keepTail }) });
  }
  /** Leave the current route (kept as it is) for route r, or for the new route r = {id, name, segs, active, trims}. */
  async function enterRoute(r) {
    if (switching) return false;
    if (live?.running) { toast('正在出片，等这次跑完再切换路线'); return false; }
    switching = true;
    const from = P.projectId, m = marks();   // taken now: a poll during the request already brings the new versions
    try { await applyRoute(r.segs, r.active, r.trims); } catch (e) { toast('切换路线失败：' + (e.message || e)); return false; } finally { switching = false; }
    if (P.projectId !== from) return false;
    Object.assign(curRoute(), m, { segs: P.segs.map(bare) });
    if (!P.routes.includes(r)) P.routes.splice(P.routes.indexOf(curRoute()) + 1, 0, r);
    P.segs = r.segs.map(s => newSeg(s));
    P.rid = r.id; delete r.segs;
    P.segs.forEach(s => { const e = outs[s.id]; if (e) s.out = Object.assign({}, e, r.active?.[s.id] ? { active: r.active[s.id] } : {}); });
    Object.keys(viewTake).forEach(k => delete viewTake[k]);
    hidePop(); save(); render(); await refreshStatus();
    return true;
  }
  function branchName() {
    const have = new Set(P.routes.map(r => r.name));
    let n = P.routes.length; while (have.has(`分支 ${n}`)) n += 1;
    return `分支 ${n}`;
  }
  /** Change a card list without turning finished cards into 参数已改 just because a seam next to them changed. */
  function keepClean(list, change) {
    const real = P.segs;
    const clean = new Set(list.filter(s => s.lastSig && real.includes(s) ? s.lastSig === sigOf(s) : false).map(s => s.id));
    const next = change();
    P.segs = next;
    try { for (let k = 0; k < 2; k++) next.forEach(s => { if (clean.has(s.id)) s.lastSig = sigOf(s); }); } finally { P.segs = real; }
    return next;
  }
  /** The settings on card s are not the ones its main version was made with. */
  function edited(s) {
    const snap = mainTake(s)?.ui_snap; if (!snap) return false;
    const pick = o => JSON.stringify([o.type, Number(o.seconds), o.prompt || '', o.neg || '', o.first?.path || '', o.last?.path || '',
      (o.assets || []).map(a => [a.path, a.size, a.start || 0, a.end ?? null]), o.ov || {}, o.refmods || [], o.audio?.mode, o.audio?.src || '']);
    return pick(s) !== pick(snap);
  }
  const focusCard = id => setTimeout(() => {
    const ta = document.querySelector(`.sq-ta[data-seg="${id}"]`); if (!ta) return;
    ta.closest('.sq-card')?.scrollIntoView({ block: 'center', behavior: 'smooth' }); ta.focus({ preventScroll: true });
  }, 30);
  let tree = null;        // the 故事板树谱 view (segments-tree.js), made when it is first shown
  function paintTree() {
    if (!window.SeqTree || !P) return;
    tree = tree || window.SeqTree.create({ H, FPS, fmtS, fmtTime, toast, api: () => api, loopOn, project: () => P, segsOf, routeTake, takesOf, mainTake, effOut, seamDir,
      statusChip, chainStale, outHtml, lineage, hud: () => (live?.running ? hudInfo(live.hud).frac : 0), live: () => live });
    tree.paint();
  }

  // ------------------------------------------------------------------ 导入视频当一段
  const clipBusy = {};    // card id -> being converted
  /** Have the backend cut the clip and bring it to the project's size and frame rate; its version shows up like any other. */
  async function importClip(s) {
    if (!s?.clip?.path || clipBusy[s.id]) return false;
    const pid = P.projectId, i = P.segs.indexOf(s);
    clipBusy[s.id] = true; render();
    try {
      const res = await apiJson('/api/seq/clip', { method: 'POST', body: JSON.stringify({ project_id: pid, no: i + 1,
        size: globalThis.getActiveCanvasSize?.('video') || '', seg: { id: s.id, type: 'clip', clip: { path: s.clip.path, start: s.clip.start || 0, end: s.clip.end ?? null }, ui_snap: snapOf(s) } }) });
      if (P.projectId !== pid) return false;
      s.seconds = +(res.frames / FPS).toFixed(2); s.lastSig = sigOf(s);
      await refreshStatus();
      const redo = dependents(P.segs.indexOf(s)).filter(j => chainStale(P.segs[j], j));
      redo.forEach(j => { P.segs[j].run = true; });
      return true;
    } catch (e) { toast('导入视频失败：' + (e.message || e)); return false; } finally { delete clipBusy[s.id]; save(); render(); }
  }
  /** Imported clips without a version yet (copied card, project from a pack). */
  async function ensureClips() {
    for (const s of P.segs.filter(x => x.type === 'clip' && x.clip?.path && !outOf(x))) if (!(await importClip(s))) break;
  }

  // ------------------------------------------------------------------ 串播 (play the film without exporting)
  let film = null;        // the project's 精确预览 {url, sig, color, bridge, keep_tail}, from /api/seq/status
  let player = null;      // the open player: {refresh()}
  /** Frames [start, end) of version t that an export would use now (same rule as body_span in segments.py). */
  function expSpan(i, t) {
    const s = P.segs[i], total = Number(t.frames) || 0;
    if (!t.span0 || !total) return null;
    const ch = contFwd(i) ? Number(s.cont.ctx) || 22 : 0, ct = tailCtx(i);
    const fixS = ch > 0 || (i > 0 ? contBack(i - 1) : loopOn(P.segs.length - 1)), fixE = ct > 0 || contFwd(i + 1);
    const want = Math.round((Number(s.seconds) || 5) * FPS), a = ch, b = total - ct;
    if (P.keepTail || s.type === 'clip' || (fixS && fixE) || b - a <= want) return [a, b];
    return fixE ? [b - want, b] : [a, a + want];
  }
  /** One entry per card: what 串播 plays for it (its main version), or why it is skipped. */
  function playItems() {
    return P.segs.map((s, i) => {
      const t = (s.out?.takes || []).find(x => x.key === s.out.active) || null;
      const url = t?.body_url || '';
      if (!url) return { i, ok: false, dur: Number(s.seconds) || 5, warn: '还没有成片，会跳过' };
      const span = t.span || t.span0;
      const exp = expSpan(i, t);
      const warn = chainStale(s, i) ? '接的是上一段的旧版本，接缝可能对不上'
        : (s.lastSig && s.lastSig !== sigOf(s)) ? '参数改过还没重跑，播的是上次的成片'
          : (exp && t.span0 && (exp[0] !== t.span0[0] || exp[1] !== t.span0[1])) ? '承接或保留尾帧的设置改过，导出时会重新裁剪' : '';
      return { i, ok: true, id: s.id, key: t.key, n: t.n, span, url: url + (span ? '?v=' + span.join('-') : ''), off: 0,
        dur: span ? (span[1] - span[0]) / FPS : Number(s.seconds) || 5, warn };
    });
  }
  function openPlayer(range) {
    let items = playItems();
    if (!items.some(x => x.ok && (!range || (x.i >= range[0] && x.i <= range[1])))) return toast('还没有任何一段出过片，没法串播');
    const n = items.length;
    let [lo, hi] = range || [0, n - 1];            // chosen range (card indexes, both kept)
    let mode = 'quick';                // quick = the segments one after another; exact = the 精确预览 file
    let k = -1, playing = false, tok = 0, seam = null, loop = false, raf = 0, waiting = 0, waitRun = 0, ended = false;
    const ov = document.createElement('div');
    ov.className = 'sq-modal';
    ov.innerHTML = `<div class="sq-modal-in sq-play">
      <div class="sq-modal-h"><b>串播</b><span class="sq-sub sq-play-now"></span><span class="sq-grow"></span>
        <div class="seg sq-types"><button type="button" class="seg-item" data-mode="quick" title="各段直接连着播，不用等；没有接缝调色和补帧，切换处可能有极短的停顿">即时</button><button type="button" class="seg-item" data-mode="exact" title="和导出的成片完全一样（接缝调色 + 补帧）">精确</button></div>
        <button type="button" class="btn btn-sm" data-act="close" title="关掉播放器（Esc）">✕</button></div>
      <div class="sq-play-stage"><video playsinline preload="auto"></video><video playsinline preload="auto"></video></div>
      <div class="sq-play-tl"></div>
      <div class="sq-row"><button type="button" class="btn btn-sm btn-blue" data-act="play">▶ 播放</button>
        <span class="sq-sub mono sq-play-time" data-i18n-skip></span>
        <label class="sq-chk"><input type="checkbox" data-act="loop" /> 循环</label>
        <label class="sq-chk">音量 <input type="range" data-act="vol" min="0" max="1" step="0.05" value="1" /></label>
        <button type="button" class="btn btn-sm" data-act="full">全屏</button>
        <span class="sq-grow"></span><span class="sq-sub sq-play-range"></span><button type="button" class="btn btn-sm" data-act="all">选整片</button></div>
      <div class="sq-row"><span class="sq-sub sq-play-note"></span><span class="sq-grow"></span>
        <button type="button" class="btn btn-sm" data-act="exact" title="按导出的流程拼好选中的范围，只放在工程里预览，不进作品库">生成精确预览</button>
        <button type="button" class="btn btn-sm btn-blue" data-act="export"></button></div></div>`;
    document.body.appendChild(ov);
    const $ = q => ov.querySelector(q);
    const vids = [...ov.querySelectorAll('video')], tl = $('.sq-play-tl');
    let cur = vids[0];
    const inRange = i => i >= lo && i <= hi && items[i].ok;
    const list = () => items.filter(x => inRange(x.i));
    const total = l => l.reduce((a, x) => a + x.dur, 0);
    const mmssd = v => `${Math.floor(v / 60)}:${(v % 60).toFixed(1).padStart(4, '0')}`;
    const joined = i => i > 0 && !!seamDir(i);
    /** The project's preview is exactly what exporting the chosen range would give now. */
    function exactOk() {
      if (!film || !Array.isArray(film.sig)) return false;
      const l = list();
      return film.color === (P.seamColor !== false) && film.bridge === (!!P.seamRife) && film.keep_tail === !!P.keepTail
        && !l.some(x => x.warn.startsWith('承接'))
        && JSON.stringify(film.sig) === JSON.stringify(l.map((x, j) => [x.id, x.key, x.span?.[0], x.span?.[1], j > 0 && l[j - 1].i === x.i - 1 && joined(x.i)]));
    }
    /** Where a card is played from: its own clip, or its place in the 精确预览 file. */
    function srcOf(i) {
      if (mode !== 'exact') return items[i];
      let off = 0;
      for (const x of list()) { if (x.i === i) return { ...x, url: film.url, off }; off += x.dur; }
      return items[i];
    }
    const bounds = () => seam ? [seam.a, seam.b] : [lo, hi];
    const nextOf = i => { const [, b] = bounds(); for (let j = i + 1; j <= b; j++) if (items[j].ok) return j; return -1; };
    const prevOk = i => { for (let j = i - 1; j >= 0; j--) if (items[j].ok) return j; return -1; };
    const load = (v, x) => { if (v.dataset.u !== x.url) { v.dataset.u = x.url; v.src = x.url; } };
    const other = () => vids[cur === vids[0] ? 1 : 0];
    const here = () => k < 0 ? 0 : Math.max(0, Math.min(items[k].dur, cur.currentTime - srcOf(k).off));
    function preload() {
      const j = nextOf(k); if (j < 0) return;
      const x = srcOf(j); if (x.url === srcOf(k).url) return;
      const v = other(); load(v, x); v.pause(); if (Math.abs(v.currentTime - x.off) > 0.01) v.currentTime = x.off;
    }
    /** Go to card i, t seconds in. The old picture stays up until the new one is really showing (no black flash). */
    async function go(i, t, run) {
      const my = ++tok, x = srcOf(i);
      const v = cur.dataset.u === x.url ? cur : other(), old = cur;
      k = i; playing = run; ended = false;
      load(v, x);
      const at = x.off + Math.max(0, Math.min(t, x.dur - 0.05));
      if (v !== old) old.pause();
      if (Math.abs(v.currentTime - at) > 0.01) v.currentTime = at;
      cur = v; paint();
      try {
        if (run) await v.play();
        else { v.pause(); if (v.readyState < 2) await new Promise((ok, no) => { v.addEventListener('loadeddata', ok, { once: true }); v.addEventListener('error', no, { once: true }); }); }
      } catch (e) {
        if (my === tok && e?.name !== 'AbortError') { playing = false; paint(); toast(`第 ${i + 1} 段播放失败，文件可能已经不在了`); }
      }
      if (my !== tok) return;
      vids.forEach(e => e.classList.toggle('on', e === v));
      preload();
    }
    function stop() {
      if (loop) return seam ? playSeam(seam.b) : go(list()[0].i, 0, true);
      tok++; playing = false; ended = !seam; cur.pause(); paint();
    }
    function advance() {
      const j = nextOf(k);
      if (j < 0) return stop();
      const a = srcOf(k), b = srcOf(j);
      if (a.url === b.url) { k = j; paint(); } else go(j, 0, true);
    }
    function tick() {
      raf = requestAnimationFrame(tick);
      if (k < 0) return;
      if (playing && !cur.seeking) {
        const t = here(), last = nextOf(k) < 0;
        if (seam && k === seam.b && t >= Math.min(2, items[k].dur - 0.03)) stop();
        else if (cur.currentTime >= srcOf(k).off + items[k].dur - (last || mode !== 'exact' ? 0.03 : 0)) advance();
      }
      paintHead();
    }
    vids.forEach(v => v.addEventListener('ended', () => { if (v === cur && playing) advance(); }));
    function playSeam(i) {
      const p = prevOk(i); if (p < 0) return;
      if (mode === 'exact' && !(inRange(p) && inRange(i))) setMode('quick');
      seam = { a: p, b: i };
      go(p, Math.max(0, items[p].dur - 2), true);
    }
    function toggle() {
      if (playing) { tok++; playing = false; cur.pause(); paint(); return; }
      if (k < 0 || ended || (!seam && !inRange(k))) { seam = null; return go(list()[0].i, 0, true); }
      if (seam && k === seam.b && here() >= Math.min(2, items[k].dur - 0.03) - 0.05) seam = null;   // seam shown: carry on from here
      go(k, here(), true);
    }
    function setMode(m) {
      if (m === mode) return;
      const t = here(), run = playing;
      mode = m; seam = null;
      const i = inRange(k) ? k : list()[0].i;
      go(i, i === k ? t : 0, run);
    }
    function setRange(a, b) {
      const l = items.filter(x => x.ok && x.i >= a && x.i <= b);
      if (!l.length) return;
      lo = a; hi = b; seam = null;
      if (mode === 'exact' && !exactOk()) { mode = 'quick'; go(inRange(k) ? k : list()[0].i, 0, false); }
      else if (!inRange(k)) go(list()[0].i, 0, false);
      paint();
    }
    // ---- painting
    function drawTl() {
      tl.innerHTML = items.map(x => `<div class="sq-play-c ${x.ok ? '' : 'none'} ${x.warn && x.ok ? 'warn' : ''}" data-i="${x.i}" style="flex:${x.ok ? x.dur.toFixed(3) : '0 0 34px'}" title="${H(`第 ${x.i + 1} 段`)}${x.ok ? ` #${x.n} · ${fmtS(x.dur)}s` : ''}${x.warn ? ' · ' + H(x.warn) : ''}">${x.i + 1}${x.ok && prevOk(x.i) >= 0 ? `<button type="button" class="sq-play-seam ${joined(x.i) && prevOk(x.i) === x.i - 1 ? '' : 'cut'}" data-seam="${x.i}" title="只看这个接缝：前后各播 2 秒"></button>` : ''}</div>`).join('')
        + '<div class="sq-play-h a" title="拖动选范围：从哪段开始"></div><div class="sq-play-h b" title="拖动选范围：到哪段结束"></div><i class="sq-play-head"></i>';
    }
    const cell = i => tl.querySelector(`.sq-play-c[data-i="${i}"]`);
    function paintHead() {
      const h = tl.querySelector('.sq-play-head'), c = cell(k); if (!h || !c) return;
      h.style.left = c.offsetLeft + c.offsetWidth * Math.min(1, here() / items[k].dur) + 'px';
      let at = 0; const l = list();
      for (const x of l) { if (x.i >= k) break; at += x.dur; }
      const txt = inRange(k) ? `${mmssd(at + here())} / ${mmssd(total(l))}` : `${mmssd(here())} / ${mmssd(items[k].dur)}`;
      const el = $('.sq-play-time'); if (el.textContent !== txt) el.textContent = txt;
    }
    function paint() {
      const l = list(), whole = lo === 0 && hi === n - 1, ok = exactOk();
      const txt = (q, v) => { const e = $(q); if (e.dataset.v !== v) { e.dataset.v = v; e.textContent = v; } };
      items.forEach(x => { const c = cell(x.i); if (c) { c.classList.toggle('out', x.i < lo || x.i > hi); c.classList.toggle('on', x.i === k); } });
      const a = cell(lo), b = cell(hi);
      if (a && b) { tl.querySelector('.sq-play-h.a').style.left = a.offsetLeft + 'px'; tl.querySelector('.sq-play-h.b').style.left = b.offsetLeft + b.offsetWidth + 'px'; }
      txt('.sq-play-now', k < 0 ? '' : (seam ? `接缝：第 ${seam.a + 1} 段 → 第 ${seam.b + 1} 段` : `第 ${k + 1} 段 #${items[k].n}`));
      txt('[data-act=play]', playing ? '⏸ 暂停播放' : '▶ 播放');
      txt('.sq-play-range', whole ? `整片 · ${l.length} 段 · ${fmtS(total(l))} 秒` : `第 ${lo + 1}–${hi + 1} 段 · ${fmtS(total(l))} 秒`);
      ov.querySelectorAll('[data-mode]').forEach(e => { e.classList.toggle('active', e.dataset.mode === mode); if (e.dataset.mode === 'exact') e.disabled = !ok; });
      const stage = live?.running && { join: '拼接各段', level: '接缝调色', bridge: '接缝补帧（RIFE）' }[live.stage];
      const g = $('[data-act=exact]');
      g.disabled = !!live?.running || !!waiting; g.classList.toggle('hidden', ok);
      txt('[data-act=exact]', waiting ? '正在做精确预览…' : '生成精确预览');
      txt('[data-act=export]', ok ? '存为成片' : (whole ? '导出整片' : '导出这个范围'));
      $('[data-act=export]').disabled = !!live?.running;
      const w = l.find(x => x.warn);
      txt('.sq-play-note', stage && waiting ? `正在${stage}` : w ? `⚠ 第 ${w.i + 1} 段：${w.warn}` : items.slice(lo, hi + 1).some(x => !x.ok) ? '灰色的段还没有成片，会跳过'
        : ok ? '精确预览和导出的成片一样，存为成片不用重算' : '即时串播没有接缝调色和补帧，确认接缝请用精确预览');
      paintHead();
    }
    // ---- events
    const close = () => { cancelAnimationFrame(raf); tok++; vids.forEach(v => { v.pause(); v.removeAttribute('src'); v.load(); }); document.removeEventListener('keydown', onKey, true); ov.remove(); player = null; };
    function onKey(e) {
      if (!document.body.contains(ov)) return;
      if (e.key === 'Escape' && !document.fullscreenElement) { e.preventDefault(); e.stopPropagation(); return close(); }
      if (e.target?.matches?.('input[type=range]') && e.key !== ' ') return;
      const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (e.key !== ' ' && !d) return;
      e.preventDefault(); e.stopPropagation();
      if (!d) return toggle();
      if (k < 0) return;
      seam = null;
      const t = here() + d;
      if (t < 0 && prevOk(k) >= lo) { const p = prevOk(k); go(p, items[p].dur + t, playing); }
      else if (t >= items[k].dur && nextOf(k) >= 0) { const j = nextOf(k); go(j, t - items[k].dur, playing); }
      else go(k, Math.max(0, t), playing);
    }
    document.addEventListener('keydown', onKey, true);
    let grab = '';
    const cellAt = x => { const cs = [...tl.querySelectorAll('.sq-play-c')]; const c = cs.find(e => x < e.getBoundingClientRect().right) || cs[cs.length - 1]; return c; };
    tl.addEventListener('pointerdown', e => {
      if (e.target.dataset.seam) return playSeam(+e.target.dataset.seam);
      if (e.target.classList.contains('sq-play-h')) { grab = e.target.classList.contains('a') ? 'a' : 'b'; tl.setPointerCapture(e.pointerId); e.preventDefault(); return; }
      const c = cellAt(e.clientX), i = +c.dataset.i;
      if (!items[i].ok) return toast(`第 ${i + 1} 段还没有成片`);
      if (i < lo || i > hi) setRange(Math.min(lo, i), Math.max(hi, i));
      seam = null;
      const r = c.getBoundingClientRect();
      go(i, (e.clientX - r.left) / r.width * items[i].dur, playing);
    });
    tl.addEventListener('pointermove', e => {
      if (!grab) return;
      const i = +cellAt(e.clientX).dataset.i;
      const a = grab === 'a' ? Math.min(i, hi) : lo, b = grab === 'b' ? Math.max(i, lo) : hi;
      if (a !== lo || b !== hi) setRange(a, b);
    });
    ['pointerup', 'pointercancel'].forEach(t => tl.addEventListener(t, () => { grab = ''; }));
    $('.sq-play-stage').addEventListener('click', toggle);
    $('[data-act=vol]').addEventListener('input', e => vids.forEach(v => { v.volume = +e.target.value; }));
    $('[data-act=loop]').addEventListener('change', e => { loop = e.target.checked; });
    ov.addEventListener('click', async e => {
      if (e.target === ov) return close();
      const act = e.target.dataset?.act, m = e.target.dataset?.mode;
      if (m) return setMode(m);
      if (act === 'close') close();
      else if (act === 'play') toggle();
      else if (act === 'all') setRange(0, n - 1);
      else if (act === 'full') { if (document.fullscreenElement) document.exitFullscreen(); else $('.sq-play-stage').requestFullscreen?.(); }
      else if (act === 'exact') {
        const mark = setTimeout(() => { if (waiting === mark && !live?.running) { waiting = 0; paint(); } }, 20000);   // never started (queued behind others / refused)
        waiting = mark; waitRun = live?.started || 0; paint();   // only a run newer than this one counts
        await api.submitFilm([lo + 1, hi + 1], true);
        refreshStatus(); schedulePoll(1000);
      } else if (act === 'export') {
        if (!exactOk() && !api.confirmFilm([lo + 1, hi + 1])) return;
        const rng = lo === 0 && hi === n - 1 ? null : [lo + 1, hi + 1];
        close();   // progress and the finished film show on the page behind
        await api.submitFilm(rng, false);
        refreshStatus(); schedulePoll(1000);
      }
    });
    player = {
      refresh() {
        const nw = playItems();
        if (nw.length !== n) return close();
        const old = JSON.stringify(items), wasOk = exactOk(), before = k >= 0 ? srcOf(k).url : '';
        if (JSON.stringify(nw) !== old) { items = nw; drawTl(); if (!list().length) { lo = 0; hi = n - 1; } if (!list().length) return close(); }
        if (mode === 'exact' && !exactOk()) mode = 'quick';
        if (k >= 0 && (!items[k].ok || srcOf(k).url !== before)) go(items[k].ok ? k : list()[0].i, items[k].ok ? here() : 0, playing);
        const failed = live?.error && live.started !== waitRun;
        if (waiting && !live?.running && (exactOk() || failed)) {
          clearTimeout(waiting); waiting = 0;
          if (exactOk()) { toast('精确预览好了'); setMode('exact'); } else toast('精确预览没做成，看日志');
        } else if (!wasOk && exactOk() && !playing) setMode('exact');
        paint();
      },
    };
    drawTl(); paint();
    if (exactOk()) mode = 'exact';
    go(list()[0].i, 0, true);
    tick();
  }

  // ------------------------------------------------------------------ frame editor (one version: look frame by frame, set in/out)
  let editor = null;      // the open editor: {refresh()}
  function openEditor(id, key0) {
    const seg = segById(id);
    const takeOf = k => (segById(id)?.out?.takes || []).find(t => t.key === k);
    if (!takeOf(key0)) key0 = seg?.out?.active;
    if (!takeOf(key0)) return toast('这个版本的文件已经不在了');
    let key = key0, N = 1, f = 0, playing = false, busy = false, seekTo = -1, stopAt = 0, vfc = 0;
    const draft = {};     // version key -> [in, out): frames of its raw clip, out not included; saved only by 确定
    const idx = () => P.segs.findIndex(s => s.id === id);
    const ov = document.createElement('div');
    ov.className = 'sq-modal';
    const kb = (act, label, tip, cls) => `<button type="button" class="btn btn-sm ${cls || ''}" data-act="${act}" title="${tip}">${label}</button>`;
    ov.innerHTML = `<div class="sq-modal-in sq-play sq-edit">
      <div class="sq-modal-h"><b class="sq-ed-title"></b><span class="sq-ed-takes"></span><span class="sq-grow"></span>
        ${kb('main', '设为主线', '成片用这个版本')}${kb('close', '✕', '关掉编辑器，不保存（Esc）')}</div>
      <div class="sq-play-stage"><video class="on" playsinline preload="auto"></video></div>
      <div class="sq-ed-tl"><div class="sq-ed-off a"></div><div class="sq-ed-off b"></div><div class="sq-ed-sel"></div><div class="sq-ed-re hidden"><i data-re="0" title="从哪一帧开始重画"></i><i data-re="1" title="重画到哪一帧"></i></div><div class="sq-play-h a" title="入点：拖动改从哪一帧开始"></div><div class="sq-play-h b" title="出点：拖动改到哪一帧结束"></div><i class="sq-play-head"></i></div>
      <div class="sq-row">
        ${kb('toA', '⇤ Q', '跳到入点（Q）')}${kb('b10', '−10', '退 10 帧（Shift + D）')}${kb('b1', '◀ D', '退 1 帧（D，按住连续退）')}${kb('play', '▶ 播放', '播放 / 暂停播放（空格）', 'btn-blue')}${kb('f1', 'F ▶', '进 1 帧（F，按住连续进）')}${kb('f10', '+10', '进 10 帧（Shift + F）')}${kb('toB', 'W ⇥', '跳到出点（W）')}
        <b class="mono sq-ed-now" data-i18n-skip></b><span class="sq-grow"></span>
        <label class="sq-chk">音量 <input type="range" data-act="vol" min="0" max="1" step="0.05" value="1" /></label></div>
      <div class="sq-row">
        ${kb('in', '入点 = 这一帧 (I)', '成片从现在看到的这一帧开始')}${kb('out', '出点 = 这一帧 (O)', '成片到现在看到的这一帧结束，这一帧会保留')}${kb('drop', '结尾退 17 帧', '结尾跑偏了：出点往前挪 17 帧，下一段从那里重新接（原片完整保留）')}${kb('whole', '恢复整段', '回到整段（原片一直都在）')}${kb('fork', '⑂ 从这一帧分叉', '新开一条路线，从现在看到的这一帧接着拍；现在这条路线不变')}
        ${kb('redo', '✎ 重拍片刻', '只重画中间几帧，其余画面和声音原样不动，存成新版本')}${kb('polish', '✦ 整段精修', '动作和构图不变，用当前选的模型把画面过一遍，存成新版本')}
        <span class="sq-grow"></span><span class="sq-sub sq-ed-sum"></span></div>
      <div class="sq-ed-redo hidden"><div class="sq-row"><b class="sq-re-t"></b><span class="sq-sub sq-re-n"></span><span class="sq-grow"></span>
          <label class="sq-sub" title="1 = 完全重画；越小越接近原来的画面">重画强度 <input type="number" class="sq-num sq-re-s" min="0.05" max="1" step="0.05" /></label>
          ${kb('redoStop', '取消', '不重拍了')}${kb('redoGo', '开始', '交给模型重画，原版本留着', 'btn-blue')}</div>
        <textarea class="sq-ta sq-re-p" rows="2" placeholder="这几帧里要发生什么（留空用这一段的提示词）"></textarea></div>
      <div class="sq-row"><span class="sq-sub sq-play-note"></span><span class="sq-grow"></span>${kb('ok', '确定', '按出入点重新裁这个版本（Enter）', 'btn-blue')}</div></div>`;
    document.body.appendChild(ov);
    const $ = q => ov.querySelector(q);
    const v = $('video'), tl = $('.sq-ed-tl');
    const T = () => takeOf(key) || {};
    const base = t => t.span0 || [0, Number(t.frames) || N];
    const saved = t => t.span || base(t);
    const cut = () => draft[key] || saved(T());
    const dirty = k => { const t = takeOf(k), d = draft[k]; return !!(t && d && (d[0] !== saved(t)[0] || d[1] !== saved(t)[1])); };
    const dirtyKeys = () => Object.keys(draft).filter(dirty);
    // ---- exact frames: aim at the middle of a frame, so rounding can never land on its neighbour
    function pump() { if (seekTo >= 0 && !v.seeking) { const t = (seekTo + 0.5) / FPS; seekTo = -1; if (Math.abs(v.currentTime - t) > 0.001) v.currentTime = t; } }
    v.addEventListener('seeked', pump);   // keys held down: only the newest frame is fetched next, none queue up
    function show(n) { if (playing) pause(true); f = Math.max(0, Math.min(N - 1, n)); seekTo = f; pump(); paint(); }
    function onFrame(_now, meta) {        // the frame really on screen while playing
      vfc = v.requestVideoFrameCallback(onFrame);
      if (!playing || v.seeking) return;
      f = Math.max(0, Math.min(N - 1, Math.round(meta.mediaTime * FPS)));
      if (f >= stopAt - 1) { f = stopAt - 1; pause(); } else paintHead();
    }
    if (v.requestVideoFrameCallback) vfc = v.requestVideoFrameCallback(onFrame);
    function pause(quiet) { playing = false; v.pause(); if (!quiet) { seekTo = f; pump(); paint(); } }
    function play(from) {
      const [a, b] = cut();
      if (from != null) f = from; else if (f === b - 1 || f >= N - 1) f = a;
      stopAt = f < b ? b : N;             // inside the selection: stop at the out point
      seekTo = f; pump(); playing = true;
      v.play().catch(e => { if (e?.name !== 'AbortError') { playing = false; paint(); toast('这个版本播放失败，文件可能已经不在了'); } });
      paint();
    }
    v.addEventListener('ended', () => { if (playing) { f = N - 1; pause(); } });
    function setCut(a, b) { draft[key] = [a, b]; paint(); }
    function mark(end, n) {               // end 0 = in, 1 = out; n = the frame to keep as first / last
      const t = T(), [s0, e0] = base(t), [a, b] = cut();
      if (!t.span0) return toast('这个版本缺少片段范围记录，请先重新运行一次（参数不变会直接用缓存）');
      if (t.locks?.[end]) return toast(end ? '结尾锁在下一段开头上，剪掉会对不上接缝' : '开头接着上一段（或被上一段倒接），剪掉会对不上接缝');
      if (end) setCut(a, Math.max(a + 1, Math.min(e0, n + 1))); else setCut(Math.max(s0, Math.min(b - 1, n)), b);
    }
    function load(k) {
      const keep = f; if (playing) pause(true);
      rd = null;
      key = k; const t = T();
      N = Math.max(1, Number(t.frames) || 1); f = Math.min(keep, N - 1); seekTo = f;
      v.src = t.raw_url; paint();
    }
    v.addEventListener('loadedmetadata', () => { const n = Math.round(v.duration * FPS); if (!(Number(T().frames) > 0) && n > 0) { N = n; paint(); } pump(); });
    v.addEventListener('error', () => { if (v.getAttribute('src')) toast('这个版本播放失败，文件可能已经不在了'); });
    // ---- 重拍片刻 / 整段精修: rd = the frames [a, b) to draw again
    let rd = null;
    const snap17 = (a, b) => [a < 5 ? 0 : 5 + Math.floor((a - 5) / 17) * 17, Math.min(N, b <= 5 ? 5 : 5 + Math.ceil((b - 5) / 17) * 17)];   // same steps as redo_span in segments.py
    function openRedo(whole) {
      const s = segById(id);
      if (s?.type === 'clip') return toast('导入的视频不能重拍，只能剪');
      if (live?.running) return toast('正在出片，等这次跑完再重拍');
      const [s0, e0] = base(T());
      rd = whole ? { whole, a: 0, b: N } : { whole, a: Math.max(s0, f - 17), b: Math.min(e0, f + 18) };
      $('.sq-re-s').value = whole ? 0.3 : 1; $('.sq-re-p').value = ''; $('.sq-re-p').classList.toggle('hidden', whole);
      paint();
    }
    async function goRedo() {
      if (!rd || busy) return;
      if (dirtyKeys().length) return toast('先点确定保存出入点，或者恢复整段，再重拍');
      const s = segById(id), extra = $('.sq-re-p').value.trim(), pub = s.usePublic ? P.pub.prompt.trim() : '';
      const job = { seg_id: id, key, whole: rd.whole, a: rd.a, b: rd.b, strength: Math.max(0.05, Math.min(1, +$('.sq-re-s').value || 1)),
        prompt: extra ? [pub, extra].filter(Boolean).join('\n') : '' };
      if (playing) pause();
      if (await api.redo(job)) close();
    }
    async function save() {
      if (busy) return;
      const ks = dirtyKeys();
      if (!ks.length) return close();
      if (live?.running) return toast('正在出片，等这次跑完再改出入点');
      busy = true; if (playing) pause(); paint();
      for (const k of ks) {
        const t = takeOf(k), [a, b] = draft[k], [s0, e0] = base(t);
        if (!(await api._trim(id, k, { in_f: a === s0 ? null : a, out_f: b === e0 ? null : b }))) { busy = false; return paint(); }
        delete draft[k];
      }
      viewTake[id] = key; close(); render();
    }
    // ---- painting
    function paintHead() {
      tl.querySelector('.sq-play-head').style.left = (f + 0.5) / N * 100 + '%';
      const el = $('.sq-ed-now'); el.textContent = `${f + 1} / ${N} · ${(f / FPS).toFixed(2)}s`;
      const [a, b] = cut(); el.classList.toggle('out', f < a || f >= b);
    }
    function paint() {
      const t = T(), s = segById(id), [s0, e0] = base(t), [a, b] = cut(), pc = x => x / N * 100 + '%';
      const text = (q, x) => { const e = $(q); if (e.dataset.v !== x) { e.dataset.v = x; e.textContent = x; } };
      text('.sq-ed-title', `第 ${idx() + 1} 段`);
      const chips = (s.out?.takes || []).map(x => `<button type="button" class="sq-take ${x.key === s.out.active ? 'main' : ''} ${x.key === key ? 'view' : ''}" data-take="${H(x.key)}" title="${fmtTime(x.at)}${x.key === s.out.active ? ' · 主线' : ''}">#${x.n}${x.key === s.out.active ? ' ★' : ''}${dirty(x.key) ? ' •' : ''}</button>`).join('');
      if ($('.sq-ed-takes').dataset.v !== chips) { $('.sq-ed-takes').dataset.v = chips; $('.sq-ed-takes').innerHTML = chips; }
      const box = (q, l, r) => { const e = tl.querySelector(q); e.style.left = pc(l); e.style.width = pc(Math.max(0, r - l)); };
      box('.sq-ed-off.a', 0, s0); box('.sq-ed-off.b', e0, N); box('.sq-ed-sel', a, b);
      tl.querySelector('.sq-ed-off.a').title = '承接上一段的帧，不进成片'; tl.querySelector('.sq-ed-off.b').title = t.locks?.[1] ? '锁在下一段开头上的帧，不进成片' : '超出本段设定时长的部分，不进成片';
      tl.querySelector('.sq-play-h.a').style.left = pc(a); tl.querySelector('.sq-play-h.b').style.left = pc(b);
      tl.querySelector('.sq-play-h.a').classList.toggle('lock', !!t.locks?.[0]); tl.querySelector('.sq-play-h.b').classList.toggle('lock', !!t.locks?.[1]);
      text('[data-act=play]', playing ? '⏸ 暂停播放' : '▶ 播放');
      text('.sq-ed-sum', `成片用第 ${a + 1}–${b} 帧 · 共 ${b - a} 帧 · ${fmtS((b - a) / FPS)} 秒`);
      $('[data-act=in]').disabled = !t.span0 || !!t.locks?.[0]; $('[data-act=out]').disabled = $('[data-act=drop]').disabled = $('[data-act=fork]').disabled = !t.span0 || !!t.locks?.[1];
      $('[data-act=whole]').disabled = a === s0 && b === e0;
      $('[data-act=main]').classList.toggle('hidden', key === s.out?.active); $('[data-act=main]').disabled = !!live?.running || busy;
      const re = tl.querySelector('.sq-ed-re'), clip = s.type === 'clip';
      $('.sq-ed-redo').classList.toggle('hidden', !rd); re.classList.toggle('hidden', !rd || rd.whole);
      $('[data-act=redo]').disabled = $('[data-act=polish]').disabled = clip || !!live?.running;
      if (rd) {
        re.style.left = pc(rd.a); re.style.width = pc(rd.b - rd.a);
        const [x, y] = snap17(rd.a, rd.b);
        text('.sq-re-t', rd.whole ? '整段精修' : '重拍片刻');
        text('.sq-re-n', rd.whole ? '用当前选的模型和参数，强度越小越像原来' : `拖动橙色框选范围；按 17 帧一格对齐，实际重画第 ${x + 1}–${y} 帧（${fmtS((y - x) / FPS)} 秒）`);
      }
      const ks = dirtyKeys(), act = s.out?.active, at = takeOf(act);
      // the next segment hangs on the main version's out point: say so before saving
      const d = draft[act], eff = d && at && !at.locks?.[1] && d[1] < base(at)[1] ? d[1] : null;
      const redo = d && dirty(act) && eff !== effOut(at) ? dependents(idx()).filter(j => contFwd(j)).map(j => j + 1) : [];
      $('[data-act=ok]').disabled = busy || (!!ks.length && !!live?.running);
      text('[data-act=ok]', busy ? '正在裁剪…' : '确定');
      text('.sq-play-note', live?.running && ks.length ? '正在出片，等这次跑完才能保存' : redo.length ? `⚠ 出点变了：确定后，接着它的第 ${redo.join('、')} 段会勾上运行，要重跑` : ks.length ? '还没保存，点确定才生效' : '看的是完整原片；剪掉的部分随时能找回');
      paintHead();
    }
    // ---- events
    const close = () => { playing = false; if (vfc) v.cancelVideoFrameCallback?.(vfc); v.pause(); v.removeAttribute('src'); v.load(); document.removeEventListener('keydown', onKey, true); ov.remove(); editor = null; };
    const acts = {
      close, ok: save, play: () => (playing ? pause() : play()), toA: () => show(cut()[0]), toB: () => show(cut()[1] - 1),
      b1: () => show(f - 1), f1: () => show(f + 1), b10: () => show(f - 10), f10: () => show(f + 10),
      in: () => mark(0, f), out: () => mark(1, f),
      drop: () => { mark(1, cut()[1] - 1 - 17); show(cut()[1] - 1); }, whole: () => { const b = base(T()); setCut(b[0], b[1]); },
      main: async () => { await api.pickTake(id, key); paint(); },
      redo: () => openRedo(false), polish: () => openRedo(true), redoStop: () => { rd = null; paint(); }, redoGo: goRedo,
      fork: async () => {
        const t = T(), [s0, e0] = base(t);
        if (dirtyKeys().length) return toast('先点确定保存出入点，或者恢复整段，再分叉');
        if (key !== segById(id)?.out?.active) return toast('先把这个版本设为主线，再从它分叉');
        if (!t.span0 || t.locks?.[1]) return toast('这个版本的结尾锁在下一段开头上，不能从中间分叉');
        if (f < s0 || f >= e0) return toast('这一帧不在成片范围里，换一帧再分叉');
        if (await api.fork(id, f + 1 < e0 ? f + 1 : null)) close();
      },
    };
    // by key position (e.code), so the shortcuts also work while a Chinese input method is on
    const KEYS = { KeyD: 'b1', KeyF: 'f1', KeyI: 'in', KeyO: 'out', KeyQ: 'toA', KeyW: 'toB', Space: 'play', Enter: 'ok', NumpadEnter: 'ok', Escape: 'close' };
    function onKey(e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (rd && e.code === 'Escape') { e.preventDefault(); e.stopPropagation(); rd = null; return paint(); }
      if (/^(TEXTAREA|INPUT)$/.test(e.target?.tagName) && e.target.type !== 'range') return;   // typing, not a shortcut
      let a = KEYS[e.code]; if (!a) return;
      e.preventDefault(); e.stopPropagation();
      if (busy || (e.repeat && a !== 'b1' && a !== 'f1')) return;
      if (e.shiftKey && (a === 'b1' || a === 'f1')) a += '0';
      acts[a]();
    }
    document.addEventListener('keydown', onKey, true);
    let grab = null;
    const at = e => { const r = tl.getBoundingClientRect(); return Math.max(0, Math.min(N - 1, Math.floor((e.clientX - r.left) / r.width * N))); };
    tl.addEventListener('pointerdown', e => {
      if (busy) return;
      if (rd && e.target.dataset.re) { grab = 're' + e.target.dataset.re; tl.setPointerCapture(e.pointerId); e.preventDefault(); return; }
      const h = e.target.classList.contains('sq-play-h');
      if (h && T().locks?.[e.target.classList.contains('a') ? 0 : 1]) { mark(e.target.classList.contains('a') ? 0 : 1, f); return; }
      grab = h ? (e.target.classList.contains('a') ? 'a' : 'b') : 'head';
      tl.setPointerCapture(e.pointerId); e.preventDefault();
      if (!h) show(at(e));
    });
    tl.addEventListener('pointermove', e => {
      if (!grab) return;
      if (grab === 'head') return show(at(e));
      if (grab[0] === 'r') {
        const n = at(e), [s0, e0] = base(T());
        if (grab === 're0') rd.a = Math.max(s0, Math.min(rd.b - 1, n)); else rd.b = Math.min(e0, Math.max(rd.a + 1, n + 1));
        return show(grab === 're0' ? rd.a : rd.b - 1);
      }
      mark(grab === 'a' ? 0 : 1, at(e)); show(grab === 'a' ? cut()[0] : cut()[1] - 1);
    });
    ['pointerup', 'pointercancel'].forEach(t => tl.addEventListener(t, () => { grab = null; }));
    $('.sq-play-stage').addEventListener('click', acts.play);
    $('[data-act=vol]').addEventListener('input', e => { v.volume = +e.target.value; });
    ov.addEventListener('click', e => {
      if (e.target === ov) { if (!dirtyKeys().length && !busy) close(); return; }   // a stray click never drops unsaved points
      const b = e.target.closest('[data-act],[data-take]'); if (!b || busy) return;
      if (b.dataset.take) return load(b.dataset.take);
      acts[b.dataset.act]?.();
    });
    editor = { refresh() { if (busy) return; if (!takeOf(key)) return close(); paint(); } };
    f = cut()[0]; load(key);
  }

  // ------------------------------------------------------------------ @ mention
  let popEl = null;
  function hidePop() { if (popEl) { popEl.remove(); popEl = null; } }
  function showPop(ta, seg) {
    hidePop();
    const refs = refsOf(seg);
    if (!refs.length) return;
    popEl = document.createElement('div');
    popEl.className = 'sq-pop';
    popEl.innerHTML = refs.map(r => `<div class="sq-pop-i" data-tag="${H(r.tag)}">${r.label}${r.pub ? '·公' : ''} <span class="sq-sub">${H(r.a.name)}</span></div>`).join('');
    const rc = ta.getBoundingClientRect();
    popEl.style.left = rc.left + 'px'; popEl.style.top = (rc.bottom + 2) + 'px';
    document.body.appendChild(popEl);
    popEl.querySelectorAll('.sq-pop-i').forEach(it => it.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const pos = ta.selectionStart;
      const before = ta.value.slice(0, pos).replace(/[@＠]$/, '');
      ta.value = before + it.dataset.tag + ta.value.slice(pos);
      seg.prompt = ta.value;
      hidePop(); save();
    }));
    setTimeout(() => ta.addEventListener('blur', hidePop, { once: true }), 0);
  }

  // ------------------------------------------------------------------ drag reorder
  let dragId = null;
  let exportMode = false;   // 导出整片: next submit joins the main-line versions, renders nothing
  let redoJob = null;       // 重拍片刻 / 精修: what the next submit redraws {seg_id, key, a, b, strength, whole, prompt}
  let exportPreview = false;   // 串播 → 精确预览: that join stays in the project instead of going to videos/
  let exportRange = null;   // 导出指定范围: [from, to] segment numbers, only for that export
  let aDrag = null;   // asset being dragged: {ctx: 'pub'|'seg', sid, aid}

  // ------------------------------------------------------------------ status from backend
  let live = null, liveTimer = 0;
  function schedulePoll(first) {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(async () => { if (!box()?.classList.contains('hidden')) await refreshStatus(); schedulePoll(); }, first || (live?.running ? 1500 : 5000));
  }
  async function refreshStatus() {
    try {
      const pid = P.projectId, rid = P.rid;
      const d = await apiJson('/api/seq/status?project_id=' + encodeURIComponent(pid));
      if (switching || P.projectId !== pid || P.rid !== rid) return;   // the answer is about the route that was just left
      const was = !!live?.running;
      const prevCur = live?.current;
      live = d.progress ? Object.assign(d.progress, { now: d.now || Date.now() / 1000 }) : null;
      film = d.preview || null;
      if (live?.current !== prevCur) hudLast = { txt: '', frac: 0 };
      if (was !== !!live?.running) schedulePoll();
      paintLive();
      let changed = false;
      outs = Object.fromEntries((d.segments || []).map(e => [e.id, e]));
      const ids = new Set((d.segments || []).map(e => e.id));
      P.segs.forEach(s => { if (s.out && !ids.has(s.id)) { s.out = null; changed = true; } });  // every version deleted
      (d.segments || []).forEach(e => {
        const s = P.segs.find(x => x.id === e.id);
        if (!s) return;
        const key = JSON.stringify(e);
        if (!s.out || s.out._k !== key) { s.out = Object.assign({}, e, { _k: key }); changed = true; }
      });
      if (changed) { save(); if (!box()?.contains(document.activeElement)) render(); }
      paintTree();
      player?.refresh(); editor?.refresh();
    } catch (e) { /* backend older than this file */ }
  }

  /** 复用参数 of a 多段 record. A record of this same project goes back into the route it was made on, or a new one:
   *  the project's other routes stay. */
  function restoreUi(ui) {
    if (ui.projectId !== P.projectId) return setProject(ui);
    const old = P.routes, m = marks(), left = { ...curRoute(), ...m, segs: P.segs.map(bare) };
    const rid = old.some(r => r.id === ui.rid) ? ui.rid : (!ui.rid && old.length === 1 ? P.rid : '');
    const into = rid || uid(), was = old.find(r => r.id === into), sel = into === P.rid ? m : { active: was?.active || {}, trims: was?.trims || {} };
    const routes = old.map(r => (r.id === P.rid ? left : r));
    if (!rid) routes.push({ id: into, name: branchName(), segs: ui.segs });
    setProject({ ...ui, rid: into, routes });
    const pid = P.projectId;
    applyRoute(P.segs, sel.active, sel.trims).catch(e => toast('切换路线失败：' + (e.message || e))).finally(() => { if (P.projectId === pid) refreshStatus(); });
  }

  // ------------------------------------------------------------------ 工程列表
  function modal(title, body, cls) {
    const ov = document.createElement('div');
    ov.className = 'sq-modal';
    ov.innerHTML = `<div class="sq-modal-in ${cls || ''}"><div class="sq-modal-h"><b>${title}</b><span class="sq-grow"></span><button type="button" class="btn btn-sm" data-act="close">关闭</button></div>${body}</div>`;
    const close = () => { ov.remove(); document.removeEventListener('keydown', esc1, true); };
    const esc1 = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    ov.addEventListener('click', e => { if (e.target.dataset?.act === 'close') close(); });
    document.addEventListener('keydown', esc1, true);
    document.body.appendChild(ov);
    return { ov, close, $: q => ov.querySelector(q) };
  }
  async function openProjects() {
    await saveDisk();
    const m = modal('切换工程', '<div class="sq-sub">多段工程改动后自动存盘，点一个就切过去，当前的不会丢。</div><div class="sq-projs"></div>', 'sq-projbox');
    const draw = async () => {
      let list = [];
      try { list = (await apiJson('/api/seq/projects')).projects || []; } catch (e) { toast('读取工程列表失败：' + (e.message || e)); }
      m.$('.sq-projs').innerHTML = list.map(p => `<div class="sq-proj ${p.id === P.projectId ? 'on' : ''}" data-id="${H(p.id)}">
          ${p.poster ? `<img alt="" loading="lazy" src="/api/seq/poster?project_id=${encodeURIComponent(p.id)}&seg_id=${encodeURIComponent(p.poster.seg_id)}&key=${encodeURIComponent(p.poster.key)}" onerror="this.style.visibility='hidden'">` : '<div class="sq-proj-none"></div>'}
          <div class="sq-proj-t"><b data-i18n-skip>${H(p.name || p.id)}</b><span class="sq-sub">${p.segments} 段 · ${p.routes} 条路线 · ${p.rendered} 段出过片 · ${fmtTime(p.at)}</span><span class="sq-sub sq-proj-x" data-i18n-skip>${H(p.text)}</span></div>
          ${p.id === P.projectId ? '<span class="sq-badge">正在编辑</span>' : '<button type="button" class="btn btn-sm" data-del="1">删除</button>'}</div>`).join('') || '<div class="sq-sub">还没有存过工程</div>';
    };
    m.ov.addEventListener('click', async e => {
      const row = e.target.closest('.sq-proj'); if (!row || row.classList.contains('on')) return;
      const id = row.dataset.id, name = row.querySelector('b').textContent;
      if (e.target.dataset.del) {
        const pick = await askChoice('删除工程', `删除「${H(name)}」？这个工程的段落、路线和每段的所有版本都会从硬盘上删掉，<b>删了不能恢复</b>。已经出到作品库里的视频会留着。`, [{ label: '取消', value: null }, { label: '删除', value: 'yes', cls: 'btn-red' }]);
        if (!pick) return;
        try { await apiJson('/api/seq/project?project_id=' + encodeURIComponent(id), { method: 'DELETE' }); toast(`已删除「${name}」`); } catch (err) { toast('删除失败：' + (err.message || err)); }
        return draw();
      }
      try {
        const d = (await apiJson('/api/seq/project?project_id=' + encodeURIComponent(id))).ui;
        if (await openProject(d)) { m.close(); toast(`已打开「${P.name}」`); }
      } catch (err) { toast('打开工程失败：' + (err.message || err)); }
    });
    draw();
  }

  // ------------------------------------------------------------------ 剧本拆段
  let scriptText = '';
  function openScript() {
    const m = modal('剧本拆段', `<textarea class="sq-ta sq-script" rows="9" placeholder="把剧本、故事或大纲贴在这里。台词会原样保留，每段拆成 3 到 10 秒">${H(scriptText)}</textarea>
      <div class="sq-row"><label class="sq-sub">拆成 <input type="number" class="sq-num sq-sc-n" min="0" max="40" placeholder="自动" /> 段（留空由大模型定）</label><span class="sq-grow"></span><button type="button" class="btn btn-sm btn-blue" data-act="go">✨ 开始拆</button></div>
      <div class="sq-sc-out"></div>
      <div class="sq-row hidden sq-sc-end"><span class="sq-grow"></span><button type="button" class="btn btn-sm" data-act="append">接在当前工程后面</button><button type="button" class="btn btn-sm btn-blue" data-act="fresh">新建工程放进去</button></div>`, 'sq-scriptbox');
    let res = null, busy = false;
    m.$('.sq-script').addEventListener('input', e => { scriptText = e.target.value; });
    const cards = () => res.shots.map(x => newSeg({ name: x.title, seconds: x.seconds, prompt: x.prompt, cont: { on: x.join === 'continue', ctx: 22, mode: 'guide', redraw: 0.1 }, collapsed: res.shots.length > 4 }));
    m.ov.addEventListener('click', async e => {
      const a = e.target.dataset?.act;
      if (a === 'go') {
        if (busy) return;
        if (!scriptText.trim()) return toast('请先把剧本或故事贴进来');
        busy = true; e.target.disabled = true; e.target.textContent = '正在拆…';
        try {
          res = await apiJson('/api/seq/script-split', { method: 'POST', body: JSON.stringify({ script: scriptText, count: Math.max(0, Math.min(40, Math.round(+m.$('.sq-sc-n').value || 0))) }) });
          m.$('.sq-sc-out').innerHTML = (res.look ? `<div class="sq-sub"><b>公共提示词</b><br><span data-i18n-skip>${H(res.look)}</span></div>` : '')
            + res.shots.map((x, i) => `<div class="sq-sc-row"><b>第 ${i + 1} 段</b> <span data-i18n-skip>${H(x.title)}</span> <span class="sq-sub">${fmtS(x.seconds)} 秒 · ${i ? (x.join === 'continue' ? '承接上段' : '硬切') : '开场'}</span><div class="sq-sub" data-i18n-skip>${H(x.prompt)}</div></div>`).join('');
          m.$('.sq-sc-end').classList.remove('hidden');
        } catch (err) { toast('拆段失败：' + (err.message || err)); }
        busy = false; e.target.disabled = false; e.target.textContent = '✨ 开始拆';
      } else if (a === 'fresh' && res) {
        const d = defaultProject();
        d.pub.prompt = res.look; d.segs = cards();
        if (await openProject(d)) { m.close(); toast(`已新建工程，放进 ${res.shots.length} 段；原来的工程存好了`); }
      } else if (a === 'append' && res) {
        const add = cards(), only = P.segs.length === 1 && !P.segs[0].out && !(P.segs[0].prompt || '').trim() && P.segs[0].type !== 'clip';
        if (only) P.segs = add; else P.segs.push(...add);
        if (!P.pub.prompt.trim()) P.pub.prompt = res.look; else if (res.look) add.forEach(s => { s.prompt = `${res.look}\n${s.prompt}`; });
        save(); render(); m.close(); toast(`已加上 ${add.length} 段`);
      }
    });
  }

  // ------------------------------------------------------------------ public API
  const api = {
    openScript, openProjects,
    init() { render(); refreshStatus(); schedulePoll(); },
    render,
    set(k, v, quiet) {
      if (k === 'pubOpen') P.pub.open = v;
      else if (k === 'pubPrompt') P.pub.prompt = v;
      else if (k === 'contLoraFile') P.pub.contLora = { ...(P.pub.contLora || { strength: 0.5 }), file: v };
      else if (k === 'contLoraStr') P.pub.contLora = { ...(P.pub.contLora || { file: '' }), strength: Number.isFinite(Number(v)) ? Number(v) : 0 };
      else P[k] = v;
      save(); if (!quiet) render();
    },
    seg(id, k, v) {
      const s = segById(id); if (!s) return;
      s[k] = v;
      if (k === 'seconds') s.seconds = Math.max(0.5, Math.min(60, Number(v) || 5));
      if (k === 'usePublic' && !v && P.pub.assets.some(a => a.id === s.audio.src)) s.audio.src = '';
      save(); render();
    },
    segQuiet(id, k, v) { const s = segById(id); if (s) { s[k] = v; save(); } },
    prompt(id, ta) {
      const s = segById(id); if (!s) return;
      s.prompt = ta.value; save();
      const chip = ta.closest('.sq-card')?.querySelector('.sq-st');
      if (chip) chip.outerHTML = statusChip(s);
      if (/[@＠]/.test(ta.value.slice(ta.selectionStart - 1, ta.selectionStart))) showPop(ta, s); else hidePop();  // Local: ＠ too
    },
    promptKey(e) { if (e.key === 'Escape') hidePop(); },
    async ai(id) {
      const s = segById(id); if (!s || aiBusy[id]) return;
      const i = P.segs.indexOf(s);
      const r = aiRequest(s, i);
      if (r.error) { toast(r.error); return; }
      aiBusy[id] = true; render();
      try {
        const res = await apiJson(r.url, { method: 'POST', body: JSON.stringify(r.body) });
        const cur = segById(id); if (!cur || !res?.prompt) throw new Error('大模型没有返回提示词');
        cur.aiPrev = cur.prompt;
        cur.prompt = String(res.prompt).trim();
        cur.tagMap = Object.fromEntries(refsOf(cur).map(r => [r.a.id, r.tag]));   // tags were written against today's numbering
        save();
        toast(res.h3_validation && res.h3_validation.ok === false
          ? `第 ${i + 1} 段已写入，但 H3 格式校验没完全通过，请看一下`
          : `第 ${i + 1} 段提示词已写好（${r.label}）`);
      } catch (err) {
        toast(`第 ${i + 1} 段 AI 写词失败：${err.message || err}`);
      } finally {
        delete aiBusy[id]; render();
      }
    },
    aiUndo(id) {
      const s = segById(id); if (!s || s.aiPrev == null) return;
      s.prompt = s.aiPrev; delete s.aiPrev; s.tagMap = Object.fromEntries(refsOf(s).map(r => [r.a.id, r.tag])); save(); render();
    },
    insertTag(id, tag) {
      const ta = document.querySelector(`.sq-ta[data-seg="${id}"]`);
      const s = segById(id); if (!s || !ta) return;
      const p = ta.selectionStart ?? ta.value.length;
      ta.value = ta.value.slice(0, p) + tag + ta.value.slice(p);
      s.prompt = ta.value; save(); ta.focus();
    },
    cont(id, k, v) { const s = segById(id); if (!s) return; s.cont[k] = v; save(); render(); },
    audio(id, k, v) {
      const s = segById(id); if (!s) return;
      s.audio[k] = v;
      if (k === 'mode' && v === 'lock' && !s.audio.src) {
        const first = [...(s.usePublic ? P.pub.assets : []), ...s.assets].find(a => a.kind === 'audio');
        if (first) s.audio.src = first.id;
      }
      save(); render();
    },
    async addAudio(id) {
      const s = segById(id); if (!s) return;
      const files = await pickFiles(KIND.audio.accept, false);
      if (!files.length) return;
      await addAssets(s.assets, files);
      const a = s.assets.filter(x => x.kind === 'audio').pop();
      if (a) { s.audio.mode = 'lock'; s.audio.src = a.id; }
      save(); render();
    },
    ov(id, k, v) {
      const s = segById(id); if (!s) return;
      if (v === '' || v == null) delete s.ov[k];
      else s.ov[k] = ['steps', 'seed'].includes(k) ? Math.round(Number(v)) : (['cfg', 'lora_strength'].includes(k) ? Number(v) : v);
      save(); render();
    },
    refmod(id, k, act, v) {
      const s = segById(id); if (!s) return;
      if (act === 'add' && v) { if (!s.refmods.some(r => r.name === v)) s.refmods.push({ name: v, strength: 1.0 }); }
      else if (act === 'del') s.refmods.splice(k, 1);
      else if (act === 'strength') s.refmods[k].strength = Math.max(0, Math.min(1, v));
      save(); render();
    },
    async frame(id, which, clear) {
      const s = segById(id); if (!s) return;
      if (clear === null) { s[which] = null; save(); render(); return; }
      const files = await pickFiles('image/*', false);
      if (!files.length) return;
      try { s[which] = await uploadOne(files[0]); } catch (e) { toast(e.message); }
      save(); render();
    },
    /** Local: Ctrl+V over the 多段 panel. Frame slot → that frame; a card → its own assets; 公共参数 → public assets.
     *  Returns false when the pointer is not over any of them (the generic upload-box paste then decides). */
    pasteFiles(el, files) {
      const slot = el?.closest?.('#pv-seq-box .sq-slot[data-seg]');
      const card = el?.closest?.('#pv-seq-box .sq-card[data-id]');
      const pub = el?.closest?.('#pv-seq-box .sq-pub');
      if (!slot && !card && !pub) return false;
      if (pub && !P.pub.open) { toast('先展开「公共参数」再粘贴'); return true; }
      (async () => {
        if (slot) {
          const s = segById(slot.dataset.seg); if (!s) return;
          const img = files.find(f => (f.type || '').startsWith('image/') || /\.(png|jpe?g|webp|bmp|gif|avif)$/i.test(f.name || ''));
          if (!img) { toast('首尾帧只能放图片'); return; }
          try { s[slot.dataset.which] = await uploadOne(img); } catch (e) { toast(e.message); }
        } else if (card) {
          const s = segById(card.dataset.id); if (!s) return;
          await addAssets(s.assets, files);
        } else {
          await addAssets(P.pub.assets, files);
        }
        save(); render();
      })();
      return true;
    },
    async addPub() {
      const files = await pickFiles('image/*,video/*,.wav,.mp3,.m4a,.flac,.ogg', true);
      if (!files.length) return;
      await addAssets(P.pub.assets, files);
      save(); render();
    },
    async addOwn(id) {
      const s = segById(id); if (!s) return;
      const files = await pickFiles('image/*,video/*,.wav,.mp3,.m4a,.flac,.ogg', true);
      if (!files.length) return;
      await addAssets(s.assets, files);
      save(); render();
    },
    assetSet(ctx, segId, aid, k, v) { const a = findAsset(ctx, aid, segId); if (a) { a[k] = v; save(); } },
    delAsset(ctx, aid, segId) {
      if (ctx === 'pub') {
        if (!confirm('删除这个公共素材？所有段都会去掉它，后面素材的编号会往前补。')) return;
        P.pub.assets = P.pub.assets.filter(a => a.id !== aid);
        P.routes.forEach(r => segsOf(r).forEach(s => { delete s.pubTrim[aid]; if (s.audio.src === aid) s.audio.src = ''; }));
      } else {
        const s = segById(segId); if (!s) return;
        s.assets = s.assets.filter(a => a.id !== aid);
        if (s.audio.src === aid) s.audio.src = '';
      }
      save(); render();
    },
    trim: openTrim,
    addSeg() {
      const last = P.segs[P.segs.length - 1];
      const s = newSeg(last ? { type: last.type === 'clip' ? 't2v' : last.type, seconds: last.seconds, cont: Object.assign({}, last.cont, { dir: 'fwd' }, last.type === 'clip' ? { on: true } : {}), ov: Object.assign({}, last.ov), refmods: JSON.parse(JSON.stringify(last.refmods || [])) } : {});
      if (last) last.collapsed = true;
      P.segs.push(s); save(); render();
      setTimeout(() => document.querySelector(`.sq-ta[data-seg="${s.id}"]`)?.focus(), 30);
    },
    /** +Before: a new card in front of the film; the old first card gets an 倒接 seam (its opening ends the new one). */
    addBefore() {
      const first = P.segs[0];
      if (!first) return api.addSeg();
      if (!P.contEnabled) P.contEnabled = true;
      const s = newSeg({ type: 't2v', seconds: first.seconds, ov: Object.assign({}, first.ov), refmods: JSON.parse(JSON.stringify(first.refmods || [])) });
      first.cont = Object.assign({ ctx: 22, mode: 'guide', redraw: 0.1 }, first.cont, { on: true, dir: 'back' });
      P.segs.unshift(s); save(); render();
      toast('已在最前面加了一段：它的结尾会接上原来第 1 段的开头（原来的段编号都往后挪一位，已出的片不受影响）');
      setTimeout(() => document.querySelector(`.sq-ta[data-seg="${s.id}"]`)?.focus(), 30);
    },
    dup(id) {
      const i = P.segs.findIndex(s => s.id === id); if (i < 0) return;
      const c = JSON.parse(JSON.stringify(P.segs[i]));
      c.id = uid(); c.out = null; c.lastSig = ''; c.assets.forEach(a => { a.id = uid(); }); c.tagMap = {}; c.pubTrim = {};
      if (c.cont) c.cont.dir = 'fwd';
      delete c.loop;
      P.segs.splice(i + 1, 0, newSeg(c)); save(); render();
      if (c.type === 'clip') importClip(P.segs[i + 1]);
    },
    // ---- 导入视频当一段
    async addClip() {
      const files = await pickFiles('video/*', false); if (!files.length) return;
      let a; toast('正在导入视频…');
      try { a = await uploadOne(files[0]); } catch (e) { return toast(e.message); }
      if (a.kind !== 'video') return toast('这里只能选视频');
      const s = newSeg({ type: 'clip', clip: a, name: (a.name || '').replace(/\.[^.]+$/, '').slice(0, 40), seconds: a.dur || 5, run: false, usePublic: false, cont: { on: false, ctx: 22, mode: 'guide', redraw: 0.1 } });
      P.segs.push(s); save(); render();
      if (await importClip(s)) toast(`已导入第 ${P.segs.indexOf(s) + 1} 段：可以在它后面续写，也可以拖动换位置`);
    },
    trimClip(id) { const s = segById(id); if (s?.clip) openTrim('clip', s.clip.id, id); },
    // ---- 闭环
    addLoop() {
      const last = P.segs[P.segs.length - 1];
      if (loopOn(P.segs.length - 1)) return api.loop(last.id, 'on', false);
      if (!P.contEnabled) P.contEnabled = true;
      P.segs.push(newSeg({ type: 't2v', seconds: 4, name: '闭环', ov: clone(last.ov || {}), refmods: clone(last.refmods || []), loop: { on: true, ctx: 22 }, cont: { on: true, dir: 'fwd', ctx: 22, mode: 'guide', redraw: 0.1 } }));
      save(); render(); focusCard(P.segs[P.segs.length - 1].id);
      toast('已加一段闭环：开头接最后一段，结尾接回第 1 段的开头。写清楚怎么走回开场的样子，出片后整片首尾相连，可以循环播放');
    },
    loop(id, k, v) { const s = segById(id); if (!s) return; s.loop = { ctx: 22, ...(s.loop || {}), [k]: v }; save(); render(); },
    // ---- 起名、收藏
    nameSeg(id, v) { P.routes.flatMap(segsOf).filter(s => s.id === id).forEach(s => { s.name = String(v || '').trim().slice(0, 40); }); save(); paintTree(); },
    star(key) { if (P.stars[key]) delete P.stars[key]; else P.stars[key] = 1; save(); render(); },
    // ---- 重拍片刻 / 精修
    async redo(job) {
      if (live?.running) { toast('正在出片，等这次跑完再重拍'); return false; }
      redoJob = job;
      try { await submitGeneration(); } finally { redoJob = null; }
      return true;
    },

    del(id) {
      if (P.segs.length <= 1) return toast('至少保留 1 段');
      const s = segById(id);
      if ((s.prompt || '').trim() && !confirm(`删除第 ${P.segs.indexOf(s) + 1} 段？`)) return;
      const pairs = seamPairs();
      P.segs = P.segs.filter(x => x.id !== id);
      cutNewSeams(pairs); save(); render();
    },
    /** A Bridge between card i-1 and card i (the seam above `id`): opens on i-1's ending, ends on i's opening. */
    insertBridge(id) {
      const i = P.segs.findIndex(s => s.id === id); if (i <= 0) return;
      const nx = P.segs[i], pv = P.segs[i - 1];
      if (!P.contEnabled) P.contEnabled = true;
      const base = { ctx: 22, mode: 'guide', redraw: 0.1 };
      const m = newSeg({ type: 't2v', seconds: 3, ov: Object.assign({}, pv.ov), refmods: JSON.parse(JSON.stringify(pv.refmods || [])),
        cont: Object.assign({}, base, { on: true, dir: 'fwd' }) });
      nx.cont = Object.assign({}, base, nx.cont, { on: true, dir: 'back' });
      P.segs.splice(i, 0, m); save(); render();
      toast(`已插入过渡段（第 ${i + 1} 段）：开头接第 ${i} 段，结尾接第 ${i + 2} 段。两边都出片后它才出；原来两段的片不动`);
      setTimeout(() => document.querySelector(`.sq-ta[data-seg="${m.id}"]`)?.focus(), 30);
    },
    async exportRangeFilm() {
      const n = P.segs.length;
      const ans = prompt(`导出第几段到第几段？（共 ${n} 段，例如 2-4；只写一个数字就是只导出那一段）`, n > 1 ? `1-${n}` : '1');
      if (ans == null) return;
      const m = String(ans).trim().match(/^(\d+)\s*(?:[-–~\u81f3\u5230]\s*(\d+))?$/);
      if (!m) return toast('没看懂范围，写成 2-4 这样');
      const a = Math.max(1, Math.min(n, +m[1])), b = Math.max(1, Math.min(n, +(m[2] || m[1])));
      exportRange = [Math.min(a, b), Math.max(a, b)];
      return api.exportFilm(true);
    },
    async exportFilm(keepRange) {
      if (!keepRange) exportRange = null;
      if (live?.running) return toast('正在出片，等这次跑完再导出整片');
      if (!P.segs.some(s => s.out)) return toast('还没有任何一段出过片，没法导出整片');
      if (!api.confirmFilm(exportRange)) return;
      return api.submitFilm(exportRange, false);
    },
    /** Says what is off about the segments an export would join; false = the user backed out. */
    confirmFilm(range) {
      const notes = [];
      P.segs.forEach((s, i) => {
        if (range && (i + 1 < range[0] || i + 1 > range[1])) return;
        if (!s.out) notes.push(`第 ${i + 1} 段还没出过片，不进整片`);
        else if (chainStale(s, i)) notes.push(`第 ${i + 1} 段是接着上一段旧版本出的，接缝可能对不上`);
        else if (s.lastSig && s.lastSig !== sigOf(s)) notes.push(`第 ${i + 1} 段改过参数还没重跑，会用上次的成片`);
      });
      return !notes.length || confirm('导出整片（用每段当前的主线版本，不重跑）：\n\n' + notes.join('\n') + '\n\n继续导出？');
    },
    async submitFilm(range, preview) {
      exportRange = range; exportPreview = preview; exportMode = true;
      try { await submitGeneration(); } finally { exportMode = false; exportPreview = false; exportRange = null; }
    },
    playFilm(range) { openPlayer(range); },
    viewTake(id, key) { viewTake[id] = key; render(); },
    // ---- 出入点 (Local): in/out per version; the raw clip is never touched
    async _trim(id, key, upd) {
      const s = segById(id), t = (s?.out?.takes || []).find(x => x.key === key); if (!t) return;
      if (live?.running) return toast('正在出片，等这次跑完再改出入点');
      const body = { project_id: P.projectId, seg_id: id, key, in_f: t.in_f ?? null, out_f: t.out_f ?? null, ...upd };
      let res;
      try {
        res = await apiJson('/api/seq/take/trim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      } catch (e) { return toast('改出入点失败：' + (e.message || e)); }
      const before = effOut(t);
      Object.assign(t, { span: res.span, span0: res.span0, in_f: res.in_f, out_f: res.out_f });
      const i = P.segs.indexOf(s), redo = [];
      if (key === s.out.active && effOut(t) !== before) dependents(i).forEach(j => { if (contFwd(j)) { P.segs[j].run = true; redo.push(j + 1); } });
      save(); render(); refreshStatus();
      toast(`第 ${i + 1} 段 #${t.n}：成片用 ${(res.span[0] / 24).toFixed(2)}s–${(res.span[1] / 24).toFixed(2)}s` + (redo.length ? `；接着它的第 ${redo.join('、')} 段已勾上运行，点生成会从新出点重新接` : ''));
      return true;
    },
    editTake(id, key) { openEditor(id, key); },
    async pickTake(id, key) {
      const s = segById(id); if (!s || !s.out || switching) return;
      if (live?.running) return toast('正在出片，等这次跑完再切换版本');
      const i = P.segs.indexOf(s), t = takesOf(s).find(x => x.key === key); if (!t) return;
      // what continues from this card goes along: a version already made from the new one is picked, else it re-runs
      const plan = new Map([[i, t]]), redo = [];
      const on = j => plan.get(j) || mainTake(P.segs[j]);
      const near = j => needSrcs(j).map(x => P.segs.indexOf(x));
      const fits = (x, j) => near(j).every(k => {
        const nb = on(k), src = tSrcs(x).find(q => q.sid === P.segs[k].id);
        return nb && src && !src.gone && src.key === nameOf(nb) && (src.dir !== 'prev' || (src.out ?? null) === effOut(nb));
      });
      dependents(i).forEach(j => {
        if (near(j).some(k => redo.includes(k))) { redo.push(j); return; }
        const ok = takesOf(P.segs[j]).filter(x => fits(x, j)), now = mainTake(P.segs[j]);
        if (ok.length) plan.set(j, ok.includes(now) ? now : ok[ok.length - 1]); else redo.push(j);
      });
      const moved = [...plan].filter(([j, x]) => x !== mainTake(P.segs[j]));
      const lost = moved.filter(([j]) => edited(P.segs[j])).map(([j]) => j + 1).sort((a, b) => a - b);
      if (lost.length && !confirm(`第 ${lost.join('、')} 段有改了还没跑的内容，切换后会换回那个版本出片时的提示词和设置。继续？`)) return;
      const next = P.segs.map(x => ({ ...x, cont: { ...x.cont } }));
      moved.forEach(([j, x]) => {
        if (!x.ui_snap) return;
        // a card the one above ends on (倒接) keeps that seam: the version was made before it existed
        const keepSeam = seamDir(j) === 'back';
        SNAP_KEYS.forEach(k => { if (k in x.ui_snap && x.ui_snap[k] !== null && !(k === 'cont' && keepSeam)) next[j][k] = clone(x.ui_snap[k]); });
      });
      const active = Object.fromEntries(P.segs.map((x, j) => [x.id, on(j)?.key || '']));
      switching = true;
      try { await applyRoute(next, active, null); } catch (e) { return toast('切换失败：' + (e.message || e)); } finally { switching = false; }
      moved.forEach(([j]) => SNAP_KEYS.forEach(k => { P.segs[j][k] = next[j][k]; }));
      moved.sort((a, b) => a[0] - b[0]).forEach(([j, x]) => { const c = P.segs[j]; c.out.active = x.key; delete viewTake[c.id]; });
      moved.forEach(([j]) => { P.segs[j].lastSig = sigOf(P.segs[j]); });
      redo.forEach(j => { P.segs[j].run = true; });
      delete viewTake[id];
      save(); render(); refreshStatus();
      const along = moved.map(([j]) => j).filter(j => j !== i).map(j => j + 1), again = redo.map(j => j + 1).sort((a, b) => a - b);
      toast(`第 ${i + 1} 段主线换成 #${t.n || ''}` + (along.length ? `；第 ${along.join('、')} 段跟着换成了接它的版本` : '')
        + (again.length ? `；承接它的第 ${again.join('、')} 段已勾上运行，点生成会重跑` : ''));
    },
    // ---- 故事板树谱 routes
    paintTree,
    treeView(on) { paintTree(); tree?.show(on); },
    async goRoute(rid) {
      const r = P.routes.find(x => x.id === rid);
      if (!r || rid === P.rid) return true;
      const ok = await enterRoute(r);
      if (!ok) render();   // the dropdown goes back to the route that is still current
      return ok;
    },
    renameRoute(rid) {
      const r = P.routes.find(x => x.id === rid); if (!r) return;
      const v = prompt('路线名称', r.name); if (v == null || !v.trim()) return;
      r.name = v.trim().slice(0, 40); save(); render();
    },
    /** A new route that shares everything up to card id and goes on from there; cut = frame it is cut at (null = its end). */
    async fork(id, cut) {
      const i = P.segs.findIndex(s => s.id === id); if (i < 0) return false;
      const s = P.segs[i], t = mainTake(s);
      if (!t) { toast(`第 ${i + 1} 段还没有成片，出片后才能从它分叉`); return false; }
      const m = marks();
      const n = newSeg({ type: s.type === 'r2v' ? 'r2v' : 't2v', seconds: s.seconds, cont: { ctx: 22, mode: 'guide', redraw: 0.1, ...s.cont, on: true, dir: 'fwd' }, ov: clone(s.ov), refmods: clone(s.refmods || []) });
      const segs = keepClean(P.segs, () => [...P.segs.slice(0, i + 1).map(x => { const c = clone(x); c.run = !outOf(x) && x.run; c.collapsed = true; return c; }), n]);
      if (cut != null) m.trims[id] = [t.in_f ?? null, cut];
      const name = branchName();
      if (!P.contEnabled) P.contEnabled = true;
      const ok = await enterRoute({ id: uid(), name, segs, ...m });
      if (ok) { tree?.select(n.id); focusCard(n.id); toast(`已新开「${name}」：从第 ${i + 1} 段${cut != null ? `第 ${cut} 帧` : '结尾'}接着拍。写好提示词点生成，原来的路线不变`); }
      return ok;
    },
    /** Join the end of card id to the opening of a card that exists already (any route): a new route = this one up to
     *  card id, a new card in between, then the target and what follows it there. The first card = a circle. */
    async joinTo(id, rid, target) {
      const i = P.segs.findIndex(s => s.id === id), r = P.routes.find(x => x.id === rid); if (i < 0 || !r) return false;
      const list = segsOf(r), j = list.findIndex(s => s.id === target), m = marks(); if (j < 0) return false;
      const act = r.id === P.rid ? m : { active: r.active || {}, trims: r.trims || {} };
      if (!mainTake(P.segs[i])) { toast(`第 ${i + 1} 段还没有成片，没法从它接出去`); return false; }
      if (!routeTake(r, list[j])) { toast('要接上去的那一段还没有成片'); return false; }
      const head = P.segs.slice(0, i + 1), tail = list.slice(j), used = new Set(head.map(s => s.id));
      const loop = target === P.segs[0].id;
      if (!loop && tail.some(s => used.has(s.id))) { toast('那一段在这条路线前面已经出现过，接上去会重复。想让整片循环，就点第 1 段'); return false; }
      const base = { ctx: 22, mode: 'guide', redraw: 0.1 };
      const n = newSeg({ type: 't2v', seconds: 4, name: loop ? '闭环' : '', ov: clone(P.segs[i].ov || {}), refmods: clone(P.segs[i].refmods || []), cont: { ...base, on: true, dir: 'fwd' }, ...(loop ? { loop: { on: true, ctx: 22 } } : {}) });
      const copy = x => { const c = bare(x); c.run = !outOf(x) && x.run; c.collapsed = true; return newSeg(c); };
      const segs = [...keepClean(P.segs, () => head.map(x => { const c = clone(x); c.run = !outOf(x) && x.run; c.collapsed = true; return c; })), n, ...(loop ? [] : tail.map((x, k) => { const c = copy(x); if (!k) c.cont = { ...base, ...c.cont, on: true, dir: 'back' }; return c; }))];
      const real = P.segs; let same;   // cards that were up to date on their own route stay so: only the seam before them is new
      P.segs = list; try { same = new Set(tail.filter(s => s.lastSig && s.lastSig === sigOf(s)).map(s => s.id)); } finally { P.segs = real; }
      const active = {}, trims = {};
      head.forEach(s => { if (m.active[s.id]) { active[s.id] = m.active[s.id]; trims[s.id] = m.trims[s.id]; } });
      if (!loop) tail.forEach(s => { const t = routeTake(r, s); if (t) { active[s.id] = t.key; if (act.trims[s.id]) trims[s.id] = act.trims[s.id]; } });
      if (!P.contEnabled) P.contEnabled = true;
      const name = branchName();
      const ok = await enterRoute({ id: uid(), name, segs, active, trims });
      if (ok) { if (!loop) { P.segs.forEach(s => { if (same.has(s.id)) s.lastSig = sigOf(s); }); save(); render(); } tree?.select(n.id); focusCard(n.id); toast(`已新开「${name}」：中间加了一段，开头接第 ${i + 1} 段，结尾接上你选的那一段。写好提示词点生成，原来的片都不动`); }
      return ok;
    },
    /** A new route where card id is made again between the same neighbours: every joined seam stays locked. */
    async retake(id) {
      const i = P.segs.findIndex(s => s.id === id); if (i < 0) return false;
      if (P.segs[i].type === 'clip') { toast('导入的视频不能重做，只能剪'); return false; }
      const s = P.segs[i], nx = P.segs[i + 1];
      const up = !!seamDir(i), down = !!nx && !!seamDir(i + 1);
      if (!up && !down) { toast('这一段和前后都是硬切，不用锁接缝，点「再抽一次」就行'); return false; }
      const miss = [up && !mainTake(P.segs[i - 1]) ? i : 0, down && !mainTake(nx) ? i + 2 : 0].filter(Boolean);
      if (miss.length) { toast(`第 ${miss.join('、')} 段还没有成片，没法锁住接缝`); return false; }
      const base = { ctx: 22, mode: 'guide', redraw: 0.1 };
      const n = newSeg({ ...bare(s), id: uid(), lastSig: '', run: true, reroll: false, collapsed: false, cont: { ...base, ...s.cont, on: up, dir: 'fwd' } });
      const segs = keepClean(P.segs, () => P.segs.map((x, j) => {
        if (j === i) return n;
        const c = clone(x); c.run = !outOf(x) && x.run; c.collapsed = true;
        if (j === i + 1 && down) c.cont = { ...base, ...c.cont, on: true, dir: 'back' };
        return c;
      }));
      const name = branchName();
      const ok = await enterRoute({ id: uid(), name, segs, ...marks() });
      if (ok) {
        tree?.select(n.id); focusCard(n.id);
        toast(`已新开「${name}」重做第 ${i + 1} 段：` + [up ? `开头锁住第 ${i} 段的结尾` : '', down ? `结尾锁住第 ${i + 2} 段的开头` : ''].filter(Boolean).join('，') + '。改好提示词点生成，前后的片都不动');
      }
      return ok;
    },
    async delRoute(rid) {
      const r = P.routes.find(x => x.id === rid); if (!r) return;
      if (P.routes.length < 2) return toast('只剩这一条路线了，不能删');
      if (live?.running) return toast('正在出片，等这次跑完再删路线');
      const others = P.routes.filter(x => x.id !== rid), shared = new Set(others.flatMap(x => segsOf(x).map(s => s.id)));
      const own = segsOf(r).filter(s => !shared.has(s.id)), clips = own.flatMap(s => takesOf(s).map(t => ({ sid: s.id, key: t.key })));
      const pick = await askChoice('删除路线', `删除「${H(r.name)}」？和别的路线共用的段不受影响。` + (clips.length ? `<br><br>只有这条路线在用的视频：<b>${clips.length}</b>。一起删掉的话，缓存和画廊里的都会删除，<b>删了不能恢复</b>；留着的话文件还占着硬盘，但故事板树谱上看不到了。` : ''),
        [{ label: '取消', value: null }, ...(clips.length ? [{ label: '只删路线，视频留着', value: 'keep' }, { label: '连视频一起删', value: 'all', cls: 'btn-red' }] : [{ label: '删除', value: 'keep', cls: 'btn-red' }])]);
      if (!pick || !P.routes.includes(r)) return;
      if (rid === P.rid) { const at = P.routes.indexOf(r); if (!(await enterRoute(P.routes[at - 1] || P.routes[at + 1]))) return; }
      P.routes = P.routes.filter(x => x !== r);
      let bad = 0;
      if (pick === 'all') for (const c of clips) {
        try {
          await apiJson('/api/seq/take/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ project_id: P.projectId, seg_id: c.sid, key: c.key, cascade: false }) });
        } catch (e) { bad += 1; }
      }
      save(); render(); await refreshStatus();
      if (pick === 'all') globalThis.refreshGalleryAfterDelete?.();
      toast(bad ? `路线已删除，但有 ${bad} 个视频没删掉` : `已删除「${r.name}」`);
    },
    exportTo(id) {
      const i = P.segs.findIndex(s => s.id === id); if (i < 0) return;
      exportRange = [1, i + 1];
      return api.exportFilm(true);
    },
    editCard(id) { const s = segById(id); if (!s) return; s.collapsed = false; save(); render(); focusCard(id); },
    async delTake(id, key) {
      const s = segById(id); if (!s || !s.out) return;
      if (live?.running) return toast('正在出片，等这次跑完再删版本');
      const i = P.segs.indexOf(s);
      const t = (s.out.takes || []).find(x => x.key === key); if (!t) return;
      const twin = (s.out.takes || []).some(x => x.key !== key && nameOf(x) === nameOf(t));   // same ends: it carries on for them
      const kids = twin ? [] : childrenOf([key, nameOf(t)]), users = P.routes.filter(r => r.id !== P.rid && r.active?.[id] === key);
      const head = `删除第 ${i + 1} 段 #${t.n}${key === s.out.active ? '（主线）' : ''}？<br>会删掉它的缓存文件和画廊里出过的这一段视频，<b>删了不能恢复</b>。`
        + (users.length ? `<br><b>「${H(users.map(r => r.name).join('」「'))}」也在用这个版本。</b>` : '');
      const pick = kids.length
        ? await askChoice('删除版本', `${head}<br><br>下面这些版本是接着它出的：<br><b>${H(listTakes(kids))}</b><br>要一起删掉吗？保留的话会标成「接的版本已删除」。`,
            [{ label: '取消', value: null }, { label: '保留它们，只删这个', value: 'keep' }, { label: '一起删除', value: 'all', cls: 'btn-red' }])
        : await askChoice('删除版本', head, [{ label: '取消', value: null }, { label: '删除', value: 'one', cls: 'btn-red' }]);
      if (!pick) return;
      let res;
      try {
        res = await apiJson('/api/seq/take/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_id: P.projectId, seg_id: id, key, cascade: pick === 'all' }) });
      } catch (e) { return toast('删除失败：' + (e.message || e)); }
      delete viewTake[id];
      await refreshStatus();
      // segments whose main line moved: re-tick what continues from them
      const redo = new Set();
      (res.main_changed || []).forEach(sid => {
        const sg = segById(sid); if (!sg) return;
        // Local: deleting a version only removes its video and cache; the card (prompt etc.) stays as typed.
        dependents(P.segs.indexOf(sg)).forEach(j => { P.segs[j].run = true; redo.add(j + 1); });
      });
      save(); render();
      if ((res.outputs || []).length || (res.deleted || []).length) globalThis.refreshGalleryAfterDelete?.();  // Local: the deleted takes' videos leave the gallery now
      const n = (res.deleted || []).length, o = (res.outputs || []).length;
      toast(`已删除 ${n} 个版本` + (o ? `、画廊里 ${o} 个片段` : '') + (redo.size ? `；承接的第 ${[...redo].sort((a, b) => a - b).join('、')} 段已勾上运行` : ''));
    },
    reroll(id) {
      const s = segById(id); if (!s) return;
      s.reroll = !s.reroll;
      if (s.reroll) s.run = true;
      save(); render();
    },
    lora(id, k, act, v) {
      const s = segById(id); if (!s) return;
      const list = Array.isArray(s.ov.extra_loras) ? s.ov.extra_loras : (s.ov.extra_loras = []);
      if (act === 'add') list.push({ file: '', strength: 1.0 });
      else if (act === 'del') list.splice(k, 1);
      else if (act === 'file') list[k].file = v;
      else if (act === 'strength') list[k].strength = Number(v);
      if (!list.length) delete s.ov.extra_loras;
      save(); render();
    },
    aDragStart(e, ctx, sid, aid) {
      e.stopPropagation();
      aDrag = { ctx, sid, aid };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', aid);
      e.currentTarget.classList.add('dragging');
    },
    aDragOver(e, ctx, sid) {
      if (!aDrag || aDrag.ctx !== ctx || aDrag.sid !== sid) return;
      e.preventDefault(); e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      document.querySelectorAll('.sq-asset.drag-over').forEach(n => { if (n !== e.currentTarget) n.classList.remove('drag-over'); });
      if (e.currentTarget.dataset.aid !== aDrag.aid) e.currentTarget.classList.add('drag-over');
    },
    aDrop(e, ctx, sid, aid) {
      if (!aDrag || aDrag.ctx !== ctx || aDrag.sid !== sid) return;
      e.preventDefault(); e.stopPropagation();
      const list = ctx === 'pub' ? P.pub.assets : segById(sid)?.assets;
      const from = list ? list.findIndex(a => a.id === aDrag.aid) : -1, to = list ? list.findIndex(a => a.id === aid) : -1;
      aDrag = null;
      if (from < 0 || to < 0 || from === to) return render();
      const [m] = list.splice(from, 1); list.splice(to, 0, m);
      save(); render();   // render() renumbers <Picture n> etc. in every affected prompt
    },
    aDragEnd() { aDrag = null; document.querySelectorAll('.sq-asset.dragging,.sq-asset.drag-over').forEach(n => n.classList.remove('dragging', 'drag-over')); },
    dragStart(e, id) { dragId = id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', id); },
    dragOver(e) { if (dragId) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } },
    drop(e, id) {
      if (!dragId || dragId === id) { dragId = null; return; }
      e.preventDefault();
      const from = P.segs.findIndex(s => s.id === dragId), to = P.segs.findIndex(s => s.id === id);
      const pairs = seamPairs();
      const [m] = P.segs.splice(from, 1); P.segs.splice(to, 0, m);
      cutNewSeams(pairs);
      dragId = null; save(); render();
    },
    runOnly(id) {
      P.segs.forEach(s => { s._runSaved = s.run; s.run = s.id === id; });
      const restore = () => { P.segs.forEach(s => { if ('_runSaved' in s) { s.run = s._runSaved; delete s._runSaved; } }); save(); render(); };
      Promise.resolve(submitGeneration()).finally(restore);
    },
    menu(e) {
      e.stopPropagation();
      document.querySelector('.sq-menu')?.remove();
      const m = document.createElement('div');
      m.className = 'sq-menu';
      m.innerHTML = `<div data-a="playf" title="不导出，直接连着播放各段的主线版本；可以选范围、单独试看接缝">串播整片 / 指定范围</div><div data-a="film" title="把每段当前的主线版本拼成整片（按勾选的接缝设置处理），不重跑任何段">导出整片</div><div data-a="filmr" title="只把其中几段（例如第 2–4 段）拼起来导出">导出指定范围…</div><div class="sq-menu-sep"></div><div data-a="pexp" title="工程 + 所有用到的图片、视频、音频打成一个 zip，换电脑或发给别人都能直接导入">导出工程包（含素材 .zip）</div><div data-a="pimp">导入工程包 (.zip)</div><div class="sq-menu-sep"></div><div data-a="exp" title="只有段落和参数，素材还指向这台电脑上的文件">只导出工程 JSON（不含素材）</div><div data-a="imp">导入工程 / 故事板 JSON</div><div data-a="expand">全部展开</div><div data-a="fold">全部折叠</div><div class="sq-menu-sep"></div><div data-a="list" title="所有多段工程都自动存在这台电脑上，点开就能切换">切换工程…</div><div data-a="script">剧本拆段…</div><div data-a="new">新建空工程</div>`;
      const r = e.target.getBoundingClientRect();
      m.style.left = Math.max(8, r.right - 250) + 'px'; m.style.top = (r.bottom + 4) + 'px';
      document.body.appendChild(m);
      const off = () => { m.remove(); document.removeEventListener('click', off); };
      setTimeout(() => document.addEventListener('click', off), 0);
      m.addEventListener('click', async (ev) => {
        const a = ev.target.dataset.a;
        if (a === 'playf') { off(); api.playFilm(); return; }
        if (a === 'film') { off(); api.exportFilm(); return; }
        if (a === 'filmr') { off(); api.exportRangeFilm(); return; }
        if (a === 'pexp') { off(); api.exportPack(); return; }
        if (a === 'pimp') { off(); api.importPack(); return; }
        if (a === 'exp') {
          const blob = new Blob([JSON.stringify(P, null, 1)], { type: 'application/json' });
          const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = (P.name || 'seq') + '.json'; link.click();
        } else if (a === 'imp') {
          const files = await pickFiles('.json,application/json', false);
          if (files.length) api.importJson(await files[0].text());
        } else if (a === 'expand' || a === 'fold') {
          P.segs.forEach(s => { s.collapsed = a === 'fold'; }); save(); render();
        } else if (a === 'new') {
          off(); if (await openProject(defaultProject())) toast('已新建空工程；原来的工程存好了，用「工程 ▾ → 切换工程」可以切回'); return;
        } else if (a === 'list') { off(); openProjects(); return; } else if (a === 'script') { off(); api.openScript(); return; }
        off();
      });
    },
    async exportPack() {
      if (packBusy) return toast('工程包正在处理，请稍等');
      packBusy = true;
      toast('正在打包工程和素材…');
      try {
        const ui = JSON.parse(JSON.stringify(P));
        const res = await apiJson('/api/seq/pack/export', { method: 'POST', body: JSON.stringify({ ui }) });
        const link = document.createElement('a');
        link.href = res.url; link.download = res.name; document.body.appendChild(link); link.click(); link.remove();
        const mb = (res.bytes / 1048576).toFixed(1);
        toast(`已导出 ${res.name}（${res.segments} 段 · ${res.files} 个素材 · ${mb} MB）` + (res.missing?.length ? `；找不到的素材没打进去：${res.missing.join('、')}` : ''));
      } catch (err) {
        toast('导出工程包失败：' + (err.message || err));
      } finally { packBusy = false; }
    },
    async importPack() {
      if (packBusy) return toast('工程包正在处理，请稍等');
      const files = await pickFiles('.zip,application/zip', false);
      if (!files.length) return;
      const nonTrivial = P.segs.length > 1 || P.segs.some(s => (s.prompt || '').trim());
      if (nonTrivial && !confirm(`用工程包「${files[0].name}」替换当前的多段工程？（当前工程已自动存好，用「切换工程」可以找回）`)) return;
      packBusy = true;
      toast('正在导入工程包…');
      try {
        const fd = new FormData(); fd.append('file', files[0]);
        const resp = await fetch('/api/seq/pack/import', { method: 'POST', body: fd });
        const res = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(res.detail || `请求失败 (${resp.status})`);
        const d = res.ui || {};
        if (!Array.isArray(d.segs)) throw new Error('工程包里没有段落');
        if (!(await openProject(d))) return;
        toast(`已导入工程「${P.name}」：${P.segs.length} 段 · ${res.files} 个素材` + (res.missing?.length ? `；缺少：${res.missing.join('、')}` : ''));
      } catch (err) {
        toast('导入工程包失败：' + (err.message || err));
      } finally { packBusy = false; }
    },
    importJson(txt) {
      let d;
      try { d = JSON.parse(txt); } catch (e) { return toast('不是有效的 JSON'); }
      if (d && Array.isArray(d.segs)) {
        setProject(d);
      }
      else {
        const shots = Array.isArray(d) ? d : (d?.shots || []);
        if (!shots.length) return toast('JSON 里没有找到段 / shots');
        P.segs = shots.map(sh => newSeg({
          prompt: String(sh.prompt || ''), seconds: Number(sh.seconds) || (sh.frames ? sh.frames / FPS : 5),
          cont: { on: !!(sh.chain || sh.first_frame === 'prev'), ctx: 22, mode: 'guide', redraw: 0.1 },
        }));
      }
      save(); render(); toast(`已导入 ${P.segs.length} 段`);
    },
    validate() {
      if (redoJob) return [];
      if (exportMode) return P.segs.some(s => s.out) ? [] : ['还没有任何一段出过片，没法导出整片'];
      const msgs = [];
      const run = P.segs.filter(s => s.run && s.type !== 'clip');
      if (loopOn(P.segs.length - 1) && P.segs.every((s, i) => !i || seamDir(i) === 'back')) msgs.push('每一段都倒接后一段，最后一段又接回第 1 段，绕成了一圈，没有一段能先出');
      if (!run.length) msgs.push('没有勾选「运行」的段');
      P.segs.forEach((s, i) => {
        if (!s.run || s.type === 'clip') return;
        const n = i + 1;
        if (!(s.prompt || '').trim() && !(s.usePublic && P.pub.prompt.trim())) msgs.push(`第 ${n} 段还没写提示词`);
        const cont = contFwd(i) || contBack(i);
        if (s.type === 'i2v' && !cont && !s.first) msgs.push(`第 ${n} 段是「首帧」但没传首帧图`);
        if (s.type === 'fl2v' && !s.last && !(s.first && !cont)) msgs.push(`第 ${n} 段是「首尾帧」但首帧、尾帧都没有`);
        if (s.type === 'r2v' && !refsOf(s).length && !(s.refmods || []).length) msgs.push(`第 ${n} 段是「多参考」但没有素材`);
        if (s.audio.mode === 'lock' && !s.audio.src) msgs.push(`第 ${n} 段选了锁定音频驱动，但没选音频`);
        const bad = badTags(s);
        if (bad.length) msgs.push(`第 ${n} 段提示词里 ${bad.join('、')} 没有对应素材`);
        if (contFwd(i)) {
          const prev = P.segs[i - 1];
          if (!prev.run && !prev.out) msgs.push(`第 ${n} 段要承接第 ${i} 段，但第 ${i} 段没勾运行也没有成片`);
        }
        if (contBack(i)) {
          const nx = P.segs[i + 1];
          if (!nx.run && !nx.out) msgs.push(`第 ${n} 段要倒接第 ${n + 1} 段，但第 ${n + 1} 段没勾运行也没有成片`);
        }
        if (loopOn(i) && !P.segs[0].run && !P.segs[0].out) msgs.push(`第 ${n} 段的结尾要接回第 1 段，但第 1 段没勾运行也没有成片`);
      });
      return msgs;
    },
    payload(forSubmit) {
      if (window.__wsSnapshot) forSubmit = false;   // workspace snapshot, not a real submit
      P.segs.forEach(reconcileTags);
      chainPublicTrims();
      const film = exportMode || !!redoJob;   // neither renders a card from its settings
      const segs = P.segs.map((s, i) => {
        const cont = contFwd(i);
        const bwd = contBack(i);
        const nc = bwd ? P.segs[i + 1].cont : null;
        if (s.type === 'clip') return { id: s.id, type: 'clip', seconds: Number(s.seconds) || 5, prompt: '', prompt_neg: '', run: false, continue_prev: false, ctx: 0, refs: [],
          audio: { mode: 'generate' }, clip: { path: s.clip?.path || '', start: s.clip?.start || 0, end: s.clip?.end ?? null }, ui_snap: forSubmit && !film ? snapOf(s) : undefined };
        const refs = refsOf(s).map(r => {
          const t = r.pub ? (s.pubTrim[r.a.id] || {}) : { start: r.a.start, end: r.a.end };
          return { kind: r.a.kind, path: r.a.path, size: r.a.kind === 'image' ? (r.a.size || 'match') : undefined, start: t.start, end: t.end };
        });
        let audio = { mode: s.audio.mode };
        if (s.audio.mode === 'lock') {
          const pub = P.pub.assets.find(a => a.id === s.audio.src);
          const own = s.assets.find(a => a.id === s.audio.src);
          const a = pub || own;
          const start = pub ? (s.pubTrim[pub.id]?.start || 0) : (own?.start || 0);
          audio = { mode: 'lock', path: a ? a.path : '', start };
        }
        const prompt = [s.usePublic ? P.pub.prompt.trim() : '', (s.prompt || '').trim()].filter(Boolean).join('\n');
        const ov = JSON.parse(JSON.stringify(s.ov || {}));
        if (ov.lora === 'none') ov.extra_loras = [];
        else if (Array.isArray(ov.extra_loras)) {
          ov.extra_loras = ov.extra_loras.filter(x => x.file).map(x => ({ file: x.file, strength: Number(x.strength ?? 1) }));
          if (!ov.extra_loras.length) delete ov.extra_loras;
        }
        return {
          id: s.id, type: s.type, seconds: Number(s.seconds) || 5, prompt, prompt_neg: s.neg || '',
          run: redoJob ? s.id === redoJob.seg_id : film ? false : !!s.run, continue_prev: cont, ctx: s.cont.ctx, redraw: cont && s.cont.mode === 'redraw' ? Number(s.cont.redraw) || 0.1 : 0,
          first_frame: s.first?.path || '', last_frame: s.last?.path || '', refs, audio,
          refmods: (s.refmods || []).map(r => ({ name: r.name, strength: r.strength, copies: 1 })),
          overrides: ov, upscale: s.upscaleOff ? 'off' : 'inherit',
          reroll: !film && !!(s.reroll && s.run), ui_snap: forSubmit && !film ? snapOf(s) : undefined,
          ...(bwd ? { continue_next: true, ctx_next: nc.ctx, redraw_next: nc.mode === 'redraw' ? Number(nc.redraw) || 0.1 : 0 } : {}),
          ...(loopOn(i) ? { continue_loop: true, ctx_next: loopCtx(s) } : {}),
        };
      });
      if (forSubmit && !film) { P.segs.forEach(s => { if (s.run) { s.lastSig = sigOf(s); s.reroll = false; } }); save(); }
      const ui = JSON.parse(JSON.stringify(P));
      ui.segs.forEach(s => { delete s.out; });
      delete ui.routes;   // a run belongs to one route; ui.rid says which (see restoreUi)
      const cl = P.pub.contLora;
      return { project_id: P.projectId, project_name: P.name, keep_tail: !!P.keepTail,
        cont_lora: cl && cl.file ? { file: cl.file, strength: Number(cl.strength ?? 0.5) } : null, anchor: !!P.anchor, seam_color: P.seamColor !== false, seam_bridge: !!P.seamRife, segments: segs, ui, export_film: exportMode, export_preview: exportMode && exportPreview, export_range: exportMode && exportRange ? exportRange : null,
        ...(redoJob ? { redo: redoJob } : {}),
        keep_keys: [...new Set([...P.routes.filter(r => r.id !== P.rid).flatMap(r => Object.values(r.active || {})), ...Object.keys(P.stars)])] };
    },
    /** Gallery「复用参数」: restore a 多段 run exactly, or turn an old single-mode / storyboard task into segments. */
    fromParams(p) {
      const nonTrivial = P.segs.length > 1 || P.segs.some(s => (s.prompt || '').trim());
      if (nonTrivial && !confirm('用这条记录的参数替换当前的多段工程？（当前工程已自动存好，用「切换工程」可以找回）')) return;
      saveDisk();
      const asAsset = (raw) => {
        const [, path, mods] = String(raw || '').match(/^(.*?)((?::(?:match|max|prompt|\d+|\d+x\d+|\d+(?:\.\d+)?mp|w\d+(?:-\d+|,\d+)*))*)$/i);
        const size = (mods.match(/:(match|max|512|768|1024)(?=:|$)/i)?.[1] || 'match').toLowerCase();
        const low = path.toLowerCase();
        const kind = /\.(mp4|mov|mkv|webm|avi)$/.test(low) ? 'video' : (/\.(wav|mp3|m4a|flac|ogg)$/.test(low) ? 'audio' : 'image');
        const name = path.split(/[\\/]/).pop();
        return { id: uid(), kind, path, url: '/outputs/uploads/' + encodeURIComponent(name), name, dur: 0, size, start: 0, end: null };
      };
      const frameOf = (raw) => raw ? asAsset(raw) : null;
      const sub = p.video_submode || 'standard';
      if (sub === 'seq' && p.seq?.ui) restoreUi(p.seq.ui);
      else {
        setProject(defaultProject());
        if (sub === 'seq' && Array.isArray(p.seq?.segments)) {
          P.name = p.seq.project_name || P.name; P.keepTail = p.seq.keep_tail !== false;
          P.segs = p.seq.segments.map(sg => {
            const seg = newSeg({ id: sg.id || uid(), type: sg.type || 't2v', seconds: sg.seconds || 5, prompt: sg.prompt || '', neg: sg.prompt_neg || '',
              usePublic: false, cont: { on: !!sg.continue_prev, ctx: sg.ctx || 22, mode: sg.redraw > 0 ? 'redraw' : 'guide', redraw: sg.redraw || 0.1 },
              first: frameOf(sg.first_frame), last: frameOf(sg.last_frame), refmods: sg.refmods || [], ov: sg.overrides || {}, upscaleOff: sg.upscale === 'off' });
            seg.assets = (sg.refs || []).map(r => Object.assign(asAsset(r.path), { kind: r.kind, size: r.size || 'match', start: r.start || 0, end: r.end ?? null }));
            if (sg.audio?.mode === 'lock' && sg.audio.path) {
              const a = Object.assign(asAsset(sg.audio.path), { kind: 'audio', start: sg.audio.start || 0 });
              seg.assets.push(a); seg.audio = { mode: 'lock', src: a.id, start: a.start };
            } else seg.audio = { mode: sg.audio?.mode || 'generate', src: '', start: 0 };
            return seg;
          });
          p.seq.segments.forEach((sg, i) => {
            if (sg.continue_next && P.segs[i + 1]) P.segs[i + 1].cont = { on: true, dir: 'back', ctx: sg.ctx_next || 22, mode: sg.redraw_next > 0 ? 'redraw' : 'guide', redraw: sg.redraw_next || 0.1 };
          });
          P.projectId = p.seq.project_id || P.projectId;
        } else if (sub === 'shots' && Array.isArray(p.shots) && p.shots.length) {
          P.segs = p.shots.map((sh, i) => newSeg({
            prompt: String(sh.prompt || ''), seconds: Number(sh.seconds) || (sh.frames ? sh.frames / FPS : 5),
            type: sh.last_frame ? 'fl2v' : (sh.first_frame && sh.first_frame !== 'prev' ? 'i2v' : 't2v'),
            first: sh.first_frame && sh.first_frame !== 'prev' ? frameOf(sh.first_frame) : null, last: frameOf(sh.last_frame),
            cont: { on: i > 0 && (!!sh.chain || sh.first_frame === 'prev'), ctx: 22, mode: 'guide', redraw: 0.1 },
          }));
        } else {
          const seg = newSeg({ prompt: String(p.prompt || ''), seconds: Number(p.seconds) || 5, neg: String(p.prompt_neg || '') });
          if (sub === 'multiref') { seg.type = 'r2v'; seg.assets = (p.ref_items || []).map(asAsset); }
          else if (sub === 'fl2va') { seg.type = 'fl2v'; seg.first = frameOf(p.first_frame); seg.last = frameOf(p.last_frame); }
          else if (p.ref_image) { seg.type = 'i2v'; seg.first = frameOf(p.ref_image); }
          seg.refmods = (p.refmods || []).map(r => (typeof r === 'object' ? { name: r.name, strength: r.strength ?? 1 } : { name: String(r), strength: 1 }));
          P.segs = [seg];
        }
        toast('已把这条记录转成多段工程');
      }
      save(); render(); refreshStatus();
    },
    summaryPrompt() { return P.segs.map(s => (s.prompt || '').trim()).filter(Boolean).join(' / '); },
    totalSeconds,
  };
  load();
  window.SeqUI = api;
})();
