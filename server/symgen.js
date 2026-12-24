// KiCad 라이브러리에 없는 부품의 심볼을 만든다: circuit.json 의 "symbols" → <프로젝트>/Imported.kicad_sym
// 모양은 사각형 + 네 변의 핀 (2.54 mm 격자). 핀 번호 · 이름 · 전기 유형은 원본 회로도에서 읽은 대로 넣는다.
import fs from 'node:fs';
import path from 'node:path';

export const LIB = 'Imported';
const P = 2.54;
const TYPES = new Set(['input', 'output', 'bidirectional', 'tri_state', 'passive', 'free', 'unspecified', 'power_in', 'power_out', 'open_collector', 'open_emitter', 'no_connect']);
const TYPE_ALIAS = { in: 'input', out: 'output', bidir: 'bidirectional', bi: 'bidirectional', io: 'bidirectional', power: 'power_in', pwr: 'power_in', gnd: 'power_in', nc: 'no_connect', tristate: 'tri_state', oc: 'open_collector', od: 'open_collector' };
const SIDES = new Set(['left', 'right', 'top', 'bottom']);
const q = s => '"' + String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ') + '"';
const n = v => String(Math.round(v * 10000) / 10000);
const up = (v, step) => Math.ceil(v / step - 1e-9) * step;

export const symbolName = name => String(name || '').trim().replace(/[\s:/\\"'{}]+/g, '_').replace(/^_+|_+$/g, '');

/** 한 심볼의 검사 + 정규화. 오류는 errors 에 넣는다 */
export function normalizeSymbol(rawName, def, errors = []) {
    const name = symbolName(rawName);
    if (!name) { errors.push(`symbols: 이름이 빈 심볼이 있습니다`); return null; }
    const pins = [];
    const seen = new Set();
    for (const p of def?.pins || []) {
        const number = String(p.number ?? p.num ?? '').trim();
        if (!number) { errors.push(`symbols.${name}: 번호가 없는 핀이 있습니다 (${JSON.stringify(p)})`); continue; }
        if (seen.has(number)) { errors.push(`symbols.${name}: 핀 번호 ${number} 가 두 번 나옵니다`); continue; }
        seen.add(number);
        let type = String(p.type || 'passive').toLowerCase().replace(/[\s-]+/g, '_');
        type = TYPE_ALIAS[type] || type;
        if (!TYPES.has(type)) type = 'passive';
        const side = SIDES.has(String(p.side || '').toLowerCase()) ? String(p.side).toLowerCase() : '';
        pins.push({ number, name: String(p.name ?? '').trim() || '~', type, side });
    }
    if (!pins.length) { errors.push(`symbols.${name}: pins 가 비어 있습니다`); return null; }
    // 변을 정하지 않은 핀: 앞쪽 절반은 왼쪽, 나머지는 오른쪽 (전부 미지정일 때) / 적은 쪽에 채움
    const free = pins.filter(p => !p.side);
    if (free.length) {
        let l = pins.filter(p => p.side === 'left').length, r = pins.filter(p => p.side === 'right').length;
        const half = Math.ceil((l + r + free.length) / 2);
        for (const p of free) { if (l < half) { p.side = 'left'; l++; } else { p.side = 'right'; r++; } }
    }
    return {
        name, pins,
        ref: String(def.ref || def.reference || 'U').replace(/[^A-Za-z#]/g, '') || 'U',
        value: String(def.value || name),
        description: String(def.description || ''),
        footprint: String(def.footprint || ''),
        datasheet: String(def.datasheet || ''),
    };
}

/** 정규화한 심볼 → (symbol …) S 식 */
export function symbolSexp(s) {
    const by = side => s.pins.filter(p => p.side === side);
    const L = by('left'), R = by('right'), T = by('top'), B = by('bottom');
    const len = p => (p.name === '~' ? 0 : p.name.length);
    const longest = a => a.reduce((m, p) => Math.max(m, len(p)), 0);
    const rows = Math.max(L.length, R.length, 1), cols = Math.max(T.length, B.length, 0);
    // 글자 1개 ≈ 1.0 mm (1.27 mm 글꼴). 왼쪽 · 오른쪽 이름이 겹치지 않고 가운데 여백이 남게
    let W = Math.max((longest(L) + longest(R)) * 1.0 + 6, cols ? (cols - 1) * P + 2 * P : 0, 4 * P);
    W = up(W, 2 * P);
    const vertText = cols ? (longest(T) + longest(B)) * 1.0 + 2 : 0;
    let H = Math.max((rows - 1) * P + 2 * P + vertText, 2 * P);
    H = up(H, 2 * P);
    const hw = W / 2, hh = H / 2;
    const pin = (p, x, y, a) => `\t\t\t(pin ${p.type} line (at ${n(x)} ${n(y)} ${a}) (length ${P})\n\t\t\t\t(name ${q(p.name)} (effects (font (size 1.27 1.27))))\n\t\t\t\t(number ${q(p.number)} (effects (font (size 1.27 1.27))))\n\t\t\t)`;
    const out = [];
    const colY = a => Math.floor((a.length - 1) / 2) * P + (vertText ? 0 : 0);
    L.forEach((p, i) => out.push(pin(p, -hw - P, colY(L) - i * P, 0)));
    R.forEach((p, i) => out.push(pin(p, hw + P, colY(R) - i * P, 180)));
    const rowX = a => -Math.floor((a.length - 1) / 2) * P;
    T.forEach((p, i) => out.push(pin(p, rowX(T) + i * P, hh + P, 270)));
    B.forEach((p, i) => out.push(pin(p, rowX(B) + i * P, -hh - P, 90)));
    const prop = (k, v, x, y, hide, just) => `\t\t(property ${q(k)} ${q(v)} (at ${n(x)} ${n(y)} 0)\n\t\t\t(effects (font (size 1.27 1.27))${just ? ` (justify ${just})` : ''}${hide ? ' (hide yes)' : ''})\n\t\t)`;
    const top = hh + (T.length ? P : 0) + 1.27;
    return [
        `\t(symbol ${q(s.name)}`,
        `\t\t(pin_names (offset 1.016))`,
        `\t\t(exclude_from_sim no) (in_bom yes) (on_board yes)`,
        prop('Reference', s.ref, -hw, top + 2.54, false, 'left'),
        prop('Value', s.value, -hw, top, false, 'left'),
        prop('Footprint', s.footprint, 0, 0, true),
        prop('Datasheet', s.datasheet, 0, 0, true),
        prop('Description', s.description || `${s.name} (회로도 변환기가 만든 심볼)`, 0, 0, true),
        prop('ki_keywords', 'imported', 0, 0, true),
        `\t\t(symbol ${q(s.name + '_0_1')}`,
        `\t\t\t(rectangle (start ${n(-hw)} ${n(hh)}) (end ${n(hw)} ${n(-hh)})\n\t\t\t\t(stroke (width 0.254) (type default)) (fill (type background))\n\t\t\t)`,
        `\t\t)`,
        `\t\t(symbol ${q(s.name + '_1_1')}`,
        ...out,
        `\t\t)`,
        `\t)`,
    ].join('\n');
}

export function libraryText(symbols, kicadMajor = 9) {
    const version = kicadMajor >= 9 ? 20241209 : 20231120;
    return `(kicad_symbol_lib\n\t(version ${version})\n\t(generator "schematic_import")\n\t(generator_version "${kicadMajor >= 9 ? '9.0' : '8.0'}")\n${symbols.map(symbolSexp).join('\n')}\n)\n`;
}

/** 프로젝트 sym-lib-table 에 Imported 라이브러리를 등록 (다른 항목은 그대로 둔다) */
function registerLibrary(dir) {
    const file = path.join(dir, 'sym-lib-table');
    const line = `  (lib (name "${LIB}")(type "KiCad")(uri "\${KIPRJMOD}/${LIB}.kicad_sym")(options "")(descr "회로도 변환기가 만든 심볼"))`;
    let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '(sym_lib_table\n  (version 7)\n)\n';
    if (new RegExp(`\\(name\\s+"${LIB}"\\)`).test(text)) return;
    const i = text.lastIndexOf(')');
    text = text.slice(0, i).replace(/\s*$/, '\n') + line + '\n)\n';
    fs.writeFileSync(file, text);
}

/**
 * circuit.json 의 symbols 로 Imported.kicad_sym 을 다시 쓴다.
 * @returns { symbols: [{ id, pins, ref }], errors: [] }
 */
export function writeCustomSymbols(dir, spec, kicadMajor = 9) {
    const errors = [];
    const defs = spec?.symbols && typeof spec.symbols === 'object' ? spec.symbols : {};
    const list = [];
    for (const [name, def] of Object.entries(defs)) {
        const s = normalizeSymbol(name.includes(':') ? name.split(':').pop() : name, def, errors);
        if (!s) continue;
        if (list.some(x => x.name === s.name)) { errors.push(`symbols: ${s.name} 이 두 번 정의되었습니다`); continue; }
        list.push(s);
    }
    const file = path.join(dir, `${LIB}.kicad_sym`);
    if (list.length) {
        const text = libraryText(list, kicadMajor);
        if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text);
        registerLibrary(dir);
    }
    return { file: list.length ? file : null, errors, symbols: list.map(s => ({ id: `${LIB}:${s.name}`, ref: s.ref, description: s.description, pins: s.pins.map(p => ({ number: p.number, name: p.name, type: p.type, side: p.side })) })) };
}
