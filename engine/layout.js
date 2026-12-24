// Schematic layout by functional groups.
//   1. groups: parts.group from circuit.json (the AI's floor plan) or automatic — every multi-pin part seeds a group and
//      the parts wired to it join it
//   2. inside a group: the seed in the middle, every other part turned and put at the pin it connects to
//      (pins facing each other on one line → a short straight wire; GND pins down, supply pins up)
//   3. groups are spread evenly over the sheet in rows (signal flow order), with a frame and a title each
// Nets inside a group are wired, nets between groups get labels (decided here: it.labelNets).

const GRID = 2.54;
const overlap = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const union = (a, b) => a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : [...b];
const GROUND = /^(GND|GNDA|GNDD|GNDPWR|GNDREF|AGND|DGND|PGND|VSS|VEE|Earth|-)/i;

/**
 * @param c { items, nets, spec, o, measure(it), pinOnSheet, snap, PAPERS, CHAR, GAP, STUB, variant }
 * @returns { paper, flags, noteAt, content, frames, groups } or null when it does not fit the largest sheet
 */
export function groupLayout(c) {
    const { items, nets, spec, o, pinOnSheet, snap, PAPERS, CHAR, GAP, STUB } = c;
    const v = { gap: 1, order: 0, rows: 0, ...(c.variant || {}) };
    const byRef = new Map();
    for (const it of items) (byRef.get(it.part.ref) || byRef.set(it.part.ref, []).get(it.part.ref)).push(it);
    const itemOf = (ref, pin) => (byRef.get(ref) || []).find(it => it.pins.includes(pin));

    // ---- connectivity: signal nets only (everything shares the supplies)
    const netItems = new Map();           // net -> [{it, pin}]
    for (const n of nets) {
        const list = [];
        for (const x of n.nodes) { const it = itemOf(x.ref, x.pin); if (it) list.push({ it, pin: x.pin }); }
        netItems.set(n.name, list);
    }
    const adj = new Map(items.map(it => [it, new Map()]));
    const link = (a, b, w) => { if (a !== b) adj.get(a).set(b, (adj.get(a).get(b) || 0) + w); };
    for (const n of nets) {
        if (n.power) continue;
        const its = [...new Set(netItems.get(n.name).map(x => x.it))];
        if (its.length < 2 || its.length > 12) continue;
        for (const a of its) for (const b of its) link(a, b, 1 / (its.length - 1));
    }
    for (const list of byRef.values()) for (const a of list) for (const b of list) link(a, b, 2);   // units of one part
    const sig = it => it.pins.filter(p => { const n = c.netOf(it, p); return n && !n.power && n.nodes.length > 1; }).length;

    // ---- groups
    const groups = new Map();             // name -> { name, title, items: [], named }
    const groupOf = new Map();
    const join = (it, g) => { groupOf.set(it, g); g.items.push(it); };
    const mk = (name, title, named) => groups.get(name) || groups.set(name, { name, title, named, items: [] }).get(name);
    for (const it of items) if (it.part.group) join(it, mk(String(it.part.group), String(it.part.group), true));
    // automatic: parts with three or more signal pins (ICs, transistors) seed groups, biggest first
    const seeds = items.filter(it => !groupOf.has(it) && it.pins.length >= 3 && sig(it) >= 2).sort((a, b) => sig(b) - sig(a) || b.pins.length - a.pins.length);
    for (const s of seeds) {
        if (groupOf.has(s)) continue;
        // a small seed (transistor, pot) strongly tied to an existing group joins it instead of starting its own
        const tie = [...adj.get(s)].filter(([b]) => groupOf.has(b)).sort((x, y) => y[1] - x[1])[0];
        if (tie && s.pins.length <= 4 && tie[1] >= 1 && !groupOf.get(tie[0]).named) { join(s, groupOf.get(tie[0])); continue; }
        const g = mk('@' + s.key, String(s.part.value ?? s.part.sym.props.Value?.value ?? s.part.ref), false);
        join(s, g);
        for (const u of byRef.get(s.part.ref)) if (!groupOf.has(u)) join(u, g);
    }
    let moved = true;
    while (moved) {
        moved = false;
        for (const it of items) {
            if (groupOf.has(it)) continue;
            const w = new Map();
            for (const [b, x] of adj.get(it)) { const g = groupOf.get(b); if (g) w.set(g, (w.get(g) || 0) + x); }
            const best = [...w].sort((a, b) => b[1] - a[1] || a[0].items.length - b[0].items.length)[0];
            if (best) { join(it, best[0]); moved = true; }
        }
    }
    // parts on supplies only (decoupling / bulk capacitors, power connectors): the group with a supply pin on that net
    for (const it of items) {
        if (groupOf.has(it)) continue;
        const mine = it.pins.map(p => c.netOf(it, p)).filter(n => n && n.power && !GROUND.test(n.name));
        const count = new Map();
        for (const n of mine) for (const x of netItems.get(n.name)) {
            const g = groupOf.get(x.it);
            if (g && x.it !== it && /power/.test(x.pin.type)) count.set(g, (count.get(g) || 0) + 1 / (1 + g.items.filter(q => q.pins.length === 2 && sig(q) === 0).length));
        }
        const best = [...count].sort((a, b) => b[1] - a[1])[0];
        if (best) join(it, best[0]);
    }
    const rest = items.filter(it => !groupOf.has(it));
    if (rest.length) {
        // what is still loose: connected islands of plain parts, each its own group; single parts go to "기타"
        const seen = new Set();
        for (const s of rest) {
            if (seen.has(s)) continue;
            const island = [s]; seen.add(s);
            for (let i = 0; i < island.length; i++) for (const [b] of adj.get(island[i])) if (!groupOf.has(b) && !seen.has(b)) { seen.add(b); island.push(b); }
            const g = island.length > 1 ? mk('@' + s.key, '', false) : (groups.size ? mk('@misc', '기타', false) : mk('@' + s.key, '', false));
            for (const it of island) join(it, g);
        }
    }

    // ---- which pins get a label: the only pin of its net inside the group (the rest is wired)
    for (const it of items) {
        const g = groupOf.get(it);
        it.labelNets = new Set();
        for (const p of it.pins) {
            const n = c.netOf(it, p);
            if (!n || n.power || n.nodes.length < 2) continue;
            const inGroup = netItems.get(n.name).filter(x => groupOf.get(x.it) === g).length;
            if (inGroup < 2 || !o.wires) it.labelNets.add(n.name);
        }
    }

    // ---- shapes per rotation
    const shapes = new Map();
    const shape = (it, R) => {
        const k = it.key + '|' + R;
        if (shapes.has(k)) return shapes.get(k);
        const keep = it.R;
        it.R = R;
        c.measure(it);
        const s = { R, box: it.box, conns: it.conns, pins: new Map(it.conns.map(cn => [cn.pin, pinOnSheet(cn.pin, [0, 0], R)])) };
        it.R = keep;
        shapes.set(k, s);
        return s;
    };
    const free2 = it => it.part.rot === undefined && it.pins.length === 2 && !it.fixedAt;
    const rots = it => free2(it) ? [0, 90, 180, 270] : [it.R];
    // supply pins: ground downwards, positive rails upwards
    const orient = s => {
        let pen = 0;
        for (const cn of s.conns) {
            if (!cn.power) continue;
            const q = s.pins.get(cn.pin), want = GROUND.test(cn.power) ? 1 : -1;
            pen += q.dy === want ? 0 : q.dy === -want ? 9 : 4;
        }
        return pen;
    };

    // ---- inside a group
    const gap = GAP * v.gap;
    for (const g of groups.values()) {
        const placed = [];                 // { it, at, s, rect }
        const rectOf = (s, at) => [at[0] + s.box[0] - gap / 2, at[1] + s.box[1] - gap / 2, at[0] + s.box[2] + gap / 2, at[1] + s.box[3] + gap / 2];
        const isFree = r => !placed.some(p => overlap(p.rect, r));
        const put = (it, at, s) => { it.at = at; it.R = s.R; it.box = s.box; it.conns = s.conns; placed.push({ it, at, s, rect: rectOf(s, at) }); };
        // nearest free spot around `want` (rings on the grid); a spot on the same row / column costs less (straight wire)
        const near = (s, want, limit = 26) => {
            let best = null;
            for (let ring = 0; ring <= limit; ring++) {
                for (let i = -ring; i <= ring; i++) for (let j = -ring; j <= ring; j++) {
                    if (Math.max(Math.abs(i), Math.abs(j)) !== ring) continue;
                    const at = [snap(want[0]) + i * GRID, snap(want[1]) + j * GRID];
                    if (!isFree(rectOf(s, at))) continue;
                    const cost = Math.hypot(i, j) * GRID + (i && j ? 3 : 0);
                    if (!best || cost < best.cost) best = { at, cost };
                }
                if (best && ring >= Math.ceil(best.cost / GRID) + 1) break;
            }
            return best;
        };
        const order = [];
        const seen = new Set();
        const members = [...g.items].sort((a, b) => sig(b) - sig(a) || b.pins.length - a.pins.length || a.key.localeCompare(b.key, 'en', { numeric: true }));
        for (const s of members) {
            if (seen.has(s)) continue;
            const q = [s]; seen.add(s);
            while (q.length) {
                const it = q.shift();
                order.push(it);
                const nb = [...adj.get(it)].filter(([b]) => groupOf.get(b) === g && !seen.has(b)).sort((x, y) => y[1] - x[1] || a2(x[0]) - a2(y[0]));
                for (const [b] of nb) { seen.add(b); q.push(b); }
            }
        }
        function a2(it) { return it.pins.length; }

        for (const it of order) {
            let best = null;
            for (const R of rots(it)) {
                const s = shape(it, R);
                const pen = orient(s);
                // anchors: placed pins of the same signal net in this group
                const anchors = [];
                for (const cn of s.conns) {
                    if (!cn.net || cn.power) continue;
                    const q = s.pins.get(cn.pin);
                    for (const p of placed) for (const pc of p.s.conns) {
                        if (pc.net !== cn.net) continue;
                        const a = p.s.pins.get(pc.pin);
                        anchors.push({ q, ax: p.at[0] + a.x, ay: p.at[1] + a.y, adx: a.dx, ady: a.dy, big: p.it.pins.length });
                    }
                }
                if (!placed.length) { if (!best || pen < best.cost) best = { at: [0, 0], s, cost: pen }; continue; }
                if (!anchors.length) {
                    // supplies only: next to a part of the group on the same supply (below / above its supply pin), else beside the group
                    let want = null;
                    for (const cn of s.conns) {
                        if (!cn.power || GROUND.test(cn.power)) continue;
                        const q = s.pins.get(cn.pin);
                        // beside the supply pin it decouples: one step along the pin, a few to the side
                        for (const p of placed) for (const pc of p.s.conns) if (pc.power === cn.power && p.it.pins.length > 2 && !want) {
                            const a = p.s.pins.get(pc.pin);
                            want = [p.at[0] + a.x + (a.dx ? a.dx * 12.7 : 10.16) - q.x, p.at[1] + a.y + (a.dy ? a.dy * 5.08 : -7.62) - q.y];
                        }
                    }
                    const bb = placed.reduce((u, p) => union(u, p.rect), null);
                    want ||= [bb[2] + (s.box[2] - s.box[0]) / 2, (bb[1] + bb[3]) / 2];
                    const f = near(s, want, 40);
                    if (f && (!best || f.cost * 0.5 + pen < best.cost)) best = { at: f.at, s, cost: f.cost * 0.5 + pen };
                    continue;
                }
                for (const a of anchors) {
                    // my pin faces the anchor pin on one line, two grid steps of wire between the stubs
                    const facing = a.q.dx === -a.adx && a.q.dy === -a.ady ? 0 : (a.q.dx === a.adx && a.q.dy === a.ady ? 7 : 3);
                    const d = STUB * 2 + GRID * 2;
                    const want = [a.ax + a.adx * d - a.q.x, a.ay + a.ady * d - a.q.y];
                    const f = near(s, want);
                    if (!f) continue;
                    // the other signal pins should not end up far from their anchors
                    let other = 0;
                    for (const b of anchors) if (b.q !== a.q) other += 0.25 * (Math.abs(f.at[0] + b.q.x - b.ax) + Math.abs(f.at[1] + b.q.y - b.ay));
                    const cost = f.cost + facing + pen + other - Math.min(2, a.big * 0.2);
                    if (!best || cost < best.cost) best = { at: f.at, s, cost };
                }
            }
            if (!best) { const s = shape(it, it.R); const bb = placed.reduce((u, p) => union(u, p.rect), null) || [0, 0, 0, 0]; best = { at: near(s, [bb[2] + 10, bb[1]], 80)?.at || [bb[2] + 20, bb[1]], s }; }
            put(it, best.at, best.s);
        }
        // normalise to the group's own origin (grid kept)
        const bb = placed.reduce((u, p) => union(u, p.rect), null);
        const ox = Math.floor(bb[0] / GRID) * GRID, oy = Math.floor(bb[1] / GRID) * GRID;
        for (const p of placed) p.it.at = [p.at[0] - ox, p.at[1] - oy];
        g.w = bb[2] - ox; g.h = bb[3] - oy;
    }

    // ---- PWR_FLAG block (supply nets that need a driver for ERC)
    const flagNets = [];
    if (o.pwrFlag) for (const n of nets) {
        const types = n.nodes.map(x => x.pin.type);
        if (!(types.includes('power_in') || n.power) || types.includes('power_out')) continue;
        flagNets.push(n);
    }
    const flagW = n => Math.max(18, n.name.length * CHAR * 1.5 + 16);
    const list = [...groups.values()].filter(g => g.items.length);
    const framed = o.groupFrames !== false && list.length > 1;
    const PAD = framed ? 5 : 2, HEAD = framed ? 6 : 0;
    for (const g of list) { g.W = g.w + PAD * 2; g.H = g.h + PAD * 2 + HEAD; }
    if (flagNets.length) list.push({ name: '@flags', title: '전원 플래그', flags: flagNets, items: [], W: flagNets.reduce((a, n) => a + flagW(n), 0) + PAD * 2, H: 16 + PAD * 2 + HEAD, named: false });

    // ---- order of the groups: signal flow from the supply / input connector
    const gw = (a, b) => {
        let w = 0;
        for (const it of a.items) for (const [x, y] of adj.get(it)) if (groupOf.get(x) === b) w += y;
        return w;
    };
    const real = list.filter(g => !g.flags);
    let ordered;
    const want = spec.layout?.order;
    if (Array.isArray(want) && want.length) {
        ordered = [...want.map(n => real.find(g => g.name === n || g.title === n)).filter(Boolean)];
        for (const g of real) if (!ordered.includes(g)) ordered.push(g);
    } else {
        const isConn = it => /^(J|P|CN|X|USB|BT|BAT)\d/i.test(it.part.ref) || /^Connector/i.test(it.part.symbol);
        const entry = [...real].sort((a, b) => (b.items.some(isConn) - a.items.some(isConn)) || b.items.length - a.items.length);
        const start = entry[v.order % entry.length] || real[0];
        ordered = start ? [start] : [];
        while (ordered.length < real.length) {
            const next = real.filter(g => !ordered.includes(g)).map(g => [g, ordered.reduce((a, x, i) => a + gw(g, x) * (1 + i / ordered.length), 0)]).sort((a, b) => b[1] - a[1] || real.indexOf(a[0]) - real.indexOf(b[0]))[0][0];
            ordered.push(next);
        }
    }
    const fl = list.find(g => g.flags);
    if (fl) ordered.push(fl);

    // ---- sheet: smallest paper where the rows fit with room to breathe, rows balanced to the sheet's shape
    const papers = ['A4', 'A3', 'A2', 'A1', 'A0'];
    const fixed = papers.indexOf(String(spec.paper || '').toUpperCase());
    const notes = (spec.notes || []).filter(n => n?.text);
    const noteH = notes.reduce((a, n) => a + String(n.text).split('\n').length * (n.size || 1.27) * 1.7 + 2, 0);
    const MING = 8 * v.gap;
    for (let pi = Math.max(0, fixed); pi < papers.length; pi++) {
        const [W, H] = PAPERS[papers[pi]];
        const U = [15, 15, W - 15, H - 15 - (noteH ? noteH + 4 : 0)];
        const TB = [W - 125, H - 50];                       // title block corner
        const Uw = U[2] - U[0], Uh = U[3] - U[1];
        const area = ordered.reduce((a, g) => a + g.W * g.H, 0);
        if (fixed < 0 && pi < papers.length - 1 && area > Uw * Uh * 0.5) continue;
        const explicit = Array.isArray(spec.layout?.rows) && spec.layout.rows.length
            ? spec.layout.rows.map(r => r.map(n => ordered.find(g => g.name === n || g.title === n)).filter(Boolean)).filter(r => r.length) : null;
        if (explicit) { const used = new Set(explicit.flat()); const more = ordered.filter(g => !used.has(g)); if (more.length) explicit.push(more); }
        const tries = [];
        if (explicit) tries.push(explicit);
        else for (let r = 1; r <= Math.min(ordered.length, 6); r++) {
            const target = Math.max(Math.max(...ordered.map(g => g.W)), ordered.reduce((a, g) => a + g.W + MING, 0) / r);
            const rows = [[]];
            let w = 0;
            for (const g of ordered) {
                if (rows[rows.length - 1].length && w + g.W > Math.min(Uw, target * 1.12)) { rows.push([]); w = 0; }
                rows[rows.length - 1].push(g); w += g.W + MING;
            }
            tries.push(rows);
        }
        let best = null;
        for (const rows of tries) {
            const rw = rows.map(r => r.reduce((a, g) => a + g.W, 0) + MING * (r.length - 1));
            const rh = rows.map(r => Math.max(...r.map(g => g.H)));
            const th = rh.reduce((a, b) => a + b, 0) + MING * (rows.length - 1);
            // the bottom row shares its band with the title block
            const lastBottom = U[1] + th;
            const lastLimit = lastBottom > TB[1] ? TB[0] - U[0] : Uw;
            if (Math.max(...rw.slice(0, -1), 0) > Uw || rw[rw.length - 1] > lastLimit || th > Uh) continue;
            const shapeErr = Math.abs(Math.log((Math.max(...rw) / th) / (Uw / Uh)));
            const uneven = (Math.max(...rw) - Math.min(...rw)) / Uw;
            const score = shapeErr + uneven * 0.6;
            if (!best || score < best.score) best = { rows, rw, rh, th, score };
        }
        if (!best && !explicit) continue;
        if (!best) continue;
        const pick = best;
        // ---- spread: equal gaps across the width and the height (capped, so a small circuit stays together)
        const { rows, rw, rh, th } = pick;
        const vg = Math.min(34, Math.max(MING, (Uh - (th - MING * (rows.length - 1))) / (rows.length + 1)));
        const totalH = rh.reduce((a, b) => a + b, 0) + vg * (rows.length - 1);
        let y = U[1] + Math.max(0, (Math.min(Uh, TB[1] - U[1] + 30) - totalH) / 2);
        if (y + totalH > U[3]) y = U[1] + Math.max(0, (Uh - totalH) / 2);
        const frames = [], flags = [];
        let content = null;
        rows.forEach((row, ri) => {
            const bottom = y + rh[ri];
            const right = bottom > TB[1] ? TB[0] : U[2];
            const avail = right - U[0];
            const sum = row.reduce((a, g) => a + g.W, 0);
            const hg = Math.min(38, Math.max(MING, (avail - sum) / (row.length + 1)));
            let x = U[0] + Math.max(0, (avail - sum - hg * (row.length - 1)) / 2);
            for (const g of row) {
                const gx = snap(x), gy = snap(y);
                const ox = gx + snap(PAD), oy = gy + snap(PAD + HEAD);
                if (g.flags) {
                    let fx = ox;
                    for (const n of g.flags) { flags.push({ net: n.name, at: [snap(fx + (n.power ? 5 : flagW(n) - 9)), snap(oy + 9)] }); fx += flagW(n); }
                } else for (const it of g.items) it.at = [snap(ox + it.at[0]), snap(oy + it.at[1])];
                const fr = [gx, gy, gx + g.W, gy + g.H];
                if (framed) frames.push({ box: fr, title: g.title || '' });
                content = union(content, fr);
                g.box = fr;
                x += g.W + hg;
            }
            y += rh[ri] + vg;
        });
        const noteAt = [];
        let ny = H - 15;
        for (const n of notes) { ny -= String(n.text).split('\n').length * (n.size || 1.27) * 1.7 + 2; noteAt.push([snap(U[0], 1.27), snap(ny, 1.27)]); }
        noteAt.reverse();
        return { paper: papers[pi], flags, noteAt, content, frames, groups: ordered.filter(g => !g.flags).map(g => ({ name: g.named ? g.name : g.title || g.name, parts: [...new Set(g.items.map(it => it.part.ref))], box: g.box.map(x => +x.toFixed(2)) })), groupOf };
    }
    return null;
}
