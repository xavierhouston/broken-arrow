/** Exact-match text replacement used by the edit_file tool. No VS Code dependencies. */

export type EditResult = { ok: true; content: string } | { ok: false; error: string };

/**
 * Replaces the single occurrence of `oldText` in `content` with `newText`.
 * Models write `\n` line endings; when the file uses `\r\n`, both texts are converted to match.
 */
export function applyEdit(content: string, oldText: string, newText: string, replaceAll = false): EditResult {
	if (oldText === '') {
		return { ok: false, error: 'old_string is empty. To create a file or replace all of it, use write_file.' };
	}
	if (oldText === newText) {
		return { ok: false, error: 'old_string and new_string are the same, so there is nothing to change.' };
	}

	let search = oldText;
	let replacement = newText;
	if (!content.includes(search) && content.includes('\r\n')) {
		search = toCrlf(oldText);
		replacement = toCrlf(newText);
	}

	const count = countOccurrences(content, search);
	if (count === 0) {
		return { ok: false, error: 'old_string was not found in the file. Read the file again and copy the text exactly, including whitespace and indentation.' };
	}
	if (count > 1 && !replaceAll) {
		return { ok: false, error: `old_string occurs ${count} times. Include more surrounding lines so it matches exactly once, or set replace_all.` };
	}
	return { ok: true, content: content.split(search).join(replacement) };
}

function toCrlf(text: string): string {
	return text.replace(/\r?\n/g, '\r\n');
}

function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) {
		count++;
	}
	return count;
}

/** Formats file text with 1-based line numbers, the way read_file returns it. */
export function withLineNumbers(text: string, firstLine = 1): string {
	const lines = text.split(/\r?\n/);
	const width = String(firstLine + lines.length - 1).length;
	return lines.map((line, i) => `${String(firstLine + i).padStart(width)}\t${line}`).join('\n');
}

export interface DiffLine {
	/** ' ' unchanged, '+' added, '-' removed, '…' skipped lines. */
	readonly kind: ' ' | '+' | '-' | '…';
	readonly text: string;
	/** Line number in the new text (old text for removed lines). */
	readonly line?: number;
}

/** A short line diff for showing an edit in the chat: changed lines with a little context around them. */
export function compactDiff(original: string, proposed: string, context = 2, maxLines = 120): DiffLine[] {
	const a = original.split(/\r?\n/);
	const b = proposed.split(/\r?\n/);
	if (original === '') {
		a.length = 0;
	}
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
		prefix++;
	}
	let suffix = 0;
	while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
		suffix++;
	}
	const midA = a.slice(prefix, a.length - suffix);
	const midB = b.slice(prefix, b.length - suffix);

	// Full list of lines with their kind, then cut down to the changes and their context.
	const all: { kind: ' ' | '+' | '-'; text: string; oldLine: number; newLine: number }[] = [];
	for (let i = 0; i < prefix; i++) {
		all.push({ kind: ' ', text: a[i], oldLine: i + 1, newLine: i + 1 });
	}
	let oldLine = prefix + 1;
	let newLine = prefix + 1;
	for (const [kind, text] of diffMiddle(midA, midB)) {
		all.push({ kind, text, oldLine, newLine });
		if (kind !== '+') { oldLine++; }
		if (kind !== '-') { newLine++; }
	}
	for (let i = 0; i < suffix; i++) {
		all.push({ kind: ' ', text: a[a.length - suffix + i], oldLine: oldLine + i, newLine: newLine + i });
	}

	const keep = all.map(() => false);
	all.forEach((entry, i) => {
		if (entry.kind !== ' ') {
			for (let j = Math.max(0, i - context); j <= Math.min(all.length - 1, i + context); j++) {
				keep[j] = true;
			}
		}
	});
	const out: DiffLine[] = [];
	let skipping = false;
	for (let i = 0; i < all.length; i++) {
		if (!keep[i]) {
			skipping = true;
			continue;
		}
		if (skipping && out.length) {
			out.push({ kind: '…', text: '' });
		}
		skipping = false;
		const entry = all[i];
		out.push({ kind: entry.kind, text: entry.text, line: entry.kind === '-' ? entry.oldLine : entry.newLine });
		if (out.length >= maxLines) {
			if (i < all.length - 1) {
				out.push({ kind: '…', text: '' });
			}
			break;
		}
	}
	return out;
}

/** Line diff of the changed middle part: LCS when small enough, else all removed then all added. */
function diffMiddle(a: string[], b: string[]): [' ' | '+' | '-', string][] {
	if (a.length * b.length > 250_000) {
		return [...a.map(t => ['-', t] as [' ' | '+' | '-', string]), ...b.map(t => ['+', t] as [' ' | '+' | '-', string])];
	}
	const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
		}
	}
	const out: [' ' | '+' | '-', string][] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			out.push([' ', a[i++]]);
			j++;
		} else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
			out.push(['-', a[i++]]);
		} else {
			out.push(['+', b[j++]]);
		}
	}
	while (i < a.length) { out.push(['-', a[i++]]); }
	while (j < b.length) { out.push(['+', b[j++]]); }
	return out;
}
