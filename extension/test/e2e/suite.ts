/**
 * End-to-end tests. They run inside VS Code (see run.mjs) and talk to the real Nexora server and model,
 * so start both servers first. Each agent test takes a minute or two on a local GPU.
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { Agent, type UserMessage } from '../../src/agent.ts';
import { NexoraClient, type ChatRequest, type ServerModel } from '../../src/client.ts';
import type { ChatMessage } from '../../src/history.ts';
import type { ApprovalDecision, Mode, ToolView, ToWebview } from '../../src/protocol.ts';
import type { StreamDelta } from '../../src/sse.ts';

const serverUrl = process.env.NEXORA_SERVER_URL ?? 'http://127.0.0.1:8679';
/** The server now needs a sign-in: give an API key from its NEXORA_API_KEYS, or run it with NEXORA_AUTH=off. */
const serverKey = process.env.NEXORA_API_KEY ?? '';

function makeAgent(mode: Mode, decision: ApprovalDecision = 'allow') {
	const root = vscode.workspace.workspaceFolders![0].uri;
	const posted: ToWebview[] = [];
	const approvals: ToolView[] = [];
	const agent = new Agent(new NexoraClient(() => ({ url: serverUrl, token: serverKey })), {
		root,
		workspaceName: 'e2e',
		settings: () => ({ model: '', temperature: 0.1, maxSteps: 12, commandTimeoutMs: 60_000, autoApproveCommands: false }),
		mode: () => mode,
		post: message => posted.push(message),
		askApproval: async tool => {
			approvals.push(tool);
			return decision;
		},
	});
	return { agent, posted, approvals, root };
}

function toolsUsed(posted: ToWebview[]): ToolView[] {
	const final = new Map<string, ToolView>();
	for (const message of posted) {
		if (message.type === 'tool') {
			final.set(message.tool.id, message.tool);
		}
	}
	return [...final.values()];
}

async function readWorkspaceFile(root: vscode.Uri, name: string): Promise<string> {
	return new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, name)));
}

/** A model server that answers each request with the next scripted reply, and records what it was sent. */
class ScriptedClient {
	readonly requests: ChatMessage[][] = [];
	/** Called while a reply streams, with the number of the request (from 1). */
	onRequest: (n: number) => void = () => {};
	private readonly replies: StreamDelta[][];

	constructor(replies: StreamDelta[][]) {
		this.replies = replies;
	}

	async models(): Promise<ServerModel[]> {
		return [{ id: 'scripted', contextSize: 32_000, maxOutputTokens: 2_000, toolCalling: true, isDefault: true, loaded: true }];
	}

	async *chat(request: ChatRequest): AsyncGenerator<StreamDelta> {
		this.requests.push(structuredClone(request.messages));
		this.onRequest(this.requests.length);
		for (const delta of this.replies.shift() ?? [{ content: 'Done.' }]) {
			yield delta;
		}
	}
}

/** An agent whose host has a queue, as the chat has, filled by `queue` while the agent works. */
function makeQueueAgent(client: unknown, mode: Mode = 'auto') {
	const root = vscode.workspace.workspaceFolders![0].uri;
	const posted: ToWebview[] = [];
	const pending: UserMessage[] = [];
	const agent = new Agent(client as NexoraClient, {
		root,
		workspaceName: 'e2e',
		settings: () => ({ model: '', temperature: 0.1, maxSteps: 12, commandTimeoutMs: 60_000, autoApproveCommands: false }),
		mode: () => mode,
		post: message => posted.push(message),
		askApproval: async () => 'allow',
		takeQueued: () => pending.length ? { text: pending.splice(0).map(m => m.text).join('\n\n') } : undefined,
	});
	return { agent, posted, root, queue: (text: string) => pending.push({ text }) };
}

const lastMessage = (messages: ChatMessage[]) => messages[messages.length - 1];

/** Runs one test. Set NEXORA_E2E_GREP to run only the tests whose name contains it; the others give undefined. */
async function test(name: string, body: () => Promise<void>): Promise<boolean | undefined> {
	if (process.env.NEXORA_E2E_GREP && !name.includes(process.env.NEXORA_E2E_GREP)) {
		return undefined;
	}
	const started = Date.now();
	try {
		await body();
		console.log(`  ✔ ${name} (${((Date.now() - started) / 1000).toFixed(0)}s)`);
		return true;
	} catch (err) {
		console.log(`  ✖ ${name}\n    ${(err as Error).stack ?? err}`);
		return false;
	}
}

export async function run(): Promise<void> {
	const results: (boolean | undefined)[] = [];

	results.push(await test('the extension activates and registers its commands and view', async () => {
		const extension = vscode.extensions.getExtension('nexora.nexora');
		assert.ok(extension, 'extension not found');
		await extension.activate();
		const commands = await vscode.commands.getCommands(true);
		for (const id of ['nexora.newChat', 'nexora.focus', 'nexora.openInNewTab', 'nexora.history', 'nexora.addSelection', 'nexora.stop', 'nexora.session.open', 'nexora.sessions.focus']) {
			assert.ok(commands.includes(id), `missing command ${id}`);
		}
		await vscode.commands.executeCommand('nexora.sessions.focus');
	}));

	results.push(await test('Open in New Tab opens chats as editor tabs, each one separate', async () => {
		const chatTabs = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(t => t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith('nexora.chatTab'));
		const before = chatTabs().length;
		await vscode.commands.executeCommand('nexora.openInNewTab');
		await vscode.commands.executeCommand('nexora.openInNewTab');
		await new Promise(resolve => setTimeout(resolve, 1000));
		const tabs = chatTabs();
		assert.equal(tabs.length, before + 2, `expected two new chat tabs, found ${tabs.length - before}`);
		assert.ok(tabs.every(t => t.label === 'Nexora'), `unexpected titles: ${tabs.map(t => t.label).join(', ')}`);
		await vscode.commands.executeCommand('nexora.newChat');
		await vscode.window.tabGroups.close(tabs);
		assert.equal(chatTabs().length, before);
	}));

	results.push(await test('in auto mode the agent reads a file and fixes the bug in it', async () => {
		const { agent, posted, root } = makeAgent('auto');
		await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, 'math.js'), new TextEncoder().encode('function add(a, b) {\n\treturn a - b;\n}\n\nmodule.exports = { add };\n'));
		await agent.run('add() in math.js returns the wrong result. Fix it.', undefined);
		const errors = posted.filter(m => m.type === 'notice' && m.isError);
		assert.deepEqual(errors, [], 'agent reported an error');
		const verbs = toolsUsed(posted).map(t => t.verb);
		assert.ok(verbs.includes('Edit') || verbs.includes('Write'), `no edit; tools used: ${verbs.join(', ')}`);
		assert.match(await readWorkspaceFile(root, 'math.js'), /return a \+ b;/);
		assert.ok(agent.lastUsage && agent.lastUsage.outputTokens > 0 && agent.lastUsage.promptTokens > 0, `no token usage recorded: ${JSON.stringify(agent.lastUsage)}`);
	}));

	results.push(await test('in ask mode the agent asks before running a command and reports its output', async () => {
		const { agent, posted, approvals } = makeAgent('ask', 'allow');
		await agent.run('Use run_command to run: node -e "console.log(6*7)" and tell me what it printed.', undefined);
		assert.ok(approvals.some(t => t.verb === 'Run'), 'no approval was asked for the command');
		const run = toolsUsed(posted).find(t => t.verb === 'Run');
		assert.ok(run, 'command was not run');
		assert.match(run.output ?? '', /42/);
	}));

	results.push(await test('when the user declines an edit, the file is unchanged and the turn stops', async () => {
		const { agent, posted, root } = makeAgent('ask', 'deny');
		await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, 'greet.js'), new TextEncoder().encode('console.log("hello");\n'));
		await agent.run('In greet.js change "hello" to "goodbye".', undefined);
		assert.equal(await readWorkspaceFile(root, 'greet.js'), 'console.log("hello");\n');
		assert.ok(toolsUsed(posted).some(t => t.status === 'denied'), 'no denied tool');
	}));

	results.push(await test('plan mode offers no editing tools and leaves files alone', async () => {
		const { agent, posted, root } = makeAgent('plan');
		await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, 'todo.js'), new TextEncoder().encode('// TODO: implement\n'));
		await agent.run('Implement todo.js as a function that returns the sum of an array.', undefined);
		assert.equal(await readWorkspaceFile(root, 'todo.js'), '// TODO: implement\n');
		const editing = toolsUsed(posted).filter(t => ['Edit', 'Write', 'Run'].includes(t.verb) && t.status === 'done');
		assert.deepEqual(editing, []);
	}));

	results.push(await test('auto mode runs safe commands and edits without asking, and stops before a risky command', async () => {
		const client = new ScriptedClient([
			[{ toolCalls: [{ index: 0, id: 'f1', name: 'run_command', arguments: JSON.stringify({ command: 'node -e "console.log(6*7)"' }) }] }],
			[{ toolCalls: [{ index: 0, id: 'f2', name: 'write_file', arguments: '{"path":"auto.txt","content":"made in auto mode\\n"}' }] }],
			[{ toolCalls: [{ index: 0, id: 'f3', name: 'run_command', arguments: '{"command":"git push origin main"}' }] }],
			[{ content: 'Should not get here.' }],
		]);
		const root = vscode.workspace.workspaceFolders![0].uri;
		const posted: ToWebview[] = [];
		const asked: { tool: ToolView; risk?: string }[] = [];
		const agent = new Agent(client as unknown as NexoraClient, {
			root,
			workspaceName: 'e2e',
			settings: () => ({ model: '', temperature: 0.1, maxSteps: 12, commandTimeoutMs: 60_000, autoApproveCommands: false }),
			mode: () => 'full',
			post: message => posted.push(message),
			askApproval: async (tool, request) => {
				asked.push({ tool, risk: request.risk });
				return 'deny';
			},
		});
		await agent.run('Run node, write a file, then push.', undefined);

		assert.equal(asked.length, 1, `asked ${asked.length} times`);
		assert.equal(asked[0].tool.target, 'git push origin main');
		assert.match(asked[0].risk ?? '', /pushes/);
		assert.match(toolsUsed(posted).find(t => t.id === 'f1')?.output ?? '', /42/);
		assert.equal(await readWorkspaceFile(root, 'auto.txt'), 'made in auto mode\n');
		assert.equal(toolsUsed(posted).find(t => t.id === 'f3')?.status, 'denied');
		assert.equal(client.requests.length, 3, 'the turn stops after the user declines');
	}));

	results.push(await test('queue: a message queued while a tool runs reaches the model with the tool result', async () => {
		const client = new ScriptedClient([
			[{ toolCalls: [{ index: 0, id: 'c1', name: 'read_file', arguments: '{"path":"queued.txt"}' }] }],
			[{ content: 'It says apples, and I noted your follow-up.' }],
		]);
		const { agent, posted, root, queue } = makeQueueAgent(client);
		await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, 'queued.txt'), new TextEncoder().encode('apples\n'));
		client.onRequest = n => n === 1 && queue('Also count the lines.');
		await agent.run('What does queued.txt say?', undefined);

		assert.equal(client.requests.length, 2);
		const second = client.requests[1];
		assert.deepEqual(second.slice(-3).map(m => m.role), ['assistant', 'tool', 'user'], 'queued message should follow the tool result');
		assert.match(String(second[second.length - 2].content), /apples/);
		assert.equal(lastMessage(second).content, 'Also count the lines.');
		assert.deepEqual(agent.transcript.map(i => i.kind), ['user', 'tool', 'user', 'assistant']);
		assert.deepEqual(posted.filter(m => m.type === 'busy').map(m => m.type === 'busy' && m.busy), [true, false], 'one turn, not two');
	}));

	results.push(await test('queue: a message queued as the model finishes is answered in the same turn', async () => {
		const client = new ScriptedClient([[{ content: 'Here is the first answer.' }], [{ content: 'And the second.' }]]);
		const { agent, posted, queue } = makeQueueAgent(client);
		client.onRequest = n => n === 1 && (queue('One more thing'), queue('and another'));
		await agent.run('First question', undefined);

		assert.equal(client.requests.length, 2);
		assert.equal(lastMessage(client.requests[1]).content, 'One more thing\n\nand another', 'queued messages are sent together, in order');
		const users = posted.filter(m => m.type === 'userMessage').map(m => m.type === 'userMessage' && m.text);
		assert.deepEqual(users, ['First question', 'One more thing\n\nand another']);
		assert.deepEqual(agent.transcript.map(i => i.kind), ['user', 'assistant', 'user', 'assistant']);
	}));

	results.push(await test('queue: with nothing queued the turn ends as before', async () => {
		const client = new ScriptedClient([[{ content: 'Only answer.' }]]);
		const { agent } = makeQueueAgent(client);
		await agent.run('Hello', undefined);
		assert.equal(client.requests.length, 1);
		assert.deepEqual(agent.transcript.map(i => i.kind), ['user', 'assistant']);
	}));

	results.push(await test('queue (live model): the model follows a message queued while it works', async () => {
		const client = new NexoraClient(() => ({ url: serverUrl, token: serverKey }));
		const { agent, posted, root, queue } = makeQueueAgent(client);
		await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, 'fruit.txt'), new TextEncoder().encode('banana\ncherry\ndate\n'));
		// Queued as soon as the agent starts working, like a user typing while it thinks.
		queue('One more requirement: end your reply with the single word PINEAPPLE in capitals.');
		await agent.run('Use read_file to read fruit.txt, then tell me its first line.', undefined);

		const errors = posted.filter(m => m.type === 'notice' && m.isError);
		assert.deepEqual(errors, [], 'agent reported an error');
		const kinds = agent.transcript.map(i => i.kind);
		assert.equal(kinds.filter(k => k === 'user').length, 2, `transcript: ${kinds.join(', ')}`);
		assert.ok(kinds.indexOf('tool') < kinds.lastIndexOf('user'), `the queued message should come after the tool call: ${kinds.join(', ')}`);
		const answer = agent.transcript.filter(i => i.kind === 'assistant').map(i => i.kind === 'assistant' ? i.text : '').join('\n');
		assert.match(answer, /banana/i);
		assert.match(answer, /PINEAPPLE/);
	}));

	const failed = results.filter(ok => ok === false).length;
	const skipped = results.filter(ok => ok === undefined).length;
	console.log(`\n${results.length - failed - skipped} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
	if (failed) {
		throw new Error(`${failed} end-to-end test(s) failed`);
	}
}
