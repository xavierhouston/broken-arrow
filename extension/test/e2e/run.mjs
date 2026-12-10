// Runs test/e2e/suite.ts inside a downloaded VS Code, on a fresh scratch workspace.
// Needs the Nexora AI server and API server running.
import { runTests } from '@vscode/test-electron';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const suite = join(root, 'dist-test', 'suite.js');
await build({ entryPoints: [join(root, 'test/e2e/suite.ts')], outfile: suite, bundle: true, platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'], logLevel: 'warning' });

const workspace = mkdtempSync(join(tmpdir(), 'nexora-e2e-'));
try {
	await runTests({
		extensionDevelopmentPath: root,
		extensionTestsPath: suite,
		launchArgs: [workspace, '--disable-extensions', '--skip-welcome', '--skip-release-notes'],
	});
} finally {
	rmSync(workspace, { recursive: true, force: true });
}
