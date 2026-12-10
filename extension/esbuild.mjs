import { context } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const shared = {
	bundle: true,
	minify: production,
	sourcemap: !production,
	logLevel: 'info',
};

const builds = [
	// Extension host code.
	{ ...shared, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] },
	// Chat panel code, runs in the webview.
	{ ...shared, entryPoints: ['webview/main.ts'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife', target: 'es2022' },
	// Side bar sections: Server & Usage, Session Manager.
	{ ...shared, entryPoints: ['webview/sessions.ts'], outfile: 'dist/sessions.js', platform: 'browser', format: 'iife', target: 'es2022' },
];

await mkdir('dist', { recursive: true });
await copyFile('webview/style.css', 'dist/webview.css');
await copyFile('webview/sessions.css', 'dist/sessions.css');

const contexts = await Promise.all(builds.map(options => context(options)));
if (watch) {
	await Promise.all(contexts.map(ctx => ctx.watch()));
} else {
	await Promise.all(contexts.map(ctx => ctx.rebuild()));
	await Promise.all(contexts.map(ctx => ctx.dispose()));
}
