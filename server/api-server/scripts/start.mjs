// Starts the built Nexora API server (the Next.js standalone server in .next/standalone) on NEXORA_API_HOST and
// NEXORA_API_PORT, 127.0.0.1:8679 by default. Needs only Node: no npm install, no network.
// Build it first with `npm run build`.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = join(import.meta.dirname, '..');
// The standalone server changes its working folder to .next/standalone: keep nexora.vsix in api-server/data.
process.env.NEXORA_DATA_DIR ||= join(root, 'data');
// The AI server the API server starts when it is not running (see src/server/aiAutostart.ts).
process.env.NEXORA_AI_SERVER_DIR ||= join(root, '..', 'ai-server');

// Account commands (create-user, make-admin, set-password, import-sqlite) work here too, as with the old server.
if (['create-user', 'make-admin', 'set-password', 'import-sqlite'].includes(process.argv[2])) {
	await import(pathToFileURL(join(root, 'src', 'server', 'cli.ts')).href);
	process.exit();
}

const server = join(root, '.next', 'standalone', 'server.js');
if (!existsSync(server)) {
	console.error('The Nexora API server is not built. Run "npm install" and "npm run build" in server/api-server once.');
	process.exit(1);
}

process.env.NODE_ENV = 'production';
process.env.HOSTNAME = process.env.NEXORA_API_HOST || '127.0.0.1';
process.env.PORT = process.env.NEXORA_API_PORT || '8679';
process.env.NEXT_TELEMETRY_DISABLED = '1';

await import(pathToFileURL(server).href);
