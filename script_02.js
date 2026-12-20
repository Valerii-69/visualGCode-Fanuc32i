// =============Не правильный контур резьбы=============================
// 1. ГЛОБАЛЬНІ ЗМІННІ
// ==========================================
let currentMode = 'lathe';
let parsedPath = [];
let jsonMapping = null;

let animationInterval = null;
let animationIndex = 0;
let dimensionMarks = [];
let zoomLevel = 0.8;

let drawnPathTechCoords = []; 
let currentToolPosTech = null; 
let isPlotted = false;

let isPausedForTutor = false; 
let isStepMode = false; 
let currentToolColor = '#d62728'; 

// Новое: массив проходов G76 для отрисовки зубчатого контура
let threadPasses = [];
let hiddenContour = [];

let VIEW_CONFIG = {
    offsetX: 1500, 
    offsetY: 1000,
    scaleLathe: 10, 
    scaleMill: 10,
    axisXLength: 45, 
    axisYLength: 30, 
    axisZLength: 50  
};

let WORKPIECE = {
    diameter: 22, 
    length: 42,   
    material: "Сталь"
};

// ==========================================
// 2. ПАРСЕР G-КОДУ
// ==========================================
function parseGCode(codeText, mode) {
    if (typeof Fanuc32iEmulator !== 'undefined') {
        return parseGCodeViaEmulator(codeText, mode);
    }
    return parseGCodeOld(codeText, mode);
}

function parseGCodeViaEmulator(codeText, mode) {
    const emulator = new Fanuc32iEmulator();
	window.emulator = emulator;
    const lines = codeText.split('\n');
    const path = [];

    threadPasses = []; // Сбрасываем массив проходов G76

    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();

        // 1. Специальные команды [TEST: ...]
        const specialMatch = line.match(/\[(.*?)\]/);
        if (specialMatch) {
            const specialText = specialMatch[1].trim();
            path.push({ 
			line: i + 1, 
			x: emulator.state.x, 
			y: 0, 
			z: emulator.state.z, 
			type: emulator.state.gMode, 
			feed: emulator.state.feed, 
			desc: specialText 
			});
            i++;
            continue;
        }

        // 2. G76 (две строки)
        if (trimmed.toUpperCase().startsWith('G76')) {
            let g76Lines = [line];
            if (i + 1 < lines.length && lines[i + 1].toUpperCase().startsWith('G76')) {
                g76Lines.push(lines[i + 1]);
                i += 2;
            } else { 
			i++; 
			}
			
            if (g76Lines.length === 2) {
                try {
                    const passes = emulator.getG76Passes(g76Lines, emulator.state.x, emulator.state.z);
                    threadPasses = passes;
					
                    passes.forEach(pass => {
                        path.push({ line: i + 1, x: pass.rSafe * 2, y: 0, z: pass.zStart, type: 'G0', feed: emulator.state.feed, desc: `G76 #${pass.index} подвод`, isThread: true });
                        path.push({ line: i + 1, x: pass.diameter, y: 0, z: pass.zFirstGroove, type: 'G1', feed: emulator.state.feed, desc: `G76 #${pass.index} врезание`, isThread: true });
                        path.push({ line: i + 1, x: pass.diameter, y: 0, z: pass.zLastGroove, type: 'G1', feed: emulator.state.feed, desc: `G76 #${pass.index} нарезание`, isThread: true });
                        path.push({ line: i + 1, x: pass.rSafe * 2, y: 0, z: pass.zOut, type: 'G1', feed: emulator.state.feed, desc: `G76 #${pass.index} выход`, isThread: true });
                        path.push({ line: i + 1, x: pass.rSafe * 2, y: 0, z: pass.zOut, type: 'G0', feed: emulator.state.feed, desc: `G76 #${pass.index} отвод`, isThread: true });
                        path.push({ line: i + 1, x: pass.rSafe * 2, y: 0, z: pass.zStart, type: 'G0', feed: emulator.state.feed, desc: `G76 #${pass.index} возврат`, isThread: true });
                    });
                } catch (err) { 
				console.warn('G76 parse error:', err.message); 
				}
            }
            continue;
        }

        // 3. G71 / G70 (через hiddenContour)
        if (hiddenContour && hiddenContour.length > 0) {
            let g71Params = null; 
			let g70Params = null;
			
            lines.forEach(l => {
                if (l.toUpperCase().startsWith('G71')) {
                    const cmd = emulator.parseLine(l);
                    if (cmd.P && cmd.Q) g71Params = cmd;
                }
                if (l.toUpperCase().startsWith('G70')) {
					g70Params = emulator.parseLine(l);
				}
            });
			
            if (g71Params) {
                const deltaD = 1.5;
                const uAllowance = g71Params.U || 0.2;
                const wAllowance = g71Params.W || 0.1;
                const feed = g71Params.F || 0.25;
                const blankDiameter = (jsonMapping && jsonMapping.workpiece && jsonMapping.workpiece.diameter) || WORKPIECE.diameter;

                // --- ОБРЕЗКА КОНТУРА (убираем обратные точки) ---
                const trimmedContour = [];
                const seen = new Set();
                for (let k = 0; k < hiddenContour.length; k++) {
                    const pt = hiddenContour[k];
                    const key = `${Math.round(pt.x * 100)}_${Math.round(pt.z * 100)}`;
                    if (seen.has(key)) {
						break;
					}
                    seen.add(key);
                    trimmedContour.push(pt);
                }
                const finalContour = trimmedContour.length > 0 ? trimmedContour : hiddenContour;

                // Черновые проходы
                const roughPasses = emulator.buildRoughingPasses(
				{ deltaD, retract: 0.5, uAllowance, wAllowance, feed }, 
				finalContour, 
				blankDiameter
				);
				
                // Логируем каждый проход
                roughPasses.forEach((passPoints, idx) => {
                    console.log(`--- G71 проход ${idx + 1} ---`);
                    passPoints.forEach((pt, pIdx) => {
                        console.log(`  шаг ${pIdx + 1}: X=${pt.x.toFixed(3)} Z=${pt.z.toFixed(3)}`);
                    });
                });

                roughPasses.forEach((passPoints, idx) => {
                    passPoints.forEach((pt, pIdx) => {
                       path.push({ 
					   line: 1, 
					   x: pt.x, 
					   y: 0, 
					   z: pt.z, 
					   type: pIdx === 0 ? 'G0' : 'G1', 
					   feed: feed, 
					   desc: `G71 черновой проход ${idx + 1}` 
					   });
                    });
                });

                // Чистовой проход (G70)
                finalContour.forEach((pt, idx) => {
                    path.push({ 
					line: 1, 
					x: pt.x, 
					y: 0, 
					z: pt.z, 
					type: idx === 0 ? 'G0' : 'G1', 
					feed: 0.1, 
					desc: `G70 чистовой проход` 
					});
                });

                // --- ЗАВЕРШЕНИЕ G70 (X=-12, Z=0) ---
                path.push({ 
				line: 1, 
				x: -12, 
				y: 0, 
				z: 0, 
				type: 'G1', 
				feed: 0.1, 
				desc: `G70 верх шляпки`
				});
				
                // --- ОТВОД В X=14, Z=0 ---
                path.push({ 
				line: 1, 
				x: 14, 
				y: 0, 
				z: 0, 
				type: 'G0', 
				feed: 0.1, 
				desc: `Отвод в X=14 Z=0`
				});
                return path;
            }
        }

        // 4. Обычные команды
        const cmd = emulator.parseLine(line);
        if (cmd.line) {
            const points = emulator.processCommand(cmd);
            points.forEach(pt => {
                path.push({ 
				line: i + 1, 
				x: pt.x, 
				y: 0, 
				z: pt.z, 
				type: emulator.state.gMode, 
				feed: emulator.state.feed, 
				desc: cmd.comment || `Команда ${emulator.state.gMode}` 
				});
            });
        }
        i++;
    }
    return path;
}

function parseGCodeOld(codeText, mode) {
    const lines = codeText.split('\n');
    const path = [];
    let currentX = 0, currentZ = 0, currentY = 0;
    let currentFeed = 100;
    let currentType = 'G0';
    lines.forEach((line, index) => {
        const specialMatch = line.match(/\[(.*?)\]/);
        if (specialMatch) {
            const specialText = specialMatch[1].trim();
            path.push({ line: index + 1, x: currentX, y: currentY, z: currentZ, type: currentType, feed: currentFeed, desc: specialText });
        }
        const commentMatch = line.match(/\((.*?)\)/);
        const commentText = commentMatch ? commentMatch[1].trim() : '';
        let cleanLine = line.replace(/\[.*?\]/g, '').replace(/\(.*?\)/g, '').trim().toUpperCase();
        if (!cleanLine || cleanLine.startsWith('%')) return;
        const gMatch = cleanLine.match(/G(\d+)/);
        if (gMatch) currentType = 'G' + gMatch[1];
        const fMatch = cleanLine.match(/F([-]?\d+\.?\d*)/);
        if (fMatch) currentFeed = parseFloat(fMatch[1]);
        let newX = currentX, newZ = currentZ, newY = currentY;
        const xMatch = cleanLine.match(/X([-]?\d+\.?\d*)/);
        if (xMatch) newX = parseFloat(xMatch[1]);
        let descText = '';
        if (cleanLine.includes('X') || cleanLine.includes('Z') || cleanLine.includes('Y')) {
            if (currentType === 'G0' || currentType === 'G00') descText = 'Швидкий підвід/відвід';
            else if (currentType === 'G1' || currentType === 'G01') descText = 'Робоча подача (різання)';
            else descText = 'Переміщення';
            if (commentText) descText += ': ' + commentText;
            else descText += `: ${currentType}`;
        } else {
			descText = `Команда ${currentType}`;
		}
        if (mode === 'lathe') {
            const zMatch = cleanLine.match(/Z([-]?\d+\.?\d*)/);
            if (zMatch) newZ = parseFloat(zMatch[1]);
            path.push({ line: index + 1, x: newX, y: 0, z: newZ, type: currentType, feed: currentFeed, desc: descText });
            currentX = newX; currentZ = newZ;
        } else {
            const yMatch = cleanLine.match(/Y([-]?\d+\.?\d*)/);
            if (yMatch) newY = parseFloat(yMatch[1]);
            path.push({ line: index + 1, x: newX, y: newY, z: 0, type: currentType, feed: currentFeed, desc: descText });
            currentX = newX; currentY = newY;
        }
    });
    return path;
}

// ==========================================
// 3. ДОПОМІЖНІ ФУНКЦІЇ
// ==========================================
function highlightLine(lineNumber) {
    const textarea = document.getElementById('gcode-input');
    const lines = textarea.value.split('\n');
    if (lineNumber < 1 || lineNumber > lines.length) return;
    let startPos = 0;
    for (let i = 0; i < lineNumber - 1; i++) startPos += lines[i].length + 1;
    const endPos = startPos + lines[lineNumber - 1].length;
    textarea.focus();
    textarea.setSelectionRange(startPos, endPos);
    textarea.scrollTop = (lineNumber - 5) * 22;
}

function updateWorkpieceInfo() {
    document.getElementById('info-dia').innerText = `Ø${WORKPIECE.diameter}`;
    document.getElementById('info-len').innerText = `${WORKPIECE.length} мм`;
    document.getElementById('info-mat').innerText = WORKPIECE.material;
}

function updateAxisLengths() {
    VIEW_CONFIG.axisXLength = (WORKPIECE.diameter / 2) * 2.5;
    VIEW_CONFIG.axisYLength = (WORKPIECE.diameter / 2) * 1.2;
    VIEW_CONFIG.axisZLength = WORKPIECE.length * 1.2;
    if (VIEW_CONFIG.axisXLength < 20) VIEW_CONFIG.axisXLength = 20;
    if (VIEW_CONFIG.axisYLength < 20) VIEW_CONFIG.axisYLength = 20;
    if (VIEW_CONFIG.axisZLength < 30) VIEW_CONFIG.axisZLength = 30;
}

function centerScroll() {
    const wrapper = document.getElementById('scroll-wrapper');
    const canvas = document.getElementById('canvas');
    if (wrapper && canvas) {
        wrapper.scrollLeft = Math.max(0, 1000 - (wrapper.clientWidth / 2));
        wrapper.scrollTop = Math.max(0, 1000 - (wrapper.clientHeight / 2));
    }
}

// ==========================================
// 4. МАТЕМАТИКА ПРОЕКЦІЇ
// ==========================================
function project(x, z, mode, y = 0) {
    const baseScale = mode === 'lathe' ? VIEW_CONFIG.scaleLathe : VIEW_CONFIG.scaleMill;
    const scale = baseScale * zoomLevel;
    const radius = mode === 'lathe' ? (x / 2) : x;
    let screenX, screenY;
    if (mode === 'lathe') {
        screenX = VIEW_CONFIG.offsetX + (z * scale) - (radius * scale * 0.5);
        screenY = VIEW_CONFIG.offsetY - (radius * scale) - (z * scale * 0.2);
    } else {
        screenX = VIEW_CONFIG.offsetX + (y * scale * 0.5) - (x * scale * 0.5);
        screenY = VIEW_CONFIG.offsetY - (y * scale) + (x * scale * 0.2);
    }
    return { x: screenX, y: screenY };
}

function autoFit(pathData, mode) {
    if (pathData.length === 0) return;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, minY = Infinity, maxY = -Infinity;
    pathData.forEach(p => {
        if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z; if (p.z > maxZ) maxZ = p.z;
        if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    });
    const blankDia = WORKPIECE.diameter;
    const blankLength = WORKPIECE.length;
    if (mode === 'lathe') {
        minZ = Math.min(minZ, -blankLength); maxZ = Math.max(maxZ, 0);
        minX = Math.min(minX, -blankDia / 2); maxX = Math.max(maxX, blankDia / 2);
    } else {
        minX = Math.min(minX, -blankDia); maxX = Math.max(maxX, blankDia);
        minY = Math.min(minY, -blankDia); maxY = Math.max(maxY, blankDia);
    }
    const widthX = maxX - minX, lengthZ = maxZ - minZ, widthY = maxY - minY;
    const scaleZ = (800 - 300) / (lengthZ || 1);
    const scaleX = (600 - 200) / (widthX / 2 || 1);
    const scaleY = (800 - 300) / (widthY || 1);
    const finalScale = Math.min(scaleX, scaleZ, scaleY) * 0.9;
    if (mode === 'lathe') VIEW_CONFIG.scaleLathe = finalScale;
    else VIEW_CONFIG.scaleMill = finalScale;
}

// ==========================================
// 5. ФУНКЦИЯ ОТРИСОВКИ ЗУБЧАТОГО КОНТУРА РЕЗЬБЫ
// ==========================================
function drawThreadProfile(layerPath, mode) {
    if (!threadPasses || threadPasses.length === 0) return;

    const lastPass = threadPasses[threadPasses.length - 1];
    const radius = lastPass.radius;
    const rNom = lastPass.rNom;   // <-- вершина резьбы (наружный диаметр)
    const rSafe = lastPass.rSafe;
    const zStart = lastPass.zStart;
    const zEnd = lastPass.zOut;
    const zFirst = lastPass.zFirstGroove;
    const zLast = lastPass.zLastGroove;
    const pitch = lastPass.pitch;
    const dir = zEnd < zStart ? -1 : 1;

    // Функция для построения контура с заданным знаком X (sign = 1 или -1)
    const buildThreadPath = (sign) => {
        let points = '';
        const ptStart = project(sign * rSafe * 2, zStart, mode);
        points += `M ${ptStart.x} ${ptStart.y} `;

        const ptFirstBottom = project(sign * radius * 2, zFirst, mode);
        points += `L ${ptFirstBottom.x} ${ptFirstBottom.y} `;

        const totalLen = Math.abs(zLast - zFirst);
        const steps = Math.ceil(totalLen / pitch);
        for (let i = 0; i <= steps; i++) {
            const z = zFirst + dir * i * pitch;
            if (i > 0) {
                const ptTop = project(sign * rSafe * 2, z - dir * pitch / 2, mode);
                points += `L ${ptTop.x} ${ptTop.y} `;
            }
            const ptBottom = project(sign * radius * 2, z, mode);
            points += `L ${ptBottom.x} ${ptBottom.y} `;
        }

        const ptEnd = project(rNom * 2, zEnd, mode);
        points += `L ${ptEnd.x} ${ptEnd.y} `;

//        Замыкаем контур (вертикаль на конце)
//        points += `L ${ptStart.x} ${ptStart.y} `;

        return points;
    };

    // Верхний контур (sign = 1)
    const topPoints = buildThreadPath(1);
    const topEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    topEl.setAttribute('d', topPoints);
    topEl.setAttribute('fill', 'none');
    topEl.setAttribute('stroke', '#00aa00');
    topEl.setAttribute('stroke-width', '2');
    layerPath.appendChild(topEl);

    // Нижний контур (sign = -1)
    const bottomPoints = buildThreadPath(-1);
    const bottomEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    bottomEl.setAttribute('d', bottomPoints);
    bottomEl.setAttribute('fill', 'none');
    bottomEl.setAttribute('stroke', '#00aa00');
    bottomEl.setAttribute('stroke-width', '2');
    layerPath.appendChild(bottomEl);
}
// ==========================================
// 6. ВІДОБРАЖЕННЯ ВСІЄЇ СЦЕНИ
// ==========================================
function renderScene() {
    const layerAxes = document.getElementById('layer-axes');
    const layerPart = document.getElementById('layer-part');
    const layerPath = document.getElementById('layer-path');
    const layerTool = document.getElementById('layer-tool');
    const layerDim = document.getElementById('layer-dimensions');
    layerAxes.innerHTML = ''; layerPart.innerHTML = ''; layerPath.innerHTML = ''; layerTool.innerHTML = ''; layerDim.innerHTML = '';

    const mode = currentMode;
    const zeroPoint = project(0, 0, mode);
    const scale = (mode === 'lathe' ? VIEW_CONFIG.scaleLathe : VIEW_CONFIG.scaleMill) * zoomLevel;

    // --- 1. ОСІ ---
    const zEnd = project(0, -VIEW_CONFIG.axisZLength, mode);
    const zAxis = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    zAxis.setAttribute('x1', zeroPoint.x); zAxis.setAttribute('y1', zeroPoint.y);
    zAxis.setAttribute('x2', zEnd.x); zAxis.setAttribute('y2', zEnd.y);
    zAxis.setAttribute('stroke', '#cc0000'); zAxis.setAttribute('stroke-width', '2'); zAxis.setAttribute('marker-end', 'url(#arrow-red)');
    layerAxes.appendChild(zAxis);
    const zText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    zText.setAttribute('x', zEnd.x - 15); zText.setAttribute('y', zEnd.y + 5);
    zText.setAttribute('fill', '#cc0000'); zText.setAttribute('font-size', '16'); zText.setAttribute('font-weight', 'bold'); zText.textContent = 'Z';
    layerAxes.appendChild(zText);

    const xEnd = project(VIEW_CONFIG.axisXLength, 0, mode);
    const xAxis = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    xAxis.setAttribute('x1', zeroPoint.x); xAxis.setAttribute('y1', zeroPoint.y);
    xAxis.setAttribute('x2', xEnd.x); xAxis.setAttribute('y2', xEnd.y);
    xAxis.setAttribute('stroke', '#00aa00'); xAxis.setAttribute('stroke-width', '2'); xAxis.setAttribute('marker-end', 'url(#arrow-green)');
    layerAxes.appendChild(xAxis);
    const xText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    xText.setAttribute('x', xEnd.x - 15); xText.setAttribute('y', xEnd.y - 10);
    xText.setAttribute('fill', '#00aa00'); xText.setAttribute('font-size', '16'); xText.setAttribute('font-weight', 'bold'); xText.textContent = 'X';
    layerAxes.appendChild(xText);

    const yAxis = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    yAxis.setAttribute('x1', zeroPoint.x); yAxis.setAttribute('y1', zeroPoint.y);
    let yEndX, yEndY;
    const yAxisLength = VIEW_CONFIG.axisYLength * scale;
    if (mode === 'lathe') {
        yEndX = zeroPoint.x + (yAxisLength * 0.8); 
		yEndY = zeroPoint.y - (yAxisLength * 0.4);
        yAxis.setAttribute('stroke', '#aaaaaa'); yAxis.setAttribute('stroke-dasharray', '5 5');
    } else {
        yEndX = zeroPoint.x + yAxisLength; 
		yEndY = zeroPoint.y - yAxisLength;
        yAxis.setAttribute('stroke', '#0000cc');
    }
    yAxis.setAttribute('x2', yEndX); yAxis.setAttribute('y2', yEndY);
    yAxis.setAttribute('stroke-width', '2'); yAxis.setAttribute('marker-end', 'url(#arrow-' + (mode === 'lathe' ? 'gray' : 'blue') + ')');
    layerAxes.appendChild(yAxis);
    const yText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    yText.setAttribute('x', yEndX + 5); yText.setAttribute('y', yEndY - 5);
    yText.setAttribute('fill', mode === 'lathe' ? '#aaaaaa' : '#0000cc');
    yText.setAttribute('font-size', '16'); yText.setAttribute('font-weight', 'bold'); yText.textContent = 'Y';
    layerAxes.appendChild(yText);

    // --- 2. ЗАГОТОВКА ---
    if (isPlotted) {
        if (mode === 'lathe') {
            const blankDia = WORKPIECE.diameter;
            const blankLength = WORKPIECE.length;
            const p1 = project(blankDia, 0, mode); const p2 = project(blankDia, -blankLength, mode);
            const p3 = project(-blankDia, -blankLength, mode); const p4 = project(-blankDia, 0, mode);
            const blankPoly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
            blankPoly.setAttribute('points', `${p1.x},${p1.y} ${p2.x},${p2.y} ${p3.x},${p3.y} ${p4.x},${p4.y}`);
            blankPoly.setAttribute('fill', 'rgba(200, 200, 200, 0.6)'); blankPoly.setAttribute('stroke', '#888'); blankPoly.setAttribute('stroke-width', '1');
            layerPart.appendChild(blankPoly);
        } else {
            const size = WORKPIECE.diameter;
            const p1 = project(-size/2, 0, mode, -size/2); const p2 = project(size/2, 0, mode, -size/2);
            const p3 = project(size/2, 0, mode, size/2); const p4 = project(-size/2, 0, mode, size/2);
            const blankPoly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
            blankPoly.setAttribute('points', `${p1.x},${p1.y} ${p2.x},${p2.y} ${p3.x},${p3.y} ${p4.x},${p4.y}`);
            blankPoly.setAttribute('fill', 'rgba(200, 200, 200, 0.6)'); blankPoly.setAttribute('stroke', '#888'); blankPoly.setAttribute('stroke-width', '1');
            layerPart.appendChild(blankPoly);
        }
    }

    // --- 3. ТРАЕКТОРІЯ ---
    if (drawnPathTechCoords.length > 1) {
        let cuttingPath = ''; 
		let rapidPath = '';

        for (let i = 0; i < drawnPathTechCoords.length; i++) {
            const pt = drawnPathTechCoords[i];
            const screenPt = project(pt.x, pt.z, mode, pt.y);
            const isRapid = pt.type === 'G0' || pt.type === 'G00';
            const prevIsRapid = i > 0 ? (drawnPathTechCoords[i - 1].type === 'G0' || drawnPathTechCoords[i - 1].type === 'G00') : null;
            if (i === 0) {
                if (isRapid) rapidPath += `M ${screenPt.x} ${screenPt.y} `;
                else cuttingPath += `M ${screenPt.x} ${screenPt.y} `;
            } else {
                if (isRapid !== prevIsRapid) {
                    if (isRapid) rapidPath += `M ${screenPt.x} ${screenPt.y} `;
                    else cuttingPath += `M ${screenPt.x} ${screenPt.y} `;
                } else {
                    if (isRapid) rapidPath += `L ${screenPt.x} ${screenPt.y} `;
                    else cuttingPath += `L ${screenPt.x} ${screenPt.y} `;
                }
            }
        }
        if (rapidPath) {
            const rapidEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            rapidEl.setAttribute('d', rapidPath); rapidEl.setAttribute('fill', 'none'); rapidEl.setAttribute('stroke', '#ff9933'); rapidEl.setAttribute('stroke-width', '1');
            layerPath.appendChild(rapidEl);
        }
        if (cuttingPath) {
            const cutEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            cutEl.setAttribute('d', cuttingPath); cutEl.setAttribute('fill', 'none'); cutEl.setAttribute('stroke', '#0e639c'); cutEl.setAttribute('stroke-width', '2');
            layerPath.appendChild(cutEl);
        }
    }

    // --- 3.5. ЗУБЧАТЫЙ КОНТУР РЕЗЬБЫ (G76) ---
    drawThreadProfile(layerPath, mode);

    // --- 4. РІЗЕЦЬ ---
    if (currentToolPosTech) {
        const screenPt = project(currentToolPosTech.x, currentToolPosTech.z, mode, currentToolPosTech.y);
        const toolEl = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
        toolEl.setAttribute('points', `${screenPt.x},${screenPt.y} ${screenPt.x-10},${screenPt.y-15} ${screenPt.x+10},${screenPt.y-15}`);
        toolEl.setAttribute('fill', currentToolColor);
        layerTool.appendChild(toolEl);
    }

    // --- 5. РОЗМІРИ ---
    dimensionMarks.forEach(mark => {
        const screenPt = project(mark.x, mark.z, mode);
        const dimLine = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        dimLine.setAttribute('x1', screenPt.x); dimLine.setAttribute('y1', screenPt.y);
        dimLine.setAttribute('x2', screenPt.x); dimLine.setAttribute('y2', screenPt.y - 30);
        dimLine.setAttribute('stroke', '#000'); dimLine.setAttribute('stroke-dasharray', '4 2');
        layerDim.appendChild(dimLine);
        const dimText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        dimText.setAttribute('x', screenPt.x + 5); dimText.setAttribute('y', screenPt.y - 35);
        dimText.setAttribute('fill', '#000'); dimText.setAttribute('font-size', '12'); dimText.setAttribute('font-weight', 'bold');
        dimText.textContent = mark.text; layerDim.appendChild(dimText);
    });
}

// ==========================================
// 7. АНІМАЦІЯ ТА ПОКРОКОВИЙ РЕЖИМ
// ==========================================
function executeStep(point, mode) {
	console.log(`executeStep: X=${point.x} Z=${point.z} type=${point.type}`);
    if (point.type.startsWith('G2') && point.type !== 'G2' && point.type !== 'G20') return;
    const prevPoint = currentToolPosTech || { x: 0, z: 0, y: 0 };
    const nextPoint = parsedPath[animationIndex + 1];
    const isEndOfPass = !nextPoint || nextPoint.type === 'G0' || nextPoint.type === 'G00' || nextPoint.type === 'M30';
    drawnPathTechCoords.push({ x: point.x, y: point.y, z: point.z, type: point.type });
    currentToolPosTech = { x: point.x, y: point.y, z: point.z };
    document.getElementById('dro-x').innerText = point.x.toFixed(3);
    document.getElementById('dro-z').innerText = point.z.toFixed(3);
    document.getElementById('dro-mode').innerText = point.type;
    document.getElementById('dro-desc').innerText = point.desc;
    if (point.line) highlightLine(point.line);

    // Оновлення статусу корекції в табло
    const compEl = document.getElementById('dro-comp');
    if (compEl) {
        if (window.emulator && window.emulator.state.isCutterComp) {
            const side = window.emulator.state.compSide === 'left' ? 'G41 ←' : 'G42 →';
            compEl.innerText = `${side} R=${window.emulator.state.toolRadius}`;
        } else {
            compEl.innerText = 'G40 (выкл)';
        }
    }

    if (mode === 'lathe') {
        const isDuplicate = dimensionMarks.some(m => Math.abs(m.x - point.x) < 0.1 && Math.abs(m.z - point.z) < 2.0);
        if (!isDuplicate) {
            const isDiameterChanged = Math.abs(point.x - prevPoint.x) > 0.5;
            const isEnd = isEndOfPass && (point.type === 'G1' || point.type === 'G01');
            const isStart = (drawnPathTechCoords.length === 1) || (parsedPath[animationIndex - 1]?.type === 'G0' && point.type === 'G1');
            if (isDiameterChanged || isEnd || isStart) {
//                dimensionMarks.push({ x: point.x, z: point.z, text: `Ø${point.x}` });
				dimensionMarks.push({ x: Math.abs(point.x), z: point.z, text: `Ø${Math.abs(point.x)}` });            }

        }
    }
}

function startAnimation(pathData, mode) {
    if (animationInterval) clearInterval(animationInterval);
    if (!isPlotted) { autoFit(pathData, mode); isPlotted = true; }
    if (animationIndex === 0) {
        drawnPathTechCoords = [];
        currentToolPosTech = null;
        dimensionMarks = [];
    }
    animationInterval = setInterval(() => {
        if (animationIndex >= pathData.length) { clearInterval(animationInterval); return; }
        const point = pathData[animationIndex];
        if (point.desc && (point.desc.includes('TEST:') || point.desc.includes('ALARM') || point.desc.includes('TOOL:'))) {
            clearInterval(animationInterval);
            animationInterval = null;
            showTutorPanel(point.desc);
            return;
        }
        executeStep(point, mode);
        animationIndex++;
        renderScene();
    }, 400);
}

// ==========================================
// 8. ПАНЕЛЬ ТРЕНАЖЕРА
// ==========================================
function showTutorPanel(descText) {
    isPausedForTutor = true;
    if (animationInterval) { clearInterval(animationInterval); animationInterval = null; }
    if (parsedPath[animationIndex] && parsedPath[animationIndex].line) highlightLine(parsedPath[animationIndex].line);
    const panel = document.getElementById('tutor-panel');
    const title = document.getElementById('tutor-title');
    const content = document.getElementById('tutor-content');
    panel.querySelector('.tutor-header').style.background = '#0e639c';

    // --- 1. ОБРОБКА АВАРІЇ (ALARM / Обрив) ---
    if (descText.includes('ALARM') || descText.includes('Обрыв')) {
        if (descText.includes('401') || descText.includes('Обрыв')) {
            title.innerText = "🚨 АВАРІЯ 401: ОБРИВ ШЛЕЙФА FSSB";
            panel.querySelector('.tutor-header').style.background = '#cc0000';
            
            let svgAlarm = `<svg viewBox="0 0 600 600" width="100%" height="100%" style="background:#1a1a1a; border-radius:5px; font-family: Arial, sans-serif;">
                <g transform="translate(100, 20)">
                    <rect x="0" y="20" width="80" height="60" fill="#333" stroke="#0e639c" stroke-width="2"/>
                    <text x="40" y="55" fill="#0e639c" font-size="14" text-anchor="middle" font-family="monospace">FANUC</text>
                    <rect x="320" y="20" width="80" height="60" fill="#333" stroke="#888" stroke-width="2"/>
                    <text x="360" y="55" fill="#ddd" font-size="14" text-anchor="middle" font-family="monospace">MACHINE</text>
                    <path d="M80 40 L150 40" stroke="#0f0" stroke-width="3"/>
                    <path d="M80 60 L150 60" stroke="#0f0" stroke-width="3"/>
                    <path d="M150 40 L190 40" stroke="#f00" stroke-width="3"/>
                    <path d="M190 60 L250 60" stroke="#f00" stroke-width="3"/>
                    <path d="M160 25 L180 75" stroke="#ffcc00" stroke-width="3"/>
                    <path d="M180 25 L160 75" stroke="#ffcc00" stroke-width="3"/>
                    <path d="M190 40 L320 40" stroke="#f00" stroke-width="3" stroke-dasharray="5 5"/>
                    <path d="M250 60 L320 60" stroke="#f00" stroke-width="3" stroke-dasharray="5 5"/>
                    <text x="200" y="110" fill="#f00" font-size="14" text-anchor="middle" font-weight="bold">ОБРИВ ОПТОВОЛОКНА</text>
                </g>
                <g transform="translate(20, 150)" fill="#ddd" font-size="13">
                    <text x="0" y="0" fill="#f88" font-size="15" font-weight="bold">Аварія 401. Втрата зв'язку по оптоволоконному шлейфу FSSB.</text>
                    <text x="0" y="30" font-weight="bold" fill="#0e639c">Методика діагностики:</text>
                    <text x="0" y="55" font-weight="bold" fill="#ffcc00">1. Візуальна перевірка світлодіодів</text>
                    <text x="15" y="75">• Перевірте індикатор "FSSB LINK" на сервопідсилювачах.</text>
                    <text x="15" y="95">• Якщо зелений — зв'язок є. Якщо червоний/не горить — проблема в цьому вузлі.</text>
                    <text x="0" y="125" font-weight="bold" fill="#ffcc00">2. Перевірка через екран діагностики</text>
                    <text x="15" y="145">• Натисніть SYSTEM → (стрілки праворуч) → FSSB (або SV-PRM).</text>
                    <text x="15" y="165">• Порівняйте список підсилювачів (AMP) на екрані з параметром 8130.</text>
                    <text x="15" y="185">• Якщо підсилювача немає у списку — він не відповідає.</text>
                    <text x="0" y="215" font-weight="bold" fill="#ffcc00">3. Аналіз аварійних кодів</text>
                    <text x="15" y="235">• SV5136: Контролер нарахував менше підсилювачів (обрив/немає живлення).</text>
                    <text x="15" y="255">• SV5139: Помилка ініціалізації (забруднення роз'єму/перегин).</text>
                    <text x="0" y="285" font-weight="bold" fill="#ffcc00">4. Перевірка цілісності оптоволокна</text>
                    <text x="15" y="305">• Від'єднайте кабель і посвітіть ліхтариком у торець.</text>
                    <text x="15" y="325">• Якщо світло видно з іншого кінця — волокно ціле. Ні — кабель перебитий.</text>
                    <line x1="0" y1="345" x2="560" y2="345" stroke="#444" stroke-width="1"/>
                    <text x="0" y="365" fill="#aaa" font-size="12" font-style="italic">Усуньте причину та перезапустіть систему (скидання аварії).</text>
                </g>
            </svg>`;
            content.innerHTML = `<div style="width: 100%; height: 100%; overflow-y: auto;">${svgAlarm}</div>`;

        } else if (descText.includes('430') || descText.includes('осі Z')) {
            title.innerText = "🚨 АВАРІЯ 430: НЕСПРАВНІСТЬ СЕРВОПРИВОДА ОСІ Z";
            panel.querySelector('.tutor-header').style.background = '#cc0000';
            
            let svgAlarmZ = `<svg viewBox="0 0 600 800" width="100%" height="100%" style="background:#1a1a1a; border-radius:5px; font-family: Arial, sans-serif;">
                <g transform="translate(100, 20)">
                    <rect x="0" y="20" width="80" height="60" fill="#333" stroke="#0e639c" stroke-width="2"/>
                    <text x="40" y="55" fill="#0e639c" font-size="14" text-anchor="middle" font-family="monospace">FANUC</text>
                    <path d="M80 40 L150 40" stroke="#f00" stroke-width="3" stroke-dasharray="5 5"/>
                    <rect x="150" y="20" width="80" height="60" fill="#333" stroke="#f00" stroke-width="2"/>
                    <text x="190" y="55" fill="#f00" font-size="12" text-anchor="middle" font-family="monospace">ALARM</text>
                    <rect x="280" y="20" width="80" height="60" fill="#333" stroke="#888" stroke-width="2"/>
                    <text x="320" y="55" fill="#ddd" font-size="12" text-anchor="middle" font-family="monospace">Z-AMPL</text>
                    <text x="200" y="110" fill="#f00" font-size="14" text-anchor="middle" font-weight="bold">ПЕРЕГРІВ / НЕСПРАВНІСТЬ</text>
                </g>
                <g transform="translate(20, 150)" fill="#ddd" font-size="13">
                    <text x="0" y="0" fill="#f88" font-size="15" font-weight="bold">Аварія 430. Несправність сервопривода осі Z (перегрів / перевантаження).</text>
                    <text x="0" y="30" font-weight="bold" fill="#0e639c">Методика заміни привода (штатний маршрут):</text>
                    <text x="0" y="55" font-weight="bold" fill="#ffcc00">1. Підготовка та резервне копіювання</text>
                    <text x="15" y="75">• Збережіть параметри, PMC-програму та таблицю коррекцій.</text>
                    <text x="15" y="95">• Запишіть значення параметрів 2020, 2021, 2023 для осі Z.</text>
                    <text x="0" y="125" font-weight="bold" fill="#ffcc00">2. Демонтаж та монтаж</text>
                    <text x="15" y="145">• Відключіть живлення, зніміть старий привід.</text>
                    <text x="15" y="165">• Встановіть новий привід Fanuc αiS 22/3000 (посадочні місця співпадають).</text>
                    <text x="15" y="185">• Підключіть силовий кабель та кабель енкодера.</text>
                    <text x="0" y="215" font-weight="bold" fill="#ffcc00">3. Ініціалізація параметрів (Motor ID)</text>
                    <text x="15" y="235">• Введіть код нового двигуна в параметр 2020 (Motor ID).</text>
                    <text x="15" y="255">• Обнуліть параметр 2000 (біти в 0), щоб система зчитала дані з підсилювача.</text>
                    <text x="15" y="275">• Вимкніть та увімкніть живлення. Система завантажить базові параметри.</text>
                    <text x="0" y="305" font-weight="bold" fill="#ffcc00">4. Усунення аварій</text>
                    <text x="15" y="325">• Якщо з'явилася аварія SV0466 (Motor/Amplifier mismatch), перевірте параметр 2165.</text>
                    <text x="15" y="345">• Перевірте тип енкодера в параметрі 2023 (абсолютний/інкрементальний).</text>
                    <text x="0" y="375" font-weight="bold" fill="#ffcc00">5. Встановлення нуля (Mastering)</text>
                    <text x="15" y="395">• Для абсолютного енкодера: виставте нуль через параметр 1815 (біт APZ).</text>
                    <text x="15" y="415">• Для інкрементального: виконайте повернення в референтну точку.</text>
                    <text x="0" y="445" font-weight="bold" fill="#ffcc00">6. Перевірка та тест</text>
                    <text x="15" y="465">• Перевірте струм навантаження в режимі Jog (не вище, ніж був).</text>
                    <text x="15" y="485">• Запустіть тестову програму на холостому ходу, потім із заготовкою.</text>
                    <line x1="0" y1="510" x2="560" y2="510" stroke="#444" stroke-width="1"/>
                    <text x="0" y="530" fill="#aaa" font-size="12" font-style="italic">Після заміни обов'язково перевірте точність позиціонування осі Z.</text>
                </g>
            </svg>`;
            content.innerHTML = `<div style="width: 100%; height: 100%; overflow-y: auto;">${svgAlarmZ}</div>`;
        }
    } else if (descText.includes('TEST:')) {
        const testName = descText.split('TEST:')[1].trim();
        title.innerText = "⚙️ ТЕСТУВАННЯ СИСТЕМИ";
        let svgSchema = '';
        if (testName.includes('зупин') || testName.includes('останов')) {
            svgSchema = `<svg width="200" height="100"><rect x="50" y="20" width="100" height="60" rx="10" fill="#cc0000" stroke="#fff" stroke-width="2"/><text x="100" y="55" fill="white" font-size="16" text-anchor="middle" font-weight="bold">STOP</text></svg>`;
        } else if (testName.includes('мастил') || testName.includes('масл')) {
            svgSchema = `<svg width="200" height="100"><rect x="70" y="20" width="60" height="60" fill="#ffcc00" rx="5"/><path d="M80 40 Q100 20 120 40 T120 60 Q100 80 80 60 Z" fill="#00aa00"/><text x="100" y="90" fill="#fff" font-size="10" text-anchor="middle">Рівень мастила OK</text></svg>`;
        } else if (testName.includes('тиск') || testName.includes('гідравлік')) {
            svgSchema = `<svg width="200" height="100"><circle cx="100" cy="50" r="30" fill="none" stroke="#fff" stroke-width="3"/><path d="M100 50 L100 20" stroke="#0f0" stroke-width="3"/><text x="100" y="95" fill="#fff" font-size="10" text-anchor="middle">Тиск в нормі</text></svg>`;
        } else {
            svgSchema = `<svg width="200" height="100"><text x="100" y="50" text-anchor="middle" fill="#0f0" font-size="20">OK</text></svg>`;
        }
        content.innerHTML = `<p style="margin-bottom:10px;">${testName}</p>${svgSchema}`;
    } else if (descText.includes('TOOL:')) {
        const toolName = descText.split('TOOL:')[1].trim();
        title.innerText = "🛠️ ЗМІНА ІНСТРУМЕНТУ";
        let isT01 = toolName.includes('T0101');
        let isT02 = toolName.includes('T0202');
        let arrowPath = isT01 ? `<path d="M200 100 L200 45" stroke="#0f0" stroke-width="3"/>` : (isT02 ? `<path d="M200 100 L255 95" stroke="#0f0" stroke-width="3"/>` : `<path d="M200 100 L200 100" stroke="#0f0" stroke-width="3"/>`);
        let colorT01 = isT01 ? '#0f0' : '#555';
        let colorT02 = isT02 ? '#0f0' : '#555';
        let svgTool = `<svg viewBox="0 0 400 200" width="400" height="200" style="background:#1e1e1e; border-radius:5px;"><circle cx="200" cy="100" r="70" fill="none" stroke="#555" stroke-width="3"/><g font-family="monospace" font-size="12" text-anchor="middle" fill="#888"><rect x="190" y="25" width="20" height="20" fill="#333" stroke="${colorT01}" stroke-width="${isT01 ? '3' : '1'}"/><text x="200" y="19" fill="${colorT01}">T0101</text><rect x="260" y="90" width="20" height="20" fill="#333" stroke="${colorT02}" stroke-width="${isT02 ? '3' : '1'}" rx="4"/><text x="290" y="105" fill="${colorT02}">T0202</text></g>${arrowPath}</svg>`;
        content.innerHTML = `<p style="margin-bottom:10px; color:#0f0;">${toolName}</p>${svgTool}`;
        if (isT02) currentToolColor = '#00aa00';
        else if (isT01) currentToolColor = '#d62728';
    }

    panel.style.display = 'flex';

    document.getElementById('btn-tutor-continue').onclick = () => {
        panel.style.display = 'none';
        isPausedForTutor = false;
        animationIndex++;
        if (animationIndex < parsedPath.length) {
            const nextPoint = parsedPath[animationIndex];
            if (nextPoint.desc && (nextPoint.desc.includes('TEST:') || nextPoint.desc.includes('ALARM') || nextPoint.desc.includes('TOOL:'))) {
                if (nextPoint.line) highlightLine(nextPoint.line);
                showTutorPanel(nextPoint.desc);
            } else {
                if (nextPoint.line) highlightLine(nextPoint.line);
                renderScene();
                if (isStepMode) {
                    executeStep(nextPoint, currentMode);
                    animationIndex++;
                    renderScene();
                } else {
                    startAnimation(parsedPath, currentMode);
                }
            }
        }
    };
}

// ==========================================
// 9. БАЗА АВАРІЙ
// ==========================================
function renderAlarmsDb() {
    const container = document.getElementById('alarms-list-container');
    if (!container) return;
    if (typeof ALARMS_DB === 'undefined') {
        container.innerHTML = '<p style="color:red;">Помилка: Файл alarms_db.js не завантажено!</p>';
        return;
    }
    let html = '';
    ALARMS_DB.forEach(alarm => {
        html += `<div style="margin-bottom: 10px; border-bottom: 1px solid #444; padding-bottom: 5px;"><p style="margin: 0 0 3px 0;"><strong style="color: #ff5555; font-size: 14px;">${alarm.code}</strong> <span style="color: #fff; font-weight: bold;">— ${alarm.name}</span></p><p style="margin: 0 0 3px 0; font-size: 12px; color: #ccc;">${alarm.desc}</p><p style="margin: 0; font-size: 12px; color: #4ec9b0;"><em>Дія: ${alarm.action}</em></p></div>`;
    });
    container.innerHTML = html;
}

function showSVGOnCanvas(svgText) {
    const layerPart = document.getElementById('layer-part');
    const layerPath = document.getElementById('layer-path');
    layerPart.innerHTML = '';
    layerPath.innerHTML = '';

    // Парсим SVG
    const parser = new DOMParser();
    const svgDoc = parser.parseFromString(svgText, 'image/svg+xml');
    const svgElement = svgDoc.documentElement;

    // Находим все <path>, <line>, <polyline>, <polygon>
    const elements = svgElement.querySelectorAll('path, line, polyline, polygon');

    // Определяем bounding box (для масштабирования)
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    elements.forEach(el => {
        if (el.tagName === 'path') {
            const d = el.getAttribute('d');
            const coords = d.match(/-?\d+\.?\d*/g).map(Number);
            for (let i = 0; i < coords.length; i += 2) {
                if (coords[i] < minX) minX = coords[i];
                if (coords[i] > maxX) maxX = coords[i];
                if (coords[i+1] < minY) minY = coords[i+1];
                if (coords[i+1] > maxY) maxY = coords[i+1];
            }
        }
    });

    // Центр по X (ось вращения) — середина bounding box
    const centerX = (minX + maxX) / 2;
    // Масштаб: 1 px = 0.1 мм (можно настроить)
    const scale = 0.1;

    // Функция преобразования SVG (px) → технологические (X — диаметр, Z — длина)
    const toTech = (svgX, svgY) => {
        const xDia = (svgX - centerX) * scale * 2; // диаметр (радиус * 2)
        const z = -(svgY - minY) * scale;          // Z от 0 (верх) до -H (низ)
        return { x: xDia, z: z };
    };

    // Рисуем контур
    elements.forEach(el => {
        if (el.tagName === 'path') {
            const d = el.getAttribute('d');
            const coords = d.match(/-?\d+\.?\d*/g).map(Number);
            let pathStr = '';
            for (let i = 0; i < coords.length; i += 2) {
                const pt = toTech(coords[i], coords[i+1]);
                const screenPt = project(pt.x, pt.z, 'lathe');
                if (i === 0) pathStr += `M ${screenPt.x} ${screenPt.y} `;
                else pathStr += `L ${screenPt.x} ${screenPt.y} `;
            }
            pathStr += 'Z';
            const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            pathEl.setAttribute('d', pathStr);
            pathEl.setAttribute('fill', 'none');
            pathEl.setAttribute('stroke', '#000');
            pathEl.setAttribute('stroke-width', '2');
            layerPart.appendChild(pathEl);
        }
    });
	
	    // Генерируем G-код и вставляем в редактор
    const gcode = svgToGCode(svgText);
    document.getElementById('gcode-input').value = gcode;


    // Центрируем скролл на контуре
    setTimeout(() => {
        const wrapper = document.getElementById('scroll-wrapper');
        if (wrapper) {
            wrapper.scrollLeft = Math.max(0, VIEW_CONFIG.offsetX - wrapper.clientWidth / 2);
            wrapper.scrollTop = Math.max(0, VIEW_CONFIG.offsetY - wrapper.clientHeight / 2);
        }
    }, 50);
}

//let hiddenContour = []; // Глобальная переменная для скрытого контура
function svgToGCode_OLD(svgText) {
    const parser = new DOMParser();
    const svgDoc = parser.parseFromString(svgText, 'image/svg+xml');
    const svgElement = svgDoc.documentElement;

    // Извлекаем <path>
    const paths = svgElement.querySelectorAll('path');
    if (paths.length === 0) return '';

    // Определяем bounding box
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    paths.forEach(path => {
        const d = path.getAttribute('d');
        const coords = d.match(/-?\d+\.?\d*/g).map(Number);
        for (let i = 0; i < coords.length; i += 2) {
            if (coords[i] < minX) minX = coords[i];
            if (coords[i] > maxX) maxX = coords[i];
            if (coords[i+1] < minY) minY = coords[i+1];
            if (coords[i+1] > maxY) maxY = coords[i+1];
        }
    });

    const centerX = (minX + maxX) / 2;
    const scale = 0.1;

    const toTech = (svgX, svgY) => {
        const xDia = (svgX - centerX) * scale * 2;
        const z = -(svgY - minY) * scale;
        return { x: xDia, z: z };
    };

    // Сохраняем контур в hiddenContour
    hiddenContour = [];
    paths.forEach(path => {
        const d = path.getAttribute('d');
        const coords = d.match(/-?\d+\.?\d*/g).map(Number);
        for (let i = 0; i < coords.length; i += 2) {
            const pt = toTech(coords[i], coords[i+1]);
            hiddenContour.push({ x: pt.x, z: pt.z });
        }
    });

    // Генерируем токарную программу
    let gcode = '';
/*
    gcode += 'G21 G90 G18\n';
    gcode += 'G00 X14 Z0.000\n';       // Быстрый подвод к торцу
    gcode += 'G00 X14 Z-0.500\n';      // Подвод к началу торцевания
    gcode += 'G01 X0.000 Z-0.500 F0.2\n'; // Торцевание
    gcode += 'G00 X12 Z-0.500\n';      // Подвод к шляпке
    gcode += 'G01 X12.000 Z-6.000 F0.2\n'; // Точение шляпки (Ø12, длина 6)
    gcode += 'G01 X6.000 Z-6.000 F0.2\n';  // Переход к стержню (Ø6)
    gcode += 'G01 X6.000 Z-40.000 F0.2\n'; // Точение стержня (Ø6, длина 40)
    gcode += 'G01 X0.000 Z-40.000 F0.2\n'; // Отрезка
    gcode += 'G00 X15 Z-40.000\n';     // Отвод
    gcode += 'M30\n';
*/
	gcode += 'G21 G90 G18\n';
//    gcode += 'G00 X14 Z0.000\n';            // подвод к торцу
//    gcode += 'G01 X0.000 Z-0.500 F0.2\n';   // торцевание
//    gcode += '\n';
    gcode += 'G71 U1.5 R0.5\n';             // цикл чернового точения
    gcode += 'G71 P100 Q200 U0.2 W0.1 F0.25\n';
//    gcode += '\n';
//    gcode += 'N100 G00 X12.000 Z-0.500\n';  // начало контура
//    gcode += 'N110 G01 X12.000 Z-6.000 F0.2\n';  // шляпка
//    gcode += 'N120 G01 X6.000 Z-6.000 F0.2\n';   // переход к стержню
//    gcode += 'N130 G01 X6.000 Z-40.000 F0.2\n';  // стержень
//    gcode += 'N200 G01 X0.000 Z-40.000 F0.2\n';  // отрезка (конец контура)
//    gcode += '\n';
    gcode += 'G70 P100 Q200 F0.1\n';        // чистовой проход
//    gcode += '\n';
//    gcode += 'G00 X15 Z-40.000\n';          // отвод
//    gcode += 'M30\n';
	
    return gcode;
}
function svgToGCode(svgText) {
    const parser = new DOMParser();
    const svgDoc = parser.parseFromString(svgText, 'image/svg+xml');
    const svgElement = svgDoc.documentElement;

    const paths = svgElement.querySelectorAll('path');
    if (paths.length === 0) return '';

    // Определяем bounding box
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    paths.forEach(path => {
        const d = path.getAttribute('d');
        const coords = d.match(/-?\d+\.?\d*/g).map(Number);
        for (let i = 0; i < coords.length; i += 2) {
            if (coords[i] < minX) minX = coords[i];
            if (coords[i] > maxX) maxX = coords[i];
            if (coords[i+1] < minY) minY = coords[i+1];
            if (coords[i+1] > maxY) maxY = coords[i+1];
        }
    });

    const centerX = (minX + maxX) / 2;
    const scale = 0.1;

    const toTech = (svgX, svgY) => {
        const xDia = (svgX - centerX) * scale * 2;
        const z = -(svgY - minY) * scale;
        return { x: xDia, z: z };
    };

    // Сохраняем контур в hiddenContour
    hiddenContour = [];
    paths.forEach(path => {
        const d = path.getAttribute('d');
        const coords = d.match(/-?\d+\.?\d*/g).map(Number);
        for (let i = 0; i < coords.length; i += 2) {
            const pt = toTech(coords[i], coords[i+1]);
            hiddenContour.push({ x: pt.x, z: pt.z });
        }
    });

    // Вычисляем параметры из контура
    const maxDia = Math.max(...hiddenContour.map(p => Math.abs(p.x)));
    const maxLen = Math.max(...hiddenContour.map(p => Math.abs(p.z)));
    const deltaD = Math.max(0.5, Math.round(maxDia * 0.1 * 100) / 100); // 10% от диаметра, не менее 0.5
    const retract = 0.5;
    const uAllowance = Math.max(0.1, Math.round(maxDia * 0.02 * 100) / 100); // 2% от диаметра
    const wAllowance = Math.max(0.1, Math.round(maxLen * 0.01 * 100) / 100); // 1% от длины
    const feed = 0.25;

    // Генерируем три строки с вычисленными параметрами
    let gcode = '';
    gcode += `G71 U${deltaD} R${retract}\n`;
    gcode += `G71 P100 Q200 U${uAllowance} W${wAllowance} F${feed}\n`;
    gcode += `G70 P100 Q200 F0.1\n`;

    return gcode;
}
// ==========================================
// 10. ІНТЕРФЕЙС ТА ЗУМ
// ==========================================
document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('btn-help').addEventListener('click', () => document.getElementById('help-sidebar').classList.add('open'));
    document.getElementById('btn-close-help').addEventListener('click', () => document.getElementById('help-sidebar').classList.remove('open'));

    document.querySelectorAll('input[name="machine-mode"]').forEach(radio => {
        radio.addEventListener('change', (e) => {
            currentMode = e.target.value;
            if (animationInterval) { clearInterval(animationInterval); animationInterval = null; }
            isPlotted = false;
            zoomLevel = 1.0;
            drawnPathTechCoords = [];
            currentToolPosTech = null;
            dimensionMarks = [];
            document.getElementById('dro-desc').innerText = "Очікування запуску...";
            renderScene();
        });
    });

    document.getElementById('json-file').addEventListener('change', (e) => {
        const file = e.target.files[0]; if (!file) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            try {
                jsonMapping = JSON.parse(event.target.result);
                if (jsonMapping.workpiece) {
                    WORKPIECE.diameter = jsonMapping.workpiece.diameter || 22;
                    WORKPIECE.length = jsonMapping.workpiece.length || 42;
                    WORKPIECE.material = jsonMapping.workpiece.material || "Сталь";
                    updateAxisLengths();
                    updateWorkpieceInfo();
                    renderScene();
                    alert(`Заготовку оновлено: Ø${WORKPIECE.diameter} x ${WORKPIECE.length} мм`);
                } else {
                    alert("JSON завантажено, але даних про заготовку (workpiece) не знайдено.");
                }
            } catch (err) {
                alert("Помилка JSON: " + err.message);
            }
        };
        reader.readAsText(file);
    });

    document.getElementById('btn-save-gcode').addEventListener('click', () => {
        const codeText = document.getElementById('gcode-input').value;
        const blob = new Blob([codeText], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'program.nc';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    });

    document.getElementById('gcode-file-load').addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            document.getElementById('gcode-input').value = event.target.result;
            isPlotted = false;
            drawnPathTechCoords = [];
            currentToolPosTech = null;
            dimensionMarks = [];
            animationIndex = 0;
            document.getElementById('dro-desc').innerText = "Код завантажено. Натисніть Plot.";
            renderScene();
        };
        reader.readAsText(file);
    });

    document.getElementById('btn-plot').addEventListener('click', () => {
        const codeText = document.getElementById('gcode-input').value;
        parsedPath = parseGCode(codeText, currentMode);
        if (parsedPath.length === 0) { alert("Немає координат!"); return; }
        autoFit(parsedPath, currentMode);
        updateAxisLengths();
        drawnPathTechCoords = [];
        currentToolPosTech = null;
        dimensionMarks = [];
        animationIndex = 0;
        isPlotted = true;
        isStepMode = false;
        document.getElementById('dro-desc').innerText = "Готово до роботи";
        renderScene();
        setTimeout(centerScroll, 50);
    });

    document.getElementById('btn-step').addEventListener('click', () => {
        if (isPausedForTutor) return;
        if (animationInterval) { clearInterval(animationInterval); animationInterval = null; }
        isStepMode = true;
        if (!isPlotted) {
            const codeText = document.getElementById('gcode-input').value;
            parsedPath = parseGCode(codeText, currentMode);
            if (parsedPath.length === 0) { alert("Немає координат!"); return; }
            autoFit(parsedPath, currentMode);
            isPlotted = true;
        }
        if (animationIndex < parsedPath.length) {
            const point = parsedPath[animationIndex];
            if (point.desc && (point.desc.includes('TEST:') || point.desc.includes('ALARM') || point.desc.includes('TOOL:'))) {
                if (point.line) highlightLine(point.line);
                showTutorPanel(point.desc);
                renderScene();
            } else {
                executeStep(point, currentMode);
                animationIndex++;
                renderScene();
            }
        } else {
            document.getElementById('dro-desc').innerText = "Програма завершена";
        }
    });

    document.getElementById('btn-start').addEventListener('click', () => {
        isStepMode = false;
        const codeText = document.getElementById('gcode-input').value;
        parsedPath = parseGCode(codeText, currentMode);
        if (parsedPath.length === 0) { alert("Немає координат!"); return; }
        if (!isPlotted) { autoFit(parsedPath, currentMode); isPlotted = true; }
        startAnimation(parsedPath, currentMode);
    });

    document.getElementById('viewer-container').addEventListener('wheel', (e) => {
        if (isPausedForTutor) return;
        e.preventDefault();
        if (e.deltaY < 0) zoomLevel *= 1.1; else zoomLevel /= 1.1;
        zoomLevel = Math.max(0.1, Math.min(zoomLevel, 20));
        renderScene();
    }, { passive: false });

    // --- ЗАГРУЗКА SVG ---
    document.getElementById('svg-file-load').addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            const svgText = event.target.result;
            // Сохраняем текст SVG в глобальную переменную для дальнейшего парсинга
            window.loadedSVG = svgText;
            // Показываем SVG на канвасе (в отдельном контейнере или в layer-part)
            showSVGOnCanvas(svgText);
            alert('SVG завантажено! Контур готов до парсингу.');
        };
        reader.readAsText(file);
    });

    const blinkHintEl = document.getElementById('blink-hint');
    if (blinkHintEl) {
        let isRed = false;
        setInterval(() => {
            isRed = !isRed;
            if (isRed) { blinkHintEl.classList.remove('blink-green'); blinkHintEl.classList.add('blink-red'); }
            else { blinkHintEl.classList.remove('blink-red'); blinkHintEl.classList.add('blink-green'); }
        }, 5000);
    }

	    // --- МОДАЛЬНОЕ ОКНО HELP ---
    const btnHelpModal = document.getElementById('btn-help-modal');
    const helpModal = document.getElementById('help-modal');
    const btnCloseModal = document.getElementById('btn-close-modal');

    if (btnHelpModal && helpModal) {
        btnHelpModal.addEventListener('click', () => {
            helpModal.style.display = 'flex';
        });
        btnCloseModal.addEventListener('click', () => {
            helpModal.style.display = 'none';
        });
        // Закрытие по клику на фон
        helpModal.addEventListener('click', (e) => {
            if (e.target === helpModal) helpModal.style.display = 'none';
        });
    }
	
    updateAxisLengths();
    updateWorkpieceInfo();
    renderAlarmsDb();
    renderScene();
    setTimeout(centerScroll, 100);
});
