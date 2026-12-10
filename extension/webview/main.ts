/** The chat panel UI. Runs inside the webview. */

import DOMPurify from 'dompurify';
import { marked } from 'marked';
import type { ApprovalDecision, EditorContext, FromWebview, Mode, ModelOption, QueuedView, SessionSummary, ToolView, ToWebview, TranscriptItem, UsageWindowView } from '../src/protocol.ts';

declare function acquireVsCodeApi(): { postMessage(message: FromWebview): void; getState(): any; setState(state: any): void };
const vscode = acquireVsCodeApi();
const send = (message: FromWebview) => vscode.postMessage(message);

marked.setOptions({ gfm: true, breaks: false });

// --- State -----------------------------------------------------------------------------------------

const modes: { id: Mode; label: string; hint: string }[] = [
	{ id: 'ask', label: 'Ask before edits', hint: 'Nexora asks before each file change' },
	{ id: 'auto', label: 'Edit automatically', hint: 'Nexora changes files without asking' },
	{ id: 'plan', label: 'Plan mode', hint: 'Nexora only reads and proposes a plan' },
	{ id: 'full', label: 'Auto mode', hint: 'Nexora edits files and runs commands without asking, and stops only before risky actions' },
];

const slashCommands = [
	{ name: '/new', detail: 'Start a new chat' },
	{ name: '/clear', detail: 'Start a new chat' },
	{ name: '/plan', detail: 'Switch to plan mode' },
	{ name: '/ask', detail: 'Ask before edits' },
	{ name: '/auto', detail: 'Edit automatically' },
	{ name: '/yolo', detail: 'Auto mode: edit and run commands, ask only before risky actions' },
	{ name: '/history', detail: 'Show past conversations' },
	{ name: '/tab', detail: 'Open a new chat in an editor tab' },
	{ name: '/offload', detail: 'GPU expert offload: turn it on or off (admins)' },
	{ name: '/memory', detail: 'Open what Nexora remembers about this workspace' },
	{ name: '/compact', detail: 'Summarize the conversation to free up context. Add instructions to focus the summary' },
	{ name: '/auto-compact', detail: 'Turn auto-compact on or off. Add on or off, or nothing to switch it' },
];

let busy = false;
/** A guess at the next message, shown as ghost text while the input box is empty. */
let suggestion: string | undefined;
/** Messages sent while Nexora works; the extension delivers them at the agent's next step. */
let queued: QueuedView[] = [];
let mode: Mode = 'ask';
let models: ModelOption[] = [];
let currentModel = '';
let editorContext: EditorContext | undefined;
let includeContext = true;
/** Files attached to the message being written, as `path` or `path#L10-20`. Sent as @-references. */
let attachments: string[] = [];
let sessions: SessionSummary[] = [];
let currentSessionId = '';
const promptHistory: string[] = vscode.getState()?.promptHistory ?? [];
let historyIndex = -1;

// --- Layout ----------------------------------------------------------------------------------------

const icons = {
	send: '<svg viewBox="0 0 16 16" width="14" height="14"><path fill="currentColor" d="M8 2.5 13 7.5l-1.06 1.06L8.75 5.37V13.5h-1.5V5.37L4.06 8.56 3 7.5z"/></svg>',
	stop: '<svg viewBox="0 0 16 16" width="10" height="10"><rect fill="currentColor" x="2" y="2" width="12" height="12" rx="2"/></svg>',
	chevron: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="none" stroke="currentColor" stroke-width="1.5" d="M4 6l4 4 4-4"/></svg>',
	plus: '<svg viewBox="0 0 16 16" width="15" height="15"><path fill="none" stroke="currentColor" stroke-width="1.4" d="M8 2.5v11M2.5 8h11"/></svg>',
	newTab: '<svg viewBox="0 0 16 16" width="14" height="14"><path fill="none" stroke="currentColor" stroke-width="1.3" d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M11.5 9.5v4h-9v-9h4"/></svg>',
	trash: '<svg viewBox="0 0 16 16" width="13" height="13"><path fill="none" stroke="currentColor" stroke-width="1.2" d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9"/></svg>',
	file: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="none" stroke="currentColor" stroke-width="1.2" d="M4 1.5h5l3 3v10H4zM9 1.5v3h3"/></svg>',
	close: '<svg viewBox="0 0 16 16" width="10" height="10"><path fill="none" stroke="currentColor" stroke-width="1.6" d="M4 4l8 8M12 4l-8 8"/></svg>',
	eye: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="none" stroke="currentColor" stroke-width="1.2" d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="1.8" fill="currentColor"/></svg>',
	eyeOff: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="none" stroke="currentColor" stroke-width="1.2" d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8zM2.5 13.5l11-11"/></svg>',
	nexora: '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><defs><linearGradient id="nexoraFrame" x1="4" y1="4" x2="20" y2="20" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#22d3ee"/><stop offset="0.55" stop-color="#6366f1"/><stop offset="1" stop-color="#a855f7"/></linearGradient><linearGradient id="nexoraOrbit" x1="2" y1="16" x2="22" y2="8" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#d946ef"/><stop offset="1" stop-color="#22d3ee"/></linearGradient><linearGradient id="nexoraStar" x1="17" y1="2" x2="22" y2="7" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f0abfc"/><stop offset="1" stop-color="#a855f7"/></linearGradient></defs><rect x="6" y="6" width="12" height="12" rx="3.5" stroke="url(#nexoraFrame)" stroke-width="2" transform="rotate(-38 12 12)"/><path d="M10.2 10.4 8.6 12l1.6 1.6M13.8 10.4l1.6 1.6-1.6 1.6M12.5 9.8l-1 4.4" stroke="#8b5cf6" stroke-width="1.5"/><path d="M3.4 14.2c-2.6 2.6 2.2 4.2 9 2.4s11.4-6 8.8-8" stroke="url(#nexoraOrbit)" stroke-width="1.4"/><path d="M19.5 1.6l.75 2.15 2.15.75-2.15.75-.75 2.15-.75-2.15-2.15-.75 2.15-.75z" fill="url(#nexoraStar)"/></svg>',
	modeAsk: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="none" stroke="currentColor" stroke-width="1.3" d="M3 13l1-3 7-7 2 2-7 7zM9.5 4.5l2 2"/></svg>',
	modeAuto: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M2.5 3.5v9l5-4.5zM8.5 3.5v9l5-4.5z"/></svg>',
	modeFull: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M9 1.5 3 9h4l-1 5.5L12 7H8z"/></svg>',
	thought: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" d="M5.75 10.5C4.5 9.6 3.75 8.25 3.75 6.75a4.25 4.25 0 0 1 8.5 0c0 1.5-.75 2.85-2 3.75v1.5h-4.5zM6.25 14h3.5"/></svg>',
	clock: '<svg viewBox="0 0 16 16" width="13" height="13"><circle cx="8" cy="8" r="5.75" fill="none" stroke="currentColor" stroke-width="1.3"/><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" d="M8 4.75V8l2.25 1.5"/></svg>',
	modePlan: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M4 3h2.5v10H4zM9.5 3H12v10H9.5z"/></svg>',
};

const app = document.getElementById('app')!;
app.innerHTML = `
<header class="topbar">
	<button class="session-button" id="session-button" title="Past conversations">
		<span class="session-title" id="session-title">New chat</span>${icons.chevron}
	</button>
	<span class="spacer"></span>
	<span class="server" id="server" title="Connecting…"><span class="dot"></span></span>
	<button class="icon-button" id="new-tab-button" title="Open in new tab">${icons.newTab}</button>
	<button class="icon-button" id="new-chat-button" title="New chat">${icons.plus}</button>
</header>
<div class="history-panel hidden" id="history-panel">
	<input class="history-search" id="history-search" placeholder="Search conversations…" spellcheck="false">
	<div class="history-list" id="history-list"></div>
</div>
<main id="messages" aria-live="polite"><div class="thread" id="thread"></div></main>
<footer class="composer">
	<div class="composer-inner">
		<div class="working hidden" id="working"><span class="spinner" id="spinner" aria-hidden="true"><svg viewBox="0 0 24 16" width="24" height="16" fill="none" stroke-linecap="round" stroke-linejoin="round"><defs><linearGradient id="nexoraSpinGrad" x1="0" y1="0" x2="24" y2="0" gradientUnits="userSpaceOnUse" spreadMethod="reflect"><stop offset="0" stop-color="#22d3ee"/><stop offset="0.5" stop-color="#6366f1"/><stop offset="1" stop-color="#d946ef"/><animateTransform attributeName="gradientTransform" type="translate" from="0 0" to="48 0" dur="2.4s" repeatCount="indefinite"/></linearGradient><linearGradient id="nexoraSpinStar" x1="18" y1="0" x2="24" y2="6" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#f0abfc"/><stop offset="1" stop-color="#a855f7"/></linearGradient></defs><path class="spin-code" d="M6.5 4.5 3 8l3.5 3.5M11.6 3.5l-2 9M14.5 4.5 18 8l-3.5 3.5" stroke="url(#nexoraSpinGrad)" stroke-width="2"/><path class="spin-star" d="M21 .4l.7 1.9 1.9.7-1.9.7-.7 1.9-.7-1.9-1.9-.7 1.9-.7z" fill="url(#nexoraSpinStar)"/></svg></span><span class="working-verb" id="working-verb">Thinking</span><span class="working-meta" id="working-meta"></span></div>
		<div class="queue hidden" id="queue" aria-label="Queued messages"></div>
		<div class="popup hidden" id="popup" role="listbox"></div>
		<div class="mode-menu hidden" id="mode-menu" role="menu" aria-label="Mode"></div>
		<div class="input-box" id="input-box">
			<div class="attachments hidden" id="attachments" aria-label="Attached files"></div>
			<textarea id="input" rows="1" placeholder="Ask Nexora to edit, explain or fix code…"></textarea>
			<div class="toolbar">
				<button class="mode-button" id="mode-button" title="Choose a mode (Shift+Tab to switch)" aria-haspopup="menu" aria-expanded="false"></button>
				<span class="context-row" id="context-row"></span>
				<span class="spacer"></span>
				<span class="suggestion-hint hidden" id="suggestion-hint"><kbd>Tab</kbd> to accept</span>
				<span class="model-picker"><select id="model-select" title="Model"></select><span class="model-caret">${icons.chevron}</span></span>
				<button class="tool-button" id="at-button" title="Add a file (@)">@</button>
				<button class="tool-button" id="slash-button" title="Commands (/)">/</button>
				<button class="window-button hidden" id="window-button">${icons.clock}<span id="window-time"></span></button>
				<button class="send-button" id="send-button" title="Send (Enter)">${icons.send}</button>
			</div>
		</div>
	</div>
</footer>`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const messages = $('messages');
const thread = $('thread');
const input = $<HTMLTextAreaElement>('input');
const sendButton = $<HTMLButtonElement>('send-button');
const modeButton = $<HTMLButtonElement>('mode-button');
const modelSelect = $<HTMLSelectElement>('model-select');
const contextRow = $('context-row');
const attachmentRow = $('attachments');
const popup = $('popup');
const modeMenu = $('mode-menu');
const working = $('working');
const queueList = $('queue');
const historyPanel = $('history-panel');
const historyList = $('history-list');
const historySearch = $<HTMLInputElement>('history-search');
let location: 'sidebar' | 'tab' = document.body.dataset.location === 'tab' ? 'tab' : 'sidebar';

// --- Rendering helpers -----------------------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) {
		node.className = className;
	}
	if (text !== undefined) {
		node.textContent = text;
	}
	return node;
}

function nearBottom(): boolean {
	return messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
}

function scrollToBottom(force = false): void {
	if (force || nearBottom()) {
		messages.scrollTop = messages.scrollHeight;
	}
}

function renderMarkdown(target: HTMLElement, markdown: string): void {
	target.innerHTML = DOMPurify.sanitize(marked.parse(markdown, { async: false }) as string);
	for (const pre of target.querySelectorAll('pre')) {
		const copy = el('button', 'copy-button', 'Copy');
		copy.addEventListener('click', () => {
			void navigator.clipboard.writeText(pre.querySelector('code')?.textContent ?? pre.textContent ?? '');
			copy.textContent = 'Copied';
			setTimeout(() => copy.textContent = 'Copy', 1200);
		});
		pre.append(copy);
	}
	// Inline code that looks like a file reference opens the file.
	for (const code of target.querySelectorAll(':not(pre) > code')) {
		const match = /^([\w.\-/\\]+\.[A-Za-z0-9]+)(?::(\d+))?$/.exec(code.textContent ?? '');
		if (match) {
			code.classList.add('file-link');
			code.addEventListener('click', () => send({ type: 'openFile', path: match[1], line: match[2] ? Number(match[2]) : undefined }));
		}
	}
	for (const link of target.querySelectorAll('a')) {
		link.setAttribute('title', link.getAttribute('href') ?? '');
	}
}

function contextLabel(context: EditorContext): string {
	const name = context.path.split('/').pop() ?? context.path;
	return context.startLine ? `${name}:${context.startLine}${context.endLine !== context.startLine ? `-${context.endLine}` : ''}` : name;
}

const mentionPattern = /(^|\s)@([\w./\\-]+?(?:#L\d+(?:-\d+)?)?)(?=[\s,;:!?)]|$)/g;

/** Takes the @-references at the start of a message (where attachments go) off its text. */
function splitLeadingMentions(text: string): { refs: string[]; rest: string } {
	const refs: string[] = [];
	let rest = text;
	for (let match; (match = /^\s*@([\w./\\-]+?(?:#L\d+(?:-\d+)?)?)(?=\s|$)/.exec(rest));) {
		refs.push(match[1].replace(/\\/g, '/'));
		rest = rest.slice(match[0].length);
	}
	return { refs, rest: rest.trim() };
}

/** Appends text, showing @-references inside it as small inline file chips. */
function appendWithMentions(target: HTMLElement, text: string): void {
	let last = 0;
	for (const match of text.matchAll(mentionPattern)) {
		const at = match.index! + match[1].length;
		target.append(text.slice(last, at));
		const ref = match[2].replace(/\\/g, '/');
		const chip = el('span', 'mention', refLabel(ref));
		chip.title = ref;
		chip.addEventListener('click', () => openRef(ref));
		target.append(chip);
		last = at + match[2].length + 1;
	}
	target.append(text.slice(last));
}

function parseRef(ref: string): { path: string; startLine?: number; endLine?: number } {
	const match = /^(.*?)(?:#L(\d+)(?:-(\d+))?)?$/.exec(ref)!;
	const startLine = match[2] ? Number(match[2]) : undefined;
	return { path: match[1], startLine, endLine: match[3] ? Number(match[3]) : startLine };
}

function refLabel(ref: string): string {
	const { path, startLine, endLine } = parseRef(ref);
	const name = path.split('/').pop() || path;
	return startLine ? `${name} (${startLine}${endLine !== startLine ? `-${endLine}` : ''})` : name;
}

function openRef(ref: string): void {
	const { path, startLine } = parseRef(ref);
	send({ type: 'openFile', path, line: startLine });
}

const extensionColors: Record<string, string> = {
	js: '#d8b31f', jsx: '#3fa7d6', ts: '#3178c6', tsx: '#3178c6', py: '#3f7cbf', css: '#a05cc8', scss: '#c6538c', html: '#e3672d',
	json: '#8a8a3a', md: '#5c7c99', rs: '#c4573a', go: '#00a5c7', java: '#d0602c', c: '#5c6bc0', cpp: '#5c6bc0', h: '#5c6bc0', cs: '#6a4fb3', sh: '#4c9a4c',
};

/** A file attachment: a tile with the file type, its name and folder. Removable while composing, clickable to open. */
function attachmentChip(ref: string, onRemove?: () => void): HTMLElement {
	const { path, startLine } = parseRef(ref);
	const name = path.split('/').pop() || path;
	const folder = path.slice(0, Math.max(0, path.length - name.length - 1));
	const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
	const chip = el('div', 'attachment');
	chip.title = `${ref}\nClick to open`;
	chip.tabIndex = 0;
	const badge = el('span', 'attachment-icon', ext ? ext.slice(0, 4).toUpperCase() : '');
	if (!ext) {
		badge.innerHTML = icons.file;
	}
	badge.style.setProperty('--file-color', extensionColors[ext] ?? 'var(--muted)');
	const text = el('span', 'attachment-text');
	text.append(el('span', 'attachment-name', refLabel(ref)));
	const meta = startLine ? `${folder ? `${folder} · ` : ''}selected lines` : folder || 'Workspace file';
	text.append(el('span', 'attachment-meta', meta));
	chip.append(badge, text);
	chip.addEventListener('click', () => openRef(ref));
	chip.addEventListener('keydown', event => {
		if (event.key === 'Enter') {
			openRef(ref);
		} else if (onRemove && (event.key === 'Backspace' || event.key === 'Delete')) {
			event.preventDefault();
			onRemove();
		}
	});
	if (onRemove) {
		const remove = el('button', 'attachment-remove');
		remove.innerHTML = icons.close;
		remove.title = 'Remove';
		remove.setAttribute('aria-label', `Remove ${name}`);
		remove.addEventListener('click', event => {
			event.stopPropagation();
			onRemove();
		});
		chip.append(remove);
	}
	return chip;
}

function addAttachment(ref: string): void {
	ref = ref.replace(/\\/g, '/');
	if (!attachments.includes(ref)) {
		attachments.push(ref);
	}
	renderAttachments();
	renderSendButton();
}

function renderAttachments(): void {
	attachmentRow.innerHTML = '';
	attachmentRow.classList.toggle('hidden', attachments.length === 0);
	for (const ref of attachments) {
		attachmentRow.append(attachmentChip(ref, () => {
			attachments = attachments.filter(a => a !== ref);
			renderAttachments();
			renderSendButton();
			input.focus();
		}));
	}
}

/** Puts text in the input box, turning @-references at its start back into attachments. */
function takeLeadingMentions(text: string): string {
	const { refs, rest } = splitLeadingMentions(text);
	refs.forEach(addAttachment);
	return rest;
}

// --- Messages --------------------------------------------------------------------------------------

function clearEmptyState(): void {
	thread.querySelector('.empty')?.remove();
}

function showEmptyState(): void {
	thread.innerHTML = '';
	const empty = el('div', 'empty');
	empty.innerHTML = `<div class="empty-logo">${icons.nexora}</div><div class="empty-title">What can Nexora do for you?</div>`;
	const tips = el('div', 'empty-tips');
	const tipList: [string[], string, string?][] = [
		[['@'], 'Add a file', 'at-button'],
		[['/'], 'Run a command', 'slash-button'],
		[['⇧', 'Tab'], 'Switch mode'],
		[['Ctrl', 'Alt', 'K'], 'Add the editor selection'],
	];
	for (const [keys, tip, target] of tipList) {
		const row = el(target ? 'button' : 'div', 'empty-tip');
		const keyCell = el('span', 'empty-tip-keys');
		keys.forEach(k => keyCell.append(el('kbd', undefined, k)));
		row.append(keyCell, el('span', 'empty-tip-label', tip));
		if (target) row.addEventListener('click', () => $(target).click());
		tips.append(row);
	}
	empty.append(tips);
	const recent = sessions.filter(s => s.id !== currentSessionId).slice(0, 3);
	if (recent.length) {
		const list = el('div', 'empty-recent');
		list.append(el('div', 'empty-recent-heading', 'Recent'));
		for (const session of recent) {
			const row = el('button', 'empty-recent-item');
			row.append(el('span', 'history-title', session.title), el('span', 'history-time', timeAgo(session.updated)));
			row.addEventListener('click', () => send({ type: 'loadSession', id: session.id }));
			list.append(row);
		}
		empty.append(list);
	}
	thread.append(empty);
}

function addUserMessage(text: string, context?: EditorContext, time?: number): void {
	clearEmptyState();
	if (time) {
		const stamp = el('div', 'msg-time', new Date(time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
		stamp.title = new Date(time).toLocaleString();
		thread.append(stamp);
	}
	const box = el('div', 'msg user');
	const { refs, rest } = splitLeadingMentions(text);
	if (refs.length) {
		const files = el('div', 'attachments sent');
		for (const ref of refs) {
			files.append(attachmentChip(ref));
		}
		box.append(files);
	}
	if (rest) {
		const body = el('div', 'user-text');
		appendWithMentions(body, rest);
		box.append(body);
	}
	if (context) {
		const chip = el('span', 'chip small');
		chip.innerHTML = icons.file;
		chip.append(` ${contextLabel(context)}`);
		box.append(chip);
	}
	thread.append(box);
	scrollToBottom(true);
}

interface AssistantView { root: HTMLElement; body: HTMLElement; text: string; thinking?: HTMLDetailsElement; thinkingBody?: HTMLElement; reasoning: string; frame?: number }
const assistants = new Map<string, AssistantView>();

function startAssistant(id: string): AssistantView {
	clearEmptyState();
	const root = el('div', 'msg assistant');
	const body = el('div', 'markdown');
	root.append(body);
	thread.append(root);
	const view: AssistantView = { root, body, text: '', reasoning: '' };
	assistants.set(id, view);
	return view;
}

function ensureThinking(view: AssistantView): void {
	if (view.thinking) {
		return;
	}
	const details = el('details', 'thinking');
	const summary = el('summary');
	summary.innerHTML = `<span class="thinking-icon">${icons.thought}</span><span class="thinking-label">Thinking…</span>`;
	const body = el('div', 'thinking-body');
	details.append(summary, body);
	view.root.insertBefore(details, view.body);
	view.thinking = details;
	view.thinkingBody = body;
}

function scheduleRender(view: AssistantView): void {
	if (view.frame) {
		return;
	}
	view.frame = requestAnimationFrame(() => {
		view.frame = undefined;
		const stick = nearBottom();
		renderMarkdown(view.body, view.text);
		if (view.thinkingBody) {
			view.thinkingBody.textContent = view.reasoning;
		}
		if (stick) {
			scrollToBottom(true);
		}
	});
}

function finishAssistant(id: string, tokensPerSecond?: number): void {
	const view = assistants.get(id);
	if (!view) {
		return;
	}
	if (view.frame) {
		cancelAnimationFrame(view.frame);
		view.frame = undefined;
	}
	renderMarkdown(view.body, view.text);
	if (view.thinking) {
		view.thinking.querySelector('.thinking-label')!.textContent = 'Thought';
		view.thinkingBody!.textContent = view.reasoning;
	}
	if (!view.text.trim() && !view.reasoning.trim()) {
		view.root.remove();
	}
	if (tokensPerSecond) {
		view.root.title = `${tokensPerSecond.toFixed(1)} tokens/s`;
	}
	assistants.delete(id);
}

function addAssistantStatic(text: string, reasoning?: string): void {
	const id = `replay-${assistants.size}-${Date.now()}`;
	const view = startAssistant(id);
	view.text = text;
	if (reasoning) {
		ensureThinking(view);
		view.reasoning = reasoning;
	}
	finishAssistant(id);
}

const toolRows = new Map<string, HTMLElement>();

function renderTool(tool: ToolView): void {
	clearEmptyState();
	let row = toolRows.get(tool.id);
	if (!row) {
		row = el('div', 'msg tool');
		toolRows.set(tool.id, row);
		thread.append(row);
	}
	const wasOpen = row.querySelector('.tool-body.open') !== null;
	row.className = `msg tool status-${tool.status}`;
	row.innerHTML = '';

	const head = el('div', 'tool-head');
	head.append(el('span', 'tool-verb', tool.verb));
	if (tool.target) {
		const target = el('span', 'tool-target', tool.target);
		target.title = tool.target;
		if (tool.file) {
			target.classList.add('file-link');
			target.addEventListener('click', event => {
				event.stopPropagation();
				send({ type: 'openFile', path: tool.file! });
			});
		}
		head.append(target);
	}
	if (tool.diff) {
		const added = tool.diff.filter(l => l.kind === '+').length;
		const removed = tool.diff.filter(l => l.kind === '-').length;
		const stat = el('span', 'diff-stat');
		stat.append(el('span', 'added', `+${added}`), el('span', 'removed', `-${removed}`));
		head.append(stat);
	}
	row.append(head);

	const isCommand = tool.verb === 'Run';
	if (tool.todos && tool.status === 'done') {
		row.append(renderTodos(tool.todos));
	} else if (tool.status === 'running' && !tool.diff) {
		row.append(el('div', 'tool-summary muted', 'Running…'));
	} else if (tool.diff && tool.status !== 'denied') {
		row.append(renderDiff(tool.diff));
		if (tool.status === 'error' && tool.summary) {
			row.append(el('div', 'tool-summary', tool.summary));
		}
	} else if (isCommand && tool.status !== 'awaiting-approval') {
		const body = el('div', 'tool-body io');
		body.append(ioRow('IN', tool.target));
		if (tool.status === 'denied') {
			body.append(ioRow('OUT', 'Declined by you'));
		} else if (tool.output !== undefined) {
			body.append(ioRow('OUT', tool.output.trim() || '(no output)'));
		}
		const summary = el('div', 'tool-summary expandable', tool.status === 'denied' ? 'Declined by you' : tool.status === 'running' ? 'Running…' : tool.summary || 'Done');
		summary.title = 'Show command and output';
		row.append(summary, body);
		head.classList.add('expandable');
		const toggle = () => {
			body.classList.toggle('open');
			summary.classList.toggle('hidden', body.classList.contains('open'));
		};
		if (wasOpen || tool.status === 'error') {
			toggle();
		}
		head.addEventListener('click', toggle);
		summary.addEventListener('click', toggle);
	} else if (tool.summary || tool.status === 'denied') {
		const summary = el('div', 'tool-summary', tool.status === 'denied' ? 'Declined by you' : tool.summary);
		row.append(summary);
		if (tool.output && tool.output.trim() !== (tool.summary ?? '').trim()) {
			const output = el('pre', `tool-body tool-output${wasOpen ? ' open' : ''}`, tool.output);
			summary.classList.add('expandable');
			summary.title = 'Show output';
			summary.addEventListener('click', () => output.classList.toggle('open'));
			row.append(output);
		}
	}

	if (tool.status === 'awaiting-approval' && tool.approval) {
		row.append(renderApproval(tool));
	}
	scrollToBottom(true);
}

function renderTodos(todos: NonNullable<ToolView['todos']>): HTMLElement {
	const list = el('ul', 'todo-list');
	if (todos.length === 0) {
		list.append(el('li', 'todo muted', 'Task list cleared'));
	}
	for (const todo of todos) {
		const item = el('li', `todo todo-${todo.status}`);
		item.append(el('span', 'todo-box', todo.status === 'completed' ? '☒' : todo.status === 'in_progress' ? '◼' : '☐'), el('span', 'todo-text', todo.content));
		list.append(item);
	}
	return list;
}

function ioRow(label: string, text: string): HTMLElement {
	const row = el('div', 'io-row');
	row.append(el('span', 'io-label', label), el('pre', 'io-text', text));
	return row;
}

function renderDiff(lines: NonNullable<ToolView['diff']>): HTMLElement {
	const box = el('div', 'diff');
	for (const line of lines) {
		if (line.kind === '…') {
			box.append(el('div', 'diff-line gap', '⋯'));
			continue;
		}
		const row = el('div', `diff-line ${line.kind === '+' ? 'add' : line.kind === '-' ? 'del' : 'ctx'}`);
		row.append(el('span', 'diff-num', line.line ? String(line.line) : ''), el('span', 'diff-sign', line.kind === ' ' ? ' ' : line.kind), el('span', 'diff-text', line.text || ' '));
		box.append(row);
	}
	return box;
}

let activeApproval: { toolId: string; options: HTMLElement[]; index: number } | undefined;

function renderApproval(tool: ToolView): HTMLElement {
	const card = el('div', 'approval');
	if (tool.approval!.reason) {
		card.append(el('div', 'approval-reason', tool.approval!.reason));
	}
	card.append(el('div', 'approval-question', tool.approval!.question));
	if (tool.approval!.kind === 'command') {
		card.append(el('pre', 'approval-command', tool.target));
	} else {
		card.append(el('div', 'approval-hint', 'The change is also open in a diff editor.'));
	}
	const choices: { decision: ApprovalDecision; label: string }[] = [
		{ decision: 'allow', label: 'Yes' },
		{ decision: 'always', label: tool.approval!.alwaysLabel },
		{ decision: 'deny', label: 'No, and tell Nexora what to do differently (Esc)' },
	];
	const options = choices.map((choice, i) => {
		const option = el('button', 'approval-option');
		option.append(el('span', 'approval-key', String(i + 1)), el('span', undefined, choice.label));
		option.addEventListener('click', () => decide(tool.id, choice.decision));
		option.addEventListener('mouseenter', () => focusOption(i));
		card.append(option);
		return option;
	});
	activeApproval = { toolId: tool.id, options, index: 0 };
	focusOption(0);
	return card;
}

function focusOption(index: number): void {
	if (!activeApproval) {
		return;
	}
	activeApproval.index = index;
	activeApproval.options.forEach((option, i) => option.classList.toggle('selected', i === index));
}

function decide(toolId: string, decision: ApprovalDecision): void {
	send({ type: 'approve', toolId, decision });
	activeApproval = undefined;
	if (decision === 'deny') {
		input.focus();
	}
}

function addNotice(text: string, isError = false): void {
	clearEmptyState();
	thread.append(el('div', `msg notice${isError ? ' error' : ''}`, text));
	scrollToBottom(true);
}

function replay(items: TranscriptItem[]): void {
	thread.innerHTML = '';
	toolRows.clear();
	assistants.clear();
	if (items.length === 0) {
		showEmptyState();
		return;
	}
	for (const item of items) {
		if (item.kind === 'user') {
			addUserMessage(item.text, item.context, item.time);
		} else if (item.kind === 'assistant') {
			addAssistantStatic(item.text, item.reasoning);
		} else if (item.kind === 'tool') {
			renderTool(item.tool);
		} else {
			addNotice(item.text, item.isError);
		}
	}
	scrollToBottom(true);
}

// --- Working indicator -----------------------------------------------------------------------------

let workingTimer: ReturnType<typeof setInterval> | undefined;
let workingStarted = 0;
let streamedChars = 0;

function setWorkingVerb(verb: string): void {
	$('working-verb').textContent = verb;
}

/** While Nexora works the button stops it, or queues the message once there is text to send. */
function renderSendButton(): void {
	renderSuggestion();
	const stop = busy && !input.value.trim() && attachments.length === 0;
	const state = stop ? 'stop' : busy ? 'queue' : 'send';
	if (sendButton.dataset.state === state) {
		return;
	}
	sendButton.dataset.state = state;
	sendButton.innerHTML = stop ? icons.stop : icons.send;
	sendButton.title = stop ? 'Stop (Esc)' : busy ? 'Queue message (Enter): Nexora reads it at its next step' : 'Send (Enter)';
	sendButton.classList.toggle('stop', stop);
}

/** Whether the suggestion is shown: the box is empty and Nexora is not working. */
function suggestionShown(): boolean {
	return !!suggestion && !busy && !input.value && attachments.length === 0;
}

/** Shows the suggestion as the input box's placeholder, with a hint to take it. */
function renderSuggestion(): void {
	const shown = suggestionShown();
	input.placeholder = shown ? suggestion! : busy ? 'Queue another message…' : 'Ask Nexora to edit, explain or fix code…';
	$('suggestion-hint').classList.toggle('hidden', !shown);
	$('input-box').classList.toggle('has-suggestion', shown);
}

function setSuggestion(text: string | undefined): void {
	suggestion = text;
	renderSuggestion();
}

/** Puts the suggestion in the input box to edit or send. */
function acceptSuggestion(): void {
	input.value = suggestion ?? '';
	input.setSelectionRange(input.value.length, input.value.length);
	autosize();
	renderSendButton();
}

function renderQueue(): void {
	queueList.innerHTML = '';
	queueList.classList.toggle('hidden', queued.length === 0);
	if (queued.length === 0) {
		return;
	}
	const heading = el('div', 'queue-heading');
	heading.append(el('span', undefined, `Queued · Nexora reads ${queued.length === 1 ? 'it' : 'them'} at its next step`), el('span', 'spacer'), el('kbd', undefined, '↑'), ' to edit');
	queueList.append(heading);
	for (const item of queued) {
		const row = el('div', 'queue-item');
		const text = el('span', 'queue-text');
		appendWithMentions(text, item.text);
		row.append(text);
		const remove = el('button', 'icon-button queue-remove', '×');
		remove.title = 'Remove from queue';
		remove.addEventListener('click', () => {
			send({ type: 'unqueue', id: item.id });
			input.focus();
		});
		row.append(remove);
		queueList.append(row);
	}
	scrollToBottom();
}

/** Takes every queued message back into the input box, to edit before it is sent. */
function editQueued(): void {
	const text = queued.map(item => item.text).join('\n\n');
	for (const item of queued) {
		send({ type: 'unqueue', id: item.id });
	}
	queued = [];
	renderQueue();
	restoreInput(text);
}

/** Puts text back in the input box, in front of anything already typed there. */
function restoreInput(text: string): void {
	text = takeLeadingMentions(text);
	input.value = input.value.trim() ? `${text}\n\n${input.value}` : text;
	input.focus();
	input.setSelectionRange(input.value.length, input.value.length);
	autosize();
	renderSendButton();
}

function setBusy(value: boolean): void {
	busy = value;
	if (busy) {
		suggestion = undefined;
	}
	renderSendButton();
	working.classList.toggle('hidden', !busy);
	clearInterval(workingTimer);
	if (busy) {
		workingStarted = Date.now();
		streamedChars = 0;
		setWorkingVerb('Thinking');
		workingTimer = setInterval(() => {
			const seconds = Math.floor((Date.now() - workingStarted) / 1000);
			const tokens = Math.round(streamedChars / 4);
			$('working-meta').textContent = `(${seconds}s${tokens ? ` · ↓ ${tokens} tokens` : ''} · esc to interrupt)`;
		}, 120);
	} else {
		activeApproval = undefined;
	}
}

// --- Composer --------------------------------------------------------------------------------------

function renderContext(): void {
	contextRow.innerHTML = '';
	if (!editorContext) {
		return;
	}
	const chip = el('button', `chip${includeContext ? '' : ' excluded'}`);
	chip.title = includeContext ? 'Nexora will see this. Click to leave it out.' : 'Left out. Click to include it.';
	chip.innerHTML = includeContext ? icons.eye : icons.eyeOff;
	chip.append(` ${contextLabel(editorContext)}`);
	chip.title = `${editorContext.path}${editorContext.startLine ? ` (selected lines)` : ''}. ${chip.title}`;
	chip.addEventListener('click', () => {
		includeContext = !includeContext;
		renderContext();
	});
	contextRow.append(chip);
}

function renderMode(): void {
	const current = modes.find(m => m.id === mode)!;
	modeButton.innerHTML = modeIcons[mode];
	modeButton.append(el('span', 'mode-label', current.label));
	const caret = el('span', 'mode-caret');
	caret.innerHTML = chevron;
	modeButton.append(caret);
	modeButton.title = `${current.hint}. Click to choose a mode, Shift+Tab to switch.`;
	modeButton.dataset.mode = mode;
}

const modeIcons: Record<Mode, string> = { ask: icons.modeAsk, auto: icons.modeAuto, full: icons.modeFull, plan: icons.modePlan };
const chevron = '<svg viewBox="0 0 16 16" width="10" height="10"><path fill="none" stroke="currentColor" stroke-width="1.5" d="M4 10l4-4 4 4"/></svg>';
const check = '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="none" stroke="currentColor" stroke-width="1.6" d="M3 8.5l3.2 3L13 4.5"/></svg>';
let modeMenuIndex = 0;

function modeMenuOpen(): boolean {
	return !modeMenu.classList.contains('hidden');
}

function openModeMenu(): void {
	closePopup();
	modeMenu.innerHTML = '';
	modeMenu.append(el('div', 'mode-menu-title', 'Mode'));
	modes.forEach((m, i) => {
		const item = el('button', 'mode-item');
		item.dataset.mode = m.id;
		item.setAttribute('role', 'menuitemradio');
		item.setAttribute('aria-checked', String(m.id === mode));
		const icon = el('span', 'mode-item-icon');
		icon.innerHTML = modeIcons[m.id];
		const text = el('span', 'mode-item-text');
		text.append(el('span', 'mode-item-label', m.label), el('span', 'mode-item-hint', m.hint));
		const mark = el('span', 'mode-item-check');
		if (m.id === mode) {
			mark.innerHTML = check;
		}
		item.append(icon, text, mark, el('span', 'mode-item-key', String(i + 1)));
		item.addEventListener('click', event => {
			event.stopPropagation();
			chooseMode(m.id);
		});
		item.addEventListener('mouseenter', () => moveModeMenu(i - modeMenuIndex));
		modeMenu.append(item);
	});
	modeMenu.append(el('div', 'mode-menu-footer', '↑↓ to move · Enter to choose · Shift+Tab to switch without the menu'));
	modeMenuIndex = Math.max(0, modes.findIndex(m => m.id === mode));
	moveModeMenu(0);
	modeMenu.classList.remove('hidden');
	modeButton.setAttribute('aria-expanded', 'true');
}

function closeModeMenu(): void {
	modeMenu.classList.add('hidden');
	modeButton.setAttribute('aria-expanded', 'false');
}

function moveModeMenu(delta: number): void {
	modeMenuIndex = (modeMenuIndex + delta + modes.length) % modes.length;
	modeMenu.querySelectorAll('.mode-item').forEach((item, i) => item.classList.toggle('selected', i === modeMenuIndex));
}

function chooseMode(next: Mode): void {
	closeModeMenu();
	if (next !== mode) {
		setMode(next);
	}
	input.focus();
}

/** Keys while the mode menu is open. True when the key was used. */
function handleModeMenuKey(event: KeyboardEvent): boolean {
	const n = Number(event.key);
	if (n >= 1 && n <= modes.length) {
		chooseMode(modes[n - 1].id);
	} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (event.key === 'Tab' && !event.shiftKey)) {
		moveModeMenu(event.key === 'ArrowUp' ? -1 : 1);
	} else if (event.key === 'Enter' || event.key === ' ') {
		chooseMode(modes[modeMenuIndex].id);
	} else if (event.key === 'Escape') {
		closeModeMenu();
		input.focus();
	} else {
		return false;
	}
	event.preventDefault();
	event.stopPropagation();
	return true;
}

function setMode(next: Mode): void {
	closeModeMenu();
	mode = next;
	renderMode();
	send({ type: 'setMode', mode });
}

function renderModels(): void {
	modelSelect.innerHTML = '';
	const defaultModel = models.find(m => m.isDefault);
	const auto = el('option', undefined, defaultModel ? defaultModel.id : 'Default model');
	auto.title = "The server's default model";
	auto.value = '';
	modelSelect.append(auto);
	for (const model of models) {
		const option = el('option', undefined, model.label);
		option.value = model.id;
		modelSelect.append(option);
	}
	modelSelect.value = models.some(m => m.id === currentModel) ? currentModel : '';
}

function autosize(): void {
	input.style.height = 'auto';
	input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
}

function submit(): void {
	// Enter in the empty box sends the suggestion shown there.
	const typed = suggestionShown() ? suggestion! : input.value.trim();
	if (!typed && attachments.length === 0) {
		return;
	}
	const command = attachments.length ? undefined : slashCommands.find(c => c.name === typed.toLowerCase());
	if (command && runSlashCommand(command.name)) {
		input.value = '';
		autosize();
		return;
	}
	// Attachments go in front of the message as @-references, which the extension reads into the context.
	const text = [attachments.map(ref => `@${ref}`).join(' '), typed].filter(Boolean).join('\n\n');
	attachments = [];
	renderAttachments();
	promptHistory.unshift(text);
	promptHistory.splice(50);
	vscode.setState({ ...vscode.getState(), promptHistory });
	historyIndex = -1;
	// While Nexora works this queues the message; the extension shows it in the queue.
	send({ type: 'send', text, includeContext });
	suggestion = undefined;
	input.value = '';
	autosize();
	closePopup();
	renderSendButton();
}

/** Returns true when the command is handled here and nothing should be sent. */
function runSlashCommand(name: string): boolean {
	switch (name) {
		case '/plan': setMode('plan'); return true;
		case '/ask': setMode('ask'); return true;
		case '/auto': setMode('auto'); return true;
		case '/yolo': setMode('full'); return true;
		case '/history': toggleHistory(true); return true;
		case '/tab': send({ type: 'openInTab' }); return true;
		case '/offload': send({ type: 'setExpertOffload' }); return true;
		case '/memory': send({ type: 'openMemory' }); return true;
		case '/new':
		case '/clear': send({ type: 'newChat' }); return true;
	}
	return false;
}

// Pop-up for @ file mentions and / commands.
type PopupItem = { label: string; detail?: string; apply: () => void };
let popupItems: PopupItem[] = [];
let popupIndex = 0;
let pendingFileQuery: string | undefined;

function currentToken(): { kind: '@' | '/'; query: string; start: number } | undefined {
	const before = input.value.slice(0, input.selectionStart);
	const mention = /(^|\s)@([\w./\\-]*)$/.exec(before);
	if (mention) {
		return { kind: '@', query: mention[2], start: before.length - mention[2].length - 1 };
	}
	const slash = /^\/(\w*)$/.exec(before);
	if (slash) {
		return { kind: '/', query: slash[1], start: 0 };
	}
	return undefined;
}

function updatePopup(): void {
	const token = currentToken();
	if (!token) {
		closePopup();
		return;
	}
	if (token.kind === '/') {
		showPopup(slashCommands
			.filter(c => c.name.slice(1).startsWith(token.query.toLowerCase()))
			.map(c => ({ label: c.name, detail: c.detail, apply: () => replaceToken(token.start, `${c.name}`) })));
	} else {
		pendingFileQuery = token.query;
		send({ type: 'searchFiles', query: token.query });
	}
}

function replaceToken(start: number, text: string): void {
	const end = input.selectionStart;
	input.value = input.value.slice(0, start) + text + input.value.slice(end);
	const caret = start + text.length;
	input.setSelectionRange(caret, caret);
	input.focus();
	closePopup();
	autosize();
}

function showPopup(items: PopupItem[]): void {
	popupItems = items;
	popupIndex = 0;
	if (items.length === 0) {
		closePopup();
		return;
	}
	popup.innerHTML = '';
	items.forEach((item, i) => {
		const row = el('div', `popup-item${i === 0 ? ' selected' : ''}`);
		row.append(el('span', 'popup-label', item.label));
		if (item.detail) {
			row.append(el('span', 'popup-detail', item.detail));
		}
		row.addEventListener('mousedown', event => {
			event.preventDefault();
			item.apply();
		});
		popup.append(row);
	});
	popup.classList.remove('hidden');
}

function movePopup(delta: number): void {
	popupIndex = (popupIndex + delta + popupItems.length) % popupItems.length;
	[...popup.children].forEach((row, i) => row.classList.toggle('selected', i === popupIndex));
}

function closePopup(): void {
	popup.classList.add('hidden');
	popupItems = [];
	pendingFileQuery = undefined;
}

function toggleHistory(show?: boolean): void {
	const visible = show ?? historyPanel.classList.contains('hidden');
	historyPanel.classList.toggle('hidden', !visible);
	$('session-button').classList.toggle('open', visible);
	if (visible) {
		historySearch.value = '';
		renderSessions();
		send({ type: 'listSessions' });
		historySearch.focus();
	}
}

function renderSessions(): void {
	const current = sessions.find(s => s.id === currentSessionId);
	$('session-title').textContent = current?.title ?? 'New chat';
	if (historyPanel.classList.contains('hidden')) {
		return;
	}
	historyList.innerHTML = '';
	const query = historySearch.value.trim().toLowerCase();
	const shown = sessions.filter(s => !query || s.title.toLowerCase().includes(query));
	if (shown.length === 0) {
		historyList.append(el('div', 'history-empty', query ? 'No matching conversations.' : 'No saved conversations in this workspace yet.'));
	}
	let lastGroup = '';
	for (const session of shown) {
		const group = dayGroup(session.updated);
		if (group !== lastGroup) {
			historyList.append(el('div', 'history-heading', group));
			lastGroup = group;
		}
		const row = el('div', `history-item${session.id === currentSessionId ? ' current' : ''}`);
		row.tabIndex = 0;
		const remove = el('button', 'icon-button history-delete');
		remove.innerHTML = icons.trash;
		remove.title = 'Delete conversation';
		remove.addEventListener('click', event => {
			event.stopPropagation();
			send({ type: 'deleteSession', id: session.id });
		});
		row.append(el('span', 'history-title', session.title), el('span', 'history-time', timeAgo(session.updated)), remove);
		const open = () => {
			send({ type: 'loadSession', id: session.id });
			toggleHistory(false);
			input.focus();
		};
		row.addEventListener('click', open);
		row.addEventListener('keydown', event => event.key === 'Enter' && open());
		historyList.append(row);
	}
}

function dayGroup(time: number): string {
	const day = (t: number) => new Date(t).toDateString();
	const now = Date.now();
	if (day(time) === day(now)) { return 'Today'; }
	if (day(time) === day(now - 86_400_000)) { return 'Yesterday'; }
	if (now - time < 7 * 86_400_000) { return 'This week'; }
	return 'Older';
}

function timeAgo(time: number): string {
	const minutes = Math.round((Date.now() - time) / 60000);
	if (minutes < 1) { return 'now'; }
	if (minutes < 60) { return `${minutes}m`; }
	if (minutes < 60 * 24) { return `${Math.round(minutes / 60)}h`; }
	return `${Math.round(minutes / 1440)}d`;
}

// --- Events ----------------------------------------------------------------------------------------

input.addEventListener('input', () => {
	autosize();
	updatePopup();
	renderSendButton();
});

input.addEventListener('keydown', event => {
	if (modeMenuOpen() && handleModeMenuKey(event)) {
		return;
	}
	if (!popup.classList.contains('hidden') && popupItems.length) {
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			movePopup(event.key === 'ArrowDown' ? 1 : -1);
			return;
		}
		if (event.key === 'Enter' || event.key === 'Tab') {
			event.preventDefault();
			popupItems[popupIndex].apply();
			return;
		}
		if (event.key === 'Escape') {
			event.preventDefault();
			closePopup();
			return;
		}
	}
	if (event.key === 'Backspace' && attachments.length && input.selectionStart === 0 && input.selectionEnd === 0) {
		event.preventDefault();
		attachments.pop();
		renderAttachments();
		renderSendButton();
		return;
	}
	if (suggestionShown() && ((event.key === 'Tab' && !event.shiftKey) || event.key === 'ArrowRight') && !event.ctrlKey && !event.altKey && !event.metaKey) {
		event.preventDefault();
		acceptSuggestion();
	} else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
		event.preventDefault();
		submit();
	} else if (event.key === 'Tab' && event.shiftKey) {
		event.preventDefault();
		setMode(modes[(modes.findIndex(m => m.id === mode) + 1) % modes.length].id);
	} else if (event.key === 'ArrowUp' && !input.value.trim() && queued.length) {
		event.preventDefault();
		editQueued();
	} else if (event.key === 'ArrowUp' && !input.value.includes('\n') && input.selectionStart === 0 && promptHistory.length) {
		event.preventDefault();
		historyIndex = Math.min(historyIndex + 1, promptHistory.length - 1);
		attachments = [];
		renderAttachments();
		input.value = takeLeadingMentions(promptHistory[historyIndex]);
		autosize();
	} else if (event.key === 'ArrowDown' && historyIndex >= 0 && !input.value.includes('\n')) {
		event.preventDefault();
		historyIndex--;
		attachments = [];
		renderAttachments();
		input.value = historyIndex >= 0 ? takeLeadingMentions(promptHistory[historyIndex]) : '';
		autosize();
	}
});

document.addEventListener('keydown', event => {
	if (modeMenuOpen() && handleModeMenuKey(event)) {
		return;
	}
	if (activeApproval) {
		const n = Number(event.key);
		// Digits typed into a message (e.g. one being queued) are text, not an answer.
		if (n >= 1 && n <= 3 && (event.target !== input || !input.value)) {
			event.preventDefault();
			activeApproval.options[n - 1].click();
			return;
		}
		if (event.target !== input || !input.value) {
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				focusOption((activeApproval.index + (event.key === 'ArrowDown' ? 1 : 2)) % 3);
				return;
			}
			if (event.key === 'Enter') {
				event.preventDefault();
				activeApproval.options[activeApproval.index].click();
				return;
			}
		}
		if (event.key === 'Escape') {
			event.preventDefault();
			activeApproval.options[2].click();
			return;
		}
	}
	if (event.key === 'Escape' && busy && popup.classList.contains('hidden')) {
		event.preventDefault();
		send({ type: 'stop' });
	}
});

sendButton.addEventListener('click', () => busy && !input.value.trim() && !attachments.length ? send({ type: 'stop' }) : submit());
modeButton.addEventListener('click', event => {
	event.stopPropagation();
	if (modeMenuOpen()) {
		closeModeMenu();
	} else {
		openModeMenu();
	}
});
modelSelect.addEventListener('change', () => {
	currentModel = modelSelect.value;
	send({ type: 'setModel', model: currentModel });
});
$('session-button').addEventListener('click', event => {
	event.stopPropagation();
	toggleHistory();
});
$('new-chat-button').addEventListener('click', () => {
	send({ type: 'newChat' });
	input.focus();
});
$('new-tab-button').addEventListener('click', () => send({ type: 'openInTab' }));
$('at-button').addEventListener('click', () => insertTrigger('@'));
$('slash-button').addEventListener('click', () => {
	if (!input.value.startsWith('/')) {
		input.value = '/' + input.value.trimStart();
		input.setSelectionRange(1, 1);
	}
	input.focus();
	updatePopup();
});
historySearch.addEventListener('input', renderSessions);
historySearch.addEventListener('keydown', event => {
	if (event.key === 'Escape') {
		event.stopPropagation();
		toggleHistory(false);
		input.focus();
	} else if (event.key === 'ArrowDown') {
		event.preventDefault();
		(historyList.querySelector('.history-item') as HTMLElement | null)?.focus();
	}
});
historyList.addEventListener('keydown', event => {
	const items = [...historyList.querySelectorAll<HTMLElement>('.history-item')];
	const index = items.indexOf(document.activeElement as HTMLElement);
	if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
		event.preventDefault();
		const next = index + (event.key === 'ArrowDown' ? 1 : -1);
		(next < 0 ? historySearch : items[Math.min(next, items.length - 1)]).focus();
	} else if (event.key === 'Escape') {
		toggleHistory(false);
		input.focus();
	}
});
document.addEventListener('click', event => {
	if (modeMenuOpen() && !modeMenu.contains(event.target as Node)) {
		closeModeMenu();
	}
	if (!historyPanel.contains(event.target as Node)) {
		toggleHistory(false);
	}
});
window.addEventListener('focus', () => send({ type: 'focus' }));

/** Types @ (or another trigger) at the caret, with a space before it if needed, and opens its pop-up. */
function insertTrigger(trigger: string): void {
	const at = input.selectionStart;
	const before = input.value.slice(0, at);
	const text = (before && !/\s$/.test(before) ? ' ' : '') + trigger;
	input.value = before + text + input.value.slice(input.selectionEnd);
	input.setSelectionRange(at + text.length, at + text.length);
	input.focus();
	autosize();
	updatePopup();
}

// --- Usage window clock ----------------------------------------------------------------------------

let usageWindow: UsageWindowView | undefined;
const windowButton = $<HTMLButtonElement>('window-button');
windowButton.addEventListener('click', () => send({ type: 'showUsage' }));
// The countdown moves on by itself; the extension only sends a new window when usage changes.
setInterval(() => renderUsageWindow(), 30_000);

/** Time left as "2h 5m", "57m" or "<1m". */
function timeLeft(ms: number): string {
	const minutes = Math.ceil(ms / 60_000);
	if (minutes < 1) {
		return '<1m';
	}
	const h = Math.floor(minutes / 60);
	return h ? `${h}h ${minutes % 60}m` : `${minutes}m`;
}

function renderUsageWindow(): void {
	const left = usageWindow ? usageWindow.resetsAt - Date.now() : 0;
	windowButton.classList.toggle('hidden', left <= 0);
	if (!usageWindow || left <= 0) {
		return;
	}
	const clock = new Date(usageWindow.resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
	const used = usageWindow.fraction !== undefined ? `${Math.round(usageWindow.fraction * 100)}% used · ` : '';
	$('window-time').textContent = timeLeft(left);
	windowButton.title = `Session (5hr): ${used}${usageWindow.detail}\nResets in ${timeLeft(left)}, at ${clock}. Click for Server & Usage.`;
	windowButton.classList.toggle('warn', (usageWindow.fraction ?? 0) >= 0.8);
}

function applyLocation(): void {
	document.body.dataset.location = location;
	$('new-tab-button').classList.toggle('hidden', location === 'tab');
}

window.addEventListener('message', (event: MessageEvent<ToWebview>) => {
	const message = event.data;
	switch (message.type) {
		case 'init':
			location = message.location;
			applyLocation();
			models = message.models;
			currentModel = message.model;
			mode = message.mode;
			renderModels();
			renderMode();
			break;
		case 'server': {
			const server = $('server');
			server.classList.toggle('ok', message.ok);
			server.classList.toggle('bad', !message.ok);
			server.title = message.ok ? `Nexora server: ${message.text}` : `${message.text}. Start the AI server and the API server.`;
			break;
		}
		case 'busy':
			setBusy(message.busy);
			break;
		case 'transcript':
			replay(message.items);
			break;
		case 'userMessage':
			addUserMessage(message.text, message.context, message.time);
			break;
		case 'assistantStart':
			startAssistant(message.id);
			setWorkingVerb('Thinking');
			break;
		case 'reasoningDelta': {
			const view = assistants.get(message.id);
			if (view) {
				ensureThinking(view);
				view.reasoning += message.text;
				streamedChars += message.text.length;
				scheduleRender(view);
			}
			break;
		}
		case 'assistantDelta': {
			const view = assistants.get(message.id);
			if (view) {
				view.text += message.text;
				streamedChars += message.text.length;
				setWorkingVerb('Writing');
				scheduleRender(view);
			}
			break;
		}
		case 'assistantEnd':
			finishAssistant(message.id, message.tokensPerSecond);
			break;
		case 'tool':
			renderTool(message.tool);
			if (message.tool.status === 'running') {
				setWorkingVerb(message.tool.name === 'compact' ? 'Compacting' : message.tool.todos !== undefined || message.tool.name === 'todo_write' ? 'Planning' : message.tool.verb === 'Run' ? 'Running' : message.tool.verb === 'Edit' || message.tool.verb === 'Write' ? 'Editing' : 'Reading');
			} else if (message.tool.status === 'awaiting-approval') {
				setWorkingVerb('Waiting for you');
			}
			break;
		case 'notice':
			addNotice(message.text, message.isError);
			break;
		case 'editorContext':
			if (message.context?.path !== editorContext?.path || message.context?.startLine !== editorContext?.startLine || message.context?.endLine !== editorContext?.endLine) {
				if (message.context?.path !== editorContext?.path) {
					includeContext = true;
				}
				editorContext = message.context;
				renderContext();
			}
			break;
		case 'insertText': {
			const ref = /^@(\S+)\s*$/.exec(message.text);
			if (ref) {
				addAttachment(ref[1]);
				input.focus();
				break;
			}
			input.focus();
			replaceToken(input.selectionStart, (input.value && !/\s$/.test(input.value.slice(0, input.selectionStart)) ? ' ' : '') + message.text);
			break;
		}
		case 'mode':
			mode = message.mode;
			renderMode();
			break;
		case 'sessions':
			sessions = message.sessions;
			currentSessionId = message.currentId;
			vscode.setState({ ...vscode.getState(), promptHistory, sessionId: currentSessionId });
			renderSessions();
			if (thread.querySelector('.empty')) {
				showEmptyState();
			}
			break;
		case 'showHistory':
			toggleHistory(true);
			break;
		case 'queue':
			queued = message.items;
			renderQueue();
			break;
		case 'restoreInput':
			restoreInput(message.text);
			break;
		case 'suggestion':
			setSuggestion(message.text);
			break;
		case 'usageWindow':
			usageWindow = message.window;
			renderUsageWindow();
			break;
		case 'fileResults': {
			const token = currentToken();
			if (token?.kind === '@' && message.query === pendingFileQuery) {
				showPopup(message.files.map(file => ({
					label: file.split('/').pop()!,
					detail: file,
					apply: () => {
						replaceToken(token.start, '');
						addAttachment(file);
					},
				})));
			}
			break;
		}
	}
});

applyLocation();
showEmptyState();
renderMode();
renderContext();
send({ type: 'ready' });
input.focus();
