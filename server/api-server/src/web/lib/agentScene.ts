// The landing page's 3D illustration of the agent at work (three.js): the agent (a glowing </> chip that says what it is doing, code symbols orbiting it) reads the project's
// files, plans, edits a file with a diff, and runs the tests in a terminal. Four stages in a loop, told to the page
// through onStage so it can show the matching caption. Loaded only when the section scrolls into view.

import {
	AdditiveBlending, BufferAttribute, BufferGeometry, CanvasTexture, Color, Group, Mesh, MeshBasicMaterial, PerspectiveCamera,
	type Material, type Object3D, PlaneGeometry, Points, PointsMaterial, Scene, Sprite, SpriteMaterial, SRGBColorSpace, type Texture, Vector3, WebGLRenderer,
} from 'three';

export interface AgentScene {
	setStage(index: number): void;
	dispose(): void;
}

type Point = [x: number, y: number, z: number];

interface ProjectFile {
	name: string;
	at: Point;
	lines: number;
	seed: number;
}

type Colors = ReturnType<typeof palette>;

export const stages = [
	{ id: 'read', seconds: 4.5 },
	{ id: 'plan', seconds: 3.5 },
	{ id: 'edit', seconds: 4.5 },
	{ id: 'run', seconds: 4.5 },
];

const files: ProjectFile[] = [
	{ name: 'src/forms/signup.ts', at: [-5.3, 1.55, -0.6], lines: 11, seed: 3 },
	{ name: 'src/lib/validate.ts', at: [-5.0, -2.0, 0.2], lines: 9, seed: 7 },
	{ name: 'test/signup.test.ts', at: [5.1, 1.75, -0.6], lines: 10, seed: 11 },
	{ name: 'package.json', at: [5.4, -1.85, 0.1], lines: 8, seed: 5 },
];
const editTarget = 0;
const terminalAt: Point = [0, -2.95, 1.2];
const terminalLines = ['$ npm test', '', '✓ accepts a valid email', '✓ rejects a malformed email', '✓ keeps the old checks', '', 'Tests  42 passed  (1.8 s)'];

function palette(dark: boolean) {
	return dark
		? { accent: '#ff6a2b', accentSoft: '#ff8f5a', card: '#262522', bar: '#1f1e1b', border: '#3a3934', text: '#ecebe6', muted: '#a19f97', code: ['#6b6962', '#7fa7d9', '#c792ea', '#a19f97'], add: '#6fcf7e', del: '#f07a6c', term: '#141412' }
		: { accent: '#d9480f', accentSoft: '#ff6a2b', card: '#ffffff', bar: '#f1efe9', border: '#e3e1da', text: '#1d1c1a', muted: '#6b6962', code: ['#c9c6bd', '#7fa7d9', '#b48ad6', '#a9a69d'], add: '#2f8a3e', del: '#c0392b', term: '#1d1c1a' };
}

/** A small seeded random generator, so every file looks the same on every visit. */
function seeded(seed: number): () => number {
	let s = seed * 9301 + 49297;
	return () => {
		s = (s * 9301 + 49297) % 233280;
		return s / 233280;
	};
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
	ctx.beginPath();
	ctx.moveTo(x + r, y);
	ctx.arcTo(x + w, y, x + w, y + h, r);
	ctx.arcTo(x + w, y + h, x, y + h, r);
	ctx.arcTo(x, y + h, x, y, r);
	ctx.arcTo(x, y, x + w, y, r);
	ctx.closePath();
}

/** An editor card: a title bar with the file name, and code as colored bars. diff: show the agent's edit. */
function drawFile(canvas: HTMLCanvasElement, file: ProjectFile, colors: Colors, { highlight = 0, diff = false }: { highlight?: number; diff?: boolean } = {}): void {
	const ctx = canvas.getContext('2d')!;
	const { width: w, height: h } = canvas;
	ctx.clearRect(0, 0, w, h);
	roundRect(ctx, 4, 4, w - 8, h - 8, 26);
	ctx.fillStyle = colors.card;
	ctx.fill();
	ctx.lineWidth = highlight > 0 ? 6 : 3;
	ctx.strokeStyle = highlight > 0 ? colors.accent : colors.border;
	ctx.globalAlpha = highlight > 0 ? 0.55 + 0.45 * highlight : 1;
	ctx.stroke();
	ctx.globalAlpha = 1;
	// Title bar
	ctx.save();
	roundRect(ctx, 4, 4, w - 8, 70, 26);
	ctx.clip();
	ctx.fillStyle = colors.bar;
	ctx.fillRect(4, 4, w - 8, 70);
	ctx.restore();
	['#ec6a5e', '#f4bf4f', '#61c554'].forEach((c, i) => {
		ctx.beginPath();
		ctx.arc(38 + i * 26, 39, 8, 0, Math.PI * 2);
		ctx.fillStyle = c;
		ctx.fill();
	});
	ctx.fillStyle = colors.muted;
	ctx.font = '600 28px ui-monospace, Consolas, monospace';
	ctx.fillText(file.name.split('/').pop() ?? file.name, 126, 49);
	// Code
	const random = seeded(file.seed);
	const lineHeight = (h - 120) / file.lines;
	for (let i = 0; i < file.lines; i++) {
		const y = 100 + i * lineHeight;
		const indent = [0, 1, 1, 2, 1, 0][Math.floor(random() * 6)] * 34;
		const isDel = diff && i === 4;
		const isAdd = diff && (i === 5 || i === 6);
		if (isDel || isAdd) {
			ctx.fillStyle = isAdd ? colors.add : colors.del;
			ctx.globalAlpha = 0.16;
			ctx.fillRect(14, y - 6, w - 28, lineHeight - 4);
			ctx.globalAlpha = 1;
			ctx.font = '700 26px ui-monospace, Consolas, monospace';
			ctx.fillText(isAdd ? '+' : '−', 24, y + lineHeight / 2 + 4);
		}
		let x = 60 + indent;
		const words = 1 + Math.floor(random() * 4);
		for (let k = 0; k < words && x < w - 60; k++) {
			const len = 30 + random() * 110;
			ctx.fillStyle = isAdd ? colors.add : isDel ? colors.del : colors.code[Math.floor(random() * colors.code.length)];
			ctx.globalAlpha = isAdd || isDel ? 0.95 : 0.75;
			roundRect(ctx, x, y + lineHeight / 2 - 9, Math.min(len, w - 60 - x), 16, 8);
			ctx.fill();
			x += len + 16;
		}
		ctx.globalAlpha = 1;
	}
}

/** The terminal card, showing the first `shown` lines of the test run. */
function drawTerminal(canvas: HTMLCanvasElement, colors: Colors, shown: number): void {
	const ctx = canvas.getContext('2d')!;
	const { width: w, height: h } = canvas;
	ctx.clearRect(0, 0, w, h);
	roundRect(ctx, 4, 4, w - 8, h - 8, 24);
	ctx.fillStyle = colors.term;
	ctx.fill();
	ctx.lineWidth = 3;
	ctx.strokeStyle = shown > 0 ? colors.accent : '#3a3934';
	ctx.stroke();
	ctx.font = '600 24px ui-monospace, Consolas, monospace';
	ctx.fillStyle = '#a19f97';
	ctx.fillText('Terminal', 30, 46);
	terminalLines.slice(0, shown).forEach((line, i) => {
		ctx.font = `${i === terminalLines.length - 1 ? 700 : 500} 26px ui-monospace, Consolas, monospace`;
		ctx.fillStyle = line.startsWith('✓') || line.startsWith('Tests') ? '#6fcf7e' : '#ecebe6';
		ctx.fillText(line, 30, 92 + i * 36);
	});
	if (shown < terminalLines.length && shown > 0) {
		ctx.fillStyle = '#ecebe6';
		ctx.fillRect(30, 92 + (shown - 1) * 36 + 10, 14, 4);
	}
}

const chipMono = '"Cascadia Code", "JetBrains Mono", ui-monospace, Consolas, monospace';
const stageLabels = ['reading', 'planning the change', 'editing', 'running npm test'];

/** The agent: a rounded chip with a glowing </> and a status line saying what it is doing. */
function drawAgent(canvas: HTMLCanvasElement, colors: Colors, stage: number, label: string, dark: boolean): void {
	const ctx = canvas.getContext('2d')!;
	const { width: w, height: h } = canvas;
	ctx.clearRect(0, 0, w, h);
	roundRect(ctx, 14, 14, w - 28, h - 28, 64);
	ctx.fillStyle = dark ? 'rgba(10, 14, 24, 0.92)' : 'rgba(255, 255, 255, 0.95)';
	ctx.fill();
	const edge = ctx.createLinearGradient(0, 0, w, h);
	edge.addColorStop(0, '#fc550e');
	edge.addColorStop(0.5, '#ff8a4c');
	edge.addColorStop(1, '#c2410c');
	ctx.lineWidth = 7;
	ctx.strokeStyle = edge;
	ctx.shadowColor = '#fc550e';
	ctx.shadowBlur = 30;
	ctx.stroke();
	// The glyph
	ctx.font = `800 170px ${chipMono}`;
	ctx.textAlign = 'center';
	ctx.textBaseline = 'middle';
	const text = ctx.createLinearGradient(110, 0, w - 110, 0);
	text.addColorStop(0, '#fc550e');
	text.addColorStop(0.5, '#ff8a4c');
	text.addColorStop(1, '#c2410c');
	ctx.fillStyle = text;
	ctx.shadowBlur = 26;
	ctx.fillText('</>', w / 2, h * 0.43);
	ctx.shadowBlur = 0;
	// Status: a dot and what the agent is doing.
	ctx.font = `600 34px ${chipMono}`;
	const status = label;
	const width = ctx.measureText(status).width;
	const x = w / 2 - width / 2 + 16;
	ctx.beginPath();
	ctx.arc(x - 28, h * 0.74, 9, 0, Math.PI * 2);
	ctx.fillStyle = stage === 3 ? '#4ade80' : '#fc550e';
	ctx.fill();
	ctx.fillStyle = dark ? '#cfe3f2' : colors.text;
	ctx.textAlign = 'left';
	ctx.fillText(status, x, h * 0.74 + 2);
	// Three "thinking" bars along the bottom, lit by stage.
	for (let i = 0; i < 4; i++) {
		roundRect(ctx, w / 2 - 130 + i * 68, h * 0.86, 56, 10, 5);
		ctx.fillStyle = i <= stage ? edge : (dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.1)');
		ctx.fill();
	}
}

function symbolTexture(symbol: string): Texture {
	const canvas = document.createElement('canvas');
	canvas.width = 256;
	canvas.height = 128;
	const ctx = canvas.getContext('2d')!;
	ctx.font = `700 76px ${chipMono}`;
	ctx.textAlign = 'center';
	ctx.textBaseline = 'middle';
	ctx.shadowColor = '#ffffff';
	ctx.shadowBlur = 16;
	ctx.fillStyle = '#ffffff';
	ctx.fillText(symbol, 128, 66);
	const texture = new CanvasTexture(canvas);
	texture.colorSpace = SRGBColorSpace;
	return texture;
}

function dotTexture() {
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = 64;
	const ctx = canvas.getContext('2d')!;
	const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
	gradient.addColorStop(0, 'rgba(255,255,255,1)');
	gradient.addColorStop(0.35, 'rgba(255,255,255,0.6)');
	gradient.addColorStop(1, 'rgba(255,255,255,0)');
	ctx.fillStyle = gradient;
	ctx.fillRect(0, 0, 64, 64);
	return new CanvasTexture(canvas);
}

function canvasCard(width: number, height: number, worldWidth: number) {
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	const texture = new CanvasTexture(canvas);
	texture.colorSpace = SRGBColorSpace;
	texture.anisotropy = 4;
	const mesh = new Mesh(new PlaneGeometry(worldWidth, worldWidth * height / width), new MeshBasicMaterial({ map: texture, transparent: true }));
	return { canvas, texture, mesh };
}

/**
 * Starts the scene on a canvas. Returns { setStage(index), dispose() }.
 * options: dark (colors), reducedMotion (no automatic loop or floating; stages change only through setStage),
 * onStage(index) when the stage changes.
 */
export function startAgentScene(canvasElement: HTMLCanvasElement,
	{ dark = true, reducedMotion = false, onStage = () => { } }: { dark?: boolean; reducedMotion?: boolean; onStage?: (index: number) => void } = {}): AgentScene {
	const colors = palette(dark);
	const renderer = new WebGLRenderer({ canvas: canvasElement, antialias: true, alpha: true, powerPreference: 'low-power' });
	renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
	renderer.setClearColor(0x000000, 0);

	const scene = new Scene();
	const camera = new PerspectiveCamera(38, 2, 0.1, 100);
	const world = new Group();
	scene.add(world);

	// The agent: a </> chip with a soft glow behind it, and code symbols orbiting on two tilted paths.
	const accent = new Color(colors.accent);
	const core = new Group();
	const chip = canvasCard(512, 512, 3.1);
	core.add(chip.mesh);
	const coreGlow = new Sprite(new SpriteMaterial({ map: dotTexture(), color: new Color('#fc550e'), transparent: true, opacity: dark ? 0.35 : 0.18, blending: AdditiveBlending, depthWrite: false }));
	coreGlow.scale.setScalar(6.2);
	coreGlow.position.z = -0.4;
	core.add(coreGlow);
	const symbolNames = ['{ }', '=>', '( )', ';', '[ ]', 'fn', '&&', '++', '</>', '#'];
	const symbolTextures = symbolNames.map(symbolTexture);
	const tints = ['#fc550e', '#ff8a4c', '#c2410c', '#fdba74'];
	const orbits = ([[2.35, 1.15, 0.25, 6], [2.8, 1.35, -0.35, 4]] as [number, number, number, number][]).map(([radius, tilt, roll, count], k) => {
		const holder = new Group();
		holder.rotation.set(tilt, 0, roll);
		const items = Array.from({ length: count }, (_, i) => {
			const sprite = new Sprite(new SpriteMaterial({ map: symbolTextures[(i * 3 + k * 5) % symbolNames.length], color: new Color(tints[(i + k) % tints.length]), transparent: true, opacity: 0.9, blending: AdditiveBlending, depthWrite: false }));
			sprite.scale.set(1, 0.5, 1);
			holder.add(sprite);
			return { sprite, angle: (i / count) * Math.PI * 2 };
		});
		core.add(holder);
		return { holder, items, radius, speed: k ? -0.35 : 0.5 };
	});
	world.add(core);
	let chipKey = '';
	function redrawChip(label: string) {
		const key = `${stage}|${label}`;
		if (key !== chipKey) {
			chipKey = key;
			drawAgent(chip.canvas, colors, stage, label, dark);
			chip.texture.needsUpdate = true;
		}
	}

	// The project's files, and the terminal.
	const cards = files.map(file => {
		const card = canvasCard(512, 640, 2.6);
		drawFile(card.canvas, file, colors);
		card.mesh.position.set(...file.at);
		card.mesh.rotation.y = -file.at[0] * 0.07;
		world.add(card.mesh);
		return { ...card, file, highlight: 0, diff: false, drawn: '' };
	});
	const terminal = canvasCard(640, 340, 3.7);
	drawTerminal(terminal.canvas, colors, 0);
	terminal.mesh.position.set(...terminalAt);
	world.add(terminal.mesh);
	let terminalShown = 0;

	// Background dust, for depth.
	const dustCount = 160;
	const dustPositions = new Float32Array(dustCount * 3);
	const dustRandom = seeded(42);
	for (let i = 0; i < dustCount; i++) {
		dustPositions.set([(dustRandom() - 0.5) * 30, (dustRandom() - 0.5) * 16, -4 - dustRandom() * 10], i * 3);
	}
	const dotMap = dotTexture();
	const dustGeometry = new BufferGeometry();
	dustGeometry.setAttribute('position', new BufferAttribute(dustPositions, 3));
	const dust = new Points(dustGeometry, new PointsMaterial({ color: accent, size: 0.09, map: dotMap, transparent: true, opacity: 0.45, depthWrite: false }));
	scene.add(dust);

	// Particles: context flowing from files into the agent, and changes flowing back out.
	const particleCount = reducedMotion ? 0 : 260;
	const particles = Array.from({ length: particleCount }, () => ({ active: false, t: 0, speed: 0, from: new Vector3(), via: new Vector3(), to: new Vector3() }));
	const particlePositions = new Float32Array(Math.max(1, particleCount) * 3).fill(-1000);
	const particleGeometry = new BufferGeometry();
	particleGeometry.setAttribute('position', new BufferAttribute(particlePositions, 3));
	const particleCloud = new Points(particleGeometry, new PointsMaterial({ color: new Color(colors.accentSoft), size: 0.16, map: dotMap, transparent: true, opacity: 0.95, blending: AdditiveBlending, depthWrite: false }));
	world.add(particleCloud);
	const origin = new Vector3();

	function spawn(from: Vector3, to: Vector3) {
		const p = particles.find(x => !x.active);
		if (!p) {
			return;
		}
		p.active = true;
		p.t = 0;
		p.speed = 0.55 + Math.random() * 0.5;
		p.from.copy(from).add(new Vector3((Math.random() - 0.5) * 1.6, (Math.random() - 0.5) * 2, 0.2));
		p.to.copy(to).add(new Vector3((Math.random() - 0.5) * 0.5, (Math.random() - 0.5) * 0.5, 0));
		p.via.copy(p.from).lerp(p.to, 0.5).add(new Vector3(0, (Math.random() - 0.3) * 2.2, 1.5 + Math.random()));
	}

	// Stage clock
	let stage = 0;
	let stageTime = 0;
	let spawnDebt = 0;
	function enterStage(index: number) {
		stage = (index + stages.length) % stages.length;
		stageTime = 0;
		const editing = stage === 2 || stage === 3;
		cards[editTarget].diff = editing;
		if (stage === 0) {
			terminalShown = 0;
			drawTerminal(terminal.canvas, colors, 0);
			terminal.texture.needsUpdate = true;
		}
		if (reducedMotion && stage === 3) {
			terminalShown = terminalLines.length;
			drawTerminal(terminal.canvas, colors, terminalShown);
			terminal.texture.needsUpdate = true;
		}
		onStage(stage);
	}

	function redrawCards() {
		for (const card of cards) {
			const key = `${card.highlight.toFixed(1)}|${card.diff}`;
			if (key !== card.drawn) {
				drawFile(card.canvas, card.file, colors, { highlight: card.highlight, diff: card.diff });
				card.texture.needsUpdate = true;
				card.drawn = key;
			}
		}
	}

	// Pointer parallax
	const pointer = { x: 0, y: 0 };
	const onPointer = (event: PointerEvent) => {
		const rect = canvasElement.getBoundingClientRect();
		pointer.x = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
		pointer.y = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
	};
	window.addEventListener('pointermove', onPointer, { passive: true });

	function resize() {
		const width = canvasElement.clientWidth || 1;
		const height = canvasElement.clientHeight || 1;
		renderer.setSize(width, height, false);
		camera.aspect = width / height;
		// Fill the frame, but keep the whole scene (about 14.5 units wide) in view on narrow screens.
		camera.position.z = Math.max(10.5, 21.5 / camera.aspect);
		camera.updateProjectionMatrix();
	}
	const resizeObserver = new ResizeObserver(resize);
	resizeObserver.observe(canvasElement);
	resize();

	// Run only while on screen and the tab is visible.
	let visible = true;
	const visibility = new IntersectionObserver(entries => { visible = entries.some(e => e.isIntersecting); });
	visibility.observe(canvasElement);

	let last = performance.now();
	let elapsed = 0;
	let frame = 0;
	function tick(now: number) {
		frame = requestAnimationFrame(tick);
		// rAF timestamps can be a little earlier than the performance.now() taken at setup: never step backwards.
		const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
		last = now;
		if (!visible || document.hidden) {
			return;
		}
		elapsed += dt;
		stageTime += dt;
		const motion = reducedMotion ? 0 : 1;

		if (!reducedMotion && stageTime > stages[stage].seconds) {
			enterStage(stage + 1);
		}

		// The agent: spins faster while it plans.
		const busy = stage === 1 ? 1 : 0.35;
		const pulse = 1 + Math.sin(elapsed * (stage === 1 ? 6 : 2.2)) * 0.035 * motion;
		chip.mesh.scale.setScalar(pulse);
		coreGlow.material.opacity = (dark ? 0.3 : 0.15) + (pulse - 1) * 3;
		for (const orbit of orbits) {
			for (const item of orbit.items) {
				item.angle += dt * orbit.speed * (0.6 + busy * 1.6) * motion;
				item.sprite.position.set(Math.cos(item.angle) * orbit.radius, Math.sin(item.angle) * orbit.radius, 0);
				// Symbols behind the chip fade, so the orbit reads as 3D.
				item.sprite.material.opacity = 0.35 + 0.6 * (0.5 + 0.5 * Math.sin(item.angle));
			}
		}

		// Which card the agent is working on.
		const readIndex = Math.max(0, Math.min(cards.length - 1, Math.floor((stageTime / stages[0].seconds) * cards.length)));
		const fileName = (name: string) => name.split('/').pop() ?? name;
		redrawChip(stage === 0 ? `reading ${fileName(cards[readIndex].file.name)}` : stage === 2 ? `editing ${fileName(cards[editTarget].file.name)}` : stageLabels[stage]);
		cards.forEach((card, i) => {
			const target = (stage === 0 && i === readIndex) || ((stage === 2 || stage === 3) && i === editTarget) ? 1 : 0;
			card.highlight += (target - card.highlight) * Math.min(1, dt * 6);
			if (Math.abs(card.highlight - target) < 0.05) {
				card.highlight = target;
			}
			const [x, y, z] = card.file.at;
			card.mesh.position.set(x, y + Math.sin(elapsed * 0.8 + i * 1.7) * 0.12 * motion, z + card.highlight * 0.6);
			card.mesh.scale.setScalar(1 + card.highlight * 0.06);
		});
		redrawCards();
		terminal.mesh.position.y = terminalAt[1] + Math.sin(elapsed * 0.7 + 2) * 0.08 * motion;

		// The test run types out during the last stage.
		if (!reducedMotion && stage === 3) {
			const shown = Math.min(terminalLines.length, Math.floor(stageTime / 0.45) + 1);
			if (shown !== terminalShown) {
				terminalShown = shown;
				drawTerminal(terminal.canvas, colors, shown);
				terminal.texture.needsUpdate = true;
			}
		}

		// Particles
		if (particleCount) {
			spawnDebt += dt * (stage === 1 ? 26 : 55);
			while (spawnDebt >= 1) {
				spawnDebt -= 1;
				if (stage === 0) {
					spawn(cards[readIndex].mesh.position, origin);
				} else if (stage === 1) {
					const angle = Math.random() * Math.PI * 2;
					spawn(new Vector3(Math.cos(angle) * 2.6, Math.sin(angle) * 2.6, 0), new Vector3(Math.cos(angle + 2) * 1.2, Math.sin(angle + 2) * 1.2, 0));
				} else if (stage === 2) {
					spawn(origin, cards[editTarget].mesh.position);
				} else {
					spawn(origin, terminal.mesh.position);
				}
			}
			particles.forEach((p, i) => {
				if (!p.active) {
					particlePositions[i * 3 + 2] = -1000;
					return;
				}
				p.t += dt * p.speed;
				if (p.t >= 1) {
					p.active = false;
					return;
				}
				const u = 1 - p.t;
				particlePositions[i * 3] = u * u * p.from.x + 2 * u * p.t * p.via.x + p.t * p.t * p.to.x;
				particlePositions[i * 3 + 1] = u * u * p.from.y + 2 * u * p.t * p.via.y + p.t * p.t * p.to.y;
				particlePositions[i * 3 + 2] = u * u * p.from.z + 2 * u * p.t * p.via.z + p.t * p.t * p.to.z;
			});
			particleGeometry.attributes.position.needsUpdate = true;
		}

		// Parallax: the scene leans toward the pointer.
		world.rotation.y += ((pointer.x * 0.22) - world.rotation.y) * Math.min(1, dt * 3);
		world.rotation.x += ((pointer.y * 0.12) - world.rotation.x) * Math.min(1, dt * 3);
		dust.rotation.y = world.rotation.y * 0.4;

		renderer.render(scene, camera);
	}

	enterStage(0);
	frame = requestAnimationFrame(tick);

	return {
		setStage(index: number) {
			enterStage(index);
		},
		dispose() {
			cancelAnimationFrame(frame);
			window.removeEventListener('pointermove', onPointer);
			resizeObserver.disconnect();
			visibility.disconnect();
			scene.traverse((item: Object3D) => {
				const object = item as Object3D & { geometry?: { dispose(): void }; material?: Material & { map?: Texture | null } };
				object.geometry?.dispose();
				const material = object.material;
				if (material) {
					material.map?.dispose();
					material.dispose();
				}
			});
			dotMap.dispose();
			renderer.dispose();
		},
	};
}
