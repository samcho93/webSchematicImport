// Schematic Import 화면 — 원본 올리기(PDF 는 브라우저에서 그림으로) · 변환 · 원본과 결과 나란히 보기 · 검증 · 수정
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && location.port !== '';
let BASE = LOCAL ? '' : (localStorage.getItem('schimport.bridge') || 'http://127.0.0.1:8772');
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/';

let status = null, project = localStorage.getItem('schimport.project') || '', state = null, busy = null, events = null;

async function api(method, url, body, raw) {
    const r = await fetch(BASE + url, { method, headers: body && !raw ? { 'Content-Type': 'application/json' } : undefined, body: raw ? body : body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
}
const fileUrl = rel => `${BASE}/file/${encodeURIComponent(project)}/${rel}`;

// ---------------------------------------------------------------- 기록
const logEl = $('#log');
function log(text, cls = '') {
    const near = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 60;
    const d = document.createElement('div');
    d.className = cls; d.textContent = text;
    logEl.append(d);
    if (near) logEl.scrollTop = logEl.scrollHeight;
    return d;
}
let delta = null;
function claudeEvent(ev) {
    if (ev.kind === 'delta') { if (!delta) delta = log('', 'text'); delta.textContent += ev.text; logEl.scrollTop = logEl.scrollHeight; return; }
    if (ev.kind === 'text') { if (delta) { delta.textContent = ev.text; delta = null; } else log(ev.text, 'text'); return; }
    delta = null;
    if (ev.kind === 'user') log('▶ ' + ev.text.split('\n')[0].slice(0, 200), 'user');
    else if (ev.kind === 'tool') log(`▸ ${ev.name}  ${String(ev.input || '').replace(/"[^"]*node(\.exe)?" "[^"]*cli\.js"/g, 'cli').slice(0, 400)}`, 'tool');
    else if (ev.kind === 'tool_result') log(ev.text.slice(0, 600), ev.error ? 'res error' : 'res');
    else if (ev.kind === 'init') log(`Claude ${ev.model}`, 'sys');
    else if (ev.kind === 'status') log(ev.text, 'sys');
    else if (ev.kind === 'stderr' || ev.kind === 'error') log(ev.text, 'error');
    else if (ev.kind === 'end') log(`— Claude 끝 (${ev.result ? `${ev.result.turns}턴 · ${Math.round((ev.result.ms || 0) / 1000)}초${ev.result.cost ? ` · $${ev.result.cost.toFixed(2)}` : ''}` : '종료 코드 ' + ev.code})`, ev.code ? 'error' : 'sys');
}

// ---------------------------------------------------------------- 확대 · 이동 보기
const views = {};
function makeView(id) {
    const root = $('#' + id), canvas = root.querySelector('.canvas'), img = canvas.querySelector('img'), empty = canvas.querySelector('.empty');
    const v = { x: 0, y: 0, k: 1, img, src: '' };
    const apply = () => { img.style.transform = `translate(${v.x}px,${v.y}px) scale(${v.k})`; };
    v.fit = () => {
        const w = img.naturalWidth || 1, h = img.naturalHeight || 1, cw = canvas.clientWidth, ch = canvas.clientHeight;
        v.k = Math.min(cw / w, ch / h) * 0.96; v.x = (cw - w * v.k) / 2; v.y = (ch - h * v.k) / 2; apply();
    };
    v.show = (src, keep) => {
        if (!src) { img.style.display = 'none'; empty.style.display = ''; v.src = ''; return; }
        if (src === v.src) return;
        const same = keep && v.src.split('?')[0] === src.split('?')[0];
        v.src = src;
        img.onload = () => {
            // SVG 는 고유 크기가 작게 잡히므로 크게 그려 확대해도 선명하게
            if (/\.svg(\?|$)/.test(src) && img.naturalWidth < 2400) { img.width = img.naturalWidth * 3; img.height = img.naturalHeight * 3; } else { img.removeAttribute('width'); img.removeAttribute('height'); }
            img.style.display = 'block'; empty.style.display = 'none';
            if (!same) v.fitSized();
        };
        img.src = src;
    };
    v.fitSized = () => {
        const w = img.width || img.naturalWidth || 1, h = img.height || img.naturalHeight || 1, cw = canvas.clientWidth, ch = canvas.clientHeight;
        v.k = Math.min(cw / w, ch / h) * 0.96; v.x = (cw - w * v.k) / 2; v.y = (ch - h * v.k) / 2; apply();
    };
    canvas.addEventListener('wheel', e => {
        e.preventDefault();
        const r = canvas.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
        const k = Math.max(0.02, Math.min(40, v.k * (e.deltaY < 0 ? 1.2 : 1 / 1.2)));
        v.x = px - (px - v.x) * k / v.k; v.y = py - (py - v.y) * k / v.k; v.k = k; apply();
    }, { passive: false });
    let drag = null;
    canvas.addEventListener('pointerdown', e => { drag = { x: e.clientX - v.x, y: e.clientY - v.y }; canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener('pointermove', e => { if (drag) { v.x = e.clientX - drag.x; v.y = e.clientY - drag.y; apply(); } });
    canvas.addEventListener('pointerup', () => { drag = null; });
    canvas.addEventListener('dblclick', () => v.fitSized());
    views[id] = v;
}
makeView('v-src'); makeView('v-out');
document.querySelectorAll('[data-fit]').forEach(b => b.onclick = () => views[b.dataset.fit].fitSized());
let srcPage = 0, outPage = 0;

// ---------------------------------------------------------------- 화면 갱신
function badge(el, text, cls) { el.textContent = text; el.className = 'badge ' + (cls || ''); }

function renderStatus() {
    $('#offline').hidden = !!status;
    if (!status) { badge($('#b-server'), '서버 연결 안 됨', 'bad'); $('#offline-url').textContent = BASE || location.origin; return; }
    badge($('#b-server'), busy ? `작업 중 · ${busy}` : `서버 v${status.version}`, busy ? 'run' : 'ok');
    badge($('#b-kicad'), status.kicad ? `KiCad ${status.kicad.version}` : 'KiCad 없음', status.kicad ? 'ok' : 'bad');
    badge($('#b-claude'), status.claude ? `Claude ${String(status.claude.version || '').split(' ')[0]}` : 'Claude CLI 없음', status.claude ? 'ok' : 'bad');
    const sel = $('#project');
    sel.innerHTML = status.projects.map(p => `<option${p.name === project ? ' selected' : ''}>${esc(p.name)}</option>`).join('') || '<option value="">(프로젝트 없음)</option>';
    for (const id of ['btn-convert', 'btn-build', 'btn-relayout', 'btn-save-json']) $('#' + id).disabled = !!busy || !project;
    $('#btn-stop').hidden = !(busy === 'convert' || busy === 'chat');
    $('#chat').querySelector('button').disabled = !!busy || !project;
}

function pagesBar(el, n, cur, pick) {
    el.innerHTML = n > 1 ? Array.from({ length: n }, (_, i) => `<button class="${i === cur ? 'on' : ''}">${i + 1}</button>`).join('') : '';
    [...el.children].forEach((b, i) => b.onclick = () => pick(i));
}

function renderState(keepView) {
    const s = state;
    $('#project-dir').textContent = s ? s.dir : '';
    if (!s) { views['v-src'].show(''); views['v-out'].show(''); return; }
    // 원본
    const pages = s.sources.pages;
    srcPage = Math.min(srcPage, Math.max(0, pages.length - 1));
    pagesBar($('#src-pages'), pages.length, srcPage, i => { srcPage = i; renderState(); });
    views['v-src'].show(pages[srcPage] ? fileUrl(`source/${pages[srcPage].file}`) + `?t=${s.sources.meta?.at || 0}` : '', keepView);
    const tiles = pages.reduce((a, p) => a + p.tiles.length, 0);
    $('#src-info').textContent = pages.length || s.sources.originals.length
        ? `${pages.length}쪽${tiles ? ` · 확대 조각 ${tiles}개` : ''}${pages.some(p => p.text) ? ' · PDF 글자 추출됨' : ''}${s.sources.originals.length ? ` · 원본 파일 ${s.sources.originals.length}개` : ''}`
        : 'PNG · JPG · WEBP · BMP · PDF (여러 쪽 가능)';
    // 결과
    const r = s.report, svgs = r?.svgs || [];
    outPage = Math.min(outPage, Math.max(0, svgs.length - 1));
    pagesBar($('#out-pages'), svgs.length, outPage, i => { outPage = i; renderState(); });
    views['v-out'].show(svgs[outPage] ? fileUrl(`circuit-agent/svg/${encodeURIComponent(svgs[outPage].name)}`) + `?t=${svgs[outPage].stamp}` : '', keepView);

    const sum = [];
    const line = (k, v, cls = '') => sum.push(`<div><span>${k}</span><b class="${cls}">${v}</b></div>`);
    if (r) {
        const parts = new Set((r.parts || []).map(p => p.ref));
        line('부품 · 넷', `${parts.size} · ${(r.nets || []).length}`);
        line('새로 만든 심볼', (r.customSymbols || []).length);
        line('연결 검증', r.verify ? (r.verify.ok ? '일치' : `불일치 ${r.verify.problems.length}`) : '—', r.verify?.ok ? 'ok' : 'bad');
        line('ERC', r.erc?.ok ? `오류 ${r.erc.errors} · 경고 ${r.erc.warnings}` : '—', r.erc?.errors ? 'warn' : 'ok');
        if ((r.errors || []).length) line('생성 오류', r.errors.length, 'bad');
        line('확인 필요', s.review?.open ? `${s.review.open} (확인함 ${s.review.confirmed})` : s.review?.confirmed ? `0 (확인함 ${s.review.confirmed})` : 0, s.review?.open ? 'warn' : 'ok');
    }
    $('#summary').innerHTML = sum.join('') || '<span class="hint">아직 변환하지 않음</span>';

    // 검증
    const c = [];
    if (!r) c.push('<span class="hint">아직 결과가 없음</span>');
    else {
        c.push(`<h3>연결 검증 <span class="${r.verify?.ok ? 'ok' : 'bad'}">${r.verify ? (r.verify.ok ? `KiCad 넷리스트 = circuit.json (부품 ${r.verify.comps} · 넷 ${r.verify.nets})` : '불일치') : '검사 안 됨'}</span></h3>`);
        for (const p of r.verify?.problems || []) c.push(`<div class="item bad">${esc(p.text)}</div>`);
        if ((r.errors || []).length) { c.push('<h3 class="bad">생성 오류</h3>'); for (const e of r.errors) c.push(`<div class="item bad">${esc(e)}</div>`); }
        if ((r.lint || []).length || (r.warnings || []).length) { c.push('<h3>점검</h3>'); for (const e of [...(r.lint || []), ...(r.warnings || [])]) c.push(`<div class="item warn">${esc(e)}</div>`); }
        if ((r.unconnected || []).length) c.push(`<h3>연결되지 않은 핀 (${r.unconnected.length})</h3><div class="item mono">${esc(r.unconnected.join('  '))}</div>`);
        c.push(`<h3>ERC ${r.erc?.ok ? `<span class="${r.erc.errors ? 'warn' : 'ok'}">오류 ${r.erc.errors} · 경고 ${r.erc.warnings}</span>` : `<span class="bad">${esc(r.erc?.error || '검사 안 됨')}</span>`}</h3>`);
        for (const g of r.erc?.groups || []) c.push(`<div class="item"><b class="${g.severity === 'error' ? 'bad' : 'warn'}">${esc(g.description || g.type)} × ${g.count}</b><div class="loc">${g.items.slice(0, 6).map(i => esc(i.text)).join('<br>')}</div></div>`);
    }
    $('#t-check').innerHTML = c.join('');

    // 확인 필요
    // 회로도에 색 영역으로 표시된 항목. 확인한 것을 골라 한꺼번에 적용하면 표시가 지워진다
    const n = s.notes, rv = s.review || { items: [], open: 0, confirmed: 0 };
    const KIND = { read: ['판독', 'k-read'], lint: ['점검', 'k-lint'], verify: ['불일치', 'k-verify'] };
    const openItems = rv.items.filter(i => !i.confirmed), doneItems = rv.items.filter(i => i.confirmed);
    const row = i => `<label class="item rv ${KIND[i.kind][1]}${i.confirmed ? ' done' : ''}">` +
        (i.confirmed ? '<span class="chk">✔</span>' : i.dismissable ? `<input type="checkbox" data-rv="${i.id}">` : '<span class="chk" title="고쳐서 다시 생성하면 없어진다">!</span>') +
        `<span><span class="tag">${i.n ? '#' + i.n + ' ' : ''}${KIND[i.kind][0]}</span><b>${esc(i.title)}</b>${esc(i.detail)}<span class="loc">${esc([i.refs.length ? '표시: ' + i.refs.join(', ') : '영역 없음(넓은 넷 · 일반 사항)', i.location].filter(Boolean).join(' · '))}</span></span></label>`;
    $('#t-notes').innerHTML = (n?.summary ? `<div class="item">${esc(n.summary)}</div>` : '') +
        (rv.items.length ? `<div class="rv-bar"><label><input type="checkbox" id="rv-all"> 전체 선택</label>
            <button id="rv-apply" class="primary" disabled>확인한 항목 일괄 적용 (표시 제거)</button>
            <button id="rv-reset"${doneItems.length ? '' : ' disabled'}>표시 되돌리기</button>
            <span class="hint">열린 항목 ${rv.open} · 확인함 ${rv.confirmed} — 회로도에 <i class="sw k-read"></i>판독 <i class="sw k-lint"></i>점검 <i class="sw k-verify"></i>불일치 색으로 표시됨. 불일치는 고쳐야 없어진다.</span></div>` +
            openItems.map(row).join('') + (doneItems.length ? `<details><summary>확인한 항목 ${doneItems.length}건</summary>${doneItems.map(row).join('')}</details>` : '')
            : `<div class="item hint">${s.report ? '확인이 필요한 항목이 없음. 그래도 원본과 나란히 놓고 값 · 극성 · 연결을 한 번 확인할 것.' : '변환하면 읽기 어려웠던 부분과 점검 결과를 여기에 적고, 회로도에 색 영역으로 표시한다.'}</div>`);
    const boxes = () => [...document.querySelectorAll('#t-notes [data-rv]')];
    const sync = () => { const b = $('#rv-apply'); if (b) b.disabled = !boxes().some(x => x.checked); };
    boxes().forEach(x => x.onchange = sync);
    if ($('#rv-all')) $('#rv-all').onchange = e => { boxes().forEach(x => x.checked = e.target.checked); sync(); };
    if ($('#rv-apply')) $('#rv-apply').onclick = act(async () => { await api('POST', '/api/review', { project, ids: boxes().filter(x => x.checked).map(x => x.dataset.rv) }); await loadState(); });
    if ($('#rv-reset')) $('#rv-reset').onclick = act(async () => { await api('POST', '/api/review', { project, reset: true }); await loadState(); });
    const nb = $('#tabs [data-tab="notes"]'); nb.innerHTML = '확인 필요' + (rv.open ? `<span class="n">${rv.open}</span>` : '');
    const bad = r ? (r.errors || []).length + (r.verify && !r.verify.ok ? r.verify.problems.length : 0) + (r.erc?.errors || 0) : 0;
    $('#tabs [data-tab="check"]').innerHTML = '검증' + (bad ? `<span class="n">${bad}</span>` : '');

    // 부품 · 넷 · 새 심볼
    const seen = new Set();
    $('#t-parts').innerHTML = r?.parts?.length ? `<table><tr><th>번호</th><th>값</th><th>심볼</th></tr>${r.parts.filter(p => !seen.has(p.ref) && seen.add(p.ref)).map(p => `<tr><td>${esc(p.ref)}</td><td>${esc(p.value)}</td><td class="mono">${esc(p.symbol)}</td></tr>`).join('')}</table>` : '<span class="hint">없음</span>';
    $('#t-nets').innerHTML = r?.nets?.length ? `<table><tr><th>넷</th><th>핀</th></tr>${r.nets.map(x => `<tr><td>${esc(x.name)}${x.power ? ' <span class="hint">전원</span>' : ''}</td><td class="mono">${esc(x.nodes.join('  '))}</td></tr>`).join('')}</table>` : '<span class="hint">없음</span>';
    $('#t-syms').innerHTML = r?.customSymbols?.length ? r.customSymbols.map(y => `<h3>${esc(y.id)} <span class="hint">${esc(y.description || '')}</span></h3><table><tr><th>핀</th><th>이름</th><th>유형</th><th>변</th></tr>${y.pins.map(p => `<tr><td>${esc(p.number)}</td><td>${esc(p.name)}</td><td>${esc(p.type)}</td><td>${esc(p.side)}</td></tr>`).join('')}</table>`).join('')
        : '<span class="hint">KiCad 라이브러리에 없어 새로 만든 심볼이 여기에 나온다 (프로젝트 폴더의 Imported.kicad_sym).</span>';
    if (document.activeElement !== $('#json')) $('#json').value = s.circuit || '';
}

async function loadStatus() {
    try { status = await api('GET', '/api/status'); busy = status.job?.kind || null; }
    catch { status = null; }
    if (status && !status.projects.some(p => p.name === project)) project = status.projects[0]?.name || '';
    renderStatus();
    if (status && !events) connectEvents();
    return !!status;
}

async function loadState(keepView, replay) {
    if (!project) { state = null; renderState(); return; }
    localStorage.setItem('schimport.project', project);
    try { state = await api('GET', '/api/project?name=' + encodeURIComponent(project)); }
    catch (e) { state = null; log(e.message, 'error'); }
    if (replay && state) { logEl.textContent = ''; delta = null; for (const ev of state.transcript || []) claudeEvent(ev); }
    renderState(keepView);
}

function connectEvents() {
    events = new EventSource(BASE + '/api/events');
    events.onmessage = m => {
        const ev = JSON.parse(m.data);
        if (ev.type === 'hello') { busy = ev.job?.kind || null; renderStatus(); }
        else if (ev.type === 'busy') { busy = ev.kind; renderStatus(); }
        else if (ev.type === 'state') { if (ev.project === project) loadState(true); }
        else if (ev.project && ev.project !== project) return;
        else if (ev.type === 'log') log(ev.text, ev.level === 'info' ? 'sys' : ev.level);
        else if (ev.type === 'claude') claudeEvent(ev);
    };
    events.onerror = () => { events.close(); events = null; status = null; renderStatus(); setTimeout(boot, 3000); };
}

// ---------------------------------------------------------------- 원본 올리기
const blobOf = (canvas, type = 'image/png') => new Promise(r => canvas.toBlob(r, type));
const put = (name, body) => api('PUT', `/api/source?project=${encodeURIComponent(project)}&name=${encodeURIComponent(name)}`, body, true);
const safe = s => s.replace(/\.[^.]+$/, '').normalize('NFKD').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'file';

/** 한 쪽(canvas) → 전체 보기 + 겹치는 확대 조각 */
async function uploadPage(canvas, n) {
    const W = canvas.width, H = canvas.height, long = Math.max(W, H);
    const k = Math.min(1, 2200 / long);
    const ov = document.createElement('canvas');
    ov.width = Math.round(W * k); ov.height = Math.round(H * k);
    const g = ov.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, ov.width, ov.height); g.imageSmoothingQuality = 'high'; g.drawImage(canvas, 0, 0, ov.width, ov.height);
    await put(`page-${n}.png`, await blobOf(ov));
    if (long <= 2200) return 0;
    const cols = Math.ceil(W / 1500), rows = Math.ceil(H / 1500);
    const tw = Math.min(W, Math.ceil(W / cols * 1.14)), th = Math.min(H, Math.ceil(H / rows * 1.14));
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const x = Math.max(0, Math.min(W - tw, Math.round(c * W / cols - (tw - W / cols) / 2)));
        const y = Math.max(0, Math.min(H - th, Math.round(r * H / rows - (th - H / rows) / 2)));
        const t = document.createElement('canvas'); t.width = tw; t.height = th;
        const tg = t.getContext('2d'); tg.fillStyle = '#fff'; tg.fillRect(0, 0, tw, th); tg.drawImage(canvas, x, y, tw, th, 0, 0, tw, th);
        await put(`page-${n}_r${r + 1}c${c + 1}.png`, await blobOf(t));
    }
    return rows * cols;
}

async function imageCanvas(file) {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 9000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
    return c;
}

let pdfjs = null;
async function loadPdfjs() {
    if (!pdfjs) { pdfjs = await import(PDFJS + 'pdf.min.mjs'); pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs'; }
    return pdfjs;
}

async function addFiles(files) {
    files = [...files].filter(f => /^image\//.test(f.type) || f.type === 'application/pdf' || /\.(png|jpe?g|webp|bmp|gif|pdf)$/i.test(f.name));
    if (!files.length) return;
    if (!project) { await newProject(safe(files[0].name)); if (!project) return; }
    let n = state?.sources.pages.length || 0;
    try {
        for (const f of files) {
            if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
                const buf = await f.arrayBuffer();
                if (f.size < 40e6) await put(`original-${safe(f.name)}.pdf`, buf.slice(0));
                let lib;
                try { lib = await loadPdfjs(); } catch { log(`${f.name}: PDF 를 그림으로 바꾸는 모듈(pdf.js)을 내려받지 못함 — 원본 PDF 만 올림 (Claude 가 직접 읽음)`, 'warn'); continue; }
                const doc = await lib.getDocument({ data: buf }).promise;
                log(`${f.name}: ${doc.numPages}쪽`, 'sys');
                for (let i = 1; i <= doc.numPages; i++) {
                    const page = await doc.getPage(i);
                    const base = page.getViewport({ scale: 1 });
                    const vp = page.getViewport({ scale: Math.min(6, 4400 / Math.max(base.width, base.height)) });
                    const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
                    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
                    await page.render({ canvasContext: g, viewport: vp }).promise;
                    n++;
                    const tiles = await uploadPage(c, n);
                    // 글자 층이 있으면 위치(%)와 함께 그대로 넘긴다 — 부품 번호 · 값을 틀리지 않게
                    const tc = await page.getTextContent();
                    const rows = tc.items.filter(t => t.str && t.str.trim()).map(t => {
                        const [x, y] = lib.Util.transform(vp.transform, t.transform).slice(4);
                        return `${(x / vp.width * 100).toFixed(1)}\t${(y / vp.height * 100).toFixed(1)}\t${t.str.trim()}`;
                    });
                    if (rows.length) await put(`page-${n}.text.tsv`, rows.join('\n'));
                    log(`  ${i}쪽 → page-${n}.png (${c.width}×${c.height}${tiles ? `, 조각 ${tiles}` : ''}${rows.length ? `, 글자 ${rows.length}개` : ''})`, 'sys');
                }
            } else {
                const c = await imageCanvas(f);
                n++;
                const tiles = await uploadPage(c, n);
                log(`${f.name || '붙여넣은 그림'} → page-${n}.png (${c.width}×${c.height}${tiles ? `, 조각 ${tiles}` : ''})`, 'sys');
            }
        }
        await put('meta.json', JSON.stringify({ at: Date.now() }));
    } catch (e) { log('올리기 실패: ' + e.message, 'error'); }
    srcPage = Math.max(0, (state?.sources.pages.length || 0));
    await loadState();
}

// ---------------------------------------------------------------- 동작
async function newProject(suggest) {
    const name = prompt('새 프로젝트 이름 (영문 · 숫자 · _ · -)', suggest || 'import1');
    if (!name) return;
    try { await api('POST', '/api/project', { name }); project = name; logEl.textContent = ''; await loadStatus(); await loadState(); }
    catch (e) { alert(e.message); }
}
const act = fn => async e => { e?.preventDefault?.(); try { await fn(); } catch (err) { log(err.message, 'error'); } };

$('#btn-new').onclick = () => newProject();
$('#project').onchange = async e => { project = e.target.value; srcPage = outPage = 0; await loadState(false, true); };
const drop = $('#drop');
drop.onclick = () => $('#file').click();
drop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') $('#file').click(); };
$('#file').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
for (const t of ['dragenter', 'dragover']) drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); });
for (const t of ['dragleave', 'drop']) drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); });
drop.addEventListener('drop', e => addFiles(e.dataTransfer.files));
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => e.preventDefault());
window.addEventListener('paste', e => { if (/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName)) return; const f = [...(e.clipboardData?.files || [])]; if (f.length) addFiles(f); });
$('#btn-clear').onclick = act(async () => { if (!project || !confirm('올린 원본을 모두 지울까?')) return; await api('POST', '/api/source/clear', { project }); srcPage = 0; await loadState(); });
$('#btn-convert').onclick = act(async () => {
    if (state?.circuit && !confirm('이미 변환한 결과가 있음. 처음부터 다시 읽을까? (기존 회로도는 circuit-agent/backups 에 남음)')) return;
    showTab('log');
    await api('POST', '/api/convert', { project, hint: $('#hint').value, model: $('#model').value });
});
$('#btn-stop').onclick = act(() => api('POST', '/api/stop', {}));
$('#btn-build').onclick = act(() => api('POST', '/api/build', { project }));
$('#btn-relayout').onclick = act(() => api('POST', '/api/build', { project, relayout: true }));
$('#btn-kicad').onclick = act(() => api('POST', '/api/open', { project, what: 'kicad' }));
$('#btn-folder').onclick = act(() => api('POST', '/api/open', { project, what: 'folder' }));
$('#btn-save-json').onclick = act(async () => { await api('POST', '/api/circuit', { project, text: $('#json').value }); await api('POST', '/api/build', { project }); });
$('#chat').onsubmit = act(async () => { const t = $('#chat-text').value.trim(); if (!t) return; await api('POST', '/api/chat', { project, text: t, model: $('#model').value }); $('#chat-text').value = ''; });
$('#btn-retry').onclick = () => boot();
$('#btn-bridge').onclick = () => {
    const v = prompt('로컬 서버 주소 (이 PC 에서 start.bat 으로 켠 서버)', BASE || location.origin);
    if (v == null) return;
    BASE = v.replace(/\/+$/, '') === location.origin ? '' : v.replace(/\/+$/, '');
    localStorage.setItem('schimport.bridge', BASE);
    events?.close(); events = null; boot();
};
function showTab(name) {
    document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.id === 't-' + name));
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showTab(b.dataset.tab));

async function boot() { if (await loadStatus()) await loadState(false, true); }
boot();
