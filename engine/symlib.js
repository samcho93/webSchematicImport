// KiCad symbol libraries: library table, symbol lookup (with `extends` flattened), pins / bounding boxes, search index
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSexp, findAll, findOne, value, Str, str } from './sexp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = process.env.CIRCUIT_AGENT_CACHE || path.join(ROOT, '.cache');

// ---------------------------------------------------------------- library table

function expandVars(uri, vars) {
    return uri.replace(/\$\{([^}]+)\}/g, (m, k) => vars[k] ?? process.env[k] ?? m);
}

function readTable(file, vars) {
    const out = [];
    if (!file || !fs.existsSync(file)) return out;
    try {
        const t = parseSexp(fs.readFileSync(file, 'utf8'));
        for (const lib of findAll(t, 'lib')) {
            const name = String(value(lib, 'name') ?? ''), uri = String(value(lib, 'uri') ?? ''), type = String(value(lib, 'type') ?? 'KiCad');
            if (name && uri && /kicad/i.test(type)) out.push({ name, file: path.resolve(expandVars(uri, vars)) });
        }
    } catch { }
    return out;
}

function globalTableFile(kicad) {
    const base = process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'kicad')
        : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Preferences', 'kicad') : path.join(os.homedir(), '.config', 'kicad');
    const v = `${kicad?.major || 9}.0`;
    return path.join(base, v, 'sym-lib-table');
}

/** nickname -> .kicad_sym file: bundled libraries, then the global table, then the project table */
export function libTable(kicad, projectDir) {
    const map = new Map();
    const sym = kicad?.symbols;
    if (sym && fs.existsSync(sym)) for (const f of fs.readdirSync(sym)) if (f.endsWith('.kicad_sym')) map.set(f.slice(0, -10), path.join(sym, f));
    const vars = { KIPRJMOD: projectDir || '' };
    for (const k of ['KICAD_SYMBOL_DIR', 'KICAD7_SYMBOL_DIR', 'KICAD8_SYMBOL_DIR', 'KICAD9_SYMBOL_DIR', 'KICAD10_SYMBOL_DIR']) if (sym) vars[k] = sym;
    for (const l of readTable(globalTableFile(kicad), vars)) map.set(l.name, l.file);
    // libraries the sibling agents make (Symbol Agent, Footprint Agent): every .kicad_sym in their library folders
    const extra = (process.env.CIRCUIT_AGENT_SYMLIB_DIRS || [path.join(ROOT, '..', 'webSymbolAgent', 'library'), path.join(ROOT, '..', 'webFootprintAgent', 'library')].join(path.delimiter))
        .split(path.delimiter).filter(Boolean);
    for (const d of extra) {
        try { for (const f of fs.readdirSync(d)) if (f.endsWith('.kicad_sym') && !map.has(f.slice(0, -10))) map.set(f.slice(0, -10), path.join(d, f)); } catch { }
    }
    if (projectDir) for (const l of readTable(path.join(projectDir, 'sym-lib-table'), vars)) map.set(l.name, l.file);
    for (const [k, f] of map) if (!fs.existsSync(f)) map.delete(k);
    return map;
}

// ---------------------------------------------------------------- symbol text

const texts = new Map();   // file -> { mtime, text }
function libText(file) {
    const st = fs.statSync(file);
    const c = texts.get(file);
    if (c && c.mtime === st.mtimeMs) return c.text;
    const text = fs.readFileSync(file, 'utf8');
    texts.set(file, { mtime: st.mtimeMs, text });
    return text;
}

// the balanced "(symbol "NAME" …)" block; sub-units are named NAME_u_c, so the exact quoted name only matches the top level
function extract(text, name) {
    const q = '"' + name.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    let i = -1;
    const re = new RegExp('\\(symbol\\s+' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s)]', 'g');
    const m = re.exec(text);
    if (!m) return null;
    i = m.index;
    let depth = 0, inStr = false;
    for (let j = i; j < text.length; j++) {
        const ch = text[j];
        if (inStr) { if (ch === '\\') j++; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === '(') depth++;
        else if (ch === ')' && --depth === 0) return text.slice(i, j + 1);
    }
    return null;
}

const symCache = new Map();   // file|name -> symbol

export function splitLibId(libId) {
    const i = String(libId).indexOf(':');
    if (i < 0) throw new Error(`심볼 이름은 "라이브러리:심볼" 형식이어야 합니다: ${libId}`);
    return [libId.slice(0, i), libId.slice(i + 1)];
}

/** flattened symbol tree named "Lib:Name" plus pins, units and bounding boxes */
export function loadSymbol(libId, libs) {
    const [lib, name] = splitLibId(libId);
    const file = libs.get(lib);
    if (!file) throw new Error(`심볼 라이브러리 "${lib}" 를 찾을 수 없습니다 (${libId})`);
    const key = file + '|' + name;
    const st = fs.statSync(file).mtimeMs;
    const c = symCache.get(key);
    if (c && c.mtime === st) return c.sym;
    const text = libText(file);
    const tree = flatten(text, name, 0);
    if (!tree) throw new Error(`라이브러리 ${lib} 에 심볼 "${name}" 이 없습니다`);
    tree[1] = str(`${lib}:${name}`);
    const sym = describe(libId, tree);
    symCache.set(key, { mtime: st, sym });
    return sym;
}

function flatten(text, name, depth) {
    const raw = extract(text, name);
    if (!raw) return null;
    const tree = parseSexp(raw);
    const ext = findOne(tree, 'extends');
    if (!ext || depth > 5) return tree;
    const parentName = String(ext[1]);
    const parent = flatten(text, parentName, depth + 1);
    if (!parent) throw new Error(`심볼 ${name} 의 부모 ${parentName} 를 찾을 수 없습니다`);
    // parent graphics / pins, child properties
    const childProps = findAll(tree, 'property');
    const childNames = new Set(childProps.map(p => String(p[1])));
    const out = [tree[0], str(name)];
    for (const c of parent.slice(2)) {
        if (Array.isArray(c) && c[0] === 'property') { if (!childNames.has(String(c[1]))) out.push(c); continue; }
        if (Array.isArray(c) && c[0] === 'symbol') {
            const sub = [...c];
            sub[1] = str(String(c[1]).replace(parentName, name));
            out.push(sub);
            continue;
        }
        if (Array.isArray(c) && c[0] === 'property') continue;
        out.push(c);
    }
    // child properties go right after the flags, before the units
    const firstSub = out.findIndex(c => Array.isArray(c) && c[0] === 'symbol');
    out.splice(firstSub < 0 ? out.length : firstSub, 0, ...childProps);
    return out;
}

const PIN_TYPES = new Set(['input', 'output', 'bidirectional', 'tri_state', 'passive', 'free', 'unspecified', 'power_in', 'power_out', 'open_collector', 'open_emitter', 'no_connect']);

function describe(libId, tree) {
    const props = {};
    for (const p of findAll(tree, 'property')) {
        const at = findOne(p, 'at');
        const eff = findOne(p, 'effects');
        props[String(p[1])] = { value: String(p[2] ?? ''), at: at ? [Number(at[1]), Number(at[2]), Number(at[3] || 0)] : [0, 0, 0], hidden: isHidden(p) || isHidden(eff), effects: eff };
    }
    const pins = [];
    const boxes = {};      // unit -> [x0,y0,x1,y1] (library coordinates, y up)
    const grow = (u, x, y) => {
        const b = boxes[u] ||= [Infinity, Infinity, -Infinity, -Infinity];
        b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y);
    };
    let units = 1;
    for (const sub of findAll(tree, 'symbol')) {
        const m = String(sub[1]).match(/_(\d+)_(\d+)$/);
        if (!m) continue;
        const unit = +m[1], convert = +m[2];
        if (convert > 1) continue;            // De Morgan alternate body
        units = Math.max(units, unit);
        for (const g of sub.slice(2)) {
            if (!Array.isArray(g)) continue;
            if (g[0] === 'rectangle') { const s = findOne(g, 'start'), e = findOne(g, 'end'); grow(unit, +s[1], +s[2]); grow(unit, +e[1], +e[2]); }
            else if (g[0] === 'polyline' || g[0] === 'bezier') for (const xy of findAll(findOne(g, 'pts'), 'xy')) grow(unit, +xy[1], +xy[2]);
            else if (g[0] === 'circle') { const c = findOne(g, 'center'), r = +value(g, 'radius'); grow(unit, +c[1] - r, +c[2] - r); grow(unit, +c[1] + r, +c[2] + r); }
            else if (g[0] === 'arc') for (const k of ['start', 'mid', 'end']) { const p = findOne(g, k); if (p) grow(unit, +p[1], +p[2]); }
            else if (g[0] === 'text') { const at = findOne(g, 'at'); grow(unit, +at[1], +at[2]); }
            else if (g[0] === 'pin') {
                const at = findOne(g, 'at'), len = Number(value(g, 'length') ?? 2.54);
                const x = +at[1], y = +at[2], a = +(at[3] || 0);
                const rad = a * Math.PI / 180;
                const bx = x + Math.cos(rad) * len, by = y + Math.sin(rad) * len;
                grow(unit, x, y); grow(unit, bx, by);
                pins.push({
                    number: String(findOne(g, 'number')?.[1] ?? ''),
                    name: String(findOne(g, 'name')?.[1] ?? ''),
                    type: PIN_TYPES.has(String(g[1])) ? String(g[1]) : 'unspecified',
                    unit, x, y, angle: a, length: len, hidden: g.includes('hide') || isHidden(g),
                });
            }
        }
    }
    for (const u of Object.keys(boxes)) if (!isFinite(boxes[u][0])) delete boxes[u];
    const power = tree.some(c => Array.isArray(c) && c[0] === 'power');
    return { libId, tree, props, pins, units, boxes, power };
}

function isHidden(node) {
    if (!Array.isArray(node)) return false;
    if (node.includes('hide')) return true;
    const h = findOne(node, 'hide');
    return !!h && String(h[1] ?? 'yes') === 'yes';
}

/** pin lookup by number, then by name (case-insensitive; "~{RESET}" also matches "RESET") */
export function findPins(sym, key) {
    const k = String(key);
    let hit = sym.pins.filter(p => p.number === k);
    if (!hit.length) {
        const n = k.toLowerCase().replace(/[~{}]/g, '');
        hit = sym.pins.filter(p => p.name.toLowerCase().replace(/[~{}]/g, '') === n);
    }
    return hit;
}

// ---------------------------------------------------------------- search index

let index = null;

function indexSignature(libs) {
    return [...libs].map(([n, f]) => { const s = fs.statSync(f); return `${n}|${s.size}|${Math.round(s.mtimeMs)}`; }).sort().join('\n');
}

/** [{ libId, desc, kw, fp, filters, pins, ext }] for every symbol in the library table (cached in .cache/) */
export function symbolIndex(libs, log = () => { }) {
    const sig = indexSignature(libs);
    if (index?.sig === sig) return index.items;
    const cacheFile = path.join(CACHE, 'symindex.json');
    try {
        const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (c.sig === sig) { index = c; return c.items; }
    } catch { }
    log('심볼 라이브러리 색인 만드는 중 (처음 한 번, 수십 초)…');
    const t0 = Date.now();
    const items = [];
    for (const [lib, file] of libs) {
        let text;
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        const local = new Map();
        // top-level symbols: "(symbol "NAME"" not followed by a _u_c sub-unit name of the same symbol
        const re = /\(symbol\s+"((?:\\.|[^"\\])*)"/g;
        let m, cur = null;
        const starts = [];
        while ((m = re.exec(text))) {
            const name = m[1];
            if (cur && name.startsWith(cur + '_') && /_\d+_\d+$/.test(name)) continue;
            cur = name;
            starts.push([name, m.index]);
        }
        for (let i = 0; i < starts.length; i++) {
            const [name, at] = starts[i];
            const chunk = text.slice(at, i + 1 < starts.length ? starts[i + 1][1] : text.length);
            const prop = k => { const r = chunk.match(new RegExp('\\(property\\s+"' + k + '"\\s+"((?:\\\\.|[^"\\\\])*)"')); return r ? r[1].replace(/\\"/g, '"') : ''; };
            const ext = (chunk.match(/\(extends\s+"([^"]+)"/) || [])[1] || '';
            const it = {
                libId: `${lib}:${name}`, desc: prop('Description') || prop('ki_description'), kw: prop('ki_keywords'),
                fp: prop('Footprint'), filters: prop('ki_fp_filters'), value: prop('Value'), ref: prop('Reference'),
                pins: (chunk.match(/\(pin\s+\w+/g) || []).length, ext, power: /\(power\)/.test(chunk.slice(0, 400)),
            };
            local.set(name, it);
            items.push(it);
        }
        for (const it of local.values()) if (it.ext && local.has(it.ext)) {
            const p = local.get(it.ext);
            it.pins = p.pins;
            it.power ||= p.power;
            if (!it.fp) it.fp = p.fp;
            if (!it.filters) it.filters = p.filters;
        }
    }
    index = { sig, items };
    try { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(index)); } catch { }
    log(`심볼 색인: ${items.length}개 (${((Date.now() - t0) / 1000).toFixed(1)}초)`);
    return items;
}

export function searchSymbols(libs, query, limit = 40) {
    const items = symbolIndex(libs);
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const words = q.split(/\s+/);
    const scored = [];
    for (const it of items) {
        const id = it.libId.toLowerCase(), name = id.split(':')[1];
        const hay = `${id} ${it.desc} ${it.kw} ${it.value}`.toLowerCase();
        if (!words.every(w => hay.includes(w))) continue;
        let s = 0;
        if (name === q || id === q) s += 100;
        else if (name.startsWith(words[0])) s += 40;
        else if (name.includes(words[0])) s += 20;
        if (it.kw.toLowerCase().includes(words[0])) s += 5;
        s -= name.length * 0.1;
        if (it.power) s -= 5;
        scored.push([s, it]);
    }
    scored.sort((a, b) => b[0] - a[0]);
    return scored.slice(0, limit).map(([, it]) => it);
}

/** names of the power symbols (power:GND, power:+3V3 …) — nets with these names get power symbols */
export function powerSymbols(libs) {
    const file = libs.get('power');
    if (!file) return new Set();
    const names = new Set();
    const re = /\n\t\(symbol\s+"([^"]+)"/g;
    const text = libText(file);
    let m;
    while ((m = re.exec(text))) if (!/_\d+_\d+$/.test(m[1])) names.add(m[1]);
    return names;
}
