// A generated avatar: a left-right mirrored 5x5 pattern and a hue, both taken from a hash of the user's email
// (or name), so the same person always gets the same picture. Keep in step with identicon() in
// server/api-server/src/web/lib/core.ts, so the sidebar and the web pages show the same avatar.

const SVG = 'http://www.w3.org/2000/svg';

export function identiconSvg(user: { name?: string; email?: string }, label: string): SVGSVGElement {
	const key = (user.email || user.name || '?').trim().toLowerCase();
	// FNV-1a, then a murmur-style finalizer so neighbouring keys spread over all bits.
	let h = 0x811c9dc5;
	for (let i = 0; i < key.length; i++) {
		h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
	}
	h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
	h = (h ^ (h >>> 16)) >>> 0;

	const cells: [number, number][] = [];
	// 15 bits for the left three columns; columns 3 and 4 mirror 1 and 0.
	for (let col = 0; col < 3; col++) {
		for (let row = 0; row < 5; row++) {
			if ((h >>> (col * 5 + row)) & 1) {
				cells.push([col, row]);
				if (col < 2) {
					cells.push([4 - col, row]);
				}
			}
		}
	}
	if (cells.length === 0) {
		cells.push([2, 2]);
	}
	const hue = (h >>> 15) % 360;

	const svg = document.createElementNS(SVG, 'svg');
	svg.setAttribute('viewBox', '-1 -1 7 7');
	svg.setAttribute('shape-rendering', 'crispEdges');
	svg.setAttribute('role', 'img');
	svg.setAttribute('aria-label', label);
	svg.style.background = `hsl(${hue} 60% 92%)`;
	for (const [x, y] of cells) {
		const rect = document.createElementNS(SVG, 'rect');
		rect.setAttribute('x', String(x));
		rect.setAttribute('y', String(y));
		rect.setAttribute('width', '1');
		rect.setAttribute('height', '1');
		rect.setAttribute('fill', `hsl(${hue} 62% 48%)`);
		svg.append(rect);
	}
	return svg;
}
