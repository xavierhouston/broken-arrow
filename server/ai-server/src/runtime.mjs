/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const serverExe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';

/**
 * @typedef {object} Runtime
 * @property {string} serverPath  Absolute path to the llama-server executable.
 * @property {string[]} libraryDirs Directories that must be on the library search path (CUDA DLLs).
 * @property {string} source       Where the runtime was found, for diagnostics.
 */

/**
 * Finds a llama.cpp server build, preferring CUDA. Order:
 *   1. `engine.runtimeDir` from the config (or NEXORA_RUNTIME_DIR).
 *   2. `nexora-server/runtime/` next to this package (for a bundled runtime).
 *   3. The newest CUDA llama.cpp backend that LM Studio has installed.
 *   4. `llama-server` on PATH.
 * @returns {Runtime}
 */
export function findRuntime(engineConfig, packageRoot) {
	if (engineConfig.runtimeDir) {
		const serverPath = join(engineConfig.runtimeDir, serverExe);
		if (!existsSync(serverPath)) {
			throw new Error(`engine.runtimeDir is set to ${engineConfig.runtimeDir}, but ${serverExe} is not there.`);
		}
		return { serverPath, libraryDirs: compact([engineConfig.runtimeDir, engineConfig.vendorDir]), source: 'config' };
	}

	const bundled = join(packageRoot, 'runtime');
	if (existsSync(join(bundled, serverExe))) {
		return { serverPath: join(bundled, serverExe), libraryDirs: [bundled], source: 'bundled' };
	}

	const lmStudio = findLmStudioCudaBackend();
	if (lmStudio) {
		return lmStudio;
	}

	return { serverPath: serverExe, libraryDirs: [], source: 'PATH' };
}

function findLmStudioCudaBackend() {
	const backends = join(homedir(), '.lmstudio', 'extensions', 'backends');
	if (!existsSync(backends)) {
		return undefined;
	}
	const names = readdirSync(backends);
	const platform = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';

	const backend = names
		.filter(name => name.startsWith(`llama.cpp-${platform}-`) && name.includes('nvidia-cuda'))
		.filter(name => existsSync(join(backends, name, serverExe)))
		.sort(compareVersionSuffix)
		.at(-1);
	if (!backend) {
		return undefined;
	}

	// The CUDA libraries (cuBLAS, cudart) ship in a separate vendor folder.
	const vendorRoot = join(backends, 'vendor');
	const vendor = existsSync(vendorRoot)
		? readdirSync(vendorRoot).filter(name => name.startsWith(`${platform}-llama-cuda-vendor`)).sort(compareVersionSuffix).at(-1)
		: undefined;

	return {
		serverPath: join(backends, backend, serverExe),
		libraryDirs: compact([join(backends, backend), vendor && join(vendorRoot, vendor)]),
		source: `LM Studio (${backend})`,
	};
}

/** Orders names like `foo-2.84.0` < `foo-2.86.1` and `vendor-v2` < `vendor-v10`. */
function compareVersionSuffix(a, b) {
	const parse = s => (s.match(/\d+/g) ?? []).map(Number);
	const va = parse(a), vb = parse(b);
	for (let i = 0; i < Math.max(va.length, vb.length); i++) {
		const d = (va[i] ?? 0) - (vb[i] ?? 0);
		if (d !== 0) {
			return d;
		}
	}
	return a.localeCompare(b);
}

function compact(list) {
	return list.filter(Boolean);
}
