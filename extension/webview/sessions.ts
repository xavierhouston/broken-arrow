/** The side bar: one page, scrolled as a whole, with two collapsible sections: Account & Usage, and Session Manager. */

import type { FromSidebar, GroupRow, SessionRow, ToSidebar, UsageState } from '../src/sidebarProtocol.ts';
import { identiconSvg } from './identicon.ts';

declare function acquireVsCodeApi(): { postMessage(message: FromSidebar): void; getState(): any; setState(state: any): void };
const vscode = acquireVsCodeApi();
const send = (message: FromSidebar) => vscode.postMessage(message);

const icons = {
	plus: '<svg viewBox="0 0 16 16" width="16" height="16"><path fill="none" stroke="currentColor" stroke-width="1.5" d="M8 2.5v11M2.5 8h11"/></svg>',
	plusSmall: '<svg viewBox="0 0 16 16" width="13" height="13"><path fill="none" stroke="currentColor" stroke-width="1.5" d="M8 3v10M3 8h10"/></svg>',
	filter: '<svg viewBox="0 0 16 16" width="14" height="14"><path fill="currentColor" d="M1.5 2.5h13L9.5 8.5v5l-3-1.5V8.5z"/></svg>',
	chevron: '<svg viewBox="0 0 16 16" width="11" height="11"><path fill="none" stroke="currentColor" stroke-width="1.6" d="M4 6l4 4 4-4"/></svg>',
	bolt: '<svg viewBox="0 0 16 16" width="13" height="13"><path fill="currentColor" d="M9.5 1 3 9h4l-1 6 6.5-8h-4z"/></svg>',
	search: '<svg viewBox="0 0 16 16" width="14" height="14"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path stroke="currentColor" stroke-width="1.5" d="M10.3 10.3 14 14"/></svg>',
	folder: '<svg viewBox="0 0 16 16" width="13" height="13"><path fill="none" stroke="currentColor" stroke-width="1.2" d="M1.5 3.5h4.5l1.5 1.5h7v8.5h-13z"/></svg>',
	more: '<svg viewBox="0 0 16 16" width="13" height="13"><circle cx="3.5" cy="8" r="1.2" fill="currentColor"/><circle cx="8" cy="8" r="1.2" fill="currentColor"/><circle cx="12.5" cy="8" r="1.2" fill="currentColor"/></svg>',
};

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

function timeAgo(time: number): string {
	const minutes = Math.round((Date.now() - time) / 60000);
	if (minutes < 1) { return 'now'; }
	if (minutes < 60) { return `${minutes}m`; }
	if (minutes < 60 * 24) { return `${Math.round(minutes / 60)}h`; }
	return `${Math.round(minutes / 1440)}d`;
}

// --- Sections --------------------------------------------------------------------------------------

type SectionId = 'usage' | 'sessions';
const root = document.getElementById('app')!;
const collapsed: Record<SectionId, boolean> = { usage: false, sessions: false, ...vscode.getState()?.collapsed };

/** A section with a header like VS Code's own view headers: click it to fold the section away. */
function makeSection(id: SectionId, title: string): HTMLElement {
	const box = el('section', `section${collapsed[id] ? ' collapsed' : ''}`);
	const head = el('button', 'section-head');
	head.innerHTML = icons.chevron;
	head.append(el('span', undefined, title));
	head.setAttribute('aria-expanded', String(!collapsed[id]));
	head.addEventListener('click', () => {
		collapsed[id] = !collapsed[id];
		box.classList.toggle('collapsed', collapsed[id]);
		head.setAttribute('aria-expanded', String(!collapsed[id]));
		saveState();
	});
	const body = el('div', `section-body ${id}-body`);
	box.append(head, body);
	root.append(box);
	return body;
}

const usageApp = makeSection('usage', 'Account & Usage');
const sessionsApp = makeSection('sessions', 'Session Manager');

// --- Server & Usage --------------------------------------------------------------------------------

let showDetails = false;
let usage: UsageState | undefined;

function renderUsage(): void {
	const app = usageApp;
	app.innerHTML = '';
	if (!usage) {
		app.append(el('div', 'muted pad', 'Connecting…'));
		return;
	}
	const toggle = el('button', 'link', showDetails ? 'Hide details' : 'View details');
	toggle.addEventListener('click', () => {
		showDetails = !showDetails;
		if (showDetails) {
			send({ type: 'refresh' });
		}
		renderUsage();
	});
	app.append(toggle);

	renderAccount(usage);

	app.append(el('div', 'heading', 'Server'));
	const status = el('div', `server-line ${usage.server.ok ? 'ok' : 'bad'}`);
	status.append(el('span', 'dot'), el('span', 'server-text', usage.server.ok ? usage.server.text : usage.server.text));
	status.title = usage.server.url;
	app.append(status);
	// Only when the server can't be reached; otherwise the address is changed with "Arrow: Connect to Server".
	if (usage.server.needsConnect) {
		const connect = el('button', 'button-primary', 'Connect to server…');
		connect.addEventListener('click', () => send({ type: 'connect' }));
		app.append(connect);
	}
	if (showDetails) {
		const list = el('dl', 'details');
		for (const [key, value] of usage.server.details) {
			list.append(el('dt', undefined, key), el('dd', undefined, value));
		}
		if (!usage.server.details.length) {
			list.append(el('dd', 'muted', 'The API server is not answering.'));
		}
		app.append(list);
	}

	app.append(el('div', 'heading', 'Usage'));
	for (const bar of usage.bars) {
		const item = el('div', 'usage-item');
		const top = el('div', 'usage-top');
		top.append(el('span', undefined, bar.label), el('span', 'usage-value', bar.value));
		item.append(top);
		if (bar.fraction !== undefined) {
			const track = el('div', 'bar');
			const fill = el('div', `bar-fill${bar.fraction > 0.9 ? ' high' : ''}`);
			fill.style.width = `${Math.max(bar.fraction > 0 ? 2 : 0, bar.fraction * 100)}%`;
			track.append(fill);
			item.append(track);
		}
		if (bar.caption) {
			item.append(el('div', 'caption', bar.caption));
		}
		app.append(item);
	}

	if (usage.version) {
		app.append(el('div', 'version', `Arrow v${usage.version}`));
	}
}

function link(text: string, message: FromSidebar, title?: string): HTMLButtonElement {
	const button = el('button', 'link', text);
	if (title) {
		button.title = title;
	}
	button.addEventListener('click', () => send(message));
	return button;
}

function renderAccount(state: UsageState): void {
	const app = usageApp;
	const account = state.account;
	app.append(el('div', 'heading', 'Account'));
	if (account.state === 'signedIn') {
		const who = el('div', 'account-line');
		const avatar = el('span', 'avatar');
		avatar.append(identiconSvg({ name: account.name, email: account.email }, ((account.name || account.email || '?').trim()[0] ?? '?').toUpperCase()));
		const names = el('div', 'account-names');
		names.append(el('div', 'account-name', account.name || account.email || ''));
		if (account.name) {
			names.append(el('div', 'muted small', account.email ?? ''));
		}
		who.append(avatar, names);
		app.append(who);

		const plan = el('div', 'plan-line');
		plan.append(el('span', 'plan-badge', account.plan ? `${account.plan} plan` : 'No plan'));
		if (account.planCaption) {
			plan.append(el('span', 'muted small', account.planCaption));
		}
		app.append(plan);
		if (account.pendingPlan) {
			app.append(el('div', 'pending small', `Asked for ${account.pendingPlan}: waiting for an admin`));
		}
		const links = el('div', 'links');
		links.append(
			link(account.pendingPlan ? 'Plan request…' : 'Upgrade plan…', { type: 'upgrade' }, 'Ask for another plan. An administrator approves it.'),
			link('Manage account', { type: 'manageAccount' }, 'Open your account page in the browser'),
		);
		if (account.isAdmin) {
			links.append(link('Admin console', { type: 'openAdmin' }, 'Users, plan requests, plans and the model server'));
		}
		links.append(link('Sign out', { type: 'signOut' }));
		app.append(links);
		return;
	}
	if (account.state === 'signingIn') {
		app.append(el('div', 'muted', 'Finish signing in in your browser…'));
		const links = el('div', 'links');
		links.append(
			link('Paste a code instead', { type: 'enterCode' }, 'If the browser shows a code instead of returning to VS Code'),
			link('Cancel', { type: 'cancelSignIn' }),
		);
		app.append(links);
		return;
	}
	if (account.state === 'apiKey' || account.state === 'open') {
		app.append(el('div', 'muted', account.state === 'apiKey' ? 'Using an API key.' : 'This server lets anyone use the model.'));
		const links = el('div', 'links');
		links.append(link('Sign in with an account', { type: 'signIn' }));
		app.append(links);
		return;
	}
	app.append(el('div', 'muted', 'Sign in to use Arrow with your account and plan.'));
	const signIn = el('button', 'button-primary', 'Sign in');
	signIn.title = 'Opens your browser to sign in or create an account';
	signIn.addEventListener('click', () => send({ type: 'signIn' }));
	app.append(signIn);
	const links = el('div', 'links');
	links.append(link('Use an API key instead', { type: 'connect' }));
	app.append(links);
}

// --- Session Manager -------------------------------------------------------------------------------

type Filter = 'all' | 'open' | 'ungrouped';
const filters: { id: Filter; label: string }[] = [
	{ id: 'all', label: 'All sessions' },
	{ id: 'open', label: 'Open in tabs' },
	{ id: 'ungrouped', label: 'Not in a group' },
];

let sessions: SessionRow[] = [];
let groups: GroupRow[] = [];
let focusedId: string | undefined;
let filter: Filter = vscode.getState()?.filter ?? 'all';
let activeOnly = false;
let searching = false;
let query = '';
let filterMenuOpen = false;

function saveState(): void {
	vscode.setState({ filter, collapsed });
}

function renderSessions(): void {
	const app = sessionsApp;
	const searchHadFocus = document.activeElement?.classList.contains('search-input');
	app.innerHTML = '';

	const newSession = el('button', 'new-session');
	newSession.innerHTML = icons.plus;
	newSession.append(el('span', undefined, 'New session'));
	newSession.title = 'Start a conversation in a new tab (Ctrl+Alt+Shift+A)';
	newSession.addEventListener('click', () => send({ type: 'newSession' }));
	app.append(newSession);

	// Filter and Active count
	const tools = el('div', 'tools');
	const filterButton = el('button', `tool${filter !== 'all' ? ' on' : ''}`);
	filterButton.innerHTML = icons.filter + icons.chevron;
	filterButton.title = `Filter: ${filters.find(f => f.id === filter)!.label}`;
	filterButton.addEventListener('click', event => {
		event.stopPropagation();
		filterMenuOpen = !filterMenuOpen;
		renderSessions();
	});
	const active = sessions.filter(s => s.state === 'running').length;
	const open = sessions.filter(s => s.state !== 'saved').length;
	const activeButton = el('button', `tool active-count${activeOnly ? ' on' : ''}${active ? ' busy' : ''}`);
	activeButton.innerHTML = icons.bolt;
	activeButton.append(` Active · ${active}`);
	activeButton.title = `${active} working, ${open} open in tabs. Click to show only those.`;
	activeButton.addEventListener('click', () => {
		activeOnly = !activeOnly;
		renderSessions();
	});
	tools.append(filterButton, activeButton);
	app.append(tools);

	if (filterMenuOpen) {
		const menu = el('div', 'menu');
		for (const option of filters) {
			const item = el('button', `menu-item${option.id === filter ? ' checked' : ''}`, option.label);
			item.addEventListener('click', () => {
				filter = option.id;
				filterMenuOpen = false;
				saveState();
				renderSessions();
			});
			menu.append(item);
		}
		app.append(menu);
	}

	const actions = el('div', 'tools');
	const searchButton = el('button', `tool${searching ? ' on' : ''}`);
	searchButton.innerHTML = icons.search;
	searchButton.title = 'Search sessions';
	searchButton.addEventListener('click', () => {
		searching = !searching;
		if (!searching) {
			query = '';
		}
		renderSessions();
		(app.querySelector('.search-input') as HTMLInputElement | null)?.focus();
	});
	const newGroup = el('button', 'tool');
	newGroup.innerHTML = icons.plusSmall;
	newGroup.append(' New group');
	newGroup.addEventListener('click', () => send({ type: 'newGroup' }));
	actions.append(searchButton, newGroup);
	app.append(actions);

	if (searching) {
		const search = el('input', 'search-input');
		search.placeholder = 'Search sessions…';
		search.value = query;
		search.addEventListener('input', () => {
			query = search.value;
			renderSessions();
		});
		search.addEventListener('keydown', event => {
			if (event.key === 'Escape') {
				searching = false;
				query = '';
				renderSessions();
			}
		});
		app.append(search);
		if (searchHadFocus) {
			search.focus();
			search.setSelectionRange(query.length, query.length);
		}
	}

	const shown = sessions.filter(s =>
		(!activeOnly || s.state !== 'saved')
		&& (filter !== 'open' || s.state !== 'saved')
		&& (filter !== 'ungrouped' || !s.group || !groups.some(g => g.id === s.group))
		&& (!query || s.title.toLowerCase().includes(query.toLowerCase())));

	const list = el('div', 'list');
	const filtered = activeOnly || filter !== 'all' || !!query;
	for (const group of groups) {
		const members = shown.filter(s => s.group === group.id);
		if (filtered && members.length === 0) {
			continue;
		}
		list.append(renderGroup(group, members));
	}
	const loose = shown.filter(s => !s.group || !groups.some(g => g.id === s.group));
	const looseBox = el('div', 'loose');
	makeDropTarget(looseBox, undefined);
	for (const session of loose) {
		looseBox.append(renderSession(session));
	}
	list.append(looseBox);
	if (shown.length === 0) {
		list.append(el('div', 'muted pad', sessions.length ? 'No sessions match.' : 'No sessions yet. Start one with New session.'));
	}
	app.append(list);
}

function renderGroup(group: GroupRow, members: SessionRow[]): HTMLElement {
	const box = el('div', `group${group.collapsed ? ' collapsed' : ''}`);
	const head = el('div', 'group-head');
	head.dataset.vscodeContext = JSON.stringify({ webviewSection: 'group', preventDefaultContextMenuItems: true });
	const twisty = el('span', 'twisty');
	twisty.innerHTML = icons.chevron;
	const name = el('span', 'group-name', group.name);
	const count = el('span', 'group-count', String(members.length));
	const add = el('button', 'row-action', '');
	add.innerHTML = icons.plusSmall;
	add.title = 'New session in this group';
	add.addEventListener('click', event => {
		event.stopPropagation();
		send({ type: 'newSession', group: group.id });
	});
	const more = el('button', 'row-action');
	more.innerHTML = icons.more;
	more.title = 'Rename or delete group';
	more.addEventListener('click', event => {
		event.stopPropagation();
		showGroupMenu(more, group);
	});
	head.append(twisty, el('span', 'group-icon'), name, count, add, more);
	head.querySelector('.group-icon')!.innerHTML = icons.folder;
	head.addEventListener('click', () => send({ type: 'toggleGroup', id: group.id }));
	makeDropTarget(head, group.id);
	box.append(head);
	if (!group.collapsed) {
		const body = el('div', 'group-body');
		makeDropTarget(body, group.id);
		for (const session of members) {
			body.append(renderSession(session));
		}
		if (members.length === 0) {
			body.append(el('div', 'muted small empty-group', 'Drag sessions here'));
		}
		box.append(body);
	}
	return box;
}

function showGroupMenu(anchor: HTMLElement, group: GroupRow): void {
	document.querySelector('.menu.floating')?.remove();
	const menu = el('div', 'menu floating');
	for (const [label, type] of [['Rename…', 'renameGroup'], ['Delete group…', 'deleteGroup']] as const) {
		const item = el('button', 'menu-item', label);
		item.addEventListener('click', () => {
			menu.remove();
			send({ type, id: group.id });
		});
		menu.append(item);
	}
	const rect = anchor.getBoundingClientRect();
	menu.style.top = `${rect.bottom + 2}px`;
	menu.style.right = `${document.body.clientWidth - rect.right}px`;
	document.body.append(menu);
}

function renderSession(session: SessionRow): HTMLElement {
	const row = el('div', `session state-${session.state}${session.id === focusedId ? ' focused' : ''}`);
	row.tabIndex = 0;
	row.draggable = true;
	row.title = `${session.title}\n${session.state === 'running' ? 'Working' : session.state === 'open' ? 'Open in a tab' : 'Saved'}. Right-click for more.`;
	row.dataset.vscodeContext = JSON.stringify({ webviewSection: 'session', sessionId: session.id, sessionInGroup: !!session.group, preventDefaultContextMenuItems: true });
	row.append(el('span', 'state-dot'), el('span', 'session-title', session.title), el('span', 'session-time', timeAgo(session.updated)));
	row.addEventListener('click', () => send({ type: 'openSession', id: session.id }));
	row.addEventListener('keydown', event => {
		if (event.key === 'Enter') {
			send({ type: 'openSession', id: session.id });
		} else if (event.key === 'Delete') {
			send({ type: 'deleteSession', id: session.id });
		} else if (event.key === 'F2') {
			send({ type: 'renameSession', id: session.id });
		}
	});
	row.addEventListener('dragstart', event => {
		event.dataTransfer?.setData('text/x-nexora-session', session.id);
		row.classList.add('dragging');
	});
	row.addEventListener('dragend', () => row.classList.remove('dragging'));
	return row;
}

function makeDropTarget(target: HTMLElement, group: string | undefined): void {
	target.addEventListener('dragover', event => {
		if (event.dataTransfer?.types.includes('text/x-nexora-session')) {
			event.preventDefault();
			event.stopPropagation();
			target.classList.add('drop');
		}
	});
	target.addEventListener('dragleave', () => target.classList.remove('drop'));
	target.addEventListener('drop', event => {
		event.preventDefault();
		event.stopPropagation();
		target.classList.remove('drop');
		const id = event.dataTransfer?.getData('text/x-nexora-session');
		if (id) {
			send({ type: 'moveSession', id, group });
		}
	});
}

document.addEventListener('click', event => {
	if (!(event.target as HTMLElement).closest('.menu.floating')) {
		document.querySelector('.menu.floating')?.remove();
	}
	if (filterMenuOpen && !(event.target as HTMLElement).closest('.menu')) {
		filterMenuOpen = false;
		renderSessions();
	}
});

// --- Messages --------------------------------------------------------------------------------------

window.addEventListener('message', (event: MessageEvent<ToSidebar>) => {
	const message = event.data;
	if (message.type === 'usage') {
		usage = message.usage;
		renderUsage();
	} else if (message.type === 'sessions') {
		sessions = message.sessions;
		groups = message.groups;
		focusedId = message.focusedId;
		renderSessions();
	}
});

// Times like "5m" go stale; redraw now and then.
setInterval(() => !document.querySelector('.menu') && !sessionsApp.contains(document.activeElement) && renderSessions(), 60_000);

renderUsage();
renderSessions();
send({ type: 'ready' });
