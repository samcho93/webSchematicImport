// build = circuit.json -> .kicad_sch, then KiCad checks it: netlist (connections match circuit.json), ERC, SVG
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_DIR, netlist, erc, exportSvg, removeFile } from './kicad.js';
import { libTable } from './symlib.js';
import { generate, verify, readJson, writeJson } from './schgen.js';

export const agentDir = dir => path.join(dir, AGENT_DIR);

function backup(file, dir) {
    if (!fs.existsSync(file)) return null;
    const bdir = path.join(agentDir(dir), 'backups');
    fs.mkdirSync(bdir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
    const to = path.join(bdir, `${path.basename(file, '.kicad_sch')}-${stamp}.kicad_sch`);
    fs.copyFileSync(file, to);
    // keep the 30 newest
    const all = fs.readdirSync(bdir).filter(f => f.endsWith('.kicad_sch')).sort();
    for (const f of all.slice(0, Math.max(0, all.length - 30))) removeFile(path.join(bdir, f));
    return to;
}

/**
 * @param info   scanProject() result
 * @param kicad  findKicad() result
 * @param opts   { relayout, options, log }
 */
export async function build(info, kicad, { relayout = false, options = {}, log = () => { } } = {}) {
    const out = agentDir(info.dir);
    fs.mkdirSync(out, { recursive: true });
    const spec = readJson(info.circuitFile);
    if (!spec) throw new Error(`${path.relative(info.dir, info.circuitFile)} 가 없거나 JSON 형식이 아닙니다`);
    const libs = libTable(kicad, info.dir);
    const layoutFile = path.join(out, 'layout.json');
    const t0 = Date.now();
    const g = generate(spec, libs, {
        project: info.project, prevLayout: relayout ? null : readJson(layoutFile), keepLayout: !relayout, variants: 6, ...options,
    });
    const report = { ...g.report, ok: g.ok, schFile: info.schFile, at: new Date().toISOString() };
    if (!g.ok) {
        writeJson(path.join(out, 'report.json'), report);
        log(`생성 실패: 오류 ${g.report.errors.length}개`, 'error');
        for (const e of g.report.errors.slice(0, 20)) log('  ' + e, 'error');
        return report;
    }
    // never silently replace a schematic drawn by hand
    if (fs.existsSync(info.schFile)) {
        const head = fs.readFileSync(info.schFile, 'utf8').slice(0, 400);
        const b = backup(info.schFile, info.dir);
        if (b) log(`기존 회로도 백업: ${path.relative(info.dir, b)}${/circuit_agent/.test(head) ? '' : ' (직접 그린 회로도)'}`);
    }
    fs.writeFileSync(info.schFile, g.text);
    writeJson(layoutFile, g.layout);
    log(`회로도 저장: ${path.basename(info.schFile)} · 부품 ${report.parts.length} · 넷 ${report.nets.length} · 용지 ${report.paper} (${Date.now() - t0} ms)`);
    for (const w of report.warnings) log('  ⚠ ' + w, 'warn');
    const q = report.quality;
    if (q) log(`배치 · 배선 품질: 점수 ${q.score}${q.tried ? ` (후보 ${q.tried.length}개 중 최선: ${q.tried.join(' / ')})` : ''} — 배선 ${q.wired} · 라벨 연결 ${q.labelled} · 교차 ${q.crossings} · 꺾임 ${q.bends} · 용지 사용 ${Math.round(q.coverage * 100)}%${report.groups ? ` · 기능 그룹 ${report.groups.length}개` : ''}`);
    if (Object.keys(report.renamed).length) log('  전원 넷 이름 변경: ' + Object.entries(report.renamed).map(([a, b]) => `${a}→${b}`).join(', '));

    if (kicad) Object.assign(report, await check(info, kicad, report, log));
    writeJson(path.join(out, 'report.json'), report);
    return report;
}

/** KiCad checks of the schematic on disk: connection verification (when generated), ERC, SVG */
export async function check(info, kicad, report, log = () => { }) {
    const out = agentDir(info.dir);
    fs.mkdirSync(out, { recursive: true });
    const res = {};
    const [nl, ercRes, svgs] = await Promise.all([
        netlist(kicad, info.schFile, out).catch(e => ({ error: e.message })),
        erc(kicad, info.schFile, out).catch(e => ({ ok: false, error: e.message })),
        exportSvg(kicad, info.schFile, out).catch(e => ({ error: e.message })),
    ]);
    if (nl.error) log(nl.error, 'error');
    else {
        res.netlist = { comps: nl.comps.filter(c => !c.ref.startsWith('#')), nets: nl.nets.map(n => ({ name: n.name, nodes: n.nodes.filter(x => !x.ref.startsWith('#')) })).filter(n => n.nodes.length) };
        if (report?.nets) {
            res.verify = verify(report, nl);
            log(res.verify.ok ? `연결 검증: circuit.json 과 일치 (부품 ${res.verify.comps} · 넷 ${res.verify.nets})` : `연결 검증: 불일치 ${res.verify.problems.length}건`, res.verify.ok ? 'info' : 'error');
        }
    }
    res.erc = ercRes;
    if (ercRes.ok) log(`ERC: 오류 ${ercRes.errors} · 경고 ${ercRes.warnings}`, ercRes.errors ? 'warn' : 'info');
    else log('ERC 실패: ' + ercRes.error, 'error');
    if (svgs.error) log(svgs.error, 'error'); else res.svgs = svgs;
    res.checkedAt = new Date().toISOString();
    return res;
}
