// After `next build`: completes the standalone server in .next/standalone with the files it serves itself
// (public/ and the built pages' assets in .next/static), so that folder runs with Node alone. Run by `npm run build`.

import { cpSync, existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const standalone = join(root, '.next', 'standalone');
if (!existsSync(join(standalone, 'server.js'))) {
	console.error('No .next/standalone/server.js: run next build first (next.config.ts sets output: standalone).');
	process.exit(1);
}
for (const [from, to] of [['public', 'public'], [join('.next', 'static'), join('.next', 'static')]]) {
	rmSync(join(standalone, to), { recursive: true, force: true });
	cpSync(join(root, from), join(standalone, to), { recursive: true });
}
// The build may copy a .env it found; settings come from the environment when the server starts (server/.env).
rmSync(join(standalone, '.env'), { force: true });
// nexora.vsix and any old nexora.db never go with the build: they stay in api-server/data (NEXORA_DATA_DIR) or the Docker volume.
rmSync(join(standalone, 'data'), { recursive: true, force: true });
// Packages kept outside the bundle (mysql2) are reached through links in .next/node_modules. On Windows these hold an
// absolute path (g:/...), which is nowhere in the Docker image or on another machine: put real copies in their place.
const links = join(standalone, '.next', 'node_modules');
for (const name of existsSync(links) ? readdirSync(links) : []) {
	const link = join(links, name);
	if (lstatSync(link).isSymbolicLink()) {
		const target = realpathSync(link);
		rmSync(link, { recursive: true, force: true });
		cpSync(target, link, { recursive: true, dereference: true });
	}
}
console.log('Standalone server ready: .next/standalone (start it with npm start).');
