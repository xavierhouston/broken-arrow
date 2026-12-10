/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @typedef {object} ModelSettings
 * @property {string} file              GGUF path, absolute or relative to `modelsDir`.
 * @property {number} [contextSize]     Context window in tokens (llama-server `-c`).
 * @property {number|'auto'} [gpuLayers] Layers to place in VRAM. `auto` lets llama.cpp fit to free memory.
 * @property {boolean} [cpuMoe]         Keep MoE expert weights in system RAM (attention stays on GPU).
 * @property {number} [nCpuMoe]         Keep expert weights of only the first N layers in RAM.
 * @property {boolean} [toolCalling]
 * @property {number} [maxOutputTokens]
 * @property {string[]} [extraArgs]     Extra llama-server arguments, passed through verbatim.
 */

/**
 * @typedef {object} ResolvedModel
 * @property {string} id
 * @property {string} path
 * @property {number} sizeBytes
 * @property {boolean} configured
 * @property {ModelSettings} settings
 */

const defaults = {
	host: '127.0.0.1',
	port: 8680,
	engine: { runtimeDir: null, vendorDir: null, port: 8678, threads: 0, startupTimeoutSeconds: 600 },
	modelsDir: null,
	defaultModel: null,
	models: {},
};

/** Default settings for a model found on disk but not listed in the config. */
const scannedModelSettings = { contextSize: 8192, gpuLayers: 'auto', toolCalling: true, maxOutputTokens: 4096 };

export function loadConfig(configPath = process.env.NEXORA_CONFIG || join(packageRoot, 'nexora.config.json')) {
	const raw = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
	const config = { ...defaults, ...raw, engine: { ...defaults.engine, ...raw.engine }, models: { ...raw.models } };

	if (process.env.NEXORA_MODELS_DIR) { config.modelsDir = process.env.NEXORA_MODELS_DIR; }
	if (process.env.NEXORA_DEFAULT_MODEL) { config.defaultModel = process.env.NEXORA_DEFAULT_MODEL; }
	if (process.env.NEXORA_HOST) { config.host = process.env.NEXORA_HOST; }
	if (process.env.NEXORA_PORT) { config.port = Number(process.env.NEXORA_PORT); }
	if (process.env.NEXORA_RUNTIME_DIR) { config.engine.runtimeDir = process.env.NEXORA_RUNTIME_DIR; }

	config.configPath = configPath;
	return config;
}

/** Lists every usable GGUF model: the configured ones first, then any others found under `modelsDir`. */
export function discoverModels(config) {
	/** @type {Map<string, ResolvedModel>} */
	const models = new Map();
	const seenPaths = new Set();

	for (const [id, settings] of Object.entries(config.models)) {
		const path = resolveModelPath(config, settings.file);
		if (!existsSync(path)) {
			continue;
		}
		models.set(id, { id, path, sizeBytes: statSync(path).size, configured: true, settings });
		seenPaths.add(normalize(path));
	}

	if (config.modelsDir && existsSync(config.modelsDir)) {
		for (const path of findGgufFiles(config.modelsDir, 4)) {
			if (seenPaths.has(normalize(path))) {
				continue;
			}
			let id = basename(path, '.gguf').toLowerCase();
			for (let n = 2; models.has(id); n++) {
				id = `${basename(path, '.gguf').toLowerCase()}-${n}`;
			}
			models.set(id, {
				id,
				path,
				sizeBytes: statSync(path).size,
				configured: false,
				settings: { file: relative(config.modelsDir, path), ...scannedModelSettings },
			});
		}
	}
	return models;
}

/** Whether a model keeps its MoE expert weights in system RAM. */
export function usesExpertOffload(settings) {
	return !!(settings.cpuMoe || settings.nCpuMoe);
}

/**
 * Settings with MoE expert offload turned on or off. On: every layer goes to the GPU except the expert weights, which
 * stay in RAM. Off: no expert offload; llama.cpp splits whole layers between GPU and RAM itself (`gpuLayers: 'auto'`),
 * since a fixed "all layers on the GPU" only fits when the experts are not there.
 */
export function withExpertOffload(settings, enabled) {
	const { cpuMoe, nCpuMoe, ...rest } = settings;
	if (enabled) {
		return { ...rest, gpuLayers: 99, cpuMoe: true };
	}
	return usesExpertOffload(settings) ? { ...rest, gpuLayers: 'auto' } : rest;
}

function resolveModelPath(config, file) {
	return isAbsolute(file) || !config.modelsDir ? resolve(file) : resolve(config.modelsDir, file);
}

function normalize(path) {
	return resolve(path).toLowerCase();
}

/** Multimodal projector files are loaded alongside a model, never on their own. */
function isProjector(name) {
	return /^mmproj/i.test(name);
}

function* findGgufFiles(dir, depth) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory() && depth > 0) {
			yield* findGgufFiles(full, depth - 1);
		} else if (entry.isFile() && /\.gguf$/i.test(entry.name) && !isProjector(entry.name)) {
			yield full;
		}
	}
}
