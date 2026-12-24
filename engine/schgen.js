// circuit.json -> .kicad_sch (KiCad 9)
//   parts are KiCad library symbols; every connected pin gets a short wire and a net label (or a power symbol),
//   so the drawing never depends on wire routing and the connectivity is exactly what circuit.json says.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { serialize, str, quote, fmt, findOne } from './sexp.js';
import { loadSymbol, findPins, powerSymbols } from './symlib.js';
import { groupLayout } from './layout.js';

const GRID = 2.54;
const STUB = 2.54;          // wire from the pin end to the label / power symbol
const GAP = 3.81;           // free space between parts (outside their labels)
const CHAR = 1.15;          // label character width (mm) at 1.27 mm text
export const PAPERS = { A4: [297, 210], A3: [420, 297], A2: [594, 420], A1: [841, 594], A0: [1189, 841] };

const snap = (v, g = GRID) => Math.round(v / g) * g;

// stable uuids: the same project / part / unit gets the same uuid on every regeneration (PCB links stay intact)
function uuidOf(...parts) {
    const h = crypto.createHash('sha1').update(parts.join('|')).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ---------------------------------------------------------------- geometry
// library coordinates are y-up; the schematic is y-down. Rotation R (0/90/180/270) turns the symbol counter-clockwise on screen.
function toSheet(x, y, R) {
    const sx = x, sy = -y;
    switch (((R % 360) + 360) % 360) {
        case 90: return [sy, -sx];
        case 180: return [-sx, -sy];
        case 270: return [-sy, sx];
        default: return [sx, sy];
    }
}
const DIRS = { '1,0': 0, '0,-1': 90, '-1,0': 180, '0,1': 270 };
function dirAngle(dx, dy) { return DIRS[`${Math.round(dx)},${Math.round(dy)}`] ?? 0; }

/** pin connection point and outward direction (away from the body) on the sheet */
function pinOnSheet(pin, at, R) {
    const [px, py] = toSheet(pin.x, pin.y, R);
    const rad = pin.angle * Math.PI / 180;
    const [tx, ty] = toSheet(Math.cos(rad), Math.sin(rad), R);   // towards the body
    return { x: at[0] + px, y: at[1] + py, dx: -Math.round(tx), dy: -Math.round(ty) };
}

function boxUnion(a, b) { return a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : [...b]; }
const overlap = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

function textBox(x, y, len, angle, justify, size = 1.27) {
    const w = len * CHAR * size / 1.27, h = size * 1.4;
    const vertical = angle % 180 !== 0;
    const left = /left/.test(justify), right = /right/.test(justify);
    if (!vertical) {
        const x0 = left ? x : right ? x - w : x - w / 2;
        return [x0, y - h / 2, x0 + w, y + h / 2];
    }
    const y0 = left ? y - w : right ? y : y - w / 2;
    return [x - h / 2, y0, x + h / 2, y0 + w];
}

// ---------------------------------------------------------------- spec

export function normalizeSpec(spec) {
    const s = { title: '', paper: 'auto', parts: [], nets: [], notes: [], options: {}, ...spec };
    s.parts = (s.parts || []).map(p => ({ ...p, ref: String(p.ref || '').trim(), symbol: String(p.symbol || p.lib_id || p.libId || '').trim() }));
    if (!Array.isArray(s.nets)) s.nets = Object.entries(s.nets || {}).map(([name, pins]) => ({ name, pins }));
    s.nets = s.nets.map((n, i) => ({ name: String(n.name || `N$${i + 1}`).trim(), pins: (n.pins || n.nodes || []).map(String) }));
    return s;
}

const PASSIVE_FP = {
    R: s => s === 'THT' ? 'Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal' : `Resistor_SMD:R_${s}_${METRIC[s]}Metric`,
    C: s => s === 'THT' ? 'Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm' : `Capacitor_SMD:C_${s}_${METRIC[s]}Metric`,
    L: s => s === 'THT' ? 'Inductor_THT:L_Axial_L5.3mm_D2.2mm_P10.16mm_Horizontal_Vishay_IM-1' : `Inductor_SMD:L_${s}_${METRIC[s]}Metric`,
    LED: s => s === 'THT' ? 'LED_THT:LED_D5.0mm' : `LED_SMD:LED_${s}_${METRIC[s]}Metric`,
};
const METRIC = { '0402': '1005', '0603': '1608', '0805': '2012', '1206': '3216' };
function defaultFootprint(libId, size) {
    const m = libId.match(/^Device:(R|C|L|LED)(_Small)?$/);
    return m && size ? PASSIVE_FP[m[1]](size) : '';
}

// ---------------------------------------------------------------- generate

/**
 * @param spec      circuit.json contents
 * @param libs      library table (symlib.libTable)
 * @param opts      { project, prevLayout, keepLayout, powerSymbols, pwrFlag, autoNC, passiveSize }
 * @returns { text, report, layout }
 */
export function generate(specIn, libs, opts = {}) {
    const first = generateOnce(specIn, libs, opts);
    const n = Number(opts.variants) || 1;
    if (!first.ok || n < 2 || !first.report.groups) return first;
    // a fresh drawing is laid out several ways (spacing, order of the groups) and the most readable one is kept
    let best = first, tried = [first.report.quality.score];
    for (const variant of VARIANTS.slice(1, n)) {
        let g;
        try { g = generateOnce(specIn, libs, { ...opts, variant }); } catch { continue; }
        if (!g.ok) continue;
        tried.push(g.report.quality.score);
        if (g.report.quality.score < best.report.quality.score - 0.01) best = g;
    }
    best.report.quality.tried = tried;
    return best;
}
const VARIANTS = [{ gap: 1, order: 0 }, { gap: 1.35, order: 0 }, { gap: 1, order: 1 }, { gap: 0.8, order: 0 }, { gap: 1.35, order: 1 }, { gap: 1, order: 2 }];

/** how readable the drawing is (lower is better): crossings, detours, bends, labels instead of wires, sheet use */
function quality(report, placed, o) {
    const w = report.wiring || {};
    const [W, H] = report.size;
    const c = report.content;
    const coverage = c ? ((c[2] - c[0]) * (c[3] - c[1])) / (W * H) : 0;
    const cx = c ? Math.abs((c[0] + c[2]) / 2 - W / 2) / W + Math.abs((c[1] + c[3]) / 2 - H / 2) / H : 0;
    const paper = ['A4', 'A3', 'A2', 'A1', 'A0'].indexOf(report.paper);
    const score = (w.crossings || 0) * 6 + (w.failed || 0) * 10 + (w.labelled || 0) * 1.2 + (w.bends || 0) * 0.5 + (w.length || 0) * 0.03
        + paper * 12 + Math.max(0, 0.5 - coverage) * 40 + cx * 60 + report.unconnected.length * 0;
    return { score: +score.toFixed(1), crossings: w.crossings || 0, bends: w.bends || 0, wired: w.wired || 0, labelled: (w.labelled || 0) + (w.failed || 0),
        wireLength: w.length || 0, labels: w.labels || 0, coverage: +coverage.toFixed(2), offCentre: +cx.toFixed(3), variant: o.variant || { gap: 1, order: 0 } };
}

function generateOnce(specIn, libs, opts = {}) {
    const spec = normalizeSpec(specIn);
    const o = { powerSymbols: true, pwrFlag: true, autoNC: false, keepLayout: true, passiveSize: '0603', wires: true, ...spec.options, ...opts };
    const project = o.project || 'circuit';
    const errors = [], warnings = [];
    const rootUuid = uuidOf(project, 'root');

    // ---- symbols
    const parts = [];
    const refs = new Set();
    for (const p of spec.parts) {
        if (!p.ref) { errors.push('ref 가 없는 부품이 있습니다'); continue; }
        if (refs.has(p.ref)) { errors.push(`ref 중복: ${p.ref}`); continue; }
        refs.add(p.ref);
        let sym;
        try { sym = loadSymbol(p.symbol, libs); } catch (e) { errors.push(`${p.ref}: ${e.message}`); continue; }
        parts.push({ ...p, sym });
    }
    const byRef = new Map(parts.map(p => [p.ref, p]));

    // ---- power nets: names that have a power symbol (3V3 -> +3V3)
    const powerNames = o.powerSymbols ? powerSymbols(libs) : new Set();
    const renamed = {};
    for (const n of spec.nets) {
        if (powerNames.has(n.name)) { n.power = n.name; continue; }
        if (powerNames.has('+' + n.name)) { renamed[n.name] = '+' + n.name; n.name = '+' + n.name; n.power = n.name; }
    }
    // merge nets that ended up with the same name
    const nets = [];
    const netByName = new Map();
    for (const n of spec.nets) {
        const cur = netByName.get(n.name);
        if (cur) { cur.pins.push(...n.pins); continue; }
        const nn = { ...n, pins: [...n.pins] };
        netByName.set(n.name, nn);
        nets.push(nn);
    }

    // ---- connections: "REF.PIN" -> pins (a pin name can match several pins, e.g. GND)
    const pinNet = new Map();     // `${ref}#${number}` -> net name
    for (const n of nets) {
        n.nodes = [];
        for (const key of n.pins) {
            const m = String(key).match(/^([^.]+)\.(.+)$/);
            if (!m) { errors.push(`${n.name}: 핀 표기 "${key}" 는 "REF.핀번호" 형식이어야 합니다`); continue; }
            const part = byRef.get(m[1]);
            if (!part) { if (!refs.has(m[1])) errors.push(`${n.name}: 없는 부품 ${m[1]}`); continue; }
            const pins = findPins(part.sym, m[2]);
            if (!pins.length) { errors.push(`${n.name}: ${part.ref}(${part.symbol}) 에 핀 "${m[2]}" 이 없습니다 — 핀: ${part.sym.pins.map(p => p.number + (p.name && p.name !== '~' ? '/' + p.name : '')).join(', ')}`); continue; }
            for (const pin of pins) {
                const k = `${part.ref}#${pin.number}`;
                const prev = pinNet.get(k);
                if (prev && prev !== n.name) { errors.push(`${part.ref}.${pin.number} 핀이 두 넷(${prev}, ${n.name})에 연결되어 있습니다`); continue; }
                if (!prev) { pinNet.set(k, n.name); n.nodes.push({ ref: part.ref, pin }); }
            }
        }
        if (n.nodes.length === 1) warnings.push(`넷 ${n.name} 에 핀이 하나뿐입니다 (${n.nodes[0].ref}.${n.nodes[0].pin.number})`);
    }

    // ---- instances (one per unit) with their connection items
    const prev = (o.keepLayout && o.prevLayout?.items) || {};
    const items = [];
    for (const p of parts) {
        const nc = new Set((p.nc || []).map(String));
        const R = [0, 90, 180, 270].includes(+p.rot) ? +p.rot : 0;
        const units = Math.max(1, p.sym.units);
        for (let u = 1; u <= units; u++) {
            if (Array.isArray(p.units) && !p.units.includes(u)) continue;
            const pins = p.sym.pins.filter(pin => pin.unit === u || (pin.unit === 0 && u === 1));
            const graphics = p.sym.boxes[u] || p.sym.boxes[0];
            if (!pins.length && !graphics) continue;
            const key = units > 1 ? `${p.ref}.${u}` : p.ref;
            // "at": [x, y, rot?] places unit 1 (or the part); "unitAt": {"2": [x, y, rot?]} the other units
            const fixedAt = u === 1 ? (Array.isArray(p.at) ? p.at : null) : (p.unitAt?.[u] || null);
            items.push({ key, part: p, unit: u, R: fixedAt?.[2] ?? R, pins, nc, fixedAt: fixedAt ? [fixedAt[0], fixedAt[1]] : null, prevAt: prev[key] && prev[key].symbol === p.symbol ? prev[key].at : null });
        }
    }

    // footprint of every item relative to its origin: body + pins + labels + fields
    const powerOf = name => netByName.get(name)?.power;
    for (const it of items) measure(it, pinNet, powerOf, libs, o);

    // ---- placement: functional groups spread over the sheet. The result depends only on circuit.json, so building again
    //      gives the same drawing and a small edit only moves the group it touches. Parts pinned with "at" (or
    //      options.layout "compact") use the older part-by-part placer, which also keeps the previous positions.
    const incremental = items.some(it => it.fixedAt) || o.layout === 'compact';
    if (!incremental) for (const it of items) it.prevAt = null;
    let placed = null;
    if (!incremental) {
        placed = groupLayout({ items, nets, spec, o, pinOnSheet, snap, PAPERS, CHAR, GAP, STUB, variant: o.variant,
            measure: it => measure(it, pinNet, powerOf, libs, o), netOf: (it, pin) => netByName.get(pinNet.get(`${it.part.ref}#${pin.number}`)) });
        if (!placed) { for (const it of items) { delete it.labelNets; it.at = null; measure(it, pinNet, powerOf, libs, o); } }
    }
    placed ||= place(items, nets, spec, o, warnings);
    const [W, H] = PAPERS[placed.paper];

    // ---- emit
    const used = new Map();     // libId -> symbol tree
    const body = [];
    let pwrN = 0;
    const powerSym = name => { const s = loadSymbol('power:' + name, libs); used.set(s.libId, s); return s; };
    const instance = (sym, ref, val, at, R, unit, extra = {}) => {
        used.set(sym.libId, sym);
        const id = uuidOf(project, 'sym', ref, unit, extra.uniq || '');
        const node = ['symbol', ['lib_id', str(sym.libId)], ['at', at[0], at[1], R], ['unit', unit],
            ['exclude_from_sim', extra.excludeSim ? 'yes' : 'no'], ['in_bom', extra.inBom === false ? 'no' : 'yes'], ['on_board', extra.onBoard === false ? 'no' : 'yes'],
            ['dnp', extra.dnp ? 'yes' : 'no'], ['fields_autoplaced', 'yes'], ['uuid', str(id)]];
        const fields = { ...Object.fromEntries(Object.entries(sym.props).filter(([k]) => !k.startsWith('ki_')).map(([k, v]) => [k, v.value])), Reference: ref, Value: val, ...(extra.fields || {}) };
        // a turned two-pin part (fuse, inductor, diode …) gets its reference / value clear of the body
        const turned = (R === 90 || R === 270) && sym.pins.length === 2 && !extra.hideRef ? rotatedFields(sym, R) : null;
        for (const [k, v] of Object.entries(fields)) {
            // KiCad turns field text with the symbol: 90 here reads horizontally on a symbol turned by 90 / 270
            if (turned?.[k]) {
                const t = turned[k], dx = t.at[0] ? t.at[0] + String(v ?? '').length * CHAR / 2 : 0;
                node.push(['property', str(k), str(v ?? ''), ['at', at[0] + dx, at[1] + t.at[1], 90], t.effects]);
                continue;
            }
            const lp = sym.props[k];
            const [fx, fy] = lp ? toSheet(lp.at[0], lp.at[1], R) : [0, 0];
            const ang = lp ? ((lp.at[2] + R) % 180) : 0;
            const eff = lp?.effects ? cloneEffects(lp.effects, extra.hideRef && k === 'Reference') : ['effects', ['font', ['size', 1.27, 1.27]], ['hide', 'yes']];
            node.push(['property', str(k), str(v ?? ''), ['at', at[0] + fx, at[1] + fy, ang], eff]);
        }
        for (const pin of sym.pins.filter(p => p.unit === unit || p.unit === 0)) node.push(['pin', str(pin.number), ['uuid', str(uuidOf(id, 'pin', pin.number))]]);
        node.push(['instances', ['project', str(project), ['path', str('/' + rootUuid), ['reference', str(ref)], ['unit', unit]]]]);
        body.push(node);
    };
    const wire = (a, b) => body.push(['wire', ['pts', ['xy', a[0], a[1]], ['xy', b[0], b[1]]], ['stroke', ['width', 0], ['type', 'default']], ['uuid', str(uuidOf(project, 'w', a, b))]]);
    const label = (name, at, ang) => body.push(['label', str(name), ['at', at[0], at[1], ang], ['fields_autoplaced', 'yes'],
        ['effects', ['font', ['size', 1.27, 1.27]], ['justify', ang === 180 || ang === 270 ? 'right' : 'left', 'bottom']], ['uuid', str(uuidOf(project, 'l', name, at))]]);
    const powerAt = (name, at, dx, dy, uniq) => {
        const s = powerSym(name);
        // turn the power symbol so its body points away from the pin
        const pin = s.pins[0];
        let R = 0;
        if (pin) for (const r of [0, 90, 180, 270]) { const q = pinOnSheet(pin, [0, 0], r); if (q.dx === -dx && q.dy === -dy) { R = r; break; } }
        if (/^(GND|GNDA|GNDD|GNDPWR|GNDREF|Earth|VSS|-)/.test(name) && dy === -1) R = 180;
        pwrN++;
        instance(s, `#PWR${String(pwrN).padStart(3, '0')}`, name, at, R, 1, { uniq, hideRef: true, inBom: false, onBoard: false });
    };

    const report = { parts: [], nets: [], unconnected: [], renamed, paper: placed.paper, flags: [] };
    // options.wires: signal nets are drawn as routed wires; power nets keep their power symbols
    const wireJobs = new Map();     // net -> [pin position]
    const fixedConns = [];          // pins that keep a label / power symbol / no-connect (the router keeps clear of them)
    if (o.wires) for (const it of items) if (it.at) {
        const done = new Set();
        for (const c of it.conns) {
            const pos = pinOnSheet(c.pin, it.at, it.R);
            const k = `${fmt(pos.x)},${fmt(pos.y)}`;
            if (done.has(k)) continue;
            done.add(k);
            if (!c.nc && !c.power && (netByName.get(c.net)?.nodes.length || 0) > 1) (wireJobs.get(c.net) || wireJobs.set(c.net, []).get(c.net)).push({ ...pos, name: `${it.part.ref}.${c.pin.number}`, group: placed.groupOf?.get(it) || null });
            else fixedConns.push({ pos, net: c.net, power: c.power, nc: c.nc });
        }
    }
    for (const it of items) {
        if (!it.at) continue;
        const p = it.part;
        const fp = p.footprint ?? (p.sym.props.Footprint?.value || defaultFootprint(p.symbol, o.passiveSize));
        const fields = { Footprint: fp || '' };
        if (p.datasheet) fields.Datasheet = p.datasheet;
        if (p.description) fields.Description = p.description;
        for (const [k, v] of Object.entries(p.fields || {})) fields[k] = String(v);
        instance(p.sym, p.ref, p.value ?? p.sym.props.Value?.value ?? '', it.at, it.R, it.unit, { fields, dnp: !!p.dnp, inBom: p.inBom, onBoard: p.onBoard });
        const done = new Set();
        for (const c of it.conns) {
            const pos = pinOnSheet(c.pin, it.at, it.R);
            const k = `${fmt(pos.x)},${fmt(pos.y)}`;
            if (done.has(k)) continue;        // stacked pins share one stub
            done.add(k);
            if (c.nc) { body.push(['no_connect', ['at', pos.x, pos.y], ['uuid', str(uuidOf(project, 'nc', it.key, c.pin.number))]]); continue; }
            if (wireJobs.has(c.net)) continue;     // drawn by the router below
            const end = [pos.x + pos.dx * STUB, pos.y + pos.dy * STUB];
            wire([pos.x, pos.y], end);
            if (c.power) powerAt(c.power, end, pos.dx, pos.dy, it.key + '/' + c.pin.number);
            else label(c.net, end, dirAngle(pos.dx, pos.dy));
        }
        for (const pin of it.pins) if (!pinNet.has(`${p.ref}#${pin.number}`) && !it.nc.has(pin.number) && !(o.autoNC && pin.type !== 'power_in') && pin.type !== 'no_connect' && !(pin.hidden && pin.type === 'power_in'))
            report.unconnected.push(`${p.ref}.${pin.number}${pin.name && pin.name !== '~' ? '(' + pin.name + ')' : ''}`);
    }

    if (wireJobs.size) {
        const r = routeWires(wireJobs, fixedConns, items, placed, spec, W, H, o);
        for (const [a, b] of r.wires) wire(a, b);
        for (const j of r.junctions) body.push(['junction', ['at', j[0], j[1]], ['diameter', 0], ['color', 0, 0, 0, 0], ['uuid', str(uuidOf(project, 'j', j))]]);
        for (const l of r.labels) label(l.net, l.at, l.ang);
        report.routed = r.routed;
        report.wiring = r.stats;
        if (r.failed.length) warnings.push(`배선하지 못해 라벨로 연결한 핀: ${r.failed.join(', ')}`);
    }

    // PWR_FLAG for nets that feed power inputs but have no power output (otherwise ERC: "input power pin not driven")
    if (o.pwrFlag) {
        for (const f of placed.flags) {
            const n = netByName.get(f.net);
            const a = f.at, b = [a[0] + snap((9.5 + f.net.length * CHAR) / 2 + 2.5), a[1]];   // room for both value texts
            if (n.power) powerAt(n.power, a, 0, n.power.match(/^(GND|GNDA|GNDD|VSS|Earth)/) ? 1 : -1, 'flag/' + f.net);
            else label(f.net, a, 180);
            wire(a, b);
            const flag = loadSymbol('power:PWR_FLAG', libs);
            instance(flag, `#FLG${String(report.flags.length + 1).padStart(2, '0')}`, 'PWR_FLAG', b, 0, 1, { uniq: 'flag/' + f.net, hideRef: true, inBom: false, onBoard: false });
            report.flags.push(f.net);
        }
    }

    for (const f of placed.frames || []) {
        const [x0, y0, x1, y1] = f.box;
        body.push(['rectangle', ['start', x0, y0], ['end', x1, y1], ['stroke', ['width', 0], ['type', 'dash']], ['fill', ['type', 'none']], ['uuid', str(uuidOf(project, 'frame', f.title, x0, y0))]]);
        if (f.title) body.push(['text', str(f.title), ['exclude_from_sim', 'no'], ['at', x0 + 1.5, y0 + 1.5, 0], ['effects', ['font', ...fontFace(f.title, o), ['size', 1.6, 1.6], ['bold', 'yes']], ['justify', 'left', 'top']], ['uuid', str(uuidOf(project, 'frame-title', f.title, x0, y0))]]);
    }
    report.groups = placed.groups || null;

    for (const n of spec.notes || []) {
        if (!n?.text) continue;
        const at = (placed.groups ? null : n.at) || placed.noteAt?.shift() || n.at || [20, H - 20];
        body.push(['text', str(n.text), ['exclude_from_sim', 'no'], ['at', at[0], at[1], 0], ['effects', ['font', ...fontFace(n.text, o), ['size', n.size || 1.27, n.size || 1.27]], ['justify', 'left', 'top']], ['uuid', str(uuidOf(project, 'txt', n.text))]]);
    }

    const tb = ['title_block', ['title', str(spec.title || project)], ['date', str(spec.date || new Date().toISOString().slice(0, 10))]];
    if (spec.rev) tb.push(['rev', str(spec.rev)]);
    if (spec.company) tb.push(['company', str(spec.company)]);
    (spec.comments || ['Generated by Circuit Agent']).slice(0, 9).forEach((c, i) => tb.push(['comment', i + 1, str(c)]));

    const libSymbols = ['lib_symbols', ...[...used.values()].sort((a, b) => a.libId.localeCompare(b.libId)).map(s => s.tree)];
    const doc = ['kicad_sch', ['version', 20250114], ['generator', str('circuit_agent')], ['generator_version', str('9.0')],
        ['uuid', str(rootUuid)], ['paper', str(placed.paper)], tb, libSymbols, ...body,
        ['sheet_instances', ['path', str('/'), ['page', str('1')]]], ['embedded_fonts', 'no']];

    // report
    for (const it of items) if (it.at) report.parts.push({ ref: it.part.ref, unit: it.unit, symbol: it.part.symbol, value: it.part.value ?? it.part.sym.props.Value?.value ?? '', at: it.at, rot: it.R, fixed: !!it.fixedAt, w: +(it.box[2] - it.box[0]).toFixed(1), h: +(it.box[3] - it.box[1]).toFixed(1) });
    for (const n of nets) report.nets.push({ name: n.name, power: !!n.power, nodes: n.nodes.map(x => `${x.ref}.${x.pin.number}`) });
    report.errors = errors;
    report.warnings = warnings;
    report.size = [W, H];
    report.content = placed.content ? placed.content.map(v => +v.toFixed(2)) : null;
    report.quality = quality(report, placed, o);

    const layout = { project, at: new Date().toISOString(), paper: placed.paper, items: Object.fromEntries(items.filter(i => i.at).map(i => [i.key, { symbol: i.part.symbol, at: i.at, rot: i.R }])) };
    return { text: serialize(doc) + '\n', report, layout, ok: !errors.length };
}

// Reference / Value of a two-pin symbol turned by 90°/270°: above / below when the pins end up left-right,
// to the right when they end up top-bottom (horizontal text either way)
function rotatedFields(sym, R) {
    const [a, b] = sym.pins.map(p => toSheet(p.x, p.y, R));
    const horizontal = Math.abs(a[1] - b[1]) < 0.01;
    const out = {};
    for (const [k, i] of [['Reference', 0], ['Value', 1]]) {
        const lp = sym.props[k];
        if (!lp || lp.hidden) continue;
        const at = horizontal ? [0, i ? 3.3 : -3.3] : [2.54, i ? 1.27 : -1.27];
        out[k] = { at, effects: ['effects', ['font', ['size', 1.27, 1.27]]] };      // centred (justification would turn too)
    }
    return out;
}

// KiCad's built-in stroke font has no Hangul / CJK glyphs when plotting: such texts name a system font
function fontFace(text, o) {
    if (!/[^\x00-\x7f]/.test(String(text))) return [];
    return [['face', str(o.textFont || (process.platform === 'win32' ? 'Malgun Gothic' : process.platform === 'darwin' ? 'Apple SD Gothic Neo' : 'Noto Sans CJK KR'))]];
}

function cloneEffects(eff, hide) {
    const e = JSON.parse(JSON.stringify(eff, (k, v) => v instanceof String ? { __s: String(v) } : v), (k, v) => v && v.__s !== undefined ? str(v.__s) : v);
    if (hide && !e.some(c => Array.isArray(c) && c[0] === 'hide') && !e.includes('hide')) e.push(['hide', 'yes']);
    return e;
}

// box around the origin (rotation applied) covering body, pins, stubs, labels / power symbols and visible fields
function measure(it, pinNet, powerOf, libs, o) {
    const p = it.part, sym = p.sym, R = it.R;
    let box = null;
    const b0 = sym.boxes[it.unit] || null, bc = it.unit === 1 ? sym.boxes[0] : sym.boxes[0];
    for (const b of [b0, bc]) if (b) {
        const c1 = toSheet(b[0], b[1], R), c2 = toSheet(b[2], b[3], R);
        box = boxUnion(box, [Math.min(c1[0], c2[0]), Math.min(c1[1], c2[1]), Math.max(c1[0], c2[0]), Math.max(c1[1], c2[1])]);
    }
    if (!box) box = [-2.54, -2.54, 2.54, 2.54];
    it.conns = [];
    for (const pin of it.pins) {
        const net = pinNet.get(`${p.ref}#${pin.number}`);
        const nc = pin.type !== 'no_connect' && !net && (it.nc.has(pin.number) || (o.autoNC && pin.type !== 'power_in' && !pin.hidden));
        const q = pinOnSheet(pin, [0, 0], R);
        box = boxUnion(box, [q.x, q.y, q.x, q.y]);
        if (!net && !nc) continue;
        const power = net ? powerOf(net) : null;
        it.conns.push({ pin, net, nc, power });
        if (nc) continue;
        const ex = q.x + q.dx * STUB, ey = q.y + q.dy * STUB;
        let lb;
        if (power) {
            const s = 6.5;      // power symbol with its value text
            lb = [ex - (q.dx ? 0 : 3) + Math.min(0, q.dx * s), ey - (q.dy ? 0 : 3) + Math.min(0, q.dy * s), ex + (q.dx ? 0 : 3) + Math.max(0, q.dx * s), ey + (q.dy ? 0 : 3) + Math.max(0, q.dy * s)];
            lb = [Math.min(lb[0], ex - 3), Math.min(lb[1], ey - 3), Math.max(lb[2], ex + 3), Math.max(lb[3], ey + 3)];
        } else {
            // wired pins only need their stub; a pin that gets a label needs room for the text
            const len = it.labelNets && !it.labelNets.has(net) ? 1.27 : net.length * CHAR + 1;
            lb = q.dx ? [Math.min(ex, ex + q.dx * len), ey - 1.6, Math.max(ex, ex + q.dx * len), ey + 0.6]
                : [ex - 1.6, Math.min(ey, ey + q.dy * len), ex + 0.6, Math.max(ey, ey + q.dy * len)];
        }
        box = boxUnion(box, lb);
    }
    // visible Reference / Value / other fields
    const val = p.value ?? sym.props.Value?.value ?? '';
    const turned = (R === 90 || R === 270) && sym.pins.length === 2 ? rotatedFields(sym, R) : {};
    for (const [k, pr] of Object.entries(sym.props)) {
        if (pr.hidden || k.startsWith('ki_')) continue;
        const text = k === 'Reference' ? p.ref : k === 'Value' ? val : pr.value;
        if (!text) continue;
        if (turned[k]) {
            const t = turned[k], len = String(text).length;
            box = boxUnion(box, textBox(t.at[0] ? t.at[0] + len * CHAR / 2 : 0, t.at[1], len, 0, ''));
            continue;
        }
        const [fx, fy] = toSheet(pr.at[0], pr.at[1], R);
        const just = (findOne(pr.effects, 'justify') || []).slice(1).join(' ');
        box = boxUnion(box, textBox(fx, fy, String(text).length, (pr.at[2] + R) % 180, just));
    }
    it.box = box;
}

// ---------------------------------------------------------------- wiring (options.wires)
// Orthogonal A* routing on a 1.27 mm grid. Every net is grown as a tree from its pins' stubs.
// Part bodies, foreign pins / stubs / power symbols / labels / PWR_FLAG blocks are obstacles; a wire may only cross
// another net's straight wire at right angles (no bend or end there), so nothing gets connected by accident.
// A pin that cannot be reached keeps its stub + net label (still connected by name), and every routed net gets one label.

const WG = 1.27;
const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];          // 0 right, 1 down, 2 left, 3 up

function routeWires(jobs, fixedConns, items, placed, spec, W, H, o = {}) {
    const NX = Math.ceil(W / WG) + 1, NY = Math.ceil(H / WG) + 1, N = NX * NY;
    const gi = v => Math.round(v / WG);
    const onGrid = v => Math.abs(v / WG - Math.round(v / WG)) < 1e-3;
    const K = (x, y) => y * NX + x;
    const inb = (x, y) => x >= 0 && y >= 0 && x < NX && y < NY;
    const pt = c => [+((c % NX) * WG).toFixed(2), +(Math.floor(c / NX) * WG).toFixed(2)];
    const block = new Uint8Array(N), soft = new Uint8Array(N);
    const occ = new Int32Array(N);          // net index + 1 owning the cell
    const hard = new Uint8Array(N);         // pin / stub cells: never crossed, never a branch target
    const ori = new Uint8Array(N);          // 1 horizontal edge, 2 vertical edge through the cell
    const deg = new Uint8Array(N);
    const fill = (arr, b, v = 1) => {
        for (let y = Math.max(0, Math.ceil(b[1] / WG)); y <= Math.min(NY - 1, Math.floor(b[3] / WG)); y++)
            for (let x = Math.max(0, Math.ceil(b[0] / WG)); x <= Math.min(NX - 1, Math.floor(b[2] / WG)); x++) arr[K(x, y)] = v;
    };

    // obstacles: bodies, text, notes, PWR_FLAG blocks
    for (const it of items) if (it.at) {
        const sym = it.part.sym;
        for (const b of [sym.boxes[it.unit], sym.boxes[0]]) if (b) {
            const c1 = toSheet(b[0], b[1], it.R), c2 = toSheet(b[2], b[3], it.R);
            fill(block, [it.at[0] + Math.min(c1[0], c2[0]) - 0.3, it.at[1] + Math.min(c1[1], c2[1]) - 0.3, it.at[0] + Math.max(c1[0], c2[0]) + 0.3, it.at[1] + Math.max(c1[1], c2[1]) + 0.3]);
        }
        const val = it.part.value ?? sym.props.Value?.value ?? '';
        const turned = (it.R === 90 || it.R === 270) && sym.pins.length === 2 ? rotatedFields(sym, it.R) : {};
        for (const [k, pr] of Object.entries(sym.props)) {
            if (pr.hidden || k.startsWith('ki_')) continue;
            const text = k === 'Reference' ? it.part.ref : k === 'Value' ? val : pr.value;
            if (!text) continue;
            if (turned[k]) { const t = turned[k]; fill(soft, textBox(it.at[0] + t.at[0], it.at[1] + t.at[1], String(text).length, 0, t.at[0] ? 'left' : '')); continue; }
            const [fx, fy] = toSheet(pr.at[0], pr.at[1], it.R);
            const just = (findOne(pr.effects, 'justify') || []).slice(1).join(' ');
            const t = textBox(it.at[0] + fx, it.at[1] + fy, String(text).length, (pr.at[2] + it.R) % 180, just);
            fill(soft, t);
        }
        // every pin point is off limits for other nets (a wire over a pin connects it)
        for (const pin of it.pins) { const q = pinOnSheet(pin, it.at, it.R); if (onGrid(q.x) && onGrid(q.y)) { const c = K(gi(q.x), gi(q.y)); hard[c] = 1; occ[c] = occ[c] || -1; } }
    }
    for (const n of spec.notes || []) if (n?.text && n.at) {
        const lines = String(n.text).split('\n'), sz = n.size || 1.27;
        fill(soft, [n.at[0], n.at[1], n.at[0] + Math.max(...lines.map(l => l.length)) * CHAR * sz / 1.27, n.at[1] + lines.length * sz * 1.7]);
    }
    for (const f of placed.flags || []) {
        const bx = f.at[0] + snap((9.5 + f.net.length * CHAR) / 2 + 2.5);
        fill(block, [f.at[0] - f.net.length * CHAR - 4, f.at[1] - 8, bx + 3, f.at[1] + 4]);
    }
    // pins that keep a power symbol / label / no-connect: stub + symbol area
    for (const f of fixedConns) {
        const { x, y, dx, dy } = f.pos;
        if (f.nc) continue;
        const ex = x + dx * STUB, ey = y + dy * STUB;
        const len = f.power ? 6 : (f.net || '').length * CHAR + 1;
        const b = [Math.min(x, ex + dx * len), Math.min(y, ey + dy * len), Math.max(x, ex + dx * len), Math.max(y, ey + dy * len)];
        const w = f.power ? 2.6 : 1.5;
        fill(block, dx ? [b[0], b[1] - w, b[2], b[3] + w] : [b[0] - w, b[1], b[2] + w, b[3]]);
    }

    const netList = [...jobs.keys()];
    const edges = netList.map(() => new Set());
    const addEdge = (ni, a, b) => {
        const key = a < b ? `${a}-${b}` : `${b}-${a}`;
        if (edges[ni].has(key)) return;
        edges[ni].add(key);
        for (const c of [a, b]) { occ[c] = ni + 1; deg[c]++; ori[c] |= Math.abs(a - b) === 1 ? 1 : 2; }
    };
    // stubs of every routed pin first, so no route runs over a pin of a later net
    const ends = netList.map(() => []);
    const failed = [], labels = [];
    netList.forEach((net, ni) => {
        for (const p of jobs.get(net)) {
            const ex = p.x + p.dx * STUB, ey = p.y + p.dy * STUB;
            if (![p.x, p.y, ex, ey].every(onGrid) || !inb(gi(ex), gi(ey))) { failed.push(p.name); labels.push({ net, at: [ex, ey], ang: dirAngle(p.dx, p.dy), stub: [[p.x, p.y], [ex, ey]] }); continue; }
            const a = K(gi(p.x), gi(p.y)), m = K(gi(p.x) + p.dx, gi(p.y) + p.dy), e = K(gi(ex), gi(ey));
            if (occ[e] > 0 && occ[e] !== ni + 1) { failed.push(p.name); labels.push({ net, at: [ex, ey], ang: dirAngle(p.dx, p.dy), stub: [[p.x, p.y], [ex, ey]] }); continue; }
            addEdge(ni, a, m); addEdge(ni, m, e);
            hard[a] = hard[m] = 1;
            hard[e] = 2;            // stub end: other nets stay off, this net may branch here
            ends[ni].push({ cell: e, dir: [0, 1, 2, 3].find(d => DX[d] === p.dx && DY[d] === p.dy), p });
        }
    });

    // A* from `start` (heading `dir`) to any cell of net `ni` that may take a branch
    const G = new Float64Array(N * 4), from = new Int32Array(N * 4);
    const inTree = new Uint8Array(N);       // cells of the tree being grown (the only valid targets)
    const stubCells = e => [e.cell, e.cell - e.p.dx - e.p.dy * NX, e.cell - 2 * (e.p.dx + e.p.dy * NX)];
    const search = (ni, start, sdir, tb) => {
        G.fill(Infinity);
        const heap = [];
        const push = (f, s) => { heap.push([f, s]); let i = heap.length - 1; while (i) { const j = (i - 1) >> 1; if (heap[j][0] <= heap[i][0]) break;[heap[i], heap[j]] = [heap[j], heap[i]]; i = j; } };
        const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (; ;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break;[heap[i], heap[m]] = [heap[m], heap[i]]; i = m; } } return top; };
        const h = c => { const x = c % NX, y = Math.floor(c / NX); return Math.max(0, tb[0] - x, x - tb[2]) + Math.max(0, tb[1] - y, y - tb[3]); };
        const s0 = start * 4 + sdir;
        G[s0] = 0; from[s0] = -1; push(h(start), s0);
        let n = 0;
        while (heap.length && n++ < 300000) {
            const [, s] = pop();
            const c = s >> 2, d = s & 3, g = G[s];
            const x = c % NX, y = Math.floor(c / NX);
            const crossing = c !== start && occ[c] !== 0 && occ[c] !== ni + 1;
            for (let nd = 0; nd < 4; nd++) {
                if (nd === (d + 2) % 4) continue;
                if (crossing && nd !== d) continue;
                const nx = x + DX[nd], ny = y + DY[nd];
                if (!inb(nx, ny)) continue;
                const nc = K(nx, ny);
                if (block[nc]) continue;
                // bends, text and hugging another net's wire cost extra, so routes stay readable
                let cost = g + 1 + (nd !== d ? 4 : 0) + (soft[nc] ? 4 : 0);
                for (let q = 0; q < 4; q++) { const ax = nx + DX[q], ay = ny + DY[q]; if (inb(ax, ay)) { const o2 = occ[K(ax, ay)]; if (o2 > 0 && o2 !== ni + 1) { cost += 2; break; } } }
                if (occ[nc] === ni + 1) {
                    if (hard[nc] === 1 || !inTree[nc]) continue;      // own pin / stub, or a pin not connected yet
                    // reached the tree
                    const path = [nc, c];
                    let t = s;
                    while (from[t] !== -1) { t = from[t]; path.push(t >> 2); }
                    return path.reverse();
                }
                if (occ[nc] !== 0) {
                    // cross only a straight foreign wire at right angles
                    if (hard[nc] || deg[nc] !== 2 || ori[nc] !== (nd % 2 ? 1 : 2)) continue;
                    cost += 6;
                }
                const ns = nc * 4 + nd;
                if (cost < G[ns]) { G[ns] = cost; from[ns] = s; push(cost + h(nc), ns); }
            }
        }
        return null;
    };

    // Near pins are wired, far pins get a label: the pins of a net are split into clusters (same functional group and
    // no gap wider than `wireMax`), each cluster is wired as a tree, and when a net ends up in several pieces every
    // piece carries the net label. Shorter clusters first; inside one the pin nearest to the tree is connected next.
    const maxCells = Math.round((Number(o.wireMax) || 60) / WG);
    const md = (a, b) => Math.abs(a % NX - b % NX) + Math.abs(Math.floor(a / NX) - Math.floor(b / NX));
    const clusters = [];
    netList.forEach((net, ni) => {
        const left = [...ends[ni]];
        while (left.length) {
            const cl = [left.shift()];
            for (let grew = true; grew;) {
                grew = false;
                for (let k = left.length - 1; k >= 0; k--) {
                    const e = left[k];
                    if (cl.some(t => (t.p.group || null) === (e.p.group || null) && md(t.cell, e.cell) <= maxCells)) { cl.push(e); left.splice(k, 1); grew = true; }
                }
            }
            clusters.push({ ni, list: cl });
        }
    });
    const span = cl => { const xs = cl.list.map(e => e.cell % NX), ys = cl.list.map(e => Math.floor(e.cell / NX)); return Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys); };
    clusters.sort((a, b) => span(a) - span(b));
    let routed = 0, far = 0, crossings = 0, wireCells = 0, bends = 0;
    for (const { ni, list } of clusters) {
        if (list.length < 2) { if (ends[ni].length > 1) far++; continue; }
        inTree.fill(0);
        for (const c of stubCells(list[0])) inTree[c] = 1;
        const tree = [list[0]];
        const rest = list.slice(1);
        while (rest.length) {
            const dist = e => Math.min(...tree.map(t => md(t.cell, e.cell)));
            rest.sort((a, b) => dist(a) - dist(b));
            const e = rest.shift();
            let tb = [Infinity, Infinity, -Infinity, -Infinity];
            for (const t of tree) { const x = t.cell % NX, y = Math.floor(t.cell / NX); tb = [Math.min(tb[0], x), Math.min(tb[1], y), Math.max(tb[2], x), Math.max(tb[3], y)]; }
            const path = search(ni, e.cell, e.dir, tb);
            // a detour several times the direct distance reads worse than a label
            if (!path || path.length > dist(e) * 2.6 + 28) { if (!path) failed.push(e.p.name); else far++; continue; }
            for (let i = 1; i < path.length; i++) {
                if (occ[path[i]] > 0 && occ[path[i]] !== ni + 1) crossings++;
                if (i > 1 && path[i] - path[i - 1] !== path[i - 1] - path[i - 2]) bends++;
                addEdge(ni, path[i - 1], path[i]);
            }
            wireCells += path.length - 1;
            for (const c of path) inTree[c] = 1;
            for (const c of stubCells(e)) inTree[c] = 1;
            tree.push(e);
            routed++;
        }
    }

    // edges -> straight segments (split at bends, ends and junctions), junctions, labels
    const wires = [], junctions = [];
    netList.forEach((net, ni) => {
        const local = new Map();
        const adj = c => local.get(c) || local.set(c, []).get(c);
        for (const key of edges[ni]) { const [a, b] = key.split('-').map(Number); adj(a).push(b); adj(b).push(a); }
        if (!local.size) return;
        for (const [c, nb] of local) if (nb.length >= 3) junctions.push(pt(c));
        const used = new Set();
        const segs = [];
        for (const key of edges[ni]) {
            if (used.has(key)) continue;
            let [a, b] = key.split('-').map(Number);
            const step = b - a;
            used.add(key);
            // extend both ways while the run stays straight through plain (degree 2) cells
            const grow = (end, st) => { for (; ;) { const nb = local.get(end); const nx = end + st; const k = end < nx ? `${end}-${nx}` : `${nx}-${end}`; if (nb.length !== 2 || !edges[ni].has(k) || used.has(k)) return end; used.add(k); end = nx; } };
            b = grow(b, step); a = grow(a, -step);
            segs.push([Math.min(a, b), Math.max(a, b), Math.abs(step) === 1 ? 'h' : 'v']);
        }
        for (const [a, b] of segs) wires.push([pt(a), pt(b)]);
        // connected pieces of the net: one label each (a single piece keeps one label so the net has its name)
        const comp = new Map();
        let nc = 0;
        for (const c0 of local.keys()) {
            if (comp.has(c0)) continue;
            const q = [c0]; comp.set(c0, nc);
            while (q.length) for (const nb of local.get(q.pop())) if (!comp.has(nb)) { comp.set(nb, nc); q.push(nb); }
            nc++;
        }
        for (let ci = 0; ci < nc; ci++) {
            const mine = segs.filter(([a]) => comp.get(a) === ci);
            const pins = ends[ni].filter(e => comp.get(e.cell) === ci);
            if (pins.length === 1) {            // a pin on its own: label at the end of its stub, text away from the part
                labels.push({ net, at: pt(pins[0].cell), ang: dirAngle(pins[0].p.dx, pins[0].p.dy) });
                continue;
            }
            // the longest free segment, anchored at an end that is not a pin, text lying along the wire
            let best = null;
            for (const [a, b, d] of mine) {
                const len = d === 'h' ? (b - a) : (b - a) / NX;
                const pinA = hard[a] === 1, pinB = hard[b] === 1;
                if (pinA && pinB) continue;
                const score = len - (pinA || pinB ? 3 : 0) + (d === 'h' ? 2 : 0);
                // horizontal: 0 = text to the right of the anchor, 180 = to the left; vertical: 270 = downwards, 90 = upwards
                if (!best || score > best.score) best = { score, at: pt(pinA ? b : a), ang: d === 'h' ? (pinA ? 180 : 0) : (pinA ? 90 : 270) };
            }
            if (best) labels.push({ net, at: best.at, ang: best.ang });
        }
    });
    for (const l of labels) if (l.stub) wires.push(l.stub);
    const stats = { wired: routed, labelled: far, failed: failed.length, crossings, bends, length: +(wireCells * WG).toFixed(1), labels: labels.length };
    return { wires, junctions, labels: labels.map(({ net, at, ang }) => ({ net, at, ang })), failed, routed, stats };
}

// ---------------------------------------------------------------- placement

function place(items, nets, spec, o, warnings) {
    const order = ['A4', 'A3', 'A2', 'A1', 'A0'];
    let start = order.indexOf(String(spec.paper || '').toUpperCase());
    // smallest paper whose usable area can hold the parts with some slack
    const area = items.reduce((s, it) => s + (it.box[2] - it.box[0] + GAP) * (it.box[3] - it.box[1] + GAP), 0);
    if (start < 0) { start = 0; while (start < order.length - 1 && usable(order[start]) < area * 1.8) start++; }
    const prevPaper = order.indexOf(String(o.prevLayout?.paper || '').toUpperCase());
    if (items.some(it => it.prevAt) && prevPaper > start) start = prevPaper;
    const fixedPaper = order.indexOf(String(spec.paper || '').toUpperCase()) >= 0;
    for (let i = start; i < order.length; i++) {
        const r = tryPlace(items, nets, order[i], o, false, spec);
        if (r) return r;
        if (fixedPaper) warnings.push(`용지 ${order[i]} 에 부품이 다 들어가지 않아 더 큰 용지를 씁니다`);
    }
    // last resort: A0 overflow — stack what is left below the sheet
    const r = tryPlace(items, nets, 'A0', o, true, spec);
    warnings.push('A0 용지에도 다 들어가지 않습니다 — 일부 부품이 용지 밖에 있습니다');
    return r;
}
function usable(p) { const [w, h] = PAPERS[p]; return (w - 30) * (h - 30) - 110 * 40; }

function tryPlace(items, nets, paper, o, force = false, spec = {}) {
    const [W, H] = PAPERS[paper];
    const area = [15, 15, W - 15, H - 15];
    const obstacles = [[W - 120, H - 50, W, H]];        // title block
    const rect = (it, at) => [at[0] + it.box[0] - GAP / 2, at[1] + it.box[1] - GAP / 2, at[0] + it.box[2] + GAP / 2, at[1] + it.box[3] + GAP / 2];
    const inside = (r, b) => r[0] >= b[0] && r[1] >= b[1] && r[2] <= b[2] && r[3] <= b[3];
    const free = (r, b = area) => inside(r, b) && !obstacles.some(x => overlap(x, r));
    // keep the drawing a compact block (not a strip across the sheet): work inside a width that fits the parts' area
    const total = items.reduce((a, it) => a + (it.box[2] - it.box[0] + GAP) * (it.box[3] - it.box[1] + GAP), 0);
    const widest = Math.max(0, ...items.map(it => it.box[2] - it.box[0] + GAP));
    const work = [area[0], area[1], Math.min(area[2], area[0] + Math.max(widest + 10, Math.sqrt(total) * 1.7)), area[3]];
    for (const it of items) it.at = null;
    // free-text notes without a position go to the bottom-left corner, stacked upwards
    const noteAt = [];
    let ny = H - 15;
    for (const n of (spec.notes || []).filter(n => n?.text && !n.at)) {
        const lines = String(n.text).split('\n'), sz = n.size || 1.27;
        const h = lines.length * sz * 1.7 + 2, w = Math.max(...lines.map(l => l.length)) * CHAR * sz / 1.27 + 2;
        ny -= h;
        noteAt.push([snap(area[0], 1.27), snap(ny, 1.27)]);
        obstacles.push([area[0] - 2, ny - 2, area[0] + w, ny + h]);
    }

    // fixed parts first (explicit "at", then the previous layout)
    const fixedCount = items.filter(it => it.fixedAt || it.prevAt).length;
    for (const it of items) {
        const at = it.fixedAt || it.prevAt;
        if (!at) continue;
        it.at = [snap(at[0]), snap(at[1])];
        obstacles.push(rect(it, it.at));
    }

    // connectivity (power nets do not count — everything shares GND)
    const adj = new Map(items.map(it => [it, new Map()]));
    const byRef = new Map();
    for (const it of items) (byRef.get(it.part.ref) || byRef.set(it.part.ref, []).get(it.part.ref)).push(it);
    for (const n of nets) {
        if (n.power || n.nodes.length > 12) continue;
        const its = [...new Set(n.nodes.flatMap(x => (byRef.get(x.ref) || []).filter(it => it.pins.includes(x.pin))))];
        for (const a of its) for (const b of its) if (a !== b) adj.get(a).set(b, (adj.get(a).get(b) || 0) + 1);
    }
    // units of one part stay together
    for (const list of byRef.values()) for (const a of list) for (const b of list) if (a !== b) adj.get(a).set(b, (adj.get(a).get(b) || 0) + 3);

    const size = it => it.pins.length;
    const todo = items.filter(it => !it.at);
    const seedOrder = [...todo].sort((a, b) => size(b) - size(a) || a.key.localeCompare(b.key, 'en', { numeric: true }));
    const queue = [];
    const seen = new Set();
    // BFS from the biggest part so connected parts are placed one after another, next to each other
    for (const s of seedOrder) {
        if (seen.has(s)) continue;
        const q = [s];
        seen.add(s);
        while (q.length) {
            const it = q.shift();
            queue.push(it);
            const nb = [...adj.get(it)].filter(([b]) => !seen.has(b) && !b.at).sort((x, y) => y[1] - x[1] || size(x[0]) - size(y[0]));
            for (const [b] of nb) { seen.add(b); q.push(b); }
        }
    }

    const cands = [];
    for (let y = area[1]; y <= area[3]; y += GRID) for (let x = area[0]; x <= area[2]; x += GRID) cands.push([x, y]);
    const center = it => [it.at[0] + (it.box[0] + it.box[2]) / 2, it.at[1] + (it.box[1] + it.box[3]) / 2];

    for (const it of queue) {
        const w = it.box[2] - it.box[0], h = it.box[3] - it.box[1];
        const nbs = [...adj.get(it)].filter(([b]) => b.at);
        let best = null, bestCost = Infinity;
        if (!nbs.length) {
            // a new group: first free spot in reading order with room for the parts that will follow it
            const group = groupArea(it, adj);
            for (const bounds of [work, area]) {
                for (const [x, y] of cands) {
                    const at = [snap(x - it.box[0]), snap(y - it.box[1])];
                    const r = rect(it, at);
                    if (!free(r, bounds)) continue;
                    const big = [r[0], r[1], r[0] + Math.max(w, Math.sqrt(group) * 1.3), r[1] + Math.max(h, Math.sqrt(group) * 0.8)];
                    if (!free([big[0], big[1], Math.min(big[2], bounds[2]), Math.min(big[3], bounds[3])])) continue;
                    best = at;
                    break;
                }
                if (best) break;
            }
            if (!best) for (const [x, y] of cands) { const at = [snap(x - it.box[0]), snap(y - it.box[1])]; if (free(rect(it, at))) { best = at; break; } }
        } else {
            // next to the parts it connects to (weighted), slightly preferring right / below
            let tx = 0, ty = 0, tw = 0;
            for (const [b, wgt] of nbs) { const c = center(b); tx += c[0] * wgt; ty += c[1] * wgt; tw += wgt; }
            tx /= tw; ty /= tw;
            for (const [x, y] of cands) {
                const at = [snap(x - it.box[0]), snap(y - it.box[1])];
                const cx = at[0] + (it.box[0] + it.box[2]) / 2, cy = at[1] + (it.box[1] + it.box[3]) / 2;
                const dx = cx - tx, dy = cy - ty;
                let cost = Math.hypot(dx * (dx < 0 ? 1.15 : 1), dy * (dy < 0 ? 1.1 : 1));
                if (at[0] + it.box[2] > work[2]) cost += 400;      // outside the compact block
                if (cost >= bestCost) continue;
                if (!free(rect(it, at))) continue;
                best = at; bestCost = cost;
            }
        }
        if (!best) {
            if (!force) return null;
            best = [snap(area[0] - it.box[0]), snap(H + 20 + obstacles.length * 2 - it.box[1])];
        }
        it.at = best;
        obstacles.push(rect(it, best));
    }

    // PWR_FLAG blocks for nets that feed power inputs without a power output
    const flags = [], placedFlags = [];
    if (o.pwrFlag) {
        for (const n of nets) {
            const types = n.nodes.map(x => x.pin.type);
            // a power symbol is itself a power input, so every power-symbol net needs a driver too
            if (!(types.includes('power_in') || n.power) || types.includes('power_out')) continue;
            const fw = Math.max(16, n.name.length * CHAR * 1.5 + 14), fh = 12;
            let at = null;
            for (const bounds of [work, area]) {
                for (const [x, y] of cands) {
                    const r = [x, y, x + fw, y + fh];
                    if (free(r, bounds)) { at = [snap(x + (n.power ? 3 : fw - 8)), snap(y + 6)]; obstacles.push(r); placedFlags.push(r); break; }
                }
                if (at) break;
            }
            if (!at) { if (!force) return null; at = [area[0], H + 10]; }
            flags.push({ net: n.name, at });
        }
    }
    // a fresh layout is moved to the middle of the sheet (above the title block, clear of the notes)
    const rects = [...items.filter(it => it.at).map(it => rect(it, it.at)), ...placedFlags];
    let content = rects.reduce((a, r) => boxUnion(a, r), null);
    if (content && !fixedCount && !force) {
        const top = area[1], bottom = H - 50;
        const dx = snap((area[0] + area[2]) / 2 - (content[0] + content[2]) / 2);
        let dy = snap(Math.max(0, Math.min(bottom - content[3], (top + bottom) / 2 - (content[1] + content[3]) / 2)));
        const others = obstacles.filter(o => !rects.includes(o));
        const hits = (ddx, ddy) => rects.some(r => others.some(o => overlap(o, [r[0] + ddx, r[1] + ddy, r[2] + ddx, r[3] + ddy])) || !inside([r[0] + ddx, r[1] + ddy, r[2] + ddx, r[3] + ddy], area));
        let sx = dx;
        while (hits(sx, dy) && dy > 0) dy = Math.max(0, dy - GRID);
        if (hits(sx, dy)) sx = 0, dy = 0;
        if (sx || dy) {
            for (const it of items) if (it.at) it.at = [it.at[0] + sx, it.at[1] + dy];
            for (const f of flags) f.at = [f.at[0] + sx, f.at[1] + dy];
            content = [content[0] + sx, content[1] + dy, content[2] + sx, content[3] + dy];
        }
    }
    for (const at of noteAt) content = content ? boxUnion(content, [at[0], at[1], at[0] + 40, at[1] + 5]) : null;
    return { paper, flags, noteAt, content };
}

// rough area of the parts reachable from `it` through unplaced neighbours (room to reserve for a new group)
function groupArea(it, adj) {
    const seen = new Set([it]);
    const q = [it];
    let a = 0;
    while (q.length) {
        const x = q.shift();
        a += (x.box[2] - x.box[0] + GAP) * (x.box[3] - x.box[1] + GAP);
        for (const [b] of adj.get(x)) if (!seen.has(b) && !b.at && seen.size < 30) { seen.add(b); q.push(b); }
    }
    return a;
}

// ---------------------------------------------------------------- verification

/** compare the netlist KiCad extracted from the written schematic with circuit.json */
export function verify(report, netlist) {
    const want = report.nets;
    const pinToNet = new Map();
    for (const n of netlist.nets) for (const x of n.nodes) pinToNet.set(`${x.ref}.${x.pin}`, n.name);
    const problems = [];
    for (const n of want) {
        if (n.nodes.length < 2 && !n.power) continue;
        const got = new Set(n.nodes.map(k => pinToNet.get(k) || '(연결 없음)'));
        if (got.size > 1) problems.push({ net: n.name, text: `${n.name}: KiCad 에서 ${[...got].join(' / ')} 로 나뉘었습니다`, nodes: n.nodes });
        const kn = [...got][0];
        if (got.size === 1 && kn && kn !== '(연결 없음)') {
            const extra = netlist.nets.find(x => x.name === kn)?.nodes.map(x => `${x.ref}.${x.pin}`).filter(k => !k.startsWith('#') && !n.nodes.includes(k)) || [];
            if (extra.length) problems.push({ net: n.name, text: `${n.name}: 의도하지 않은 핀이 연결됨 — ${extra.join(', ')}`, nodes: extra });
        }
    }
    const comps = netlist.comps.filter(c => !c.ref.startsWith('#'));
    return { ok: !problems.length, problems, comps: comps.length, nets: netlist.nets.length };
}

export function readJson(file, fallback = null) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeJson(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}
