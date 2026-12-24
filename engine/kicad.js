// KiCad discovery, project scanning and kicad-cli schematic jobs (SVG / PDF export, netlist, ERC)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSexp, findAll, findOne, value } from './sexp.js';

// Node 24 runs fs.rmSync in native code that aborts the whole process (0xC0000409) on Windows paths with
// non-ASCII characters (e.g. a Korean folder name) — delete single files with unlinkSync instead
export function removeFile(p) {
    try { fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

// ---------------------------------------------------------------- KiCad install

export const kicadSearched = [];

function candidates() {
    const out = [];
    const versions = root => {
        if (!fs.existsSync(root)) return [];
        return fs.readdirSync(root).filter(v => /^\d+(\.\d+)?$/.test(v)).sort((a, b) => parseFloat(b) - parseFloat(a)).map(v => path.join(root, v, 'bin'));
    };
    if (process.env.KICAD_CLI) out.push(path.dirname(process.env.KICAD_CLI));
    if (process.platform === 'win32') {
        // all-users install (any drive), per-user install, then kicad-cli on PATH
        const roots = new Set([process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432].filter(Boolean));
        for (const l of 'CDEFGH') roots.add(`${l}:\\Program Files`);
        for (const r of roots) out.push(...versions(path.join(r, 'KiCad')));
        if (process.env.LOCALAPPDATA) out.push(...versions(path.join(process.env.LOCALAPPDATA, 'Programs', 'KiCad')));
        for (const d of (process.env.PATH || '').split(path.delimiter)) if (d && fs.existsSync(path.join(d, 'kicad-cli.exe'))) out.push(d);
    } else if (process.platform === 'darwin') {
        out.push('/Applications/KiCad/KiCad.app/Contents/MacOS');
    } else {
        out.push('/usr/bin', '/usr/local/bin', ...(process.env.PATH || '').split(':'));
    }
    return [...new Set(out)];
}

// KiCad's bundled symbol libraries (…/share/kicad/symbols), next to bin/ on Windows
function symbolDir(bin) {
    const opts = [process.env.KICAD_SYMBOL_DIR, process.env.KICAD9_SYMBOL_DIR, process.env.KICAD8_SYMBOL_DIR,
        path.join(bin, '..', 'share', 'kicad', 'symbols'),
        '/Applications/KiCad/KiCad.app/Contents/SharedSupport/symbols', '/usr/share/kicad/symbols', '/usr/local/share/kicad/symbols'];
    return opts.filter(Boolean).map(p => path.resolve(p)).find(p => fs.existsSync(p)) || null;
}

export function findKicad() {
    kicadSearched.length = 0;
    for (const bin of candidates()) {
        const exe = process.platform === 'win32' ? '.exe' : '';
        const cli = path.join(bin, 'kicad-cli' + exe);
        kicadSearched.push(cli);
        if (!fs.existsSync(cli)) continue;
        // `kicad-cli version` can take many seconds on a cold start: the folder name (…/KiCad/9.0/bin) first, the exact version in the background
        const major = parseInt(path.basename(path.dirname(bin)), 10) || 0;
        const k = { bin, cli, version: major ? `${major}.x` : '?', major, symbols: symbolDir(bin) };
        const p = spawn(cli, ['version'], { windowsHide: true });
        let out = '';
        p.stdout.on('data', d => { out += d; });
        p.on('close', () => { const v = out.trim(); if (v) { k.version = v; k.major = parseInt(v, 10) || k.major; } });
        p.on('error', () => { });
        return k;
    }
    return null;
}

// ---------------------------------------------------------------- process helper

export function run(cmd, args, { cwd, onLine, timeout = 600000, env } = {}) {
    return new Promise((resolve) => {
        const p = spawn(cmd, args, { cwd, env: env || process.env, windowsHide: true });
        let out = '', err = '';
        const feed = (chunk, isErr) => {
            const s = chunk.toString('utf8');
            if (isErr) err += s; else out += s;
            if (onLine) for (const line of s.split(/\r?\n/)) if (line.trim()) onLine(line, isErr);
        };
        p.stdout.on('data', d => feed(d, false));
        p.stderr.on('data', d => feed(d, true));
        const timer = setTimeout(() => p.kill(), timeout);
        p.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: err + String(e) }); });
        p.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
    });
}

// ---------------------------------------------------------------- project

export const AGENT_DIR = 'circuit-agent';

/** a KiCad project folder; `create` makes the folder and an empty project when there is none */
export function scanProject(dir, { create, name } = {}) {
    if (!dir) throw new Error('폴더를 지정하세요');
    dir = path.resolve(dir);
    if (!fs.existsSync(dir)) {
        if (!create) throw new Error('폴더를 찾을 수 없습니다: ' + dir);
        fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.statSync(dir).isDirectory()) throw new Error('폴더가 아닙니다: ' + dir);
    let pros = fs.readdirSync(dir).filter(f => f.endsWith('.kicad_pro'));
    if (!pros.length) {
        if (!create) throw new Error('.kicad_pro 파일이 없는 폴더입니다 — 「새 프로젝트」로 만들 수 있습니다');
        const base = (name || path.basename(dir)).replace(/[\\/:*?"<>|\s]+/g, '_') || 'circuit';
        writeProjectFile(path.join(dir, base + '.kicad_pro'));
        pros = [base + '.kicad_pro'];
    }
    const pro = pros[0];
    const base = pro.replace(/\.kicad_pro$/, '');
    const sch = path.join(dir, base + '.kicad_sch');
    const agent = path.join(dir, AGENT_DIR);
    const info = {
        dir, project: base, proFile: path.join(dir, pro), schFile: sch, schExists: fs.existsSync(sch),
        pcbFile: path.join(dir, base + '.kicad_pcb'), otherProjects: pros.slice(1),
        circuitFile: path.join(agent, 'circuit.json'), hasCircuit: fs.existsSync(path.join(agent, 'circuit.json')),
        generated: false, sheets: [],
    };
    if (info.schExists) {
        const head = fs.readFileSync(sch, 'utf8').slice(0, 400);
        info.generated = /\(generator "?circuit_agent"?\)/.test(head);
        info.sheets = sheetTree(sch);
    }
    try { info.saved = JSON.parse(fs.readFileSync(path.join(agent, 'settings.json'), 'utf8')); } catch { }
    return info;
}

// smallest .kicad_pro KiCad accepts; KiCad fills in the rest the first time it saves the project
export function writeProjectFile(file) {
    const base = path.basename(file);
    fs.writeFileSync(file, JSON.stringify({
        meta: { filename: base, version: 1 },
        schematic: { legacy_lib_dir: '', legacy_lib_list: [] },
        sheets: [], text_variables: {},
        boards: [], libraries: { pinned_footprint_libs: [], pinned_symbol_libs: [] },
    }, null, 2) + '\n');
}

export function sheetTree(rootSch) {
    const out = [];
    const seen = new Set();
    const walk = (file, name, depth) => {
        const abs = path.resolve(file);
        const entry = { name, file: path.basename(file), exists: fs.existsSync(file), symbols: 0, depth };
        out.push(entry);
        if (!entry.exists || seen.has(abs)) return;
        seen.add(abs);
        let root;
        try { root = parseSexp(fs.readFileSync(file, 'utf8')); } catch { return; }
        entry.symbols = findAll(root, 'symbol').length;
        const tb = findOne(root, 'title_block');
        entry.title = tb ? value(tb, 'title') || '' : '';
        for (const sh of findAll(root, 'sheet')) {
            const props = Object.fromEntries(findAll(sh, 'property').filter(p => p.length > 2).map(p => [String(p[1]), String(p[2])]));
            const sname = props.Sheetname || props['Sheet name'] || '';
            const sfile = props.Sheetfile || props['Sheet file'] || '';
            if (sfile) walk(path.join(path.dirname(file), sfile), sname, depth + 1);
        }
    };
    walk(rootSch, '/', 0);
    return out;
}

// ---------------------------------------------------------------- kicad-cli jobs

/** kicadsexpr netlist → { comps, nets: [{name, nodes: [{ref, pin, pinfunction, pintype}]}] } */
export function readNetlist(file) {
    const root = parseSexp(fs.readFileSync(file, 'utf8'));
    const comps = findAll(findOne(root, 'components'), 'comp').map(c => {
        const lib = findOne(c, 'libsource');
        const sp = findOne(c, 'sheetpath');
        return {
            ref: String(value(c, 'ref')), value: String(value(c, 'value') ?? ''), footprint: String(value(c, 'footprint') ?? ''),
            lib: lib ? String(value(lib, 'lib')) : '', part: lib ? String(value(lib, 'part')) : '', sheet: sp ? String(value(sp, 'names')) : '/',
        };
    });
    const nets = findAll(findOne(root, 'nets'), 'net').map(n => ({
        name: String(value(n, 'name')),
        nodes: findAll(n, 'node').map(x => ({ ref: String(value(x, 'ref')), pin: String(value(x, 'pin')), pinfunction: String(value(x, 'pinfunction') ?? ''), pintype: String(value(x, 'pintype') ?? '') })),
    }));
    return { comps, nets };
}

export async function netlist(kicad, schFile, outDir) {
    const out = path.join(outDir, 'netlist.net');
    removeFile(out);
    const r = await run(kicad.cli, ['sch', 'export', 'netlist', '--format', 'kicadsexpr', '-o', out, schFile]);
    if (!fs.existsSync(out)) throw new Error('넷리스트 추출 실패: ' + (r.err || r.out).trim().slice(-800));
    return readNetlist(out);
}

/** every sheet as SVG (kicad-cli names them <project>[-<sheet path>].svg) */
export async function exportSvg(kicad, schFile, outDir) {
    const dir = path.join(outDir, 'svg');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.svg')) removeFile(path.join(dir, f));
    const r = await run(kicad.cli, ['sch', 'export', 'svg', '--exclude-drawing-sheet', '--no-background-color', '-o', dir, schFile]);
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.svg'));
    if (!files.length) throw new Error('SVG 내보내기 실패: ' + (r.err || r.out).trim().slice(-800));
    const root = path.basename(schFile, '.kicad_sch') + '.svg';
    files.sort((a, b) => (b === root) - (a === root) || a.localeCompare(b));
    return files.map(f => ({ name: f, stamp: Math.round(fs.statSync(path.join(dir, f)).mtimeMs) }));
}

export async function exportPdf(kicad, schFile, outDir) {
    const out = path.join(outDir, path.basename(schFile, '.kicad_sch') + '.pdf');
    const r = await run(kicad.cli, ['sch', 'export', 'pdf', '-o', out, schFile]);
    if (!fs.existsSync(out)) throw new Error('PDF 내보내기 실패: ' + (r.err || r.out).trim().slice(-800));
    return out;
}

export async function erc(kicad, schFile, outDir) {
    const out = path.join(outDir, 'erc.json');
    removeFile(out);
    const r = await run(kicad.cli, ['sch', 'erc', '--format', 'json', '--severity-all', '--units', 'mm', '-o', out, schFile]);
    if (!fs.existsSync(out)) return { ok: false, error: (r.err || r.out).trim().slice(-500) };
    return summarizeErc(JSON.parse(fs.readFileSync(out, 'utf8')));
}

export function summarizeErc(j) {
    const all = (j.sheets || []).flatMap(s => (s.violations || []).map(v => ({ ...v, sheet: s.path })));
    const by = {};
    for (const v of all) {
        const k = v.type || 'other';
        (by[k] ||= { type: k, severity: v.severity, description: v.description, count: 0, items: [] });
        by[k].count++;
        if (by[k].items.length < 12) by[k].items.push({ text: (v.items || []).map(i => i.description).join(' ↔ '), pos: v.items?.[0]?.pos || null, sheet: v.sheet });
    }
    return {
        ok: true,
        total: all.length,
        errors: all.filter(v => v.severity === 'error').length,
        warnings: all.filter(v => v.severity === 'warning').length,
        groups: Object.values(by).sort((a, b) => (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1) || b.count - a.count),
    };
}
