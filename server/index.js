#!/usr/bin/env node
// Schematic Import 로컬 서버 — 원본 보관, Claude CLI 판독, 회로도 생성 · 검증, 웹 화면
//   node server/index.js [--port 8772] [--no-open]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findKicad, kicadSearched, scanProject } from '../engine/kicad.js';
import { libTable, symbolIndex, searchSymbols, loadSymbol } from '../engine/symlib.js';
import { findClaude, claudeVersionAsync, ClaudeSession } from '../engine/claude.js';
import { readJson, writeJson } from '../engine/schgen.js';
import { collectReview, applyReview, setConfirmed } from './review.js';
import { ROOT, NAME_RE, agentDir, sourceDir, listSources, clearSources, prepareConvert, buildProject, convertPrompt, systemPrompt, readNotes } from './pipeline.js';

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const PORT = Number(flag('port', process.env.SCH_IMPORT_PORT || 8772));
const VERSION = readJson(path.join(ROOT, 'package.json'), {}).version || '0';
const WEB = path.join(ROOT, 'web');
const WORKSPACE = path.resolve(process.env.SCH_IMPORT_WORKSPACE || path.join(ROOT, 'workspace'));
// 이 PC 밖에서 서버를 쓸 수 있는 웹 주소 (배포된 화면)
const ORIGINS = new Set(['https://samcho93.github.io', 'https://irodmas.com', 'https://www.irodmas.com', ...(process.env.SCH_IMPORT_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)]);
fs.mkdirSync(WORKSPACE, { recursive: true });

const kicad = findKicad();
const cli = findClaude();
const status = { version: VERSION, kicad: kicad && { version: kicad.version, cli: kicad.cli }, claude: cli && { version: '' }, workspace: WORKSPACE };
if (cli) claudeVersionAsync(cli, v => { status.claude.version = v || '?'; });

// ---------------------------------------------------------------- 이벤트 (SSE)
const clients = new Set();
const emit = ev => { const line = `data: ${JSON.stringify(ev)}\n\n`; for (const res of clients) res.write(line); };
let job = null;   // { project, kind }
const logLine = (text, level = 'info', project = job?.project) => emit({ type: 'log', text, level, project, t: Date.now() });
const claude = cli ? new ClaudeSession(cli, ev => emit({ ...ev, project: job?.project })) : null;

// ---------------------------------------------------------------- 프로젝트
const err = (code, msg) => Object.assign(new Error(msg), { code });
const pdir = name => { if (!NAME_RE.test(name || '')) throw err(400, '프로젝트 이름은 영문 · 숫자 · _ · - 만 48자까지 쓸 수 있습니다'); return path.join(WORKSPACE, name); };
const existing = name => { const d = pdir(name); if (!fs.existsSync(d)) throw err(404, '프로젝트가 없습니다: ' + name); return d; };

function projectList() {
    return fs.readdirSync(WORKSPACE, { withFileTypes: true }).filter(d => d.isDirectory() && NAME_RE.test(d.name))
        .map(d => ({ name: d.name, mtime: fs.statSync(path.join(WORKSPACE, d.name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
}

function projectState(name) {
    const dir = existing(name);
    const info = scanProject(dir, { create: true, name });
    const report = readJson(path.join(agentDir(dir), 'report.json'), null);
    let circuit = null;
    try { circuit = fs.readFileSync(info.circuitFile, 'utf8'); } catch { }
    return {
        name, dir, schFile: info.schFile, schExists: info.schExists, sources: listSources(dir), circuit,
        report: report && {
            ok: report.ok, at: report.at, errors: report.errors, warnings: report.warnings, lint: report.lint, paper: report.paper,
            parts: report.parts, nets: report.nets, unconnected: report.unconnected, customSymbols: report.customSymbols,
            verify: report.verify, erc: report.erc, svgs: report.svgs, quality: report.quality,
        },
        notes: readNotes(dir), review: collectReview(dir), transcript: claude ? claude.transcript(dir) : [],
        busy: job && job.project === name ? job.kind : null,
    };
}

async function withJob(project, kind, fn) {
    if (job) throw err(409, `다른 작업이 진행 중입니다 (${job.project} · ${job.kind})`);
    job = { project, kind };
    emit({ type: 'busy', project, kind });
    try { return await fn(); }
    finally { job = null; emit({ type: 'busy', project, kind: null }); emit({ type: 'state', project }); }
}

async function runBuild(name, relayout) {
    const dir = existing(name);
    try {
        const r = await buildProject(dir, kicad, { relayout, log: logLine });
        return { ok: r.ok !== false };
    } catch (e) { logLine(e.message, 'error'); throw err(400, e.message); }
}

async function runClaude(name, prompt, model) {
    if (!claude) throw err(400, 'Claude CLI 를 찾을 수 없습니다 (npm i -g @anthropic-ai/claude-code 후 claude 로 한 번 로그인)');
    if (!kicad) throw err(400, 'KiCad(kicad-cli)를 찾을 수 없습니다');
    const dir = existing(name);
    const r = await claude.send({ projectDir: dir, prompt, systemPrompt: systemPrompt(dir, kicad), model: model || undefined });
    // Claude 가 build 를 빼먹고 끝냈어도 화면에는 circuit.json 과 맞는 회로도가 보이게
    const circuit = path.join(agentDir(dir), 'circuit.json'), report = path.join(agentDir(dir), 'report.json');
    const m = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
    const blocks = (() => { try { return fs.readdirSync(path.join(agentDir(dir), 'blocks')).filter(f => f.endsWith('.json')).map(f => m(path.join(agentDir(dir), 'blocks', f))); } catch { return []; } })();
    if (r.result?.is_error || (r.code && !r.result)) logLine('Claude 가 오류로 끝났습니다 — 위 기록을 확인하고, 이어서 하려면 아래 입력란에 "이어서 진행" 을 보내세요', 'error');
    if (Math.max(m(circuit), ...blocks) > m(report)) { logLine('circuit.json 이 회로도보다 새로움 — 다시 생성'); await buildProject(dir, kicad, { log: logLine }).catch(e => logLine(e.message, 'error')); }
    return { ok: r.code === 0, code: r.code };
}

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.json': 'application/json', '.pdf': 'application/pdf', '.tsv': 'text/plain; charset=utf-8', '.kicad_sch': 'text/plain; charset=utf-8', '.kicad_sym': 'text/plain; charset=utf-8' };

function send(res, code, body, headers = {}) {
    const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
    res.writeHead(code, { 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(isObj ? JSON.stringify(body) : body);
}

function readBody(req, limit = 80 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = []; let size = 0;
        req.on('data', c => { size += c.length; if (size > limit) { reject(err(413, '파일이 너무 큽니다')); req.destroy(); } else chunks.push(c); });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
const json = buf => { try { return buf.length ? JSON.parse(buf.toString('utf8')) : {}; } catch { throw err(400, 'JSON 형식이 아닙니다'); } };

function originOk(origin) {
    if (!origin) return true;
    try { const u = new URL(origin); return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || ORIGINS.has(origin); } catch { return false; }
}

function serveFile(res, f) {
    if (!fs.existsSync(f) || !fs.statSync(f).isFile()) return send(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(f).pipe(res);
}

const open = (cmd, args) => { try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref(); } catch (e) { throw err(500, e.message); } };

const routes = {
    'GET /api/status': () => ({ ...status, kicadSearched: kicad ? undefined : kicadSearched, projects: projectList(), job }),
    'GET /api/project': q => projectState(q.get('name')),
    'POST /api/project': b => {
        const dir = pdir(b.name);
        if (fs.existsSync(dir) && fs.readdirSync(dir).length && !b.reuse) throw err(409, '같은 이름의 프로젝트가 이미 있습니다');
        scanProject(dir, { create: true, name: b.name });
        fs.mkdirSync(sourceDir(dir), { recursive: true });
        return projectState(b.name);
    },
    // 원본 올리기: 본문 = 파일 그대로. name = page-1.png · page-1_r1c2.png · page-1.text.tsv · original-xxx.pdf · meta.json
    'PUT /api/source': async (q, req) => {
        const dir = existing(q.get('project'));
        const name = path.basename(String(q.get('name') || ''));
        if (!/^(page-\d+(_r\d+c\d+)?\.(png|jpg|webp)|page-\d+\.text\.tsv|original-[A-Za-z0-9_-]+\.(pdf|png|jpg|webp|gif|bmp)|meta\.json)$/.test(name)) throw err(400, '파일 이름이 올바르지 않습니다: ' + name);
        fs.mkdirSync(sourceDir(dir), { recursive: true });
        const buf = await readBody(req);
        fs.writeFileSync(path.join(sourceDir(dir), name), buf);
        return { ok: true, name, size: buf.length };
    },
    'POST /api/source/clear': b => { clearSources(existing(b.project)); return { ok: true }; },
    'POST /api/convert': b => {
        const dir = existing(b.project);
        if (!listSources(dir).files.length) throw err(400, '먼저 회로도 그림이나 PDF 를 올리세요');
        writeJson(path.join(agentDir(dir), 'import-settings.json'), { hint: b.hint || '', model: b.model || '' });
        if (claude && b.fresh !== false) claude.reset(dir);
        prepareConvert(dir, t => logLine(t, 'info', b.project));
        withJob(b.project, 'convert', () => runClaude(b.project, convertPrompt(dir, { hint: b.hint || '' }), b.model)).catch(e => logLine(e.message, 'error', b.project));
        return { started: true };
    },
    'POST /api/chat': b => {
        existing(b.project);
        if (!String(b.text || '').trim()) throw err(400, '내용이 비어 있습니다');
        withJob(b.project, 'chat', () => runClaude(b.project, String(b.text), b.model)).catch(e => logLine(e.message, 'error', b.project));
        return { started: true };
    },
    // 확인 필요 표시: 확인한 항목을 한꺼번에 적용(표시 제거) · 되돌리기
    'POST /api/review': b => withJob(b.project, 'review', async () => {
        const dir = existing(b.project);
        setConfirmed(dir, { ids: Array.isArray(b.ids) ? b.ids.map(String) : [], all: !!b.all, reset: !!b.reset });
        const r = await applyReview(dir, kicad, { log: logLine });
        return { ok: true, ...r };
    }),
    'POST /api/build': b => withJob(b.project, 'build', () => runBuild(b.project, !!b.relayout)),
    'POST /api/circuit': b => {
        const dir = existing(b.project);
        try { JSON.parse(b.text); } catch (e) { throw err(400, 'JSON 형식 오류: ' + e.message); }
        fs.mkdirSync(agentDir(dir), { recursive: true });
        fs.writeFileSync(path.join(agentDir(dir), 'circuit.json'), b.text);
        return { ok: true };
    },
    'POST /api/stop': () => { if (claude?.busy) claude.stop(); return { ok: true }; },
    'GET /api/search': q => kicad ? searchSymbols(libTable(kicad, q.get('project') ? existing(q.get('project')) : null), q.get('q') || '', 30).map(s => ({ symbol: s.libId, description: s.desc, pins: s.pins })) : [],
    'GET /api/symbol': q => {
        const s = loadSymbol(q.get('id'), libTable(kicad, q.get('project') ? existing(q.get('project')) : null));
        return { symbol: s.libId, units: s.units, pins: s.pins.map(p => ({ number: p.number, name: p.name, type: p.type, unit: p.unit })) };
    },
    'POST /api/open': b => {
        const dir = existing(b.project);
        const info = scanProject(dir);
        if (b.what === 'folder') open(process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open', [dir]);
        else {
            if (!info.schExists) throw err(400, '회로도가 아직 없습니다');
            const exe = kicad && path.join(kicad.bin, 'kicad' + (process.platform === 'win32' ? '.exe' : ''));
            if (exe && fs.existsSync(exe)) open(exe, [info.proFile]);
            else open(process.platform === 'win32' ? 'cmd' : 'xdg-open', process.platform === 'win32' ? ['/c', 'start', '', info.proFile] : [info.proFile]);
        }
        return { ok: true };
    },
};

export async function handle(req, res) {
    const origin = req.headers.origin;
    if (!originOk(origin)) return send(res, 403, { error: 'origin not allowed: ' + origin });
    if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    if (req.method === 'OPTIONS') return send(res, 204, '');
    const url = new URL(req.url, 'http://x');

    if (url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify({ type: 'hello', job })}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => { clients.delete(res); clearInterval(ping); });
        return;
    }

    const handler = routes[`${req.method} ${url.pathname}`];
    if (handler) {
        try {
            const out = await handler(req.method === 'POST' ? json(await readBody(req)) : url.searchParams, req, res);
            if (out !== undefined) send(res, 200, out);
        } catch (e) {
            if (!res.headersSent) send(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message });
        }
        return;
    }

    if (req.method === 'GET') {
        // 프로젝트 안의 파일 (원본 그림 · SVG · 회로도): /file/<project>/<상대 경로>
        const m = url.pathname.match(/^\/file\/([^/]+)\/(.+)$/);
        if (m) {
            try {
                const dir = existing(decodeURIComponent(m[1]));
                const f = path.resolve(dir, decodeURIComponent(m[2]));
                if (!f.startsWith(dir + path.sep)) return send(res, 403, 'forbidden');
                return serveFile(res, f);
            } catch (e) { return send(res, e.code || 500, { error: e.message }); }
        }
        let p = decodeURIComponent(url.pathname);
        if (p === '/') p = '/index.html';
        const f = path.join(WEB, path.normalize(p).replace(/^([/\\])+/, ''));
        if (f.startsWith(WEB)) return serveFile(res, f);
    }
    send(res, 404, 'not found');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const server = http.createServer(handle);
    server.listen(PORT, '127.0.0.1', () => {
        const url = `http://127.0.0.1:${PORT}/`;
        console.log(`Schematic Import v${VERSION}  ${url}`);
        console.log(`  KiCad : ${kicad ? kicad.version + '  ' + kicad.cli : '찾을 수 없음 (KICAD_CLI 환경 변수로 지정)'}`);
        if (!kicad) console.log('          찾아본 위치:\n' + kicadSearched.map(p => '            ' + p).join('\n'));
        console.log(`  Claude: ${cli ? cli.exe : '찾을 수 없음 (npm i -g @anthropic-ai/claude-code)'}`);
        console.log(`  작업 폴더: ${WORKSPACE}`);
        // 첫 검색이 빠르도록 심볼 색인을 미리 만든다
        if (kicad) setTimeout(() => { try { symbolIndex(libTable(kicad, null), t => console.log('  ' + t)); } catch (e) { console.log('  심볼 색인 실패: ' + e.message); } }, 300);
        if (!argv.includes('--no-open')) {
            const o = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
            try { spawn(o[0], o[1], { detached: true, stdio: 'ignore' }).unref(); } catch { }
        }
    });
    server.on('error', e => {
        if (e.code === 'EADDRINUSE') console.error(`포트 ${PORT} 가 이미 사용 중입니다 (이미 켜져 있는지 확인하거나 --port 로 바꾸세요)`);
        else console.error(e);
        process.exit(1);
    });
}
