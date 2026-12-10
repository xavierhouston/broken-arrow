import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { aiServerDir, autostartProblem } from '../src/server/aiAutostart.ts';

const dir = resolve(import.meta.dirname, '..', '..', 'ai-server');

describe('AI server autostart', () => {
	it('starts a local AI server by default', () => {
		assert.equal(autostartProblem({}, 'http://127.0.0.1:8681', dir), undefined);
		assert.equal(autostartProblem({}, 'http://localhost:8681', dir), undefined);
	});

	it('leaves it alone when turned off, on another machine, or not there', () => {
		assert.match(autostartProblem({ NEXORA_AI_AUTOSTART: '0' }, 'http://127.0.0.1:8681', dir)!, /NEXORA_AI_AUTOSTART=0/);
		assert.match(autostartProblem({}, 'http://host.docker.internal:8681', dir)!, /another machine/);
		assert.match(autostartProblem({}, 'http://127.0.0.1:8681', join(dir, 'missing'))!, /no AI server/);
	});

	it('finds the ai-server folder from NEXORA_AI_SERVER_DIR', () => {
		assert.equal(aiServerDir({ NEXORA_AI_SERVER_DIR: dir }), dir);
	});
});
