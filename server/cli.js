#!/usr/bin/env node
// Schematic Import 명령줄 — Claude 가 쓰는 도구이자, 화면 없이 변환할 때 쓰는 도구
//   node server/cli.js convert <그림/PDF …> [--name 이름] [--model 모델] [--hint "설명"]   원본 → KiCad 회로도 (Claude CLI)
//   node server/cli.js search "<단어>"            KiCad 심볼 검색
//   node server/cli.js symbol "Lib:Name"          핀 · 유닛 · 기본 풋프린트
//   node server/cli.js footprints "<필터>"        KiCad 풋프린트
//   node server/cli.js build "<프로젝트 폴더>" [--relayout]   circuit.json → 새 심볼 + .kicad_sch + 연결 검증 + ERC
//   node server/cli.js review "<프로젝트 폴더>" [--confirm-all | --reset]   확인 필요 항목 보기 · 모두 확인 처리(표시 제거) · 되돌리기
//   node server/cli.js render "<프로젝트 폴더>"   만든 회로도를 PDF 로
import fs from 'node:fs';
import path from 'node:path';
import { findKicad, scanProject, exportPdf } from '../engine/kicad.js';
import { libTable, loadSymbol, searchSymbols } from '../engine/symlib.js';
import { findClaude, ClaudeSession } from '../engine/claude.js';
import { readJson } from '../engine/schgen.js';
import { collectReview, applyReview, setConfirmed } from './review.js';
import { ROOT, NAME_RE, agentDir, prepareConvert, buildProject, summarize, importFiles, clearSources, convertPrompt, systemPrompt, readNotes, safeName } from './pipeline.js';

const [cmd, arg, ...rest] = process.argv.slice(2);
const kicad = findKicad();
const out = o => process.stdout.write(JSON.stringify(o, null, 1) + '\n');
// findKicad 가 뒤에서 돌리는 `kicad-cli version`(수십 초)을 기다리지 않고 끝낸다 — 기다리면 조회 한 번에 20초 넘게 걸린다
const done = (code = 0) => process.stdout.write('', () => process.exit(code));
const opt = (name, def = '') => { const a = process.argv.slice(3); const i = a.indexOf('--' + name); return i >= 0 ? a[i + 1] : def; };
const projectDir = () => { const d = path.resolve(arg || '.'); return fs.existsSync(path.join(d, 'circuit-agent')) || fs.readdirSync(d).some(f => f.endsWith('.kicad_pro')) ? d : process.cwd(); };

function footprintDir() {
    const opts = [process.env.KICAD9_FOOTPRINT_DIR, process.env.KICAD_FOOTPRINT_DIR, kicad && path.join(kicad.bin, '..', 'share', 'kicad', 'footprints')];
    return opts.filter(Boolean).find(p => fs.existsSync(p));
}

try {
    if (!kicad) throw new Error('KiCad(kicad-cli)를 찾을 수 없습니다 — KICAD_CLI 환경 변수로 지정하세요');
    if (cmd === 'search') {
        // search "<단어>" [개수]  또는  search "<단어>" "<단어>" …  (여러 검색을 한 번에)
        const libs = libTable(kicad, process.cwd());
        const queries = [arg, ...rest].filter(a => a && !/^\d+$/.test(a));
        const limit = Number(rest.find(a => /^\d+$/.test(a))) || (queries.length > 1 ? 10 : 25);
        const find = q => searchSymbols(libs, q, limit).map(s => ({ symbol: s.libId, description: s.desc, keywords: s.kw, pins: s.pins, footprint: s.fp || undefined }));
        out(queries.length > 1 ? Object.fromEntries(queries.map(q => [q, find(q)])) : find(arg));
    } else if (cmd === 'symbol') {
        const libs = libTable(kicad, process.cwd());
        const one = id => {
            const s = loadSymbol(id, libs);
            return {
                symbol: s.libId, units: s.units, power: s.power || undefined,
                value: s.props.Value?.value, footprint: s.props.Footprint?.value || '', description: s.props.Description?.value || '',
                pins: s.pins.map(p => `${p.number} ${p.name} ${p.type}${s.units > 1 ? ' unit' + p.unit : ''}${p.hidden ? ' hidden' : ''}`),
            };
        };
        const ids = [arg, ...rest].filter(Boolean);
        out(ids.length > 1 ? ids.map(id => { try { return one(id); } catch (e) { return { symbol: id, error: e.message }; } }) : one(arg));
    } else if (cmd === 'footprints') {
        const dir = footprintDir();
        if (!dir) throw new Error('KiCad 풋프린트 폴더를 찾을 수 없습니다');
        const words = String(arg || '').toLowerCase().split(/\s+/).filter(Boolean);
        const hits = [];
        for (const lib of fs.readdirSync(dir).filter(f => f.endsWith('.pretty'))) for (const f of fs.readdirSync(path.join(dir, lib))) {
            if (!f.endsWith('.kicad_mod')) continue;
            const id = `${lib.slice(0, -7)}:${f.slice(0, -10)}`;
            if (words.every(w => id.toLowerCase().includes(w))) hits.push(id);
        }
        out(hits.slice(0, Number(rest[0]) || 60));
    } else if (cmd === 'render') {
        const dir = projectDir();
        const info = scanProject(dir);
        if (!info.schExists) throw new Error('회로도가 아직 없습니다 — 먼저 build');
        out({ ok: true, pdf: await exportPdf(kicad, info.schFile, agentDir(dir)), hint: 'Read this PDF to see the generated schematic' });
    } else if (cmd === 'review') {
        const dir = projectDir();
        if (rest.includes('--confirm-all')) setConfirmed(dir, { all: true });
        if (rest.includes('--reset')) setConfirmed(dir, { reset: true });
        const r = await applyReview(dir, kicad);
        out({ ...r, items: collectReview(dir).items.filter(i => !i.confirmed).map(i => `#${i.n} [${i.kind}] ${i.title}${i.detail ? ' — ' + i.detail : ''}${i.refs.length ? ' (' + i.refs.join(', ') + ')' : ''}`) });
    } else if (cmd === 'build') {
        const dir = projectDir();
        const logs = [];
        const r = await buildProject(dir, kicad, { relayout: rest.includes('--relayout'), log: (t, l = 'info') => logs.push((l === 'info' ? '' : l + ': ') + t) });
        out({ ...summarize(r), schematic: r.schFile, log: logs });
    } else if (cmd === 'convert') {
        const files = [arg, ...rest].filter((a, i, all) => a && !a.startsWith('--') && !(i > 0 && all[i - 1].startsWith('--')));
        if (!files.length) throw new Error('변환할 이미지 · PDF 파일을 지정하세요');
        const cli = findClaude();
        if (!cli) throw new Error('Claude CLI 를 찾을 수 없습니다 (npm i -g @anthropic-ai/claude-code 후 claude 로 로그인)');
        const name = opt('name') || safeName(path.basename(files[0])) || 'import';
        if (!NAME_RE.test(name)) throw new Error('--name 은 영문 · 숫자 · _ · - 만 쓸 수 있습니다');
        const dir = path.resolve(opt('out') || path.join(ROOT, 'workspace', name));
        scanProject(dir, { create: true, name });
        clearSources(dir);
        const say = t => process.stderr.write(t + '\n');
        importFiles(dir, files.map(f => path.resolve(f)), say);
        prepareConvert(dir, say);
        const session = new ClaudeSession(cli, ev => {
            if (ev.kind === 'text') say('\n' + ev.text);
            else if (ev.kind === 'tool') say(`  ▸ ${ev.name} ${String(ev.input || '').split('\n')[0].slice(0, 160)}`);
            else if (ev.kind === 'stderr' || ev.kind === 'error') say('  ! ' + ev.text);
        });
        say(`Claude 로 판독 중 … (${dir})`);
        const r = await session.send({ projectDir: dir, prompt: convertPrompt(dir, { hint: opt('hint') }), systemPrompt: systemPrompt(dir, kicad), model: opt('model') || undefined });
        const report = readJson(path.join(agentDir(dir), 'report.json'), null);
        out({ ...(report ? summarize(report) : { ok: false, errors: ['회로도가 만들어지지 않았습니다'] }), project: dir, schematic: report?.schFile, notes: readNotes(dir), claude: { code: r.code, cost: r.result?.total_cost_usd, turns: r.result?.num_turns } });
        process.exit(report && summarize(report).ok ? 0 : 2);
    } else {
        process.exitCode = cmd ? 1 : 0;
        process.stdout.write(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 10).map(l => l.replace(/^\/\/ ?/, '')).join('\n') + '\n');
    }
    done(process.exitCode || 0);
} catch (e) {
    out({ ok: false, error: e.message });
    done(1);
}
