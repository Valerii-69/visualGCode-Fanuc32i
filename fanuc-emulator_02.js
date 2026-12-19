// ==========================================
// БИБЛИОТЕКА ЭМУЛЯЦИИ FANUC 32i (ТОКАРНЫЙ)
// Версия 1.6 (с G41/G42/G40, G75, G76, G71/G70, дугами)
// ==========================================

class Fanuc32iEmulator {
    constructor() {
        this.state = {
            x: 0, z: 0, feed: 100, spindle: 0, tool: 'T0000',
            gMode: 'G0', isAbsolute: true, toolRadius: 0.4,
            isCutterComp: false, compSide: null, alarm: null
        };
        this.path = [];
        this.listeners = { move: [], alarm: [], toolChange: [], step: [], compChange: [] };
    }

    on(event, callback) { if (this.listeners[event]) this.listeners[event].push(callback); }
    emit(event, data) { if (this.listeners[event]) this.listeners[event].forEach(cb => cb(data)); }

    parseLine(line) {
        const result = { line: line.trim(), G: [], M: [], X: null, Z: null, U: null, W: null, F: null, S: null, T: null, I: null, K: null, R: null, P: null, Q: null, N: null, comment: '' };
        const commentMatch = line.match(/\((.*?)\)/);
        if (commentMatch) result.comment = commentMatch[1].trim();
        let cleanLine = line.replace(/\(.*?\)/g, '').trim().toUpperCase();
        if (!cleanLine || cleanLine.startsWith('%')) return result;

        const nMatch = cleanLine.match(/N(\d+)/);
        if (nMatch) result.N = parseInt(nMatch[1], 10);

        const gMatches = cleanLine.match(/G\d+/g);
        if (gMatches) result.G = gMatches;
        const mMatches = cleanLine.match(/M\d+/g);
        if (mMatches) result.M = mMatches;
        const tMatch = cleanLine.match(/T(\d+)/);
        if (tMatch) result.T = 'T' + tMatch[1];

        const xMatch = cleanLine.match(/X([-]?\d+\.?\d*)/); if (xMatch) result.X = parseFloat(xMatch[1]);
        const zMatch = cleanLine.match(/Z([-]?\d+\.?\d*)/); if (zMatch) result.Z = parseFloat(zMatch[1]);
        const uMatch = cleanLine.match(/U([-]?\d+\.?\d*)/); if (uMatch) result.U = parseFloat(uMatch[1]);
        const wMatch = cleanLine.match(/W([-]?\d+\.?\d*)/); if (wMatch) result.W = parseFloat(wMatch[1]);
        const fMatch = cleanLine.match(/F([-]?\d+\.?\d*)/); if (fMatch) result.F = parseFloat(fMatch[1]);
        const sMatch = cleanLine.match(/S([-]?\d+\.?\d*)/); if (sMatch) result.S = parseFloat(sMatch[1]);
        const iMatch = cleanLine.match(/I([-]?\d+\.?\d*)/); if (iMatch) result.I = parseFloat(iMatch[1]);
        const kMatch = cleanLine.match(/K([-]?\d+\.?\d*)/); if (kMatch) result.K = parseFloat(kMatch[1]);
        const rMatch = cleanLine.match(/R([-]?\d+\.?\d*)/); if (rMatch) result.R = parseFloat(rMatch[1]);
        const pMatch = cleanLine.match(/P([-]?\d+\.?\d*)/); if (pMatch) result.P = pMatch[1];
        const qMatch = cleanLine.match(/Q([-]?\d+\.?\d*)/); if (qMatch) result.Q = parseFloat(qMatch[1]);

        return result;
    }

    processCommand(cmd) {
        if (cmd.G.includes('G90')) this.state.isAbsolute = true;
        if (cmd.G.includes('G91')) this.state.isAbsolute = false;
        if (cmd.F !== null) this.state.feed = cmd.F;
        if (cmd.S !== null) this.state.spindle = cmd.S;
        if (cmd.T !== null) { this.state.tool = cmd.T; this.emit('toolChange', cmd.T); }

        // --- G40 / G41 / G42 ---
        if (cmd.G.includes('G40')) {
            this.state.isCutterComp = false;
            this.state.compSide = null;
            this.emit('compChange', { active: false, side: null });
        }
        if (cmd.G.includes('G41')) {
            this.state.isCutterComp = true;
            this.state.compSide = 'left';
            this.emit('compChange', { active: true, side: 'left' });
        }
        if (cmd.G.includes('G42')) {
            this.state.isCutterComp = true;
            this.state.compSide = 'right';
            this.emit('compChange', { active: true, side: 'right' });
        }

        if (cmd.G.includes('G75')) return this.groovingCycle(cmd);
        if (cmd.G.includes('G76')) return [];

        let moveType = 'G0';
        if (cmd.G.includes('G00')) moveType = 'G0';
        if (cmd.G.includes('G01')) moveType = 'G1';
        if (cmd.G.includes('G02')) moveType = 'G2';
        if (cmd.G.includes('G03')) moveType = 'G3';
        this.state.gMode = moveType;

        let newX = this.state.x, newZ = this.state.z;
        if (cmd.X !== null) newX = this.state.isAbsolute ? cmd.X : this.state.x + cmd.X;
        if (cmd.Z !== null) newZ = this.state.isAbsolute ? cmd.Z : this.state.z + cmd.Z;
        if (cmd.U !== null) newX = this.state.x + cmd.U;
        if (cmd.W !== null) newZ = this.state.z + cmd.W;

        let points = [];
        if (moveType === 'G0' || moveType === 'G1') {
            points = this.linearInterpolation(this.state.x, this.state.z, newX, newZ);
        } else if (moveType === 'G2' || moveType === 'G3') {
            points = this.arcInterpolation(this.state.x, this.state.z, newX, newZ, cmd.I, cmd.K, cmd.R, moveType);
        }

        this.state.x = newX;
        this.state.z = newZ;

        points.forEach(pt => {
            this.path.push({ x: pt.x, z: pt.z, type: moveType, desc: cmd.comment || `Команда ${moveType}` });
            this.emit('move', pt);
        });

        this.emit('step', { x: newX, z: newZ, gMode: moveType, desc: cmd.comment || `Команда ${moveType}` });
        return points;
    }

    linearInterpolation(x1, z1, x2, z2) {
        return [{ x: x1, z: z1 }, { x: x2, z: z2 }];
    }

    arcInterpolation(x1, z1, x2, z2, I, K, R, direction) {
        let cx, cz, radius;
        if (I !== null && K !== null) {
            cx = x1 + I; cz = z1 + K; radius = Math.sqrt(I * I + K * K);
        } else if (R !== null) {
            radius = Math.abs(R);
            const dx = x2 - x1, dz = z2 - z1;
            const dist = Math.sqrt(dx * dx + dz * dz);
            if (dist > 2 * radius) return this.linearInterpolation(x1, z1, x2, z2);
            const mx = (x1 + x2) / 2, mz = (z1 + z2) / 2;
            const h = Math.sqrt(radius * radius - (dist / 2) * (dist / 2));
            const nx = -dz / dist, nz = dx / dist;
            const cx1 = mx + nx * h, cz1 = mz + nz * h;
            const cx2 = mx - nx * h, cz2 = mz - nz * h;
            const cross1 = (x1 - cx1) * (z2 - cz1) - (z1 - cz1) * (x2 - cx1);
            if ((direction === 'G3' && cross1 < 0) || (direction === 'G2' && cross1 > 0)) { cx = cx1; cz = cz1; }
            else { cx = cx2; cz = cz2; }
        } else return this.linearInterpolation(x1, z1, x2, z2);
        let startAngle = Math.atan2(z1 - cz, x1 - cx);
        let endAngle = Math.atan2(z2 - cz, x2 - cx);
        if (direction === 'G2') { if (endAngle <= startAngle) endAngle += 2 * Math.PI; }
        else { if (endAngle >= startAngle) endAngle -= 2 * Math.PI; }
        const segments = 30; const points = [];
        for (let i = 0; i <= segments; i++) {
            const t = i / segments; const angle = startAngle + (endAngle - startAngle) * t;
            points.push({ x: cx + radius * Math.cos(angle), z: cz + radius * Math.sin(angle) });
        }
        return points;
    }

    groovingCycle(cmd) {
        const startX = this.state.x; const startZ = this.state.z;
        const targetX = cmd.X !== null ? (this.state.isAbsolute ? cmd.X : startX + cmd.X) : startX;
        const targetZ = cmd.Z !== null ? (this.state.isAbsolute ? cmd.Z : startZ + cmd.Z) : startZ;
        const stepX = cmd.I !== null ? Math.abs(cmd.I) : 1;
        const stepZ = cmd.K !== null ? Math.abs(cmd.K) : 0;
        let points = []; let currentX = startX; let currentZ = startZ;
        const dirX = targetX < startX ? -1 : 1; const dirZ = targetZ < startZ ? -1 : 1;

        if (stepZ === 0 || Math.abs(targetZ - startZ) < 0.01) {
            while (Math.abs(currentX - targetX) > 0.01) {
                currentX += dirX * stepX;
                if ((dirX < 0 && currentX < targetX) || (dirX > 0 && currentX > targetX)) currentX = targetX;
                points.push({ x: currentX, z: currentZ });
                this.path.push({ x: currentX, z: currentZ, type: 'G1', desc: 'Врізання канавки' });
            }
            points.push({ x: startX, z: startZ }); this.path.push({ x: startX, z: startZ, type: 'G0', desc: 'Відвід' });
            this.state.x = startX; this.state.z = startZ;
            this.emit('step', { x: startX, z: startZ, gMode: 'G75', desc: cmd.comment || 'Цикл G75' });
            return points;
        }
        while (true) {
            while (Math.abs(currentX - targetX) > 0.01) {
                currentX += dirX * stepX;
                if ((dirX < 0 && currentX < targetX) || (dirX > 0 && currentX > targetX)) currentX = targetX;
                points.push({ x: currentX, z: currentZ });
                this.path.push({ x: currentX, z: currentZ, type: 'G1', desc: 'Врізання канавки' });
            }
            points.push({ x: startX, z: currentZ }); this.path.push({ x: startX, z: currentZ, type: 'G0', desc: 'Відвід' });
            if (Math.abs(currentZ - targetZ) < 0.01) break;
            currentZ += dirZ * stepZ;
            if ((dirZ < 0 && currentZ < targetZ) || (dirZ > 0 && currentZ > targetZ)) currentZ = targetZ;
            points.push({ x: startX, z: currentZ }); this.path.push({ x: startX, z: currentZ, type: 'G0', desc: 'Сдвиг по Z' });
            currentX = startX;
        }
        points.push({ x: startX, z: startZ }); this.path.push({ x: startX, z: startZ, type: 'G0', desc: 'Відвід' });
        this.state.x = startX; this.state.z = startZ;
        this.emit('step', { x: startX, z: startZ, gMode: 'G75', desc: cmd.comment || 'Цикл G75' });
        return points;
    }

    // G76
    parseG76Block(lines) {
        const cleaned = lines.join('\n').toUpperCase().replace(/\(.*?\)/g, ' ').replace(/;.*$/gm, ' ').replace(/\s+/g, ' ').trim();
        const tokens = cleaned.match(/[A-Z][+-]?\d*\.?\d*/g) || [];
        const blocks = []; let current = null;
        for (const tok of tokens) {
            const letter = tok[0]; const rawVal = tok.slice(1);
            if (letter === 'G') { if (current) blocks.push(current); current = { G: parseInt(rawVal, 10), words: {} }; }
            else if (current) current.words[letter] = rawVal;
        }
        if (current) blocks.push(current);
        const g76Blocks = blocks.filter(b => b.G === 76);
        if (g76Blocks.length < 2) throw new Error('Нужны две строки G76.');
        const line1 = g76Blocks[0].words; const line2 = g76Blocks[1].words;
        const pCode = String(line1.P || '020060').padStart(6, '0');
        const finishPasses = parseInt(pCode.slice(0, 2), 10);
        const chamferTenths = parseInt(pCode.slice(2, 4), 10);
        const angleDeg = parseInt(pCode.slice(4, 6), 10) || 60;
        const qMinMicrons = parseFloat(line1.Q ?? '100');
        const finishAllowance = parseFloat(line1.R ?? '0.1');
        const xEnd = parseFloat(line2.X); const zEnd = parseFloat(line2.Z);
        const pMicrons = parseFloat(line2.P); const qFirstMicrons = parseFloat(line2.Q);
        const pitch = parseFloat(line2.F);
        return { xEnd, zEnd, pMicrons, qFirstMicrons, qMinMicrons, finishAllowance, finishPasses, chamferLen: (chamferTenths / 10) * pitch, angleDeg, pitch };
    }

    buildThreadPasses(p, xStart, zStart) {
        const P = p.pMicrons / 1000; const d1 = p.qFirstMicrons / 1000;
        const dMin = Math.max(p.qMinMicrons / 1000, 0.005);
        const rEnd = p.xEnd / 2; const rNom = rEnd + P; const rSafe = xStart / 2;
        const dir = p.zEnd <= zStart ? -1 : 1;
        const targetRough = Math.max(0, P - p.finishAllowance);
        const pitch = p.pitch;
        const zFirstGroove = zStart + dir * pitch / 2;
        const zLastGroove = p.zEnd - dir * pitch / 2;
        const depths = []; let n = 1; let prev = 0;
        if (d1 > 0 && d1 <= targetRough) { depths.push({ depth: d1, type: 'rough' }); prev = d1; }
        while (prev < targetRough - 1e-6 && n < 500) {
            let next = d1 * Math.sqrt(n);
            if (next - prev < dMin) next = prev + dMin;
            if (next >= targetRough) next = targetRough;
            depths.push({ depth: next, type: 'rough' }); prev = next; n++;
        }
        for (let i = 0; i < p.finishPasses; i++) depths.push({ depth: P, type: 'finish' });
        return depths.map(({ depth, type }, idx) => {
            const radius = rNom - depth;
            return { index: idx + 1, type, depth, diameter: radius * 2, radius, rNom, rSafe, zStart, zIn: zFirstGroove, zOut: zLastGroove, zFirstGroove, zLastGroove, dir, chamferLen: p.chamferLen, angleDeg: p.angleDeg, pitch };
        });
    }

    getG76Passes(lines, xStart, zStart) {
        const params = this.parseG76Block(lines);
        return this.buildThreadPasses(params, xStart, zStart);
    }

    // G71/G70
    parseG71Block(lines) {
        const cleaned = lines.join('\n').toUpperCase().replace(/\(.*?\)/g, ' ').replace(/;.*$/gm, ' ').replace(/\s+/g, ' ').trim();
        const tokens = cleaned.match(/[A-Z][+-]?\d*\.?\d*/g) || [];
        const blocks = []; let current = null;
        for (const tok of tokens) {
            const letter = tok[0]; const rawVal = tok.slice(1);
            if (letter === 'G') { if (current) blocks.push(current); current = { G: parseInt(rawVal, 10), words: {} }; }
            else if (current) current.words[letter] = rawVal;
        }
        if (current) blocks.push(current);
        const g71Blocks = blocks.filter(b => b.G === 71);
        if (g71Blocks.length < 2) throw new Error('Нужны две строки G71.');
        const line1 = g71Blocks[0].words; const line2 = g71Blocks[1].words;
        const deltaD = parseFloat(line1.U ?? '1.5');
        const retract = parseFloat(line1.R ?? '0.5');
        const pStart = parseInt(line2.P ?? '100', 10);
        const pEnd = parseInt(line2.Q ?? '200', 10);
        const uAllowance = parseFloat(line2.U ?? '0.2');
        const wAllowance = parseFloat(line2.W ?? '0.1');
        const feed = parseFloat(line2.F ?? '0.25');
        return { deltaD, retract, pStart, pEnd, uAllowance, wAllowance, feed };
    }

    buildRoughingPasses(params, contour, blankDiameter) {
        const { deltaD, retract, uAllowance, wAllowance, feed } = params;
        let maxDia = 0, minDia = Infinity;
        let zHeadEnd = 0, zShaftEnd = 0;
        contour.forEach(pt => {
            const absX = Math.abs(pt.x);
            if (absX > maxDia) maxDia = absX;
            if (absX < minDia) minDia = absX;
        });
        for (let i = 0; i < contour.length - 1; i++) {
            const curX = Math.abs(contour[i].x);
            const nextX = Math.abs(contour[i+1].x);
            if (curX > minDia * 1.5 && nextX <= minDia * 1.5) {
                zHeadEnd = contour[i].z;
                break;
            }
        }
        zShaftEnd = Math.min(...contour.map(p => p.z));
        let passes = [];
        let currentX = blankDiameter || (maxDia + uAllowance);
        const endX = minDia;
        const totalDepth = currentX - endX;
        const numPasses = Math.ceil(totalDepth / (deltaD * 2));
        for (let i = 0; i < numPasses; i++) {
            currentX -= deltaD * 2;
            if (currentX < endX) currentX = endX;
            let passPoints = [];
            passPoints.push({ x: maxDia + uAllowance, z: 0 });
            passPoints.push({ x: maxDia + uAllowance, z: zHeadEnd });
            passPoints.push({ x: Math.max(minDia + uAllowance, currentX), z: zHeadEnd });
            passPoints.push({ x: Math.max(minDia + uAllowance, currentX), z: zShaftEnd });
            passPoints.push({ x: blankDiameter || (maxDia + uAllowance), z: zShaftEnd });
            passPoints.push({ x: blankDiameter || (maxDia + uAllowance), z: 0 });
            passes.push(passPoints);
        }
        return passes;
    }

    buildFinishingPass(params, contour) {
        return contour.map(pt => ({ x: pt.x, z: pt.z }));
    }

    applyCutterComp(point, prevPoint, nextPoint) {
        if (!this.state.isCutterComp) return point;
        const dx = nextPoint ? (nextPoint.x - prevPoint.x) : 0;
        const dz = nextPoint ? (nextPoint.z - prevPoint.z) : 0;
        const len = Math.sqrt(dx * dx + dz * dz);
        if (len < 0.001) return point;
        const nx = -dz / len;
        const nz = dx / len;
        const r = this.state.toolRadius;
        const side = this.state.compSide === 'left' ? 1 : -1;
        return { x: point.x + nx * r * side, z: point.z + nz * r * side };
    }

    reset() {
        this.state = { x: 0, z: 0, feed: 100, spindle: 0, tool: 'T0000', gMode: 'G0', isAbsolute: true, toolRadius: 0.4, isCutterComp: false, compSide: null, alarm: null };
        this.path = [];
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = Fanuc32iEmulator;
}