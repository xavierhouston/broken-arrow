// The landing page's hero background (three.js): a floating code editor where the agent types a change with syntax
// colors, a terminal that runs the tests once it is done, a file tree showing the file being edited, and code symbols
// drifting up through the scene. Leans toward the pointer and drifts as the page scrolls.

import {
	AdditiveBlending, BufferAttribute, BufferGeometry, CanvasTexture, Color, Group, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry,
	type Material, type Object3D, Points, PointsMaterial, Scene, Sprite, SpriteMaterial, SRGBColorSpace, type Texture, WebGLRenderer,
} from 'three';

export type HeroSide = 'right' | 'center';

export interface HeroScene {
	setSide(side: HeroSide): void;
	dispose(): void;
}

/** A piece of a code line: its text and color. */
type Token = [text: string, color: string];

interface Task {
	file: string;
	code: string[];
	terminal: string[];
	/** The code, colored. */
	lines: Token[][];
	/** Characters to type, line breaks included. */
	length: number;
}

export const neon = { orange: '#fc550e', peach: '#ff8a4c', rust: '#c2410c', amber: '#fdba74' };

const mono = '"Cascadia Code", "JetBrains Mono", ui-monospace, Consolas, "Courier New", monospace';
const colors = {
	comment: '#5f7189', string: '#fc550e', number: '#fbbf24', keyword: '#c084fc', fn: '#ff8a4c', ident: '#e2e8f0', punct: '#8da2bb',
	text: '#e2e8f0', muted: '#7d8ba1', ok: '#4ade80',
};

// Each task: the file the agent writes, the code, and what the terminal shows (the request, the edit, the test run).
const taskSources: Omit<Task, 'lines' | 'length'>[] = [
	{
		file: 'src/users.ts',
		code: [
			'// nexora: retry fetchUser on network errors',
			'export async function fetchUser(id: string) {',
			'  for (let attempt = 1; attempt <= 3; attempt++) {',
			'    try {',
			'      const res = await api.get(`/users/${id}`);',
			'      return res.data;',
			'    } catch (err) {',
			'      if (attempt === 3) throw err;',
			'      await sleep(200 * attempt);',
			'    }',
			'  }',
			'}',
		],
		terminal: ['> add retries to fetchUser', '  edited src/users.ts  +9 -1', '$ npm test', '  ✓ fetchUser retries 3 times', '  12 passed  (0.9 s)'],
	},
	{
		file: 'test/users.test.ts',
		code: [
			"import { describe, it, expect } from 'vitest';",
			"import { fetchUser } from '../src/users';",
			'',
			"describe('fetchUser', () => {",
			"  it('retries before giving up', async () => {",
			'    api.get.failTimes(2);',
			"    const user = await fetchUser('42');",
			"    expect(user.id).toBe('42');",
			'    expect(api.get).toHaveBeenCalledTimes(3);',
			'  });',
			'});',
		],
		terminal: ['> write a test for it', '  created test/users.test.ts  +11', '$ npm test', '  ✓ retries before giving up', '  13 passed  (1.0 s)'],
	},
	{
		file: 'src/api.ts',
		code: [
			'// nexora: one place for the request timeout',
			'const TIMEOUT_MS = 8000;',
			'',
			'export const api = createClient({',
			"  baseUrl: process.env.API_URL ?? '/api',",
			'  timeout: TIMEOUT_MS,',
			"  headers: { accept: 'application/json' },",
			'});',
			'',
			'export function sleep(ms: number) {',
			'  return new Promise(done => setTimeout(done, ms));',
			'}',
		],
		terminal: ['> share the timeout setting', '  edited src/api.ts  +4 -2', '$ npm test', '  ✓ all suites', '  13 passed  (1.1 s)'],
	},
];
const tree: [name: string, depth: number, isFolder?: boolean][] = [['src', 0, true], ['api.ts', 1], ['users.ts', 1], ['test', 0, true], ['users.test.ts', 1], ['package.json', 0], ['tsconfig.json', 0]];
const keywords = new Set(['import', 'from', 'export', 'async', 'function', 'for', 'let', 'const', 'try', 'return', 'catch', 'if', 'throw', 'await', 'new']);
const tokenPattern = /(\/\/.*$)|('[^']*'|`[^`]*`|"[^"]*")|(\b\d+\b)|([A-Za-z_$][\w$]*)(?=\s*\()|([A-Za-z_$][\w$]*)|(\s+)|(.)/g;

/** Splits a line of code into [text, color] pieces. */
function tokenize(line: string): Token[] {
	const tokens: Token[] = [];
	for (const m of line.matchAll(tokenPattern)) {
		const [text, comment, string, number, fn, ident] = m;
		const color = comment ? colors.comment : string ? colors.string : number ? colors.number
			: fn ? (keywords.has(fn) ? colors.keyword : colors.fn)
				: ident ? (keywords.has(ident) ? colors.keyword : colors.ident) : colors.punct;
		tokens.push([text, color]);
	}
	return tokens;
}
const tasks: Task[] = taskSources.map(task => ({
	...task,
	lines: task.code.map(tokenize),
	length: task.code.reduce((sum, line) => sum + line.length + 1, 0),
}));

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
	ctx.beginPath();
	ctx.moveTo(x + r, y);
	ctx.arcTo(x + w, y, x + w, y + h, r);
	ctx.arcTo(x + w, y + h, x, y + h, r);
	ctx.arcTo(x, y + h, x, y, r);
	ctx.arcTo(x, y, x + w, y, r);
	ctx.closePath();
}

/** A dark glass window with a glowing gradient edge and a title bar. Returns the y where content starts. */
function drawWindow(ctx: CanvasRenderingContext2D, w: number, h: number, title: string,
	{ accent = neon.orange, badge = null }: { accent?: string; badge?: { text: string; color: string; background: string } | null } = {}): number {
	ctx.clearRect(0, 0, w, h);
	roundRect(ctx, 6, 6, w - 12, h - 12, 22);
	ctx.fillStyle = 'rgba(9, 13, 24, 0.9)';
	ctx.fill();
	const edge = ctx.createLinearGradient(0, 0, w, h);
	edge.addColorStop(0, accent);
	edge.addColorStop(0.55, 'rgba(255,138,76, 0.35)');
	edge.addColorStop(1, neon.rust);
	ctx.lineWidth = 3;
	ctx.strokeStyle = edge;
	ctx.stroke();
	ctx.save();
	roundRect(ctx, 6, 6, w - 12, 58, 22);
	ctx.clip();
	ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
	ctx.fillRect(6, 6, w - 12, 58);
	ctx.restore();
	['#ff5f57', '#febc2e', '#28c840'].forEach((c, i) => {
		ctx.beginPath();
		ctx.arc(36 + i * 26, 35, 8, 0, Math.PI * 2);
		ctx.fillStyle = c;
		ctx.fill();
	});
	ctx.font = `500 22px ${mono}`;
	ctx.fillStyle = colors.muted;
	ctx.textBaseline = 'middle';
	ctx.textAlign = 'left';
	ctx.fillText(title, 120, 36);
	if (badge) {
		ctx.font = `600 19px ${mono}`;
		const width = ctx.measureText(badge.text).width + 44;
		roundRect(ctx, w - width - 24, 18, width, 34, 17);
		ctx.fillStyle = badge.background;
		ctx.fill();
		ctx.beginPath();
		ctx.arc(w - width - 4, 35, 6, 0, Math.PI * 2);
		ctx.fillStyle = badge.color;
		ctx.fill();
		ctx.fillText(badge.text, w - width + 10, 36);
	}
	return 64;
}

function drawEditor(canvas: HTMLCanvasElement, task: Task, typed: number, { cursorOn, done }: { cursorOn: boolean; done: boolean }): void {
	const ctx = canvas.getContext('2d')!;
	const { width: w } = canvas;
	const top = drawWindow(ctx, w, canvas.height, task.file, {
		badge: done
			? { text: 'tests passed', color: colors.ok, background: 'rgba(74, 222, 128, 0.12)' }
			: { text: 'Arrow is editing', color: neon.orange, background: 'rgba(252,85,14, 0.12)' },
	});
	const lineHeight = 40;
	ctx.font = `400 23px ${mono}`;
	ctx.textBaseline = 'middle';
	let left = typed;
	let cursor: [number, number] | null = null as [number, number] | null;
	task.lines.forEach((tokens, row) => {
		const y = top + 34 + row * lineHeight;
		const lineLength = task.code[row].length;
		const shown = Math.max(0, Math.min(lineLength, left));
		const isCurrent = !done && left >= 0 && left <= lineLength;
		if (isCurrent) {
			ctx.fillStyle = 'rgba(255,138,76, 0.08)';
			ctx.fillRect(10, y - lineHeight / 2, w - 20, lineHeight);
		}
		// Gutter: the line number, and a green bar on lines the agent has written.
		ctx.fillStyle = isCurrent ? colors.text : '#3b4658';
		ctx.textAlign = 'right';
		ctx.fillText(String(row + 1), 72, y);
		ctx.textAlign = 'left';
		if (shown > 0) {
			ctx.fillStyle = 'rgba(74, 222, 128, 0.75)';
			ctx.fillRect(84, y - 15, 4, 30);
		}
		let x = 104;
		let remaining = shown;
		for (const [text, color] of tokens) {
			if (remaining <= 0) {
				break;
			}
			const part = text.slice(0, remaining);
			ctx.fillStyle = color;
			ctx.fillText(part, x, y);
			x += ctx.measureText(part).width;
			remaining -= part.length;
		}
		if (isCurrent) {
			cursor = [x, y];
		}
		left -= lineLength + 1;
	});
	if (cursor && cursorOn) {
		ctx.fillStyle = neon.orange;
		ctx.shadowColor = neon.orange;
		ctx.shadowBlur = 14;
		ctx.fillRect(cursor[0] + 2, cursor[1] - 15, 12, 30);
		ctx.shadowBlur = 0;
	}
}

function drawTerminal(canvas: HTMLCanvasElement, task: Task, shown: number): void {
	const ctx = canvas.getContext('2d')!;
	const top = drawWindow(ctx, canvas.width, canvas.height, 'terminal', { accent: neon.rust });
	ctx.font = `400 22px ${mono}`;
	ctx.textBaseline = 'middle';
	task.terminal.slice(0, shown).forEach((line, row) => {
		ctx.fillStyle = line.startsWith('>') ? neon.orange : line.startsWith('$') ? colors.text : line.includes('✓') || line.includes('passed') ? colors.ok : colors.muted;
		ctx.fillText(line, 28, top + 32 + row * 36);
	});
}

function drawTree(canvas: HTMLCanvasElement, task: Task): void {
	const ctx = canvas.getContext('2d')!;
	const { width: w } = canvas;
	const top = drawWindow(ctx, w, canvas.height, 'explorer', { accent: neon.peach });
	ctx.font = `400 22px ${mono}`;
	ctx.textBaseline = 'middle';
	let folder = '';
	tree.forEach(([name, depth, isFolder], row) => {
		const y = top + 32 + row * 40;
		if (isFolder) {
			folder = name;
		}
		const active = (depth ? `${folder}/${name}` : name) === task.file;
		if (active) {
			roundRect(ctx, 16, y - 17, w - 32, 34, 8);
			ctx.fillStyle = 'rgba(252,85,14, 0.14)';
			ctx.fill();
		}
		ctx.fillStyle = isFolder ? colors.fn : active ? neon.orange : colors.muted;
		ctx.fillText(`${isFolder ? '▾ ' : '  '}${name}`, 28 + depth * 26, y);
	});
}

function canvasPanel(width: number, height: number, worldWidth: number) {
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	const texture = new CanvasTexture(canvas);
	texture.colorSpace = SRGBColorSpace;
	texture.anisotropy = 8;
	const mesh = new Mesh(new PlaneGeometry(worldWidth, worldWidth * height / width), new MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }));
	return { canvas, texture, mesh };
}

function glowTexture() {
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = 128;
	const ctx = canvas.getContext('2d')!;
	const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
	g.addColorStop(0, 'rgba(255,255,255,1)');
	g.addColorStop(0.3, 'rgba(255,255,255,0.45)');
	g.addColorStop(1, 'rgba(255,255,255,0)');
	ctx.fillStyle = g;
	ctx.fillRect(0, 0, 128, 128);
	return new CanvasTexture(canvas);
}

function symbolTexture(symbol: string): Texture {
	const canvas = document.createElement('canvas');
	canvas.width = 256;
	canvas.height = 128;
	const ctx = canvas.getContext('2d')!;
	ctx.font = `700 72px ${mono}`;
	ctx.textAlign = 'center';
	ctx.textBaseline = 'middle';
	ctx.shadowColor = '#ffffff';
	ctx.shadowBlur = 18;
	ctx.fillStyle = '#ffffff';
	ctx.fillText(symbol, 128, 66);
	const texture = new CanvasTexture(canvas);
	texture.colorSpace = SRGBColorSpace;
	return texture;
}

/**
 * Starts the scene. options: reducedMotion (a still picture), side ('right' to sit beside the headline, 'center' behind it).
 * Returns { setSide(side), dispose() }.
 */
export function startHeroScene(canvasElement: HTMLCanvasElement, { reducedMotion = false, side = 'right' }: { reducedMotion?: boolean; side?: HeroSide } = {}): HeroScene {
	const renderer = new WebGLRenderer({ canvas: canvasElement, antialias: true, alpha: true, powerPreference: 'low-power' });
	renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
	renderer.setClearColor(0x000000, 0);
	const scene = new Scene();
	const camera = new PerspectiveCamera(42, 2, 0.1, 200);
	camera.position.z = 13;
	const glow = glowTexture();

	// The workspace: the editor in the middle, the terminal in front on the left, the file tree in front on the right.
	const stack = new Group();
	scene.add(stack);
	const editor = canvasPanel(1000, 600, 6);
	const terminal = canvasPanel(640, 280, 3.5);
	const files = canvasPanel(340, 360, 1.85);
	editor.mesh.position.set(0, 0.35, 0);
	terminal.mesh.position.set(-1.9, -2.15, 0.9);
	files.mesh.position.set(2.15, -2.25, 0.55);
	const panels: [Mesh, number][] = [[files.mesh, 0.4], [editor.mesh, 0], [terminal.mesh, 1.3]];
	for (const [mesh] of panels) {
		mesh.userData.base = mesh.position.clone();
		stack.add(mesh);
	}
	// Soft colored light behind the windows.
	([[neon.orange, -1.2, 0.8, 7.5, 0.22], [neon.rust, 2, -1.2, 7, 0.22], [neon.peach, -2, -2.2, 4, 0.16]] as [string, number, number, number, number][]).forEach(([color, x, y, size, opacity]) => {
		const light = new Sprite(new SpriteMaterial({ map: glow, color, transparent: true, opacity, blending: AdditiveBlending, depthWrite: false }));
		light.position.set(x, y, -2);
		light.scale.setScalar(size);
		stack.add(light);
	});

	// Code symbols drifting up through the whole hero.
	const symbols = ['{ }', '</>', '=>', '( )', '[ ]', ';', '&&', '++', '!==', '::', '#', 'fn', '<T>', '/*'];
	const symbolTextures = symbols.map(symbolTexture);
	const tints = [neon.orange, neon.peach, neon.rust, neon.amber];
	const floaters = Array.from({ length: 42 }, (_, i) => {
		const sprite = new Sprite(new SpriteMaterial({
			map: symbolTextures[i % symbols.length], color: new Color(tints[i % tints.length]), transparent: true, opacity: 0.18 + Math.random() * 0.35,
			blending: AdditiveBlending, depthWrite: false,
		}));
		const size = 0.55 + Math.random() * 0.5;
		sprite.scale.set(size * 2, size, 1);
		sprite.position.set((Math.random() - 0.5) * 34, (Math.random() - 0.5) * 18, -2 - Math.random() * 12);
		scene.add(sprite);
		return { sprite, speed: 0.15 + Math.random() * 0.35, sway: Math.random() * Math.PI * 2 };
	});

	// Fine dust, rising slowly.
	const dustCount = 500;
	const dustPositions = new Float32Array(dustCount * 3);
	for (let i = 0; i < dustCount; i++) {
		dustPositions.set([(Math.random() - 0.5) * 60, (Math.random() - 0.5) * 30, -6 - Math.random() * 30], i * 3);
	}
	const dust = new Points(new BufferGeometry().setAttribute('position', new BufferAttribute(dustPositions, 3)),
		new PointsMaterial({ color: 0xbfd8ff, size: 0.09, map: glow, transparent: true, opacity: 0.55, depthWrite: false }));
	scene.add(dust);

	// The loop: type the task's code, run the tests a line at a time, hold, then on to the next task.
	const charsPerSecond = 46;
	const holdSeconds = 2.6;
	let taskIndex = 0;
	let phase: 'type' | 'run' | 'hold' = reducedMotion ? 'hold' : 'type';
	let phaseTime = 0;
	let typed = reducedMotion ? tasks[0].length : 0;
	let termShown = reducedMotion ? tasks[0].terminal.length : 1;
	let blink = 0;
	let drawnKey = '';
	function redraw(force: boolean) {
		const task = tasks[taskIndex];
		const done = phase !== 'type';
		const cursorOn = !reducedMotion && (phase === 'type' || blink % 1 < 0.55);
		const key = `${taskIndex}|${Math.floor(typed)}|${termShown}|${cursorOn}|${done}`;
		if (key === drawnKey && !force) {
			return;
		}
		if (force || !drawnKey.startsWith(`${taskIndex}|`)) {
			drawTree(files.canvas, task);
			files.texture.needsUpdate = true;
		}
		drawnKey = key;
		drawEditor(editor.canvas, task, Math.floor(typed), { cursorOn, done });
		editor.texture.needsUpdate = true;
		drawTerminal(terminal.canvas, task, termShown);
		terminal.texture.needsUpdate = true;
	}
	redraw(true);
	// The monospace font can arrive after the first draw.
	document.fonts?.ready.then(() => redraw(true)).catch(() => { });

	function step(dt: number) {
		blink += dt;
		phaseTime += dt;
		const task = tasks[taskIndex];
		if (phase === 'type') {
			typed = Math.min(task.length, typed + dt * charsPerSecond);
			if (typed >= task.length) {
				phase = 'run';
				phaseTime = 0;
				termShown = 2;
			}
		} else if (phase === 'run') {
			termShown = Math.min(task.terminal.length, 2 + Math.floor(phaseTime / 0.55));
			if (termShown >= task.terminal.length) {
				phase = 'hold';
				phaseTime = 0;
			}
		} else if (phaseTime > holdSeconds) {
			taskIndex = (taskIndex + 1) % tasks.length;
			phase = 'type';
			phaseTime = 0;
			typed = 0;
			termShown = 1;
		}
	}

	let currentSide: HeroSide = side;
	function layout() {
		const width = canvasElement.clientWidth || 1;
		const height = canvasElement.clientHeight || 1;
		renderer.setSize(width, height, false);
		camera.aspect = width / height;
		camera.updateProjectionMatrix();
		const visibleWidth = 2 * camera.position.z * Math.tan((camera.fov * Math.PI) / 360) * camera.aspect;
		stack.position.x = currentSide === 'right' ? visibleWidth * 0.255 : 0;
		stack.scale.setScalar(currentSide === 'right' ? Math.min(1, visibleWidth / 16) : Math.min(0.8, visibleWidth / 9));
	}
	const resizeObserver = new ResizeObserver(layout);
	resizeObserver.observe(canvasElement);
	layout();

	let visible = true;
	const visibility = new IntersectionObserver(entries => { visible = entries.some(e => e.isIntersecting); });
	visibility.observe(canvasElement);

	const pointer = { x: 0, y: 0 };
	const onPointer = (event: PointerEvent) => {
		pointer.x = (event.clientX / window.innerWidth - 0.5) * 2;
		pointer.y = (event.clientY / window.innerHeight - 0.5) * 2;
	};
	window.addEventListener('pointermove', onPointer, { passive: true });

	let last = performance.now();
	let time = 0;
	let raf = 0;
	function tick(now: number) {
		raf = requestAnimationFrame(tick);
		const dt = Math.min(0.05, (now - last) / 1000);
		last = now;
		if (!visible || document.hidden) {
			return;
		}
		const motion = reducedMotion ? 0 : 1;
		time += dt * motion;
		if (motion) {
			step(dt);
		}
		redraw(false);

		const ease = motion ? Math.min(1, dt * 2.5) : 1;
		const scroll = Math.min(1, window.scrollY / Math.max(1, canvasElement.clientHeight));
		stack.rotation.y += ((-0.3 + pointer.x * 0.12 * motion) - stack.rotation.y) * ease;
		stack.rotation.x += ((0.05 + (pointer.y * 0.08 + scroll * 0.25) * motion) - stack.rotation.x) * ease;
		stack.position.y = scroll * 2.2 * motion;
		for (const [mesh, offset] of panels) {
			mesh.position.y = mesh.userData.base.y + Math.sin(time * 0.8 + offset) * 0.08;
			mesh.position.z = mesh.userData.base.z + Math.sin(time * 0.5 + offset) * 0.06;
		}
		for (const f of floaters) {
			f.sprite.position.y += dt * f.speed * motion;
			f.sprite.position.x += Math.sin(time * 0.6 + f.sway) * dt * 0.08 * motion;
			if (f.sprite.position.y > 10) {
				f.sprite.position.y = -10;
			}
		}
		dust.position.y = (time * 0.12) % 4;
		camera.position.x += ((pointer.x * 0.7 * motion) - camera.position.x) * Math.min(1, dt * 2);
		camera.position.y += ((-pointer.y * 0.35 * motion) - camera.position.y) * Math.min(1, dt * 2);
		camera.lookAt(0, 0, 0);
		renderer.render(scene, camera);
	}
	raf = requestAnimationFrame(tick);

	return {
		setSide(next: HeroSide) {
			currentSide = next;
			layout();
		},
		dispose() {
			cancelAnimationFrame(raf);
			window.removeEventListener('pointermove', onPointer);
			resizeObserver.disconnect();
			visibility.disconnect();
			scene.traverse((object: Object3D) => {
				const o = object as Object3D & { isSprite?: boolean; geometry?: { dispose(): void }; material?: Material & { map?: Texture | null } };
				if (!o.isSprite) {
					o.geometry?.dispose(); // Sprites share one geometry inside three.js.
				}
				o.material?.map?.dispose();
				o.material?.dispose();
			});
			glow.dispose();
			renderer.dispose();
		},
	};
}
