// Claude Code CLI bridge: one conversation per project, streamed as JSON events
import { findClaude as findLocalClaude, spawnClaude, claudeInfo, claudeInfoSync } from './samstudy-claude.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Claude CLI 연결: SamStudy 공통 모듈 samstudy-claude (SamStudy 저장소 tools/samstudy-claude 의 사본)
//  SamStudy 데스크톱 앱에서 켜면 앱의 Claude 게이트웨이로, 혼자 켜면 이 PC 의 claude 를 같은 규칙으로 찾아 직접 실행한다
export function findClaude() {
    if (process.env.SAMSTUDY_CLAUDE_URL) { const i = claudeInfoSync(); return i.ok ? { exe: i.path || 'SamStudy 앱', pre: [], via: 'samstudy' } : null; }
    const c = findLocalClaude();
    return c ? { exe: c.pre[0] || c.exe, pre: [], via: 'local' } : null;
}

export function claudeVersion() { return claudeInfoSync().version; }

/** the same without blocking (PCB Studio Agent runs several engines in one process) */
export function claudeVersionAsync(c, done) { claudeInfo().then(i => done(i.version), () => done('')); }

export class ClaudeSession {
    constructor(cli, emit) {
        this.cli = cli;
        this.sessions = {};        // projectDir -> session id
        this.proc = null;
        // what the terminal pane showed, per project: a page that is opened again (e.g. back from the guide) replays it
        this.history = {};         // projectDir -> [event]
        this.current = null;
        this.emit = ev => {
            if (this.current && ev.type === 'claude' && ev.kind !== 'delta') this.record(this.current, ev);
            emit(ev);
        };
    }

    record(projectDir, ev) {
        const h = this.history[projectDir] ||= [];
        h.push({ ...ev, t: Date.now() });
        if (h.length > 1500) h.splice(0, h.length - 1200);
    }

    transcript(projectDir) { return this.history[projectDir] || []; }

    get busy() { return !!this.proc; }

    reset(projectDir) { delete this.sessions[projectDir]; this.record(projectDir, { type: 'claude', kind: 'status', text: '새 세션 — 다음 명령부터 새 대화로 시작합니다.' }); }

    stop() { if (this.proc) { this.proc.kill(); this.emit({ type: 'claude', kind: 'status', text: '중지됨' }); } }

    /** run one turn; resolves when the CLI exits */
    send({ projectDir, addDirs = [], prompt, systemPrompt, model, permissionMode = 'acceptEdits', mcpConfig = null }) {
        if (this.proc) throw new Error('Claude 가 아직 작업 중입니다');
        const known = this.sessions[projectDir];
        const id = known || crypto.randomUUID();
        const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
            '--permission-mode', permissionMode,
            '--allowedTools', 'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite', 'WebFetch'];
        for (const d of addDirs.filter(d => d && fs.existsSync(d))) args.push('--add-dir', d);
        if (model) args.push('--model', model);
        if (known) args.push('--resume', id); else args.push('--session-id', id);
        if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
        // KiCad MCP server (kicadmcp.js): its tools are allowed like the built-in ones
        if (mcpConfig) args.push('--mcp-config', mcpConfig, '--allowedTools', 'mcp__kicad');
        this.sessions[projectDir] = id;
        this.current = projectDir;
        this.record(projectDir, { type: 'claude', kind: 'user', text: prompt });
        return new Promise((resolve) => {
            const p = spawnClaude(args, { cwd: projectDir, windowsHide: true, env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } });
            this.proc = p;
            this.emit({ type: 'claude', kind: 'start', session: id, resumed: !!known });
            let buf = '';
            let result = null;
            p.stdout.on('data', d => {
                buf += d.toString('utf8');
                let i;
                while ((i = buf.indexOf('\n')) >= 0) {
                    const line = buf.slice(0, i).trim();
                    buf = buf.slice(i + 1);
                    if (!line) continue;
                    let ev;
                    try { ev = JSON.parse(line); } catch { this.emit({ type: 'claude', kind: 'raw', text: line }); continue; }
                    this.forward(ev);
                    if (ev.type === 'result') result = ev;
                }
            });
            p.stderr.on('data', d => this.emit({ type: 'claude', kind: 'stderr', text: d.toString('utf8') }));
            p.stdin.end(prompt, 'utf8');
            p.on('error', e => this.emit({ type: 'claude', kind: 'error', text: String(e) }));
            p.on('close', code => {
                this.proc = null;
                setTimeout(() => { if (!this.proc) this.current = null; }, 0);
                // a resume of an unknown id fails at once — forget it so the next turn starts fresh
                if (code !== 0 && !result) delete this.sessions[projectDir];
                this.emit({ type: 'claude', kind: 'end', code, result: result && { cost: result.total_cost_usd, turns: result.num_turns, ms: result.duration_ms, error: result.is_error } });
                resolve({ code, result });
            });
        });
    }

    // compact the stream-json protocol into what the terminal pane shows
    forward(ev) {
        const out = (kind, data) => this.emit({ type: 'claude', kind, ...data });
        if (ev.type === 'stream_event') {
            const e = ev.event || {};
            if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') out('delta', { text: e.delta.text });
            return;
        }
        if (ev.type === 'system' && ev.subtype === 'init') return out('init', { model: ev.model, cwd: ev.cwd, tools: (ev.tools || []).length });
        if (ev.type === 'assistant') {
            for (const c of ev.message?.content || []) {
                if (c.type === 'text') out('text', { text: c.text });
                else if (c.type === 'tool_use') out('tool', { name: c.name, input: summarize(c.name, c.input) });
            }
            return;
        }
        if (ev.type === 'user') {
            for (const c of ev.message?.content || []) {
                if (c.type === 'tool_result') {
                    const t = Array.isArray(c.content) ? c.content.map(x => x.text || '').join('\n') : String(c.content ?? '');
                    out('tool_result', { text: t.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').slice(0, 1500), error: !!c.is_error });
                }
            }
            return;
        }
        if (ev.type === 'result') return out('result', { text: ev.result, cost: ev.total_cost_usd, turns: ev.num_turns, error: ev.is_error });
    }
}

function summarize(name, input = {}) {
    if (name === 'Bash') return input.command;
    if (['Read', 'Write', 'Edit'].includes(name)) return input.file_path;
    if (name === 'Glob' || name === 'Grep') return input.pattern;
    if (name === 'TodoWrite') return (input.todos || []).map(t => `${t.status === 'completed' ? '✔' : '·'} ${t.content}`).join('\n');
    return JSON.stringify(input).slice(0, 300);
}
