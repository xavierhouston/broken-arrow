'use client';

// Sign in, create an account, and authorize VS Code (the browser half of the extension's sign-in).
// Dressed in the landing page's dark neon look (lib/neon.tsx), like the portal and the admin console, and kept still.

import { CheckCircleIcon } from './lib/icons';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Container from '@mui/material/Container';
import Link from '@mui/material/Link';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { api, currentAccount } from './lib/core';
import { Backdrop, GlowBorder, GradientText, neon, neonTheme } from './lib/neon';
import type { Account } from './lib/types';
import { Brand, Loading, PageRoot, UserAvatar } from './lib/ui';

/** What VS Code sends along when it opens this page to sign in. */
interface EditorSignIn {
	challenge: string;
	state: string;
	redirect: string;
	label: string;
}

/** What the address of this page asks for. */
interface SignInLink {
	params: URLSearchParams;
	/** Set when VS Code opened this page to sign in. */
	editor: EditorSignIn | undefined;
	/** Where to go after signing in. */
	next: string;
}

/** The one-time code for the editor, and where to send it. */
interface AuthorizeResult {
	code: string;
	redirect: string | null;
}

type View =
	| { kind: 'loading' }
	| { kind: 'error'; message: string }
	| { kind: 'signin' }
	| { kind: 'register' }
	| { kind: 'authorize'; account: Account }
	| { kind: 'done'; result: AuthorizeResult }
	| { kind: 'cancelled' };

function readSignInLink(): SignInLink {
	const params = new URLSearchParams(location.search);
	const challenge = params.get('code_challenge');
	return {
		params,
		editor: challenge ? {
			challenge,
			state: params.get('state') ?? '',
			redirect: params.get('redirect_uri') ?? '',
			label: params.get('label') ?? 'VS Code',
		} : undefined,
		next: safeNext(params.get('next')),
	};
}

/** Only paths on this site, so a link cannot send people elsewhere after they sign in. */
function safeNext(value: string | null): string {
	return value && /^\/(?!\/)[\w\-./?=&%]*$/.test(value) ? value : '/account';
}

function LoginPage() {
	const [link] = useState(readSignInLink);
	const { editor, next, params } = link;
	const [view, setView] = useState<View>({ kind: 'loading' });

	useEffect(() => {
		currentAccount().then(account => {
			if (account && editor) {
				setView({ kind: 'authorize', account });
			} else if (account) {
				location.replace(next);
			} else {
				setView({ kind: location.pathname === '/register' || params.get('mode') === 'register' ? 'register' : 'signin' });
			}
		}, (err: Error) => setView({ kind: 'error', message: `Cannot reach the Arrow server: ${err.message}` }));
	}, []); // eslint-disable-line react-hooks/exhaustive-deps

	const headings: Record<View['kind'], [string, string]> = {
		loading: ['Welcome to Arrow', "Your team's AI coding agent"],
		error: ['Welcome to Arrow', "Your team's AI coding agent"],
		signin: editor ? ['Sign in to Arrow', 'to continue to Arrow in VS Code'] : ['Welcome back', 'Sign in to your Arrow account'],
		register: editor ? ['Create your Arrow account', 'to continue to Arrow in VS Code'] : ['Create your Arrow account', 'Use Arrow in VS Code with your own account'],
		authorize: ['Authorize Arrow for VS Code', 'VS Code is asking to use your Arrow account'],
		done: ['You are signed in', 'Return to VS Code to start using Arrow'],
		cancelled: ['Sign-in cancelled', 'You can close this tab.'],
	};
	const footers: Partial<Record<View['kind'], string>> = {
		register: 'Your administrator may need to approve a plan before you can use more of the model.',
		authorize: 'You can sign VS Code out at any time from your account page.',
	};
	const [title, subtitle] = headings[view.kind];
	const split = title.lastIndexOf(' '); // The last word of the heading goes in gradient text.

	return (
		<>
		<Backdrop fixed reducedMotion />
		<Container maxWidth="xs" sx={{ position: 'relative', zIndex: 1, minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', py: 6 }}>
			<Link href="/" aria-label="Arrow home" underline="none" sx={{ display: 'block', borderRadius: '12px' }}><Brand size={34} /></Link>
			<Typography variant="h1" component="h1" sx={{ mt: 2.5, textAlign: 'center' }}>
				{title.slice(0, split + 1)}<GradientText still>{title.slice(split + 1)}</GradientText>
			</Typography>
			<Typography color="text.secondary" sx={{ mt: 0.75, mb: 3, textAlign: 'center' }}>{subtitle}</Typography>
			<GlowBorder still radius={20} sx={{ width: '100%' }}>
				<Box sx={{ p: 3.5 }}>
					{view.kind === 'loading' && <Loading />}
					{view.kind === 'error' && <Alert severity="error">{view.message}</Alert>}
					{(view.kind === 'signin' || view.kind === 'register') && <SignInForm key={view.kind} link={link} register={view.kind === 'register'} onMode={kind => setView({ kind })} onSignedIn={account => setView({ kind: 'authorize', account })} />}
					{view.kind === 'authorize' && editor && <Authorize editor={editor} account={view.account} onDone={result => setView({ kind: 'done', result })} onCancel={() => setView({ kind: 'cancelled' })} onSwitch={() => setView({ kind: 'signin' })} />}
					{view.kind === 'done' && <Done {...view.result} />}
					{view.kind === 'cancelled' && <Typography color="text.secondary">VS Code was not given access to your account. To try again, choose Sign In in VS Code.</Typography>}
				</Box>
			</GlowBorder>
			{footers[view.kind] && <Typography variant="body2" color="text.secondary" sx={{ mt: 2.5, textAlign: 'center' }}>{footers[view.kind]}</Typography>}
			{!editor && <Link href="/" variant="body2" underline="hover" sx={{ mt: 2.5, color: 'text.secondary', '&:hover': { color: neon.orange } }}>← Back to Arrow home</Link>}
		</Container>
		</>
	);
}

function SignInForm({ link, register, onMode, onSignedIn }: {
	link: SignInLink;
	register: boolean;
	onMode: (kind: 'signin' | 'register') => void;
	onSignedIn: (account: Account) => void;
}) {
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		history.replaceState(null, '', `${register ? '/register' : '/login'}${location.search}`);
	}, [register]);

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const values = Object.fromEntries(new FormData(event.currentTarget).entries());
		setBusy(true);
		setError('');
		try {
			await api(register ? '/auth/register' : '/auth/login', { method: 'POST', body: { email: values.email, password: values.password, name: values.name ?? '' } });
			const account = await currentAccount();
			if (link.editor && account) {
				onSignedIn(account);
			} else {
				location.replace(link.next);
			}
		} catch (err) {
			setError((err as Error).message);
			setBusy(false);
		}
	}

	return (
		<form onSubmit={submit}>
			<Stack spacing={2}>
				{register && <TextField name="name" label="Name" autoComplete="name" placeholder="Your name" autoFocus />}
				<TextField name="email" label={register ? 'Email' : 'Email or username'} type={register ? 'email' : 'text'} required autoFocus={!register}
					autoComplete={register ? 'email' : 'username'} placeholder={register ? 'you@example.com' : 'you@example.com or username'}
					slotProps={{ htmlInput: { autoCapitalize: 'none', spellCheck: false } }} />
				<TextField name="password" label="Password" type="password" required autoComplete={register ? 'new-password' : 'current-password'}
					placeholder={register ? 'At least 8 characters' : ''} slotProps={{ htmlInput: { minLength: register ? 8 : undefined } }} />
				<Button type="submit" variant="contained" size="large" fullWidth disabled={busy}>{register ? 'Create account' : 'Continue'}</Button>
				{error && <Alert severity="error" role="alert">{error}</Alert>}
				<Typography variant="body2" color="text.secondary" sx={{ textAlign: 'center' }}>
					{register ? 'Already have an account? ' : 'New to Arrow? '}
					<Link component="button" type="button" onClick={() => onMode(register ? 'signin' : 'register')} sx={{ verticalAlign: 'baseline' }}>
						{register ? 'Sign in' : 'Create an account'}
					</Link>
				</Typography>
			</Stack>
		</form>
	);
}

function Authorize({ editor, account, onDone, onCancel, onSwitch }: {
	editor: EditorSignIn;
	account: Account;
	onDone: (result: AuthorizeResult) => void;
	onCancel: () => void;
	onSwitch: () => void;
}) {
	const { user } = account;
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);

	async function allow() {
		setBusy(true);
		setError('');
		try {
			onDone(await api<AuthorizeResult>('/auth/authorize', {
				method: 'POST',
				body: { code_challenge: editor.challenge, state: editor.state, redirect_uri: editor.redirect || undefined, label: editor.label },
			}));
		} catch (err) {
			setError((err as Error).message);
			setBusy(false);
		}
	}

	return (
		<Stack spacing={2}>
			<Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', p: 1.5, borderRadius: '14px', bgcolor: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
				<UserAvatar user={user} />
				<Box sx={{ flex: 1, minWidth: 0 }}>
					<Typography noWrap>{user.name || user.email}</Typography>
					{user.name && <Typography variant="body2" color="text.secondary" noWrap>{user.email}</Typography>}
				</Box>
				<Link component="button" type="button" variant="body2" onClick={async () => { await api('/auth/logout', { method: 'POST' }).catch(() => { }); onSwitch(); }}>Not you?</Link>
			</Stack>
			<Box>
				<Typography variant="body2" sx={{ mb: 1 }}>{`${editor.label} will be able to:`}</Typography>
				<Box component="ul" sx={{ m: 0, pl: 2.5, color: 'text.secondary', fontSize: 14 }}>
					<li>{`Use the model with your ${account.plan?.name ?? ''} plan's limits`}</li>
					<li>See your plan and usage</li>
				</Box>
			</Box>
			<Button variant="contained" size="large" fullWidth onClick={allow} disabled={busy}>Authorize</Button>
			<Button variant="outlined" color="inherit" size="large" fullWidth onClick={onCancel} sx={{ borderColor: 'divider' }}>Cancel</Button>
			{error && <Alert severity="error" role="alert">{error}</Alert>}
		</Stack>
	);
}

function Done({ code, redirect }: AuthorizeResult) {
	const [showManual, setShowManual] = useState(!redirect);
	const [copied, setCopied] = useState(false);

	const handedBack = useRef(false);

	// Hand the code back to VS Code once. React runs effects twice in development, and a second vscode:// link
	// would reach VS Code after the sign-in finished and look like a failed one.
	useEffect(() => {
		if (redirect && !handedBack.current) {
			handedBack.current = true;
			location.href = redirect;
		}
	}, [redirect]);

	async function copy() {
		await navigator.clipboard?.writeText(code).catch(() => { });
		setCopied(true);
	}

	return (
		<Stack spacing={2} sx={{ alignItems: 'center', textAlign: 'center' }}>
			<CheckCircleIcon sx={{ fontSize: 52, color: neon.orange, filter: `drop-shadow(0 0 12px ${neon.orange}aa)` }} />
			<Typography>{redirect ? 'Your browser is handing the sign-in back to VS Code. You can close this tab.' : 'Copy the code below into VS Code.'}</Typography>
			{redirect && !showManual && <Link component="button" type="button" variant="body2" onClick={() => setShowManual(true)}>VS Code did not open?</Link>}
			{showManual && (
				<Box sx={{ width: '100%', textAlign: 'left' }}>
					<Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>Paste this code into VS Code when it asks for it:</Typography>
					<Stack direction="row" spacing={1}>
						<TextField value={code} slotProps={{ htmlInput: { readOnly: true, 'aria-label': 'Sign-in code' } }} onFocus={e => e.target.select()} />
						<Button variant="outlined" onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>
					</Stack>
				</Box>
			)}
			<Link href="/account" variant="body2">Go to your account</Link>
		</Stack>
	);
}

export default function LoginApp() {
	return <PageRoot mode="dark" theme={neonTheme}><LoginPage /></PageRoot>;
}
