'use client';

// The web chat at /chat: a signed-in user talks with the model in the browser, as in a chat assistant. Answers
// stream in as they are written and are drawn as Markdown. Conversations are kept in this browser (localStorage, per
// account), not on the server; the server only answers each turn (POST /api/chat) and counts it against the plan.

import { AddIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, CopyIcon, DeleteIcon, EditIcon, MenuIcon, NewChatIcon, RefreshIcon, SidebarCloseIcon, SidebarOpenIcon, StopIcon, ThinkingIcon } from './lib/icons';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Collapse from '@mui/material/Collapse';
import Drawer from '@mui/material/Drawer';
import IconButton from '@mui/material/IconButton';
import InputBase from '@mui/material/InputBase';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import { useTheme } from '@mui/material/styles';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import { type KeyboardEvent, type ReactNode, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, currentAccount, goToSignIn } from './lib/core';
import { Markdown } from './lib/markdown';
import { gradient, GradientText, neon, neonTheme, pageBg } from './lib/neon';
import { type Conversation, loadConversations, type Message, saveConversations, storageKey, titleFrom } from './lib/chatStore';
import type { Account } from './lib/types';
import { confirm, Loading, LogoMark, PageRoot, TopBar, useDialogs, useLoad } from './lib/ui';

const sidebarWidth = 272;
/** The sidebar folded away: a narrow rail with its buttons. */
const railWidth = 60;
const collapsedKey = 'arrow.chat.sidebarCollapsed';
const thinkingKey = 'arrow.chat.thinking';
const modelKey = 'arrow.chat.model';

/** A model the web chat can use, from /api/chat/models. loaded: already running, so it answers without a wait. */
interface ChatModel { id: string; default: boolean; loaded: boolean }

/** How long the model thinks before it answers. The values are the ones the model's chat template takes. */
type ThinkingLevel = 'off' | 'low' | 'high' | 'xhigh';
const thinkingLevels: { value: ThinkingLevel; label: string; hint: string }[] = [
	{ value: 'off', label: 'Off', hint: 'Answers straight away' },
	{ value: 'low', label: 'Low', hint: 'A quick think first' },
	{ value: 'high', label: 'High', hint: 'Thinks it through. The default' },
	{ value: 'xhigh', label: 'Extra high', hint: 'Longest, for hard problems' },
];
const defaultThinking: ThinkingLevel = 'high';

function loadThinking(): ThinkingLevel {
	try {
		const saved = localStorage.getItem(thinkingKey);
		return thinkingLevels.some(l => l.value === saved) ? saved as ThinkingLevel : defaultThinking;
	} catch {
		return defaultThinking;
	}
}

const suggestions = [
	'Explain how a hash map works, with an example in TypeScript',
	'Write a regular expression that matches ISO 8601 dates',
	'What are good ways to structure a large React app?',
	'Help me write a clear commit message for a bug fix',
];

// --- Talking to the model ----------------------------------------------------------------------------

/**
 * Sends the conversation and calls onDelta with each piece of the answer as it streams in. Throws with the server's
 * message when it refuses (a usage limit, a sign-in that expired, the AI server being off).
 */
async function streamAnswer(messages: Message[], { thinking, model }: { thinking: ThinkingLevel; model?: string }, signal: AbortSignal, onDelta: (content: string, thinking: string) => void): Promise<void> {
	const response = await fetch('/api/chat', {
		method: 'POST',
		credentials: 'same-origin',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ model, messages: messages.map(({ role, content }) => ({ role, content })), reasoning_effort: thinking }),
		signal,
	});
	if (!response.ok || !response.body) {
		let message = `The request failed (HTTP ${response.status}).`;
		try {
			message = (await response.json()).error?.message ?? message;
		} catch {
			// Not JSON.
		}
		if (response.status === 401) {
			goToSignIn();
		}
		throw new Error(message);
	}
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	let buffer = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		buffer += value;
		let end: number;
		while ((end = buffer.indexOf('\n')) >= 0) {
			const line = buffer.slice(0, end).trim();
			buffer = buffer.slice(end + 1);
			if (!line.startsWith('data:')) {
				continue;
			}
			const data = line.slice(5).trim();
			if (data === '[DONE]') {
				return;
			}
			let event: { choices?: { delta?: { content?: string; reasoning_content?: string } }[]; error?: { message?: string } };
			try {
				event = JSON.parse(data);
			} catch {
				continue;
			}
			if (event.error) {
				throw new Error(event.error.message ?? 'The model stopped with an error.');
			}
			const delta = event.choices?.[0]?.delta;
			if (delta?.content || delta?.reasoning_content) {
				onDelta(delta.content ?? '', delta.reasoning_content ?? '');
			}
		}
	}
}

/** Splits reasoning the model writes inline (<think>…</think>) from its answer. */
function splitThinking(message: Message): { answer: string; thinking: string; stillThinking: boolean } {
	const match = /^\s*<think>([\s\S]*?)(<\/think>|$)/.exec(message.content);
	if (!match) {
		return { answer: message.content, thinking: message.thinking ?? '', stillThinking: false };
	}
	return { answer: message.content.slice(match[0].length).trimStart(), thinking: (message.thinking ?? '') + match[1], stillThinking: !match[2] };
}

// --- Page --------------------------------------------------------------------------------------------

function ChatPage() {
	const { data: account, error } = useLoad(async () => {
		const found = await currentAccount();
		if (!found) {
			goToSignIn();
			return new Promise<never>(() => { }); // Leaving the page.
		}
		return found;
	});
	return (
		<Box sx={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
			<TopBar home="/" email={account?.user.email} isAdmin={account?.user.role === 'admin'} />
			{error && <Box sx={{ p: 3 }}><Alert severity="error">{error.message}</Alert></Box>}
			{!account && !error && <Loading />}
			{account && <Chat account={account} />}
		</Box>
	);
}

function Chat({ account }: { account: Account }) {
	const userId = account.user.id;
	const theme = useTheme();
	const wide = useMediaQuery(theme.breakpoints.up('md'));
	const openDialog = useDialogs();
	const [conversations, setConversations] = useState<Conversation[]>(() => loadConversations(userId));
	const [currentId, setCurrentId] = useState<string | undefined>(undefined);
	const [draft, setDraft] = useState('');
	const [streaming, setStreaming] = useState(false);
	const [drawerOpen, setDrawerOpen] = useState(false);
	const [collapsed, setCollapsed] = useState(() => localStorage.getItem(collapsedKey) === '1');
	const toggleCollapsed = useCallback(() => setCollapsed(c => {
		try {
			localStorage.setItem(collapsedKey, c ? '0' : '1');
		} catch {
			// Not remembered; it still folds.
		}
		return !c;
	}), []);
	const [thinking, setThinkingState] = useState<ThinkingLevel>(loadThinking);
	const setThinking = useCallback((level: ThinkingLevel) => {
		setThinkingState(level);
		try {
			localStorage.setItem(thinkingKey, level);
		} catch {
			// Not remembered; it still applies to this visit.
		}
	}, []);
	// The chosen model; '' is the server's default. A saved choice the server no longer has falls back to the default.
	const [models, setModels] = useState<ChatModel[] | undefined>(undefined);
	const [modelsError, setModelsError] = useState('');
	const [chosenModel, setChosenModel] = useState(() => {
		try {
			return localStorage.getItem(modelKey) ?? '';
		} catch {
			return '';
		}
	});
	const model = models?.some(m => m.id === chosenModel) ? chosenModel : '';
	const setModel = useCallback((id: string) => {
		setChosenModel(id);
		try {
			localStorage.setItem(modelKey, id);
		} catch {
			// Not remembered; it still applies to this visit.
		}
	}, []);
	// The list is fetched again whenever the model menu opens and when the tab comes back into view, so models
	// show up once the AI server is turned on (or a model is added) without reloading the page.
	const loadModels = useCallback(() => {
		setModels(list => list?.length ? list : undefined); // "Loading models…" instead of a stale error.
		api<{ models: ChatModel[] }>('/api/chat/models').then(r => {
			setModelsError('');
			setModels(r.models);
		}, (err: Error) => {
			setModelsError(err.message);
			setModels([]);
		});
	}, []);
	useEffect(() => {
		loadModels();
		const onVisible = () => document.visibilityState === 'visible' && loadModels();
		document.addEventListener('visibilitychange', onVisible);
		return () => document.removeEventListener('visibilitychange', onVisible);
	}, [loadModels]);
	const abort = useRef<AbortController | undefined>(undefined);
	const scroller = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const pinnedToBottom = useRef(true);

	const current = conversations.find(c => c.id === currentId);
	const messages = useMemo(() => current?.messages ?? [], [current]);

	// Saved after each change, except while an answer streams in (then once it ends).
	useEffect(() => {
		if (!streaming) {
			saveConversations(userId, conversations);
		}
	}, [conversations, streaming, userId]);

	// Other tabs of this browser: pick up their conversations.
	useEffect(() => {
		const onStorage = (e: StorageEvent) => {
			if (e.key === storageKey(userId) && !abort.current) {
				setConversations(loadConversations(userId));
			}
		};
		window.addEventListener('storage', onStorage);
		return () => window.removeEventListener('storage', onStorage);
	}, [userId]);

	// Follow the answer as it grows, unless the user scrolled up to read.
	useEffect(() => {
		const el = scroller.current;
		if (el && pinnedToBottom.current) {
			el.scrollTop = el.scrollHeight;
		}
	}, [messages]);

	useEffect(() => () => abort.current?.abort(), []);

	// Ctrl+. (Cmd+. on a Mac) folds the sidebar away and back.
	useEffect(() => {
		const onKey = (e: globalThis.KeyboardEvent) => {
			if (e.key === '.' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && wide) {
				e.preventDefault();
				toggleCollapsed();
			}
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [toggleCollapsed, wide]);

	const update = useCallback((id: string, change: (c: Conversation) => Conversation) => {
		setConversations(list => list.map(c => c.id === id ? change(c) : c));
	}, []);

	/** Asks the model to answer the conversation `history`, which ends with the user's message. */
	const answer = useCallback(async (id: string, history: Message[]) => {
		const controller = new AbortController();
		abort.current = controller;
		setStreaming(true);
		pinnedToBottom.current = true;
		update(id, c => ({ ...c, messages: [...history, { role: 'assistant', content: '' }], updatedAt: Date.now() }));
		const patchLast = (patch: (m: Message) => Message) => update(id, c => ({ ...c, messages: [...c.messages.slice(0, -1), patch(c.messages[c.messages.length - 1])] }));
		try {
			await streamAnswer(history, { thinking, model: model || undefined }, controller.signal, (content, thinking) =>
				patchLast(m => ({ ...m, content: m.content + content, thinking: thinking ? (m.thinking ?? '') + thinking : m.thinking })));
		} catch (err) {
			const stopped = controller.signal.aborted;
			patchLast(m => ({ ...m, error: stopped ? 'Stopped.' : (err as Error).message }));
		} finally {
			abort.current = undefined;
			setStreaming(false);
			if (wide) {
				input.current?.focus();
			}
		}
	}, [model, thinking, update, wide]);

	const send = useCallback((text = draft) => {
		const content = text.trim();
		if (!content || streaming) {
			return;
		}
		setDraft('');
		const message: Message = { role: 'user', content };
		let id = currentId;
		let history: Message[];
		if (current) {
			// Leave out failed, empty answers: the model should not see them.
			history = [...current.messages.filter(m => !(m.role === 'assistant' && m.error && !m.content)), message];
			update(current.id, c => ({ ...c, messages: history, updatedAt: Date.now() }));
		} else {
			id = crypto.randomUUID();
			history = [message];
			setConversations(list => [{ id: id!, title: titleFrom(content), messages: history, updatedAt: Date.now() }, ...list]);
			setCurrentId(id);
		}
		void answer(id!, history);
	}, [answer, current, currentId, draft, streaming, update]);

	// Arriving from the dashboard: /chat?q=… asks that question, /chat#<id> opens that chat. Once per page load.
	const arrived = useRef(false);
	useEffect(() => {
		if (arrived.current) {
			return;
		}
		arrived.current = true;
		const url = new URL(location.href);
		const question = url.searchParams.get('q');
		const id = url.hash.slice(1);
		if (question || id) {
			history.replaceState(null, '', url.pathname);
		}
		if (question?.trim()) {
			send(question);
		} else if (id && conversations.some(c => c.id === id)) {
			setCurrentId(id);
		}
	}, []); // eslint-disable-line react-hooks/exhaustive-deps

	/** Asks again for the last answer. */
	const regenerate = useCallback(() => {
		if (!current || streaming) {
			return;
		}
		const lastUser = current.messages.map(m => m.role).lastIndexOf('user');
		if (lastUser >= 0) {
			void answer(current.id, current.messages.slice(0, lastUser + 1));
		}
	}, [answer, current, streaming]);

	/** Puts a message of the user's back in the box to change it; the conversation goes back to before it. */
	const editMessage = useCallback((index: number) => {
		if (!current || streaming) {
			return;
		}
		setDraft(current.messages[index].content);
		update(current.id, c => ({ ...c, messages: c.messages.slice(0, index) }));
		input.current?.focus();
	}, [current, streaming, update]);

	const newChat = () => {
		abort.current?.abort();
		setCurrentId(undefined);
		setDraft('');
		setDrawerOpen(false);
		input.current?.focus();
	};

	const open = (id: string) => {
		if (id !== currentId) {
			abort.current?.abort();
		}
		setCurrentId(id);
		setDrawerOpen(false);
	};

	const remove = async (conversation: Conversation) => {
		if (!await confirm(openDialog, { title: 'Delete this chat?', message: `"${conversation.title}" will be deleted from this browser.`, confirmText: 'Delete' })) {
			return;
		}
		if (conversation.id === currentId) {
			abort.current?.abort();
			setCurrentId(undefined);
		}
		setConversations(list => list.filter(c => c.id !== conversation.id));
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
			e.preventDefault();
			send();
		}
	};

	const sidebar = (
		<Box sx={{ width: sidebarWidth, height: '100%', display: 'flex', flexDirection: 'column' }}>
			<Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, pt: 1.5, pb: 1 }}>
				<Typography sx={{ flex: 1, fontWeight: 700, fontSize: 14, pl: 0.5 }}>Chats</Typography>
				{wide && (
					<Tooltip title="Collapse sidebar (Ctrl+.)" placement="right">
						<IconButton size="small" aria-label="Collapse sidebar" aria-expanded onClick={toggleCollapsed} sx={{ color: 'text.secondary' }}>
							<SidebarCloseIcon fontSize="small" />
						</IconButton>
					</Tooltip>
				)}
			</Box>
			<Box sx={{ px: 1.5, pb: 1.5 }}>
				<Button fullWidth variant="outlined" startIcon={<AddIcon />} onClick={newChat} sx={{ justifyContent: 'flex-start' }}>New chat</Button>
			</Box>
			<Typography variant="caption" sx={{ px: 2.25, pb: 0.5, color: 'text.secondary', fontWeight: 650 }}>Recent</Typography>
			<List dense sx={{ flex: 1, overflowY: 'auto', px: 1 }}>
				{conversations.length === 0 && <Typography variant="body2" sx={{ px: 1.25, py: 1, color: 'text.secondary' }}>Your chats appear here.</Typography>}
				{[...conversations].sort((a, b) => b.updatedAt - a.updatedAt).map(c => (
					<ListItemButton key={c.id} selected={c.id === currentId} onClick={() => open(c.id)} sx={{ borderRadius: 2, pr: 0.5, '&:hover .delete, &.Mui-selected .delete': { opacity: 1 } }}>
						<ListItemText primary={c.title} slotProps={{ primary: { noWrap: true, sx: { fontSize: 14 } } }} />
						<IconButton className="delete" size="small" aria-label={`Delete ${c.title}`} onClick={e => { e.stopPropagation(); void remove(c); }}
							sx={{ opacity: wide ? 0 : 1, transition: 'opacity 0.15s' }}>
							<DeleteIcon fontSize="small" />
						</IconButton>
					</ListItemButton>
				))}
			</List>
			<Typography variant="caption" sx={{ p: 2, color: 'text.secondary' }}>Chats are saved in this browser only.</Typography>
		</Box>
	);

	const lastIndex = messages.length - 1;
	return (
		<Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
			{wide
				? (
					<Box component="aside" aria-label="Chats" sx={{
						width: collapsed ? railWidth : sidebarWidth, flexShrink: 0, overflow: 'hidden', borderRight: 1, borderColor: 'divider',
						background: 'rgba(255,255,255,0.02)', transition: 'width 0.22s cubic-bezier(0.4, 0, 0.2, 1)',
					}}>
						{collapsed
							? (
								<Box sx={{ width: railWidth, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, pt: 1.5 }}>
									<Tooltip title="Expand sidebar (Ctrl+.)" placement="right">
										<IconButton aria-label="Expand sidebar" aria-expanded={false} onClick={toggleCollapsed} sx={{ color: 'text.secondary' }}>
											<SidebarOpenIcon fontSize="small" />
										</IconButton>
									</Tooltip>
									<Tooltip title="New chat" placement="right">
										<IconButton aria-label="New chat" onClick={newChat} sx={{ color: 'text.primary', border: '1px solid rgba(255,255,255,0.14)', bgcolor: 'rgba(255,255,255,0.04)' }}>
											<NewChatIcon fontSize="small" />
										</IconButton>
									</Tooltip>
								</Box>
							)
							: sidebar}
					</Box>
				)
				: <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)}>{sidebar}</Drawer>}
			<Box component="main" sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
				{!wide && (
					<Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1, py: 0.5, borderBottom: 1, borderColor: 'divider' }}>
						<IconButton aria-label="Chats" onClick={() => setDrawerOpen(true)}><MenuIcon /></IconButton>
						<Typography noWrap sx={{ flex: 1, fontWeight: 600, fontSize: 15 }}>{current?.title ?? 'New chat'}</Typography>
						<IconButton aria-label="New chat" onClick={newChat}><AddIcon /></IconButton>
					</Box>
				)}
				<Box ref={scroller} onScroll={e => { const el = e.currentTarget; pinnedToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
					sx={{ flex: 1, overflowY: 'auto' }}>
					{messages.length === 0
						? <Welcome name={account.user.name} onPick={text => send(text)} />
						: (
							<Box sx={{ maxWidth: 780, mx: 'auto', px: { xs: 2, sm: 3 }, py: 3, display: 'flex', flexDirection: 'column', gap: 3 }} aria-live="polite">
								{messages.map((m, i) => m.role === 'user'
									? <UserBubble key={i} message={m} onEdit={streaming ? undefined : () => editMessage(i)} />
									: <AssistantMessage key={i} message={m} streaming={streaming && i === lastIndex} onRegenerate={!streaming && i === lastIndex ? regenerate : undefined} />)}
							</Box>
						)}
				</Box>
				<Box sx={{
					position: 'relative', px: { xs: 1.5, sm: 3 }, pb: 1.5, pt: 0,
					// Messages fade out under the composer instead of being cut off at a hard line.
					'&::before': { content: '""', position: 'absolute', left: 0, right: 0, top: -32, height: 32, pointerEvents: 'none', background: `linear-gradient(to bottom, transparent, ${pageBg})` },
				}}>
					<Composer
						inputRef={input} draft={draft} setDraft={setDraft} onKeyDown={onKeyDown} autoFocus={wide} streaming={streaming} wide={wide}
						onSend={() => send()} onStop={() => abort.current?.abort()} thinking={thinking} setThinking={setThinking} models={models} modelsError={modelsError} onOpenModels={loadModels} model={model} setModel={setModel} />
					<Typography variant="caption" component="p" sx={{ textAlign: 'center', color: 'text.disabled', mt: 1, fontSize: 11.5 }}>
						Arrow can make mistakes. Check important answers.
					</Typography>
				</Box>
			</Box>
		</Box>
	);
}

/** The look of the composer's pills (the model, the thinking level). */
const pill = {
	all: 'unset', boxSizing: 'border-box', cursor: 'pointer', minWidth: 0,
	display: 'inline-flex', alignItems: 'center', gap: 0.6, pl: 0.9, pr: 0.75, py: 0.4, borderRadius: 999,
	border: '1px solid rgba(255,255,255,0.08)', bgcolor: 'rgba(255,255,255,0.03)',
	fontSize: 12.5, fontWeight: 600, color: 'text.secondary', transition: 'background 0.15s, color 0.15s',
	'&:hover': { bgcolor: 'rgba(255,255,255,0.08)', color: 'text.primary' },
	'&:focus-visible': { outline: `2px solid ${neon.orange}`, outlineOffset: 2 },
} as const;

/** One choice in a pill's menu. A choice without onPick is a note, such as "Loading…". */
interface PillChoice { key: string; label: string; hint?: string; selected?: boolean; onPick?: () => void }

/**
 * A composer pill that opens a small menu above it: the model and thinking-level pickers. Kept compact, in the
 * composer's own sizes, so the menu reads as part of it rather than as a page-sized list.
 */
function PillMenu({ onOpen, title, tooltip, ariaLabel, icon, text, muted = false, choices }: {
	/** Called as the menu opens, e.g. to fetch its choices again. */
	onOpen?: () => void;
	title: string; tooltip: string; ariaLabel: string; icon: ReactNode; text: string; muted?: boolean; choices: PillChoice[];
}) {
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	return (
		<>
			<Tooltip title={anchor ? '' : tooltip}>
				<Box component="button" type="button" aria-haspopup="menu" aria-expanded={!!anchor} aria-label={ariaLabel}
					onClick={e => { onOpen?.(); setAnchor(e.currentTarget); }}
					sx={{ ...pill, color: muted ? 'text.disabled' : pill.color, bgcolor: anchor ? 'rgba(255,255,255,0.08)' : pill.bgcolor }}>
					{icon}
					<Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: { xs: 110, sm: 200 } }}>{text}</Box>
					<ChevronDownIcon sx={{ fontSize: 14, flexShrink: 0, transition: 'transform 0.2s', transform: anchor ? 'rotate(180deg)' : 'none' }} />
				</Box>
			</Tooltip>
			<Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}
				anchorOrigin={{ vertical: 'top', horizontal: 'left' }} transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}
				slotProps={{
					paper: {
						sx: {
							mb: 1, minWidth: 220, maxWidth: 320, borderRadius: '14px', border: '1px solid rgba(255,255,255,0.1)',
							bgcolor: 'rgba(20,21,28,0.96)', backdropFilter: 'blur(16px)', boxShadow: '0 16px 40px -12px rgba(0,0,0,0.8)',
						},
					},
					list: { dense: true, sx: { p: 0.5 } },
				}}>
				<Typography component="div" sx={{ px: 1.25, pt: 0.5, pb: 0.5, fontSize: 11, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'text.disabled' }}>
					{title}
				</Typography>
				{choices.map(choice => (
					<MenuItem key={choice.key} disabled={!choice.onPick} selected={choice.selected}
						onClick={() => { choice.onPick?.(); setAnchor(null); }}
						sx={{
							gap: 1.5, minHeight: 0, px: 1.25, py: 0.75, borderRadius: '9px', alignItems: 'center',
							'&.Mui-selected, &.Mui-selected:hover': { bgcolor: `${neon.orange}1f` },
							'&.Mui-disabled': { opacity: 1 },
						}}>
						<Box sx={{ flex: 1, minWidth: 0 }}>
							<Typography noWrap sx={{ fontSize: 13.5, fontWeight: 600, lineHeight: 1.35, color: choice.onPick ? 'text.primary' : 'text.secondary' }}>{choice.label}</Typography>
							{choice.hint && <Typography sx={{ fontSize: 11.5, lineHeight: 1.35, color: 'text.secondary', whiteSpace: 'normal' }}>{choice.hint}</Typography>}
						</Box>
						<Box sx={{ width: 16, display: 'flex', color: neon.orange }}>{choice.selected && <CheckIcon sx={{ fontSize: 16 }} />}</Box>
					</MenuItem>
				))}
			</Menu>
		</>
	);
}

/**
 * The model pill: the model the next answer uses, and a menu of the server's models. value '' is the server's
 * default model. Always opens, also with a single model, so it is clear which model answers.
 */
function ModelPicker({ models, error, onOpen, value, onChange }: { models: ChatModel[] | undefined; error: string; onOpen: () => void; value: string; onChange: (id: string) => void }) {
	const fallback = models?.find(m => m.default)?.id;
	const current = value || fallback;
	const choices: PillChoice[] = models === undefined
		? [{ key: 'loading', label: 'Loading models…' }]
		: models.length === 0
			? [{ key: 'none', label: 'No models to choose from', hint: error ? `${error} Answers need the AI server to be on.` : 'The AI server lists no models.' }]
			: models.map(m => ({
				key: m.id, label: m.id, selected: current === m.id, onPick: () => onChange(m.default ? '' : m.id),
				hint: [m.default && 'Default', m.loaded ? 'Ready' : 'Starts when first used, which can take a minute'].filter(Boolean).join(' · '),
			}));
	return (
		<PillMenu onOpen={onOpen} title="Model" tooltip="Model: which AI model answers" ariaLabel={`Model: ${current ?? 'default'}`}
			icon={<LogoMark height={14} />} text={current ?? 'Default model'} choices={choices} />
	);
}

/** The thinking-level pill: how long the model thinks before it answers. The choice applies to the next answer. */
function ThinkingPicker({ value, onChange }: { value: ThinkingLevel; onChange: (level: ThinkingLevel) => void }) {
	const current = thinkingLevels.find(l => l.value === value) ?? thinkingLevels[2];
	return (
		<PillMenu title="Thinking level" tooltip="Thinking level: how long Arrow thinks before it answers" ariaLabel={`Thinking level: ${current.label}`}
			icon={<ThinkingIcon sx={{ fontSize: 14, flexShrink: 0, color: value === 'off' ? 'inherit' : neon.orange }} />}
			text={value === 'off' ? 'Thinking off' : `Thinking: ${current.label}`} muted={value === 'off'}
			choices={thinkingLevels.map(level => ({ key: level.value, label: level.label, hint: level.hint, selected: level.value === value, onPick: () => onChange(level.value) }))} />
	);
}

/** Where the user writes: the text on top, then a toolbar with the status, the shortcut hint and Send or Stop. */
function Composer({ inputRef, draft, setDraft, onKeyDown, autoFocus, streaming, wide, onSend, onStop, thinking, setThinking, models, modelsError, onOpenModels, model, setModel }: {
	inputRef: RefObject<HTMLTextAreaElement | null>; draft: string; setDraft: (text: string) => void; onKeyDown: (e: KeyboardEvent) => void;
	autoFocus: boolean; streaming: boolean; wide: boolean; onSend: () => void; onStop: () => void;
	thinking: ThinkingLevel; setThinking: (level: ThinkingLevel) => void;
	models: ChatModel[] | undefined; modelsError: string; onOpenModels: () => void; model: string; setModel: (id: string) => void;
}) {
	const ready = !!draft.trim();
	return (
		<Box onClick={e => { if (e.target === e.currentTarget) { inputRef.current?.focus(); } }} sx={{
			maxWidth: 780, mx: 'auto', borderRadius: '20px', cursor: 'text', position: 'relative',
			background: 'linear-gradient(180deg, rgba(255,255,255,0.065), rgba(255,255,255,0.035))',
			border: '1px solid rgba(255,255,255,0.1)',
			boxShadow: '0 12px 40px -16px rgba(0,0,0,0.8), inset 0 1px 0 rgba(255,255,255,0.05)',
			backdropFilter: 'blur(16px)',
			transition: 'border-color 0.2s, box-shadow 0.2s',
			'&:hover': { borderColor: 'rgba(255,255,255,0.16)' },
			'&:focus-within': {
				borderColor: `${neon.orange}88`,
				boxShadow: `0 12px 40px -16px rgba(0,0,0,0.8), 0 0 0 4px ${neon.orange}1f, 0 0 32px -8px ${neon.orange}66`,
			},
		}}>
			<InputBase inputRef={inputRef} multiline minRows={wide ? 2 : 1} maxRows={12} fullWidth autoFocus={autoFocus}
				placeholder={streaming ? 'Arrow is answering…' : 'How can I help you today?'} value={draft}
				onChange={e => setDraft(e.target.value)} onKeyDown={onKeyDown}
				sx={{ px: 2.25, pt: 1.75, pb: 0.5, fontSize: 16, lineHeight: 1.55, '& textarea::placeholder': { color: 'text.secondary', opacity: 0.8 } }}
				slotProps={{ input: { 'aria-label': 'Message' } }} />
			<Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.25, pb: 1.25, pt: 0.5 }}>
				{streaming
					? (
						<Box sx={{ ...pill, pr: 1.25, cursor: 'default' }}>
							<CircularProgress size={12} thickness={6} sx={{ color: neon.orange }} /> Answering…
						</Box>
					)
					: <ModelPicker models={models} error={modelsError} onOpen={onOpenModels} value={model} onChange={setModel} />}
				<ThinkingPicker value={thinking} onChange={setThinking} />
				<Box sx={{ flex: 1 }} />
				{wide && !streaming && (
					<Typography variant="caption" sx={{ color: 'text.disabled', opacity: ready ? 1 : 0, transition: 'opacity 0.2s', mr: 0.5 }}>
						<Kbd>Enter</Kbd> to send · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> new line
					</Typography>
				)}
				{streaming
					? (
						<Tooltip title="Stop answering">
							<IconButton aria-label="Stop" onClick={onStop} sx={{
								width: 36, height: 36, borderRadius: '12px', color: 'text.primary', border: '1px solid rgba(255,255,255,0.18)', bgcolor: 'rgba(255,255,255,0.08)',
								'&:hover': { bgcolor: 'rgba(255,255,255,0.14)' },
							}}>
								<StopIcon fill="currentColor" sx={{ fontSize: 16 }} />
							</IconButton>
						</Tooltip>
					)
					: (
						<Tooltip title="Send">
							<span>
								<IconButton aria-label="Send" disabled={!ready} onClick={onSend} sx={{
									width: 36, height: 36, borderRadius: '12px', color: '#1c0b05', background: gradient, backgroundSize: '200% 200%',
									boxShadow: `0 6px 18px -6px ${neon.orange}cc, inset 0 0 0 1px rgba(255,255,255,0.22)`,
									transition: 'transform 0.15s, box-shadow 0.2s, background-position 0.5s',
									'&:hover': { backgroundPosition: '100% 50%', transform: 'translateY(-1px)', boxShadow: `0 10px 24px -8px ${neon.peach}ee, inset 0 0 0 1px rgba(255,255,255,0.3)` },
									'&.Mui-disabled': { background: 'rgba(255,255,255,0.06)', color: 'rgba(255,255,255,0.3)', boxShadow: 'none' },
								}}>
									<ArrowUpIcon sx={{ fontSize: 20 }} />
								</IconButton>
							</span>
						</Tooltip>
					)}
			</Box>
		</Box>
	);
}

function Kbd({ children }: { children: ReactNode }) {
	return (
		<Box component="kbd" sx={{
			fontFamily: 'inherit', fontSize: 11, px: 0.6, py: 0.1, borderRadius: 1, border: '1px solid rgba(255,255,255,0.14)',
			borderBottomWidth: 2, bgcolor: 'rgba(255,255,255,0.04)', color: 'text.secondary',
		}}>
			{children}
		</Box>
	);
}

function Welcome({ name, onPick }: { name: string; onPick: (text: string) => void }) {
	return (
		<Box sx={{ maxWidth: 720, mx: 'auto', px: 3, py: { xs: 5, md: 10 }, textAlign: 'center' }}>
			<Box sx={{ display: 'flex', justifyContent: 'center', mb: 2 }}><LogoMark height={44} /></Box>
			<Typography variant="h1" sx={{ mb: 1 }}>
				{name ? <>Hello, <GradientText still>{name.split(' ')[0]}</GradientText></> : <GradientText still>How can I help?</GradientText>}
			</Typography>
			<Typography sx={{ color: 'text.secondary', mb: 4 }}>Ask a question, paste some code, or pick a starting point.</Typography>
			<Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1.5, textAlign: 'left' }}>
				{suggestions.map(s => (
					<Button key={s} variant="outlined" onClick={() => onPick(s)} sx={{ justifyContent: 'flex-start', textAlign: 'left', py: 1.5, px: 2, fontWeight: 500, color: 'text.secondary' }}>{s}</Button>
				))}
			</Box>
		</Box>
	);
}

function CopyButton({ text }: { text: string }) {
	const [copied, setCopied] = useState(false);
	return (
		<Tooltip title={copied ? 'Copied' : 'Copy'}>
			<IconButton size="small" aria-label="Copy" onClick={async () => {
				await navigator.clipboard.writeText(text).catch(() => { });
				setCopied(true);
				setTimeout(() => setCopied(false), 1500);
			}}>
				{copied ? <CheckIcon fontSize="small" /> : <CopyIcon fontSize="small" />}
			</IconButton>
		</Tooltip>
	);
}

function UserBubble({ message, onEdit }: { message: Message; onEdit?: () => void }) {
	return (
		<Box sx={{ alignSelf: 'flex-end', maxWidth: '85%', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', '&:hover .actions': { opacity: 1 } }}>
			<Box sx={{ px: 2, py: 1.25, borderRadius: 3, bgcolor: 'rgba(252,85,14,0.12)', border: '1px solid rgba(252,85,14,0.25)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.6 }}>
				{message.content}
			</Box>
			<Box className="actions" sx={{ opacity: 0, transition: 'opacity 0.15s', mt: 0.25 }}>
				<CopyButton text={message.content} />
				{onEdit && <Tooltip title="Edit"><IconButton size="small" aria-label="Edit" onClick={onEdit}><EditIcon fontSize="small" /></IconButton></Tooltip>}
			</Box>
		</Box>
	);
}

function AssistantMessage({ message, streaming, onRegenerate }: { message: Message; streaming: boolean; onRegenerate?: () => void }) {
	const { answer, thinking, stillThinking } = splitThinking(message);
	const [showThinking, setShowThinking] = useState(false);
	const waiting = streaming && !answer && !thinking;
	return (
		<Box sx={{ display: 'flex', gap: 1.75, alignItems: 'flex-start' }}>
			<Box sx={{ mt: 0.5, flexShrink: 0 }}><LogoMark height={22} /></Box>
			<Box sx={{ flex: 1, minWidth: 0 }}>
				{thinking && (
					<Box sx={{ mb: 1 }}>
						<Button size="small" color="inherit" onClick={() => setShowThinking(s => !s)} endIcon={<ChevronDownIcon sx={{ transform: showThinking ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }} />}
							sx={{ color: 'text.secondary', px: 1, ml: -1 }}>
							{streaming && (stillThinking || !answer) ? 'Thinking…' : 'Thought process'}
						</Button>
						<Collapse in={showThinking}>
							<Box sx={{ pl: 2, borderLeft: 2, borderColor: 'divider', color: 'text.secondary', fontSize: 14, whiteSpace: 'pre-wrap' }}>{thinking.trim()}</Box>
						</Collapse>
					</Box>
				)}
				{waiting && <CircularProgress size={18} sx={{ mt: 0.5 }} aria-label="Waiting for the answer" />}
				{answer && <Markdown text={answer} />}
				{message.error && <Alert severity={message.error === 'Stopped.' ? 'info' : 'error'} sx={{ mt: 1 }}>{message.error}</Alert>}
				{!streaming && (
					<Box sx={{ mt: 0.5, ml: -0.75, display: 'flex' }}>
						{answer && <CopyButton text={answer} />}
						{onRegenerate && <Tooltip title="Ask again"><IconButton size="small" aria-label="Ask again" onClick={onRegenerate}><RefreshIcon fontSize="small" /></IconButton></Tooltip>}
					</Box>
				)}
			</Box>
		</Box>
	);
}

export default function ChatApp() {
	return <PageRoot mode="dark" theme={neonTheme}><ChatPage /></PageRoot>;
}
