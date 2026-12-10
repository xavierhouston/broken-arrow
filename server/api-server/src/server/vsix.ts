/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Nexora. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Reads the identity of a VS Code extension package (.vsix): its id and version, from the extension/package.json
 * inside it. A .vsix is a zip file; this reads its central directory and the one entry it needs, so the server can
 * tell the extension which version it offers without anyone typing the version in.
 */

import { readFileSync, statSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

export interface VsixIdentity {
	/** publisher.name, the id VS Code knows the extension by. */
	readonly id: string;
	readonly version: string;
}

const endOfCentralDirectory = 0x06054b50;
const centralDirectoryEntry = 0x02014b50;
const localFileHeader = 0x04034b50;
const manifestPath = 'extension/package.json';

/** The id and version in a .vsix, or undefined when it is not a readable extension package. */
export function readVsixIdentity(zip: Buffer): VsixIdentity | undefined {
	try {
		const manifest = readEntry(zip, manifestPath);
		if (!manifest) {
			return undefined;
		}
		const pkg = JSON.parse(manifest.toString('utf8')) as { publisher?: unknown; name?: unknown; version?: unknown };
		if (typeof pkg.publisher !== 'string' || typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
			return undefined;
		}
		return { id: `${pkg.publisher}.${pkg.name}`.toLowerCase(), version: pkg.version };
	} catch {
		return undefined;
	}
}

/** The contents of one file in a zip, or undefined when the zip has no such file. Throws on a damaged zip. */
function readEntry(zip: Buffer, name: string): Buffer | undefined {
	// The end record is the last 22 bytes, plus a comment of up to 64 KiB.
	let end = -1;
	for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
		if (zip.readUInt32LE(i) === endOfCentralDirectory) {
			end = i;
			break;
		}
	}
	if (end < 0) {
		throw new Error('not a zip file');
	}
	const entries = zip.readUInt16LE(end + 10);
	let at = zip.readUInt32LE(end + 16);
	for (let n = 0; n < entries; n++) {
		if (zip.readUInt32LE(at) !== centralDirectoryEntry) {
			throw new Error('damaged zip directory');
		}
		const method = zip.readUInt16LE(at + 10);
		const compressedSize = zip.readUInt32LE(at + 20);
		const nameLength = zip.readUInt16LE(at + 28);
		const extraLength = zip.readUInt16LE(at + 30);
		const commentLength = zip.readUInt16LE(at + 32);
		const localOffset = zip.readUInt32LE(at + 42);
		const entryName = zip.toString('utf8', at + 46, at + 46 + nameLength);
		if (entryName === name) {
			if (zip.readUInt32LE(localOffset) !== localFileHeader) {
				throw new Error('damaged zip entry');
			}
			const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
			const data = zip.subarray(start, start + compressedSize);
			if (method === 0) {
				return data;
			}
			if (method === 8) {
				return inflateRawSync(data);
			}
			throw new Error(`unsupported zip compression ${method}`);
		}
		at += 46 + nameLength + extraLength + commentLength;
	}
	return undefined;
}

/** Reads a .vsix's identity again only when the file changes, so asking often costs a stat. */
export class VsixReader {
	private cached: { key: string; identity: VsixIdentity | undefined } | undefined;
	private readonly file: string;

	constructor(file: string) {
		this.file = file;
	}

	identity(): VsixIdentity | undefined {
		try {
			const stat = statSync(this.file);
			const key = `${stat.size}:${stat.mtimeMs}`;
			if (this.cached?.key !== key) {
				this.cached = { key, identity: readVsixIdentity(readFileSync(this.file)) };
			}
			return this.cached.identity;
		} catch {
			return undefined;
		}
	}
}
