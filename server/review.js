// 확인 필요 표시: 검증 · 확인이 필요한 부분을 회로도 위에 색 영역으로 그리고, 사용자가 확인한 항목은 한꺼번에 지운다
//   항목 = Claude 가 불확실하다고 적은 것(import-notes.json uncertain) + circuit.json 점검(lint) + KiCad 연결 검증 불일치
//   확인 상태 = circuit-agent/review.json { confirmed: { <항목 id>: 시각 } } — 다시 생성해도 같은 항목은 확인된 채로 남는다
//   표시 = .kicad_sch 의 그림 요소(사각형 + 글자). 전기적 의미가 없어 넷리스트 · ERC 에 영향이 없다
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AGENT_DIR, exportSvg } from '../engine/kicad.js';
import { readJson, writeJson } from '../engine/schgen.js';

const MARK = 'c0ffee00';   // 표시 요소의 uuid 앞머리 — 이것으로 찾아 지운다
const COLORS = {
    read: { stroke: '255 140 0 1', fill: '255 170 0 0.16', label: '확인' },      // Claude 가 읽기 어려웠던 곳 — 주황
    lint: { stroke: '202 138 4 1', fill: '250 204 21 0.16', label: '점검' },     // 자동 점검 — 노랑
    verify: { stroke: '220 38 38 1', fill: '239 68 68 0.14', label: '불일치' },  // 연결 검증 불일치 — 빨강 (고쳐야 없어진다)
};
const reviewFile = dir => path.join(dir, AGENT_DIR, 'review.json');
const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

/** 글 속에 나오는 부품 번호 · 넷 이름 → 표시할 부품 번호 */
function refsIn(text, refs, nets) {
    const out = new Set();
    for (const tok of String(text).split(/[^A-Za-z0-9_+\-.~/]+/)) {
        if (!tok) continue;
        const ref = tok.split('.')[0];
        if (refs.has(ref)) { out.add(ref); continue; }
        const nodes = nets.get(tok);
        if (nodes && nodes.length <= 4) for (const n of nodes) out.add(String(n).split('.')[0]);   // 작은 넷만 — GND 같은 큰 넷은 영역으로 못 가리킨다
    }
    return [...out].filter(r => refs.has(r));
}

/** 확인 항목 전체 (열린 것 + 확인한 것) */
export function collectReview(dir) {
    const adir = path.join(dir, AGENT_DIR);
    const report = readJson(path.join(adir, 'report.json'), null), notes = readJson(path.join(adir, 'import-notes.json'), null);
    const confirmed = readJson(reviewFile(dir), {})?.confirmed || {};
    const refs = new Set((report?.parts || []).map(p => p.ref));
    const nets = new Map((report?.nets || []).map(n => [n.name, n.nodes || []]));
    const items = [];
    const add = (kind, title, detail, where, given) => {
        const text = [title, detail].filter(Boolean).join(' — ');
        const id = kind[0] + hash(kind + '|' + text);
        if (items.some(i => i.id === id)) return;
        const own = [...(given?.refs || []), ...(given?.nets || [])].join(' ');
        let r = refsIn(own, refs, nets);
        if (!r.length) r = refsIn(title, refs, nets);
        if (!r.length) r = refsIn(detail, refs, nets);
        items.push({ id, kind, title: title || '', detail: detail || '', location: where || '', refs: r, dismissable: kind !== 'verify', confirmed: kind !== 'verify' && confirmed[id] || null });
    };
    for (const u of notes?.uncertain || []) add('read', String(u.item || ''), String(u.detail || ''), String(u.location || ''), u);
    for (const p of (report?.verify && !report.verify.ok ? report.verify.problems : [])) add('verify', p.text, '', '', { refs: (p.nodes || []).map(String), nets: [p.net].filter(Boolean) });
    for (const l of report?.lint || []) { const [t, ...d] = String(l).split(' — '); add('lint', t, d.join(' — '), ''); }
    let n = 0;
    for (const it of items) if (!it.confirmed) it.n = ++n;
    return { items, open: n, confirmed: items.filter(i => i.confirmed).length };
}

// ---------------------------------------------------------------- .kicad_sch 에 그리기

/** 루트 바로 아래 요소 중 표시(uuid 가 MARK 로 시작)를 뺀 글 */
export function stripMarks(text) {
    if (!text.includes(`"${MARK}-`)) return text;
    let depth = 0, inStr = false, start = -1, out = '', last = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true;
        else if (c === '(') { if (++depth === 2) start = i; }
        else if (c === ')') {
            if (depth-- === 2 && text.slice(start, i + 1).includes(`(uuid "${MARK}-`)) {
                let a = start; while (a > 0 && (text[a - 1] === '\t' || text[a - 1] === ' ')) a--;
                let b = i + 1; if (text[b] === '\r') b++; if (text[b] === '\n') b++;
                out += text.slice(last, a); last = b;
            }
        }
    }
    return out + text.slice(last);
}

const q = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n') + '"';
const f2 = v => (Math.round(v * 100) / 100).toString();

function marksText(items, report) {
    const parts = new Map();
    for (const p of report?.parts || []) {
        const b = parts.get(p.ref), half = [p.w / 2 || 5, p.h / 2 || 5];
        const box = [p.at[0] - half[0], p.at[1] - half[1], p.at[0] + half[0], p.at[1] + half[1]];
        parts.set(p.ref, b ? [Math.min(b[0], box[0]), Math.min(b[1], box[1]), Math.max(b[2], box[2]), Math.max(b[3], box[3])] : box);
    }
    // 부품마다 영역 하나: 그 부품에 걸린 항목 번호를 모아 적는다. 색은 가장 무거운 종류
    const rank = { verify: 3, read: 2, lint: 1 };
    const byRef = new Map();
    for (const it of items) if (!it.confirmed) for (const r of it.refs) {
        if (!parts.has(r)) continue;
        const e = byRef.get(r) || { kind: it.kind, items: [] };
        if (rank[it.kind] > rank[e.kind]) e.kind = it.kind;
        e.items.push(it);
        byRef.set(r, e);
    }
    const out = [];
    let k = 0;
    const uuid = () => `${MARK}-0000-4000-8000-${String(++k).padStart(12, '0')}`;
    for (const [ref, e] of byRef) {
        const c = COLORS[e.kind], b = parts.get(ref), pad = 1.9;
        const [x0, y0, x1, y1] = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
        out.push(`\t(rectangle (start ${f2(x0)} ${f2(y0)}) (end ${f2(x1)} ${f2(y1)}) (stroke (width 0.4) (type dash) (color ${c.stroke})) (fill (type color) (color ${c.fill})) (uuid "${uuid()}"))`);
        const nums = e.items.map(i => '#' + i.n);
        const first = e.items[0];
        const label = `${c.label} ${nums.slice(0, 6).join(' ')}${nums.length > 6 ? ` 외 ${nums.length - 6}` : ''}` + (e.items.length === 1 ? ` ${(first.title || first.detail).slice(0, 40)}` : '');
        out.push(`\t(text ${q(label)} (exclude_from_sim no) (at ${f2(x0)} ${f2(y0 - 0.6)} 0) (effects (font (face "Malgun Gothic") (size 1.5 1.5) (bold yes) (color ${c.stroke})) (justify left bottom)) (uuid "${uuid()}"))`);
    }
    return { text: out.join('\n'), regions: byRef.size };
}

/**
 * 회로도의 표시를 지금 항목 상태에 맞춘다 (없앨 것은 없애고, 남은 것만 다시 그린다). SVG 도 다시 뽑는다.
 * 반환: { open, confirmed, regions, changed }
 */
export async function applyReview(dir, kicad, { log = () => { }, svg = true } = {}) {
    const adir = path.join(dir, AGENT_DIR);
    const report = readJson(path.join(adir, 'report.json'), null);
    const review = collectReview(dir);
    if (!report?.schFile || !fs.existsSync(report.schFile)) return { ...review, regions: 0, changed: false };
    const before = fs.readFileSync(report.schFile, 'utf8');
    const clean = stripMarks(before);
    const marks = marksText(review.items, report);
    const at = clean.lastIndexOf('\t(sheet_instances');
    const after = marks.text && at >= 0 ? clean.slice(0, at) + marks.text + '\n' + clean.slice(at) : clean;
    const changed = after !== before;
    if (changed) {
        fs.writeFileSync(report.schFile, after);
        if (svg && kicad) {
            try { report.svgs = await exportSvg(kicad, report.schFile, adir); writeJson(path.join(adir, 'report.json'), report); }
            catch (e) { log(e.message, 'error'); }
        }
        log(marks.regions ? `확인 필요 표시: 영역 ${marks.regions}곳 (열린 항목 ${review.open}건)` : '확인 필요 표시를 모두 지움');
    }
    return { open: review.open, confirmed: review.confirmed, regions: marks.regions, changed };
}

/** 항목을 확인 처리 (ids 없이 all 이면 열린 것 전부) 또는 되돌리기 */
export function setConfirmed(dir, { ids = [], all = false, reset = false } = {}) {
    const file = reviewFile(dir);
    const data = readJson(file, {}) || {};
    data.confirmed ||= {};
    if (reset) data.confirmed = {};
    else {
        const now = new Date().toISOString();
        for (const it of collectReview(dir).items) if (it.dismissable && !it.confirmed && (all || ids.includes(it.id))) data.confirmed[it.id] = now;
    }
    writeJson(file, data);
    return data;
}
