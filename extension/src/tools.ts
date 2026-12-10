/** The agent's tools: what the model can do in the workspace. */

import { spawn } from 'node:child_process';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ToolDefinition } from './client.ts';
import { applyEdit, withLineNumbers } from './edits.ts';
import { memoryTypes, parseMemoryInput, type MemoryStore } from './memory.ts';
import type { TodoItem } from './protocol.ts';
import { formatTodos, parseTodos, todoSummary, unfinished } from './todos.ts';

const excludeGlob = '**/{node_modules,.git,dist,out,build,.next,.venv,venv,__pycache__,target}/**';
const maxReadLines = 300;
const maxReadChars = 24_000;
const maxCommandOutput = 8_000;

export interface ApprovalRequest {
	readonly kind: 'edit' | 'command';
	/** For commands: the command line. */
	readonly command?: string;
	/** For edits: the file and its text before and after, for the diff view. */
	readonly file?: string;
	readonly original?: string;
	readonly proposed?: string;
	/** Set when auto mode stopped to ask: why the action needs the user. */
	readonly risk?: string;
}

export interface ToolContext {
	readonly root: vscode.Uri;
	readonly signal: AbortSignal;
	readonly commandTimeoutMs: number;
	/** Persistent memory for this workspace; memory tools fail without it. */
	readonly memory?: MemoryStore;
	/** Resolves true when the user allows the action (or it is auto-approved). */
	approve(request: ApprovalRequest): Promise<boolean>;
}

export interface ToolResult {
	/** Sent back to the model. */
	readonly output: string;
	/** Shorter text for the chat card; defaults to `output`. */
	readonly preview?: string;
	readonly isError?: boolean;
	/** Set by todo_write: the new task list. */
	readonly todos?: TodoItem[];
}

interface Tool {
	readonly definition: ToolDefinition;
	/** Short verb for the chat line, e.g. "Read". */
	readonly verb: string;
	/** True when the tool cannot change the workspace; only these are offered in plan mode. */
	readonly readOnly: boolean;
	/** Needs the memory store; left out when memory is off. */
	readonly memory?: boolean;
	/** What the call acts on, for the chat line. */
	target(args: any): string;
	/** Workspace-relative file the call is about, if any. */
	file?(args: any): string | undefined;
	run(args: any, context: ToolContext): Promise<ToolResult>;
}

class ToolError extends Error { }

function define(name: string, description: string, properties: Record<string, object>, required: string[]): ToolDefinition {
	return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

/** Resolves a model-supplied path and refuses anything outside the workspace. */
export function resolveInWorkspace(root: vscode.Uri, file: string): vscode.Uri {
	if (typeof file !== 'string' || !file.trim()) {
		throw new ToolError('path is required.');
	}
	const rootPath = root.fsPath;
	const absolute = path.resolve(rootPath, file.trim());
	const relative = path.relative(rootPath, absolute);
	if (relative.startsWith('..') || path.isAbsolute(relative)) {
		throw new ToolError(`${file} is outside the workspace folder ${rootPath}.`);
	}
	return vscode.Uri.file(absolute);
}

function relativePath(root: vscode.Uri, uri: vscode.Uri): string {
	return path.relative(root.fsPath, uri.fsPath).split(path.sep).join('/');
}

async function exists(uri: vscode.Uri): Promise<boolean> {
	try {
		await vscode.workspace.fs.stat(uri);
		return true;
	} catch {
		return false;
	}
}

/** Reads a file through VS Code, so unsaved editor changes are included. */
async function readText(uri: vscode.Uri): Promise<string> {
	try {
		return (await vscode.workspace.openTextDocument(uri)).getText();
	} catch {
		throw new ToolError(`Cannot read ${uri.fsPath}: it does not exist or is not a text file.`);
	}
}

/** Replaces a file's text through the editor, so the change can be undone, then saves it. */
async function writeText(uri: vscode.Uri, text: string): Promise<void> {
	if (await exists(uri)) {
		const document = await vscode.workspace.openTextDocument(uri);
		const edit = new vscode.WorkspaceEdit();
		edit.replace(uri, new vscode.Range(0, 0, document.lineCount, 0), text);
		if (!await vscode.workspace.applyEdit(edit)) {
			throw new ToolError(`VS Code refused the edit to ${uri.fsPath}.`);
		}
		await document.save();
	} else {
		await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
		await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
	}
}

function lineDelta(before: string, after: string): string {
	const a = before ? before.split('\n').length : 0;
	const b = after.split('\n').length;
	return b >= a ? `+${b - a} lines` : `-${a - b} lines`;
}

function truncateMiddle(text: string, max: number): string {
	if (text.length <= max) {
		return text;
	}
	const head = Math.floor(max * 0.25);
	return `${text.slice(0, head)}\n… [${text.length - max} characters omitted] …\n${text.slice(text.length - (max - head))}`;
}

const listFiles: Tool = {
	definition: define('list_files', 'List files in the workspace that match a glob pattern. Paths are relative to the workspace root. Dependency and build folders are skipped.', {
		pattern: { type: 'string', description: 'Glob, e.g. "src/**/*.ts". Default "**/*".' },
	}, []),
	verb: 'List',
	readOnly: true,
	target: args => args.pattern || '**/*',
	async run(args, context) {
		const pattern = typeof args.pattern === 'string' && args.pattern ? args.pattern : '**/*';
		const limit = 300;
		const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(context.root, pattern), excludeGlob, limit + 1);
		const files = uris.map(uri => relativePath(context.root, uri)).sort();
		if (files.length === 0) {
			return { output: `No files match ${pattern}.` };
		}
		const shown = files.slice(0, limit);
		const more = files.length > limit ? `\n… more files not shown; use a narrower pattern.` : '';
		return { output: shown.join('\n') + more, preview: `${shown.length}${more ? '+' : ''} files` };
	},
};

const readFile: Tool = {
	definition: define('read_file', `Read a text file. Lines are numbered. At most ${maxReadLines} lines are returned per call; use start_line and end_line to read other parts of long files.`, {
		path: { type: 'string', description: 'File path, relative to the workspace root.' },
		start_line: { type: 'number', description: 'First line to read, from 1.' },
		end_line: { type: 'number', description: 'Last line to read, inclusive.' },
	}, ['path']),
	verb: 'Read',
	readOnly: true,
	target: args => `${args.path}${args.start_line ? `:${args.start_line}-${args.end_line ?? ''}` : ''}`,
	file: args => args.path,
	async run(args, context) {
		const uri = resolveInWorkspace(context.root, args.path);
		const lines = (await readText(uri)).split(/\r?\n/);
		const start = Math.max(1, Math.floor(Number(args.start_line) || 1));
		const requestedEnd = Math.floor(Number(args.end_line) || lines.length);
		const end = Math.min(lines.length, requestedEnd, start + maxReadLines - 1);
		let text = withLineNumbers(lines.slice(start - 1, end).join('\n'), start);
		if (text.length > maxReadChars) {
			text = text.slice(0, maxReadChars) + '\n… [cut: line too long]';
		}
		const note = end < lines.length ? `\n\n(Showing lines ${start}-${end} of ${lines.length}. Read more with start_line=${end + 1}.)` : '';
		return { output: text + note, preview: `${end - start + 1} of ${lines.length} lines` };
	},
};

const searchFiles: Tool = {
	definition: define('search', 'Search file contents in the workspace. Returns matching lines as path:line: text.', {
		query: { type: 'string', description: 'Text to find, or a regular expression when is_regex is true.' },
		is_regex: { type: 'boolean', description: 'Treat query as a JavaScript regular expression.' },
		include: { type: 'string', description: 'Glob of files to search, e.g. "**/*.py". Default all files.' },
	}, ['query']),
	verb: 'Search',
	readOnly: true,
	target: args => `"${args.query}"${args.include ? ` in ${args.include}` : ''}`,
	async run(args, context) {
		if (typeof args.query !== 'string' || !args.query) {
			throw new ToolError('query is required.');
		}
		let matcher: RegExp;
		try {
			matcher = args.is_regex ? new RegExp(args.query, 'i') : new RegExp(args.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
		} catch (err) {
			throw new ToolError(`Invalid regular expression: ${(err as Error).message}`);
		}
		const include = typeof args.include === 'string' && args.include ? args.include : '**/*';
		const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(context.root, include), excludeGlob, 5000);
		const matches: string[] = [];
		const limit = 80;
		for (const uri of uris) {
			if (context.signal.aborted || matches.length >= limit) {
				break;
			}
			let bytes: Uint8Array;
			try {
				const stat = await vscode.workspace.fs.stat(uri);
				if (stat.size > 1_000_000) {
					continue;
				}
				bytes = await vscode.workspace.fs.readFile(uri);
			} catch {
				continue;
			}
			if (bytes.subarray(0, 8000).includes(0)) {
				continue; // Binary file.
			}
			const lines = new TextDecoder().decode(bytes).split(/\r?\n/);
			for (let i = 0; i < lines.length && matches.length < limit; i++) {
				if (matcher.test(lines[i])) {
					matches.push(`${relativePath(context.root, uri)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
				}
			}
		}
		if (matches.length === 0) {
			return { output: `No matches for "${args.query}".` };
		}
		const more = matches.length >= limit ? '\n… more matches not shown; narrow the query or include pattern.' : '';
		return { output: matches.join('\n') + more, preview: `${matches.length}${more ? '+' : ''} matches` };
	},
};

const editFile: Tool = {
	definition: define('edit_file', 'Change part of an existing file by replacing old_string with new_string. old_string must match the file exactly, including indentation, and occur once (unless replace_all is true). Read the file first.', {
		path: { type: 'string', description: 'File path, relative to the workspace root.' },
		old_string: { type: 'string', description: 'Exact text to replace.' },
		new_string: { type: 'string', description: 'Replacement text.' },
		replace_all: { type: 'boolean', description: 'Replace every occurrence.' },
	}, ['path', 'old_string', 'new_string']),
	verb: 'Edit',
	readOnly: false,
	target: args => args.path,
	file: args => args.path,
	async run(args, context) {
		const uri = resolveInWorkspace(context.root, args.path);
		const original = await readText(uri);
		const result = applyEdit(original, String(args.old_string ?? ''), String(args.new_string ?? ''), !!args.replace_all);
		if (!result.ok) {
			throw new ToolError(result.error);
		}
		if (!await context.approve({ kind: 'edit', file: relativePath(context.root, uri), original, proposed: result.content })) {
			return { output: 'The user declined this edit. Ask them what they want instead.', preview: 'Declined', isError: true };
		}
		await writeText(uri, result.content);
		return { output: `Edited ${args.path}.`, preview: lineDelta(original, result.content) };
	},
};

const writeFile: Tool = {
	definition: define('write_file', 'Create a file, or replace the whole content of an existing one. Prefer edit_file for changes to existing files.', {
		path: { type: 'string', description: 'File path, relative to the workspace root.' },
		content: { type: 'string', description: 'The complete file content.' },
	}, ['path', 'content']),
	verb: 'Write',
	readOnly: false,
	target: args => args.path,
	file: args => args.path,
	async run(args, context) {
		const uri = resolveInWorkspace(context.root, args.path);
		const content = String(args.content ?? '');
		const isNew = !await exists(uri);
		const original = isNew ? '' : await readText(uri);
		if (!await context.approve({ kind: 'edit', file: relativePath(context.root, uri), original, proposed: content })) {
			return { output: 'The user declined writing this file. Ask them what they want instead.', preview: 'Declined', isError: true };
		}
		await writeText(uri, content);
		return { output: `${isNew ? 'Created' : 'Rewrote'} ${args.path}.`, preview: isNew ? `Created, ${content.split('\n').length} lines` : lineDelta(original, content) };
	},
};

const runCommand: Tool = {
	definition: define('run_command', `Run a shell command in the workspace root and return its output and exit code. ${process.platform === 'win32' ? 'The shell is Windows PowerShell.' : 'The shell is sh.'} Do not run commands that wait for input or never exit, such as dev servers or watchers.`, {
		command: { type: 'string', description: 'The command line to run.' },
	}, ['command']),
	verb: 'Run',
	readOnly: false,
	target: args => args.command,
	async run(args, context) {
		const command = String(args.command ?? '').trim();
		if (!command) {
			throw new ToolError('command is required.');
		}
		if (!await context.approve({ kind: 'command', command })) {
			return { output: 'The user declined to run this command. Ask them what they want instead.', preview: 'Declined', isError: true };
		}
		const { code, output, timedOut } = await execute(command, context);
		const text = truncateMiddle(output.trim(), maxCommandOutput) || '(no output)';
		const status = timedOut ? `Timed out after ${context.commandTimeoutMs / 1000}s and was stopped.` : `Exit code ${code}.`;
		return { output: `${status}\n${text}`, preview: `${status}\n${text}`, isError: timedOut || code !== 0 };
	},
};

function execute(command: string, context: ToolContext): Promise<{ code: number | null; output: string; timedOut: boolean }> {
	return new Promise(resolve => {
		const child = process.platform === 'win32'
			? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`], { cwd: context.root.fsPath, windowsHide: true })
			: spawn('/bin/sh', ['-c', command], { cwd: context.root.fsPath });
		let output = '';
		let timedOut = false;
		const append = (chunk: Buffer) => {
			output += chunk.toString('utf8');
			if (output.length > maxCommandOutput * 4) {
				output = truncateMiddle(output, maxCommandOutput * 2);
			}
		};
		child.stdout?.on('data', append);
		child.stderr?.on('data', append);

		const kill = () => {
			if (child.exitCode !== null || !child.pid) {
				return;
			}
			if (process.platform === 'win32') {
				spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
			} else {
				child.kill('SIGTERM');
			}
		};
		const timer = setTimeout(() => { timedOut = true; kill(); }, context.commandTimeoutMs);
		const onAbort = () => kill();
		context.signal.addEventListener('abort', onAbort, { once: true });

		const finish = (code: number | null) => {
			clearTimeout(timer);
			context.signal.removeEventListener('abort', onAbort);
			resolve({ code, output, timedOut });
		};
		child.on('error', err => { output += `\n${err.message}`; finish(null); });
		child.on('close', code => finish(code));
	});
}

const todoWrite: Tool = {
	definition: define('todo_write', `Create or update your task list for the current request. Send the whole list each time; it replaces the previous one.
Use it for work with three or more steps, or when the user gives several things to do: write the list before you start, mark one task in_progress before working on it, and mark it completed as soon as it is done, before starting the next. Add tasks you discover along the way. Skip it for a single quick change or a question.`, {
		todos: {
			type: 'array',
			description: 'The complete task list, in order.',
			items: {
				type: 'object',
				properties: {
					content: { type: 'string', description: 'What to do, as a short imperative, e.g. "Add a retry to fetchUser".' },
					status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
				},
				required: ['content', 'status'],
			},
		},
	}, ['todos']),
	verb: 'Tasks',
	readOnly: true,
	target: () => '',
	async run(args) {
		const parsed = parseTodos(args);
		if (!parsed.ok) {
			throw new ToolError(parsed.error);
		}
		const { todos } = parsed;
		const next = unfinished(todos).length
			? 'Keep going: work on the in_progress task, or mark the next one in_progress.'
			: 'All tasks are completed. Verify the result if you have not, then report to the user.';
		return { output: `Task list updated:\n${formatTodos(todos)}\n\n${next}`, preview: todoSummary(todos), todos };
	},
};

function memoryOf(context: ToolContext): MemoryStore {
	if (!context.memory) {
		throw new ToolError('Memory is turned off (setting nexora.memory.enabled).');
	}
	return context.memory;
}

const memoryWrite: Tool = {
	definition: define('memory_write', `Save a fact to your persistent memory for this workspace, so you know it in later conversations. One fact per memory. Writing with the name of an existing memory replaces it: use that to update a memory instead of creating a duplicate. Saving needs no approval.`, {
		name: { type: 'string', description: 'Short kebab-case slug, e.g. "prefers-pnpm" or "release-freeze-2026-12".' },
		description: { type: 'string', description: 'One line saying what the memory is about, used later to decide whether it is relevant.' },
		type: { type: 'string', enum: [...memoryTypes], description: 'user: about the user. feedback: how the user wants you to work. project: goals, decisions, constraints not in the code. reference: pointers to outside resources.' },
		content: { type: 'string', description: 'The fact. For feedback and project memories, follow it with "Why:" and "How to apply:" lines.' },
	}, ['name', 'description', 'type', 'content']),
	verb: 'Remember',
	readOnly: true,
	memory: true,
	target: args => args.name ?? '',
	async run(args, context) {
		const parsed = parseMemoryInput(args);
		if (!parsed.ok) {
			throw new ToolError(parsed.error);
		}
		const { replaced } = await memoryOf(context).write(parsed.memory);
		return { output: `${replaced ? 'Updated' : 'Saved'} memory ${parsed.memory.name}.`, preview: replaced ? 'Updated' : 'Saved' };
	},
};

const memoryRead: Tool = {
	definition: define('memory_read', 'Read one memory in full, by name. Use it for memories the system prompt lists without their text.', {
		name: { type: 'string', description: 'The name of the memory.' },
	}, ['name']),
	verb: 'Recall',
	readOnly: true,
	memory: true,
	target: args => args.name ?? '',
	async run(args, context) {
		const store = memoryOf(context);
		const memory = await store.read(args.name);
		if (!memory) {
			const names = (await store.list()).map(m => m.name);
			throw new ToolError(`No memory named ${JSON.stringify(args.name)}. ${names.length ? `Memories: ${names.join(', ')}.` : 'Memory is empty.'}`);
		}
		return { output: `${memory.name} (${memory.type}, updated ${memory.updated ?? 'unknown'}): ${memory.description}

${memory.content}`, preview: memory.description };
	},
};

const memoryDelete: Tool = {
	definition: define('memory_delete', 'Delete a memory that is wrong or outdated, or that the user asked you to forget.', {
		name: { type: 'string', description: 'The name of the memory.' },
	}, ['name']),
	verb: 'Forget',
	readOnly: true,
	memory: true,
	target: args => args.name ?? '',
	async run(args, context) {
		if (!await memoryOf(context).delete(args.name)) {
			throw new ToolError(`No memory named ${JSON.stringify(args.name)}.`);
		}
		return { output: `Deleted memory ${args.name}.`, preview: 'Deleted' };
	},
};

const tools: readonly Tool[] = [todoWrite, listFiles, readFile, searchFiles, editFile, writeFile, runCommand, memoryWrite, memoryRead, memoryDelete];
const byName = new Map(tools.map(tool => [tool.definition.function.name, tool]));

export function toolDefinitions(readOnlyOnly: boolean, withMemory = false): ToolDefinition[] {
	return tools.filter(tool => (!readOnlyOnly || tool.readOnly) && (withMemory || !tool.memory)).map(tool => tool.definition);
}

export function isReadOnlyTool(name: string): boolean {
	return byName.get(name)?.readOnly ?? false;
}

export function describeCall(name: string, args: unknown): { verb: string; target: string; file?: string } {
	const tool = byName.get(name);
	if (!tool) {
		return { verb: name, target: '' };
	}
	try {
		return { verb: tool.verb, target: String(tool.target(args ?? {}) ?? ''), file: tool.file?.(args ?? {}) };
	} catch {
		return { verb: tool.verb, target: '' };
	}
}

export async function runTool(name: string, args: unknown, context: ToolContext): Promise<ToolResult> {
	const tool = byName.get(name);
	if (!tool) {
		return { output: `Unknown tool ${name}. Available: ${[...byName.keys()].join(', ')}.`, isError: true };
	}
	try {
		return await tool.run(args ?? {}, context);
	} catch (err) {
		if (err instanceof ToolError) {
			return { output: `Error: ${err.message}`, isError: true };
		}
		return { output: `Error: ${(err as Error).message ?? String(err)}`, isError: true };
	}
}
