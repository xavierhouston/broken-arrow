/** Comparing extension versions (semver: 1.2.3, 1.2.3-beta.1). No VS Code dependencies. */

/** Negative when a is older than b, 0 when the same, positive when newer. Undefined when either is not a version. */
export function compareVersions(a: string, b: string): number | undefined {
	const left = parse(a);
	const right = parse(b);
	if (!left || !right) {
		return undefined;
	}
	for (let i = 0; i < 3; i++) {
		if (left.core[i] !== right.core[i]) {
			return left.core[i] - right.core[i];
		}
	}
	// 1.2.3-beta comes before 1.2.3.
	if (!left.pre.length || !right.pre.length) {
		return right.pre.length - left.pre.length;
	}
	for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
		const x = left.pre[i];
		const y = right.pre[i];
		if (x === undefined || y === undefined) {
			return x === undefined ? -1 : 1;
		}
		if (x !== y) {
			const nx = /^\d+$/.test(x) ? Number(x) : undefined;
			const ny = /^\d+$/.test(y) ? Number(y) : undefined;
			if (nx !== undefined && ny !== undefined) {
				return nx - ny;
			}
			// Numbers sort before words.
			return nx !== undefined ? -1 : ny !== undefined ? 1 : x < y ? -1 : 1;
		}
	}
	return 0;
}

/** Whether `candidate` is a newer version than `current`. False when either is not a version. */
export function isNewer(candidate: string, current: string): boolean {
	return (compareVersions(candidate, current) ?? 0) > 0;
}

function parse(version: string): { core: number[]; pre: string[] } | undefined {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim());
	if (!match) {
		return undefined;
	}
	return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4]?.split('.') ?? [] };
}
