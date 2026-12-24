// KiCad s-expressions: parse (quoted strings kept as Str so they are written back quoted) and serialize

export class Str extends String { }
export const str = s => new Str(s);

export function parseSexp(text) {
    const re = /\(|\)|"(?:\\.|[^"\\])*"|[^\s()]+/g;
    const stack = [[]];
    let m;
    while ((m = re.exec(text))) {
        const t = m[0];
        if (t === '(') stack.push([]);
        else if (t === ')') { const done = stack.pop(); stack[stack.length - 1].push(done); }
        else stack[stack.length - 1].push(t[0] === '"' ? new Str(t.slice(1, -1).replace(/\\(["\\])/g, '$1').replace(/\\n/g, '\n')) : t);
    }
    return stack[0][0] || [];
}

export const findAll = (node, key) => (node || []).filter(c => Array.isArray(c) && c[0] === key);
export const findOne = (node, key) => findAll(node, key)[0];
export const value = (node, key) => { const n = findOne(node, key); return n && n.length > 1 ? n[1] : undefined; };
export const num = (node, key, i = 1) => { const n = findOne(node, key); return n ? Number(n[i]) : undefined; };

export const quote = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';

function atom(a) {
    if (a instanceof Str) return quote(a);
    if (typeof a === 'number') return fmt(a);
    return String(a);
}

/** numbers the way KiCad writes them: up to 4 decimals, no trailing zeros */
export function fmt(n) {
    const r = Math.round(n * 10000) / 10000;
    return Object.is(r, -0) ? '0' : String(r);
}

/** KiCad-style layout: short all-atom lists on one line, the rest indented with tabs */
export function serialize(node, depth = 0) {
    if (!Array.isArray(node)) return atom(node);
    const flat = node.every(c => !Array.isArray(c) || (c.every(x => !Array.isArray(x)) && c.length <= 4));
    if (flat) {
        const s = '(' + node.map(c => Array.isArray(c) ? '(' + c.map(atom).join(' ') + ')' : atom(c)).join(' ') + ')';
        if (s.length < 100) return s;
    }
    const pad = '\t'.repeat(depth + 1);
    let head = '(' + atom(node[0]);
    let i = 1;
    while (i < node.length && !Array.isArray(node[i])) head += ' ' + atom(node[i++]);
    const rest = node.slice(i).map(c => '\n' + pad + serialize(c, depth + 1)).join('');
    return head + rest + '\n' + '\t'.repeat(depth) + ')';
}
