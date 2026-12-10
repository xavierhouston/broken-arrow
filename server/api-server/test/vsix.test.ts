import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readVsixIdentity } from '../src/server/vsix.ts';
import { makeZip } from './helpers.ts';

const pkg = JSON.stringify({ publisher: 'Nexora', name: 'nexora', version: '1.4.2' });

describe('readVsixIdentity', () => {
	it('reads the id and version from a deflated or stored package.json', () => {
		const files = { '[Content_Types].xml': '<Types/>', 'extension.vsixmanifest': '<x/>', 'extension/package.json': pkg, 'extension/dist/extension.js': 'x'.repeat(5000) };
		assert.deepEqual(readVsixIdentity(makeZip(files)), { id: 'nexora.nexora', version: '1.4.2' });
		assert.deepEqual(readVsixIdentity(makeZip(files, { store: true, comment: 'made by a test' })), { id: 'nexora.nexora', version: '1.4.2' });
	});

	it('gives undefined for something that is not an extension package', () => {
		assert.equal(readVsixIdentity(Buffer.from('PK fake vsix')), undefined);
		assert.equal(readVsixIdentity(makeZip({ 'readme.txt': 'hi' })), undefined);
		assert.equal(readVsixIdentity(makeZip({ 'extension/package.json': '{"name":"nexora"}' })), undefined);
	});
});
