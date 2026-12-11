'use client';

// The customer portal at /account: overview, plans and billing, getting Arrow into VS Code, devices, API tokens and profile.
// Separate from the admin console (/admin): every signed-in user has this page; admins also get a link to theirs.
// Dressed in the landing page's dark neon look (lib/neon.tsx), but kept still: no 3D scenes or animation here.

import { ArrowRightIcon, ArrowUpIcon, ChatIcon, CheckCircleIcon, CheckIcon, CircleIcon, CopyIcon, DownloadIcon } from './lib/icons';
import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import InputBase from '@mui/material/InputBase';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import { useTheme } from '@mui/material/styles';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import { type ComponentType, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { loadConversations } from './lib/chatStore';
import { api, compact, currentAccount, formatDate, goToSignIn, limitText, plural, timeAgo, timeUntil } from './lib/core';
import { Backdrop, GlowBorder, GradientText, gradient, neon, neonTheme } from './lib/neon';
import type { Account, Plan, Session, SubscriptionRequest, TokenList, UsageDay, User } from './lib/types';
import {
	Columns, confirm, DailyChart, DataTable, FormDialog, KeyValues, Loading, monoFont, PageHead, PageRoot, Panel, Section, StatTile, StatusChip, TopBar, TwoLines,
	UsageMeter, useDialogs, useLoad, useToast,
} from './lib/ui';

/** Everything the portal shows, loaded once and again after each change. */
interface PortalData {
	account: Account;
	requests: SubscriptionRequest[];
	sessions: Session[];
	days: UsageDay[];
}

/** What each tab gets. */
interface TabProps extends PortalData {
	reload: () => Promise<void>;
	requestPlan: (plan: Plan) => Promise<void>;
}

const tabs: { id: string; label: string; Page: ComponentType<TabProps> }[] = [
	{ id: 'overview', label: 'Overview', Page: Overview },
	{ id: 'billing', label: 'Plans & billing', Page: Billing },
	{ id: 'setup', label: 'Get started', Page: Setup },
	{ id: 'devices', label: 'Devices', Page: Devices },
	{ id: 'tokens', label: 'API tokens', Page: Tokens },
	{ id: 'profile', label: 'Profile & security', Page: Profile },
];

/** The price line of the default plan when it has no price label: "Free", unless the plan is already called that. */
function freePriceLabel(plan: Plan): string {
	return plan.name.trim().toLowerCase() === 'free' ? 'No cost' : 'Free';
}

/** The periods a plan can be asked for, in months (the server accepts the same). */
const periods = [1, 3, 6, 12];

function tabFromHash() {
	return tabs.find(t => `#${t.id}` === location.hash) ?? tabs[0];
}

async function loadPortal(): Promise<PortalData> {
	const account = await currentAccount();
	if (!account) {
		goToSignIn();
		return new Promise<never>(() => { }); // Leaving the page.
	}
	const [{ requests }, { sessions }, { days }] = await Promise.all([
		api<{ requests: SubscriptionRequest[] }>('/api/me/requests'), api<{ sessions: Session[] }>('/api/me/sessions'), api<{ days: UsageDay[] }>('/api/me/usage?days=14'),
	]);
	return { account, requests, sessions, days };
}

let planParamTaken = false;

/** The ?plan= of the address (the landing page's plan buttons), once per page load, removed from the address bar. */
function takePlanParam(): string | undefined {
	if (planParamTaken) {
		return undefined;
	}
	planParamTaken = true;
	const url = new URL(location.href);
	const wanted = url.searchParams.get('plan');
	if (wanted) {
		url.searchParams.delete('plan');
		history.replaceState(null, '', url.pathname + url.search + '#billing');
	}
	return wanted ?? undefined;
}

// --- Shell -------------------------------------------------------------------------------------------

function PortalPage() {
	const { data, error, loading, reload } = useLoad(loadPortal);
	const user = data?.account.user;
	return (
		<>
			<Backdrop fixed reducedMotion />
			<Box sx={{ position: 'relative', zIndex: 1 }}>
				<TopBar home="/" email={user?.email} isAdmin={user?.role === 'admin'}>
					<Link href="/" variant="body2" underline="hover" sx={{ display: { xs: 'none', sm: 'inline' } }}>Arrow home</Link>
					<Link href="/chat" variant="body2" underline="hover">Chat</Link>
				</TopBar>
				{error && <Box sx={{ p: 3 }}><Alert severity="error">{error.message}</Alert></Box>}
				{!data && loading && <Loading />}
				{data && <Portal data={data} reload={() => reload({ quiet: true })} />}
			</Box>
		</>
	);
}

function Portal({ data, reload }: { data: PortalData; reload: () => Promise<void> }) {
	const theme = useTheme();
	const wide = useMediaQuery(theme.breakpoints.up('md'));
	const [tab, setTab] = useState(tabFromHash);
	const openDialog = useDialogs();
	const toast = useToast();
	const { account } = data;

	useEffect(() => {
		const onHash = () => setTab(tabFromHash());
		window.addEventListener('hashchange', onHash);
		return () => window.removeEventListener('hashchange', onHash);
	}, []);

	const requestPlan = useCallback(async (plan: Plan) => {
		const done = await openDialog(close => <RequestDialog plan={plan} account={account} onClose={close} />);
		if (done) {
			toast(`Request sent. Your plan switches to ${plan.name} once it is confirmed.`);
			await reload();
		}
	}, [account, openDialog, reload, toast]);

	// Arriving from the landing page with ?plan=<id>: go to billing and open that plan's request.
	useEffect(() => {
		const wanted = takePlanParam();
		const plan = wanted && account.plans.find(p => p.id === wanted);
		if (!wanted) {
			return;
		}
		setTab(tabs[1]);
		if (!plan) {
			toast('That plan is not offered any more. Choose one of the plans below.', true);
		} else if (plan.isDefault) {
			// Nothing to ask for: everyone starts on the default plan.
		} else if (plan.id === account.plan?.id && !account.planExpiresAt) {
			toast(`You are already on the ${plan.name} plan.`);
		} else if (account.pendingRequest) {
			toast(`You already asked for the ${account.pendingRequest.planName} plan. Cancel that request to ask for another.`, true);
		} else {
			void requestPlan(plan);
		}
	}, []); // eslint-disable-line react-hooks/exhaustive-deps

	const Page = tab.Page;
	return (
		<Box sx={{ display: 'flex', flexDirection: wide ? 'row' : 'column', minHeight: 'calc(100vh - 64px)' }}>
			<Box component="nav" aria-label="Account" sx={{
				width: wide ? 230 : 'auto', flexShrink: 0, borderRight: wide ? 1 : 0, borderBottom: wide ? 0 : 1, borderColor: 'divider', pt: wide ? 2 : 0,
				background: 'linear-gradient(180deg, rgba(255,255,255,0.035), rgba(255,255,255,0.01))', backdropFilter: 'blur(14px)',
			}}>
				<Tabs
					value={tab.id}
					onChange={(_, id) => { location.hash = id; }}
					orientation={wide ? 'vertical' : 'horizontal'}
					variant={wide ? 'standard' : 'scrollable'}
					scrollButtons="auto"
					sx={{ '& .MuiTab-root': { alignItems: wide ? 'flex-start' : 'center', minHeight: 44, px: 2.5 } }}>
					{tabs.map(t => <Tab key={t.id} value={t.id} label={t.label} />)}
				</Tabs>
			</Box>
			<Box component="main" sx={{ flex: 1, minWidth: 0, p: { xs: 2, md: 4 }, maxWidth: 1180 }}>
				<Page key={tab.id} {...data} reload={reload} requestPlan={requestPlan} />
			</Box>
		</Box>
	);
}

// --- Overview ----------------------------------------------------------------------------------------

function Overview({ account, sessions, days }: TabProps) {
	const { user, plan, pendingRequest, usage, planExpiresAt, subscribed } = account;
	const fortnight = days.reduce((sum, d) => sum + d.outputTokens, 0);
	const requests = days.reduce((sum, d) => sum + d.requests, 0);
	const editors = sessions.filter(s => s.kind !== 'web');

	return (
		<>
			<PageHead title={user.name ? <>Hi, <GradientText still>{user.name.split(' ')[0]}</GradientText></> : <>Your <GradientText still>account</GradientText></>} subtitle="Your plan, your usage, and how to get the most out of Arrow." />
			{pendingRequest && (
				<Alert severity="info" sx={{ mb: 2 }} action={<Button color="inherit" size="small" href="#billing">View</Button>}>
					{`You asked for the ${pendingRequest.planName} plan ${timeAgo(pendingRequest.createdAt)}. It starts once our team confirms it.`}
				</Alert>
			)}
			{planExpiresAt && planExpiresAt - Date.now() < 7 * 24 * 3600_000 && !pendingRequest && (
				<Alert severity="warning" sx={{ mb: 2 }} action={<Button color="inherit" size="small" href="#billing">Renew</Button>}>
					{`Your ${plan?.name} plan ends in ${timeUntil(planExpiresAt)}. Renew it to keep its limits.`}
				</Alert>
			)}
			<Columns min={190} gap={1.5}>
				<StatTile label="Plan" value={<GradientText still>{plan?.name ?? '–'}</GradientText>} sub={planExpiresAt ? `Until ${formatDate(planExpiresAt)}` : subscribed ? 'No end date' : 'Default plan'} />
				<StatTile label="Tokens, 14 days" value={<GradientText still>{compact(fortnight)}</GradientText>} sub={`${plural(requests, 'request')}`} />
				<StatTile label="VS Code sign-ins" value={<GradientText still>{editors.length}</GradientText>} sub={editors[0] ? `Last used ${timeAgo(editors[0].lastUsedAt)}` : <Link href="#setup">Connect VS Code</Link>} />
			</Columns>
			<ChatPanel userId={user.id} />
			<Columns sx={{ mt: 2 }}>
				<Panel title="Usage now" action={<Typography variant="body2" color="text.secondary">Generated tokens</Typography>}>
					<UsageMeter label="Last 5 hours" window={usage.fiveHour} />
					<UsageMeter label="Last 7 days" window={usage.weekly} />
				</Panel>
				<Panel title="Last 14 days">
					{fortnight > 0
						? <DailyChart days={days} label="Tokens you generated per day, last 14 days" />
						: <Typography color="text.secondary" sx={{ py: 6, textAlign: 'center' }}>No usage yet. Your daily usage shows here once you use Arrow in VS Code.</Typography>}
				</Panel>
			</Columns>
			<Section title="Getting set up">
				<Checklist account={account} sessions={sessions} days={days} />
			</Section>
		</>
	);
}

/** The dashboard's way into the web chat: ask a question here, or pick up a recent chat. */
function ChatPanel({ userId }: { userId: number }) {
	const [question, setQuestion] = useState('');
	const recent = useMemo(() => loadConversations(userId).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 4), [userId]);
	const ask = () => {
		const text = question.trim();
		location.href = text ? `/chat?q=${encodeURIComponent(text)}` : '/chat';
	};
	return (
		<Panel title="Chat with Arrow" action={<Button size="small" href="/chat" endIcon={<ArrowRightIcon />}>Open chat</Button>} sx={{ mt: 2 }}>
			<Box component="form" onSubmit={e => { e.preventDefault(); ask(); }} sx={{
				display: 'flex', alignItems: 'center', gap: 1, p: 0.75, pl: 2, borderRadius: '16px', border: '1px solid rgba(255,255,255,0.1)',
				background: 'linear-gradient(180deg, rgba(255,255,255,0.06), rgba(255,255,255,0.03))', transition: 'border-color 0.2s, box-shadow 0.2s',
				'&:focus-within': { borderColor: `${neon.orange}88`, boxShadow: `0 0 0 4px ${neon.orange}1f, 0 0 28px -8px ${neon.orange}66` },
			}}>
				<InputBase fullWidth placeholder="Ask Arrow anything…" value={question} onChange={e => setQuestion(e.target.value)}
					sx={{ fontSize: 15.5 }} slotProps={{ input: { 'aria-label': 'Ask Arrow', maxLength: 4000 } }} />
				<IconButton type="submit" aria-label="Ask" disabled={!question.trim()} sx={{
					width: 36, height: 36, borderRadius: '12px', flexShrink: 0, color: '#1c0b05', background: gradient,
					boxShadow: `0 6px 18px -6px ${neon.orange}cc`, '&.Mui-disabled': { background: 'rgba(255,255,255,0.06)', color: 'rgba(255,255,255,0.3)', boxShadow: 'none' },
				}}>
					<ArrowUpIcon sx={{ fontSize: 20 }} />
				</IconButton>
			</Box>
			{recent.length > 0
				? (
					<Box sx={{ mt: 2, display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1 }}>
						{recent.map(c => (
							<Link key={c.id} href={`/chat#${c.id}`} underline="none" color="inherit" sx={{
								display: 'flex', alignItems: 'center', gap: 1.25, px: 1.5, py: 1.1, borderRadius: 2, border: 1, borderColor: 'divider', minWidth: 0,
								transition: 'border-color 0.2s, background 0.2s', '&:hover': { borderColor: `${neon.peach}66`, background: 'rgba(255,138,76,0.06)' },
							}}>
								<ChatIcon sx={{ fontSize: 18, color: 'text.secondary', flexShrink: 0 }} />
								<Box sx={{ minWidth: 0 }}>
									<Typography noWrap sx={{ fontSize: 14, fontWeight: 600 }}>{c.title}</Typography>
									<Typography variant="caption" color="text.secondary">{timeAgo(c.updatedAt)}</Typography>
								</Box>
							</Link>
						))}
					</Box>
				)
				: <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>Ask a question in your browser: no VS Code needed. Your chats show here.</Typography>}
		</Panel>
	);
}

function Checklist({ account, sessions, days }: Pick<PortalData, 'account' | 'sessions' | 'days'>) {
	const connected = sessions.some(s => s.kind !== 'web');
	const used = days.some(d => d.requests > 0) || account.usage.weekly.requests > 0;
	const items: [done: boolean, title: string, text: ReactNode][] = [
		[true, 'Create your account', `Done ${formatDate(account.user.createdAt)}.`],
		[connected, 'Connect VS Code', connected ? 'VS Code is signed in to your account.' : <>Install the extension and sign in. <Link href="#setup">How to</Link></>],
		[used, 'Ask Arrow for a change', used ? 'You have used Arrow. Nice.' : 'Start a session in VS Code and describe what you want done.'],
		[account.subscribed || !!account.pendingRequest, 'Pick the plan that fits', account.subscribed ? `You are on ${account.plan?.name}.` : account.pendingRequest ? `${account.pendingRequest.planName} requested.` : <>Need more than {account.plan?.name}? <Link href="#billing">See plans</Link></>],
	];
	return (
		<Card>
			{items.map(([done, title, text], i) => (
				<Stack key={title} direction="row" spacing={1.5} sx={{ px: 2.5, py: 1.75, alignItems: 'flex-start', borderTop: i ? 1 : 0, borderColor: 'divider' }}>
					{done ? <CheckCircleIcon color="primary" sx={{ mt: '1px', filter: `drop-shadow(0 0 6px ${neon.orange}99)` }} /> : <CircleIcon sx={{ mt: '1px', color: 'text.disabled' }} />}
					<Box>
						<Typography sx={{ fontWeight: 600 }}>{title}</Typography>
						<Typography variant="body2" color="text.secondary">{text}</Typography>
					</Box>
				</Stack>
			))}
		</Card>
	);
}

// --- Plans & billing ---------------------------------------------------------------------------------

function Billing({ account, requests, reload, requestPlan }: TabProps) {
	const { plan, pendingRequest, plans, subscribed, planExpiresAt, billingNote } = account;
	const defaultName = plans.find(p => p.isDefault)?.name ?? 'default';
	const openDialog = useDialogs();
	const toast = useToast();

	async function cancelRequest() {
		if (await confirm(openDialog, { title: 'Cancel your request?', message: 'Our team will no longer see it. You can ask again at any time.', confirmText: 'Cancel request' })) {
			await api('/api/me/subscription/cancel', { method: 'POST' }).catch(err => toast(err.message, true));
			await reload();
		}
	}

	return (
		<>
			<PageHead title={<>Plans & <GradientText still>billing</GradientText></>} subtitle="Your subscription, the plans on offer, and your requests." />
			<Columns>
				<Panel title="Your subscription" action={<Chip label={plan?.name ?? 'None'} color="primary" variant="outlined" />}>
					<KeyValues rows={[
						['Plan', plan?.name ?? '–'],
						plan?.price && ['Price', plan.price],
						['5-hour limit', limitText(plan?.fiveHourTokens)],
						['Weekly limit', limitText(plan?.weeklyTokens)],
						['Period', planExpiresAt ? `Ends ${formatDate(planExpiresAt)} (in ${timeUntil(planExpiresAt)})` : subscribed ? 'No end date' : 'Default plan'],
					]} />
					{planExpiresAt && <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>{`When it ends, you move back to the ${defaultName} plan. Renew before then to keep your limits.`}</Typography>}
				</Panel>
				<Panel title="How payment works">
					{billingNote
						? <Typography sx={{ whiteSpace: 'pre-line', fontSize: 15 }}>{billingNote}</Typography>
						: <Typography color="text.secondary" sx={{ fontSize: 15 }}>Choose a plan and send the request. Our team confirms it and switches your plan on; you will see it here as soon as it is active. There is no card payment on this site.</Typography>}
				</Panel>
			</Columns>

			{pendingRequest && (
				<Alert severity="info" sx={{ mt: 2 }} action={<Button color="inherit" size="small" onClick={cancelRequest}>Cancel request</Button>}>
					<AlertTitle>{`${pendingRequest.planName} requested${pendingRequest.months ? ` for ${plural(pendingRequest.months, 'month')}` : ''}`}</AlertTitle>
					{`Sent ${timeAgo(pendingRequest.createdAt)}. Your plan changes as soon as our team confirms it.`}
				</Alert>
			)}

			<Section title="Plans">
				<Columns min={230}>
					{plans.map(p => {
						const isCurrent = p.id === plan?.id;
						const isPending = pendingRequest?.planId === p.id;
						let button;
						if (p.isDefault) {
							button = <Button variant="outlined" disabled>{isCurrent ? 'Current plan' : 'Included'}</Button>;
						} else if (isCurrent && !planExpiresAt) {
							button = <Button variant="outlined" disabled>Current plan</Button>;
						} else if (isPending) {
							button = <Button variant="outlined" disabled>Requested</Button>;
						} else {
							button = <Button variant={isCurrent ? 'outlined' : 'contained'} disabled={!!pendingRequest} onClick={() => requestPlan(p)}>{isCurrent ? 'Renew' : `Subscribe to ${p.name}`}</Button>;
						}
						const body = (
							<Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', gap: 1, p: 2.75 }}>
								<Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
									<Typography variant="h3" component="h3" sx={{ flex: 1 }}>{p.name}</Typography>
									{isCurrent && <Box sx={{ background: gradient, color: '#1c0b05', fontSize: 11, fontWeight: 800, px: 1.25, py: 0.35, borderRadius: '999px', letterSpacing: '0.06em' }}>CURRENT</Box>}
									{isPending && <Chip label="Requested" color="warning" variant="outlined" />}
								</Stack>
								{(p.price || p.isDefault) && <Typography sx={{ fontSize: 28, fontWeight: 800, letterSpacing: '-0.03em' }}>{isCurrent ? <GradientText still>{p.price || freePriceLabel(p)}</GradientText> : p.price || freePriceLabel(p)}</Typography>}
								{p.description && <Typography variant="body2" color="text.secondary">{p.description}</Typography>}
								<Box sx={{ my: 1, height: '1px', background: 'linear-gradient(90deg, rgba(255,255,255,0.14), transparent)' }} />
								<Stack component="ul" spacing={1} sx={{ m: 0, p: 0, listStyle: 'none', fontSize: 14 }}>
									{[`${limitText(p.fiveHourTokens)} per 5 hours`, `${limitText(p.weeklyTokens)} per week`].map(text => (
										<Stack component="li" key={text} direction="row" spacing={1.25} sx={{ alignItems: 'center' }}>
											<Box sx={{ width: 20, height: 20, borderRadius: '50%', display: 'grid', placeItems: 'center', bgcolor: `${neon.orange}22`, color: neon.orange }}><CheckIcon sx={{ fontSize: 14 }} /></Box>
											<span>{text}</span>
										</Stack>
									))}
								</Stack>
								<Box sx={{ flex: 1, minHeight: 8 }} />
								{button}
							</Box>
						);
						// The current plan stands out with a glowing gradient border, like the featured plan on the landing page.
						return isCurrent ? <GlowBorder still key={p.id}>{body}</GlowBorder> : <Card key={p.id}>{body}</Card>;
					})}
				</Columns>
			</Section>

			<Section title="Requests and changes">
				<DataTable columns={['Plan', 'Period', 'Sent', 'Status', 'Note from our team']} empty="You have not asked for a plan yet."
					rows={requests.map(r => ({
						key: r.id,
						cells: [
							r.planName,
							r.months ? plural(r.months, 'month') : '–',
							formatDate(r.createdAt, true),
							<TwoLines main={<StatusChip status={r.status} />} sub={r.status === 'approved' ? (r.expiresAt ? `until ${formatDate(r.expiresAt)}` : 'no end date') : undefined} />,
							<Typography variant="body2" color="text.secondary">{r.adminNote || '–'}</Typography>,
						],
					}))} />
			</Section>
		</>
	);
}

function RequestDialog({ plan, account, onClose }: { plan: Plan; account: Account; onClose: (value?: unknown) => void }) {
	const renewing = plan.id === account.plan?.id;
	return (
		<FormDialog title={renewing ? `Renew ${plan.name}` : `Subscribe to ${plan.name}`} submitText="Send request" onClose={onClose}
			onSubmit={values => api('/api/me/subscription', { method: 'POST', body: { planId: plan.id, months: Number(values.months), note: values.note } })}>
			<Box sx={{ p: 2, borderRadius: '14px', bgcolor: 'rgba(255,255,255,0.04)', border: `1px solid ${neon.orange}33` }}>
				<Stack direction="row" sx={{ alignItems: 'baseline', gap: 1 }}>
					<Typography sx={{ fontWeight: 650, flex: 1 }}>{plan.name}</Typography>
					{plan.price && <Typography sx={{ fontWeight: 650 }}>{plan.price}</Typography>}
				</Stack>
				<Typography variant="body2" color="text.secondary">{`${limitText(plan.fiveHourTokens)} per 5 hours · ${limitText(plan.weeklyTokens)} per week`}</Typography>
			</Box>
			<TextField select name="months" label="Period" defaultValue="1">
				{periods.map(m => <MenuItem key={m} value={String(m)}>{plural(m, 'month')}</MenuItem>)}
			</TextField>
			<TextField name="note" label="Note for our team (optional)" multiline minRows={2} placeholder="e.g. invoice details, or what you need it for" slotProps={{ htmlInput: { maxLength: 500 } }} />
			<Alert severity="info" icon={false}>
				{account.billingNote
					? <Typography variant="body2" sx={{ whiteSpace: 'pre-line' }}>{account.billingNote}</Typography>
					: 'Our team confirms your request and switches the plan on. You are not charged on this site.'}
			</Alert>
		</FormDialog>
	);
}

// --- Get started -------------------------------------------------------------------------------------

function Setup({ account, sessions }: TabProps) {
	const toast = useToast();
	const server = location.origin;
	const editors = sessions.filter(s => s.kind !== 'web');
	const ext = account.extension;

	async function copy(text: string) {
		try {
			await navigator.clipboard.writeText(text);
			toast('Copied.');
		} catch {
			toast('Copy did not work: select the text and copy it yourself.', true);
		}
	}

	const steps = [
		{
			title: 'Install the Arrow extension',
			body: (
				<>
					{ext ? (
						<Button variant="contained" href={ext.url} startIcon={<DownloadIcon />} sx={{ mb: 1.5 }}>{`Download nexora.vsix${ext.version ? ` ${ext.version}` : ''} (${fileSize(ext.size)})`}</Button>
					) : (
						<Alert severity="info" sx={{ mb: 1.5 }}>Ask your administrator for the extension file, nexora.vsix.</Alert>
					)}
					<Typography variant="body2" color="text.secondary">
						In VS Code, open the Extensions view, click <b>···</b> and choose <b>Install from VSIX…</b>, or run:
					</Typography>
					<CopyField value="code --install-extension nexora.vsix" onCopy={copy} />
				</>
			),
		},
		{
			title: 'Connect to this server',
			body: (
				<>
					<Typography variant="body2" color="text.secondary">
						Press <b>Ctrl+Shift+P</b>, run <b>Arrow: Connect to Server</b>, enter this address and choose <b>Sign in with your Arrow account</b>:
					</Typography>
					<CopyField value={server} onCopy={copy} />
				</>
			),
		},
		{
			title: 'Authorize VS Code',
			body: (
				<Typography variant="body2" color="text.secondary">
					Your browser opens. Sign in if asked, then click <b>Authorize</b>. If VS Code does not take over, copy the code the page shows and run <b>Arrow: Enter Sign-In Code</b>.
				</Typography>
			),
		},
		{
			title: 'Start a session',
			body: (
				<Typography variant="body2" color="text.secondary">
					Click the Arrow icon in the activity bar and choose <b>New session</b>, or press <b>Ctrl+Alt+Shift+A</b>. Describe the change you want; Arrow shows each edit as a diff and asks before it runs commands.
				</Typography>
			),
		},
	];

	return (
		<>
			<PageHead title={<>Get <GradientText still>started</GradientText></>} subtitle="Install Arrow in VS Code and connect it to your account." />
			{editors.length > 0 && (
				<Alert severity="success" sx={{ mb: 2 }}>{`VS Code is connected: ${plural(editors.length, 'sign-in')}, last used ${timeAgo(editors[0].lastUsedAt)}.`}</Alert>
			)}
			<Stack spacing={2}>
				{steps.map((step, i) => (
					<Card key={step.title}>
						<CardContent sx={{ display: 'flex', gap: 2, p: 2.5, '&:last-child': { pb: 2.5 } }}>
							<Box sx={{ width: 34, height: 34, flexShrink: 0, borderRadius: '10px', display: 'grid', placeItems: 'center', background: gradient, color: '#1c0b05', fontWeight: 800, fontFamily: monoFont, boxShadow: `0 0 20px -4px ${neon.orange}aa` }}>{String(i + 1).padStart(2, '0')}</Box>
							<Box sx={{ flex: 1, minWidth: 0 }}>
								<Typography variant="h2" component="h2" sx={{ mb: 1, mt: 0.5 }}>{step.title}</Typography>
								{step.body}
							</Box>
						</CardContent>
					</Card>
				))}
			</Stack>
		</>
	);
}

function fileSize(bytes: number): string {
	return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function CopyField({ value, onCopy }: { value: string; onCopy: (text: string) => void }) {
	return (
		<TextField value={value} sx={{ mt: 1, maxWidth: 560 }} onFocus={e => e.target.select()}
			slotProps={{
				htmlInput: { readOnly: true, style: { fontFamily: monoFont, fontSize: 13 } },
				input: {
					endAdornment: (
						<InputAdornment position="end">
							<Tooltip title="Copy"><IconButton edge="end" size="small" aria-label={`Copy ${value}`} onClick={() => onCopy(value)}><CopyIcon fontSize="small" /></IconButton></Tooltip>
						</InputAdornment>
					),
				},
			}} />
	);
}

// --- Devices -----------------------------------------------------------------------------------------

function Devices({ sessions, reload }: TabProps) {
	const openDialog = useDialogs();
	const toast = useToast();
	const others = sessions.filter(s => !s.current);

	async function revoke(session: Session) {
		if (await confirm(openDialog, { title: 'Sign out this device?', message: `${session.label || 'This device'} will have to sign in again.`, confirmText: 'Sign out' })) {
			await api(`/api/me/sessions/${session.id}/revoke`, { method: 'POST' }).catch(err => toast(err.message, true));
			await reload();
		}
	}

	async function revokeOthers() {
		if (await confirm(openDialog, { title: 'Sign out everywhere else?', message: `${plural(others.length, 'other sign-in')}, including VS Code, will have to sign in again. This browser stays signed in.`, confirmText: 'Sign out others' })) {
			await api('/api/me/sessions/revoke-others', { method: 'POST' }).catch(err => toast(err.message, true));
			toast('Other devices signed out.');
			await reload();
		}
	}

	return (
		<>
			<PageHead title={<>Your <GradientText still>devices</GradientText></>} subtitle="Browsers and editors signed in to your account.">
				<Button variant="outlined" color="error" disabled={others.length === 0} onClick={revokeOthers}>Sign out all other devices</Button>
			</PageHead>
			<DataTable columns={['Device', 'Signed in', 'Last used', '']} rows={sessions.map(s => ({
				key: s.id,
				cells: [
					<Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
						<span>{s.label || (s.kind === 'web' ? 'Browser' : 'VS Code')}</span>
						<Chip label={s.kind === 'web' ? 'Web' : 'Editor'} variant="outlined" />
						{s.current && <Chip label="This browser" color="primary" />}
					</Stack>,
					formatDate(s.createdAt),
					timeAgo(s.lastUsedAt),
					!s.current && <Box sx={{ textAlign: 'right' }}><Button size="small" onClick={() => revoke(s)}>Sign out</Button></Box>,
				],
			}))} />
		</>
	);
}

// --- API tokens --------------------------------------------------------------------------------------

/** "30 days", "1 year", or "No end date" for 0. */
function lifetimeText(days: number): string {
	return days === 0 ? 'No end date' : days === 365 ? '1 year' : plural(days, 'day');
}

function Tokens() {
	const { data, error, loading, reload } = useLoad(() => api<TokenList>('/api/me/tokens'));
	const openDialog = useDialogs();
	const toast = useToast();
	const tokens = data?.tokens ?? [];
	const full = !!data && tokens.length >= data.max;

	async function create() {
		const made = await openDialog<{ token: string; info: Session }>(close => (
			<FormDialog title="New API token" submitText="Create token" onClose={close} maxWidth="xs"
				onSubmit={values => api('/api/me/tokens', { method: 'POST', body: { name: values.name, days: Number(values.days) } })}>
				<TextField name="name" label="Name" required autoFocus placeholder="e.g. laptop scripts, CI" helperText="So you can tell your tokens apart." slotProps={{ htmlInput: { maxLength: 80 } }} />
				<TextField select name="days" label="Expires" defaultValue="90">
					{(data?.days ?? [30, 90, 365, 0]).map(d => <MenuItem key={d} value={String(d)}>{lifetimeText(d)}</MenuItem>)}
				</TextField>
			</FormDialog>
		));
		if (made?.token) {
			await reload({ quiet: true });
			await openDialog(close => <TokenDialog token={made.token} name={made.info?.label} isNew onClose={close} />);
		}
	}

	async function copyToken(token: Session) {
		const result = await openDialog<{ token: string }>(close => (
			<FormDialog title={`Copy "${token.label}"`} submitText="Copy token" onClose={close} maxWidth="xs"
				onSubmit={values => api(`/api/me/tokens/${token.id}/copy`, { method: 'POST', body: { password: values.password } })}>
				<Typography variant="body2" color="text.secondary">Enter your password to copy this token.</Typography>
				<TextField name="password" label="Password" type="password" autoComplete="current-password" required autoFocus />
			</FormDialog>
		));
		if (!result?.token) {
			return;
		}
		try {
			await navigator.clipboard.writeText(result.token);
			toast('Token copied.');
		} catch {
			// The browser refused the clipboard (the password took too long): show the token to copy by hand.
			await openDialog(close => <TokenDialog token={result.token} name={token.label} onClose={close} />);
		}
	}

	async function revoke(token: Session) {
		if (await confirm(openDialog, { title: `Revoke "${token.label}"?`, message: 'Anything using this token stops working at once. This cannot be undone.', confirmText: 'Revoke' })) {
			await api(`/api/me/tokens/${token.id}/revoke`, { method: 'POST' }).then(() => toast('Token revoked.'), err => toast(err.message, true));
			await reload({ quiet: true });
		}
	}

	return (
		<>
			<PageHead title={<>API <GradientText still>tokens</GradientText></>} subtitle="Tokens that let scripts and other tools use Arrow as you, without your password.">
				<Tooltip title={full ? `You have the most tokens you can have (${data!.max}). Revoke one first.` : ''}>
					<span><Button variant="contained" disabled={!data || full} onClick={create}>New token</Button></span>
				</Tooltip>
			</PageHead>
			{error && <Alert severity="error" sx={{ mb: 2 }}>{error.message}</Alert>}
			{!data && loading ? <Loading /> : (
				<DataTable columns={['Name', 'Created', 'Last used', 'Expires', '']} empty="You have no API tokens. Make one to use Arrow from scripts and other tools."
					rows={tokens.map(t => ({
						key: t.id,
						cells: [
							<Typography sx={{ fontWeight: 600 }}>{t.label}</Typography>,
							formatDate(t.createdAt),
							t.lastUsedAt > t.createdAt ? timeAgo(t.lastUsedAt) : 'Never',
							t.expiresAt ? <TwoLines main={formatDate(t.expiresAt)} sub={`in ${timeUntil(t.expiresAt)}`} /> : 'Never',
							<Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
								<Tooltip title={t.copyable ? '' : 'This token was made before copying was possible. Make a new one if you need it.'}>
									<span><Button size="small" startIcon={<CopyIcon fontSize="small" />} disabled={!t.copyable} onClick={() => copyToken(t)}>Copy</Button></span>
								</Tooltip>
								<Button size="small" color="error" onClick={() => revoke(t)}>Revoke</Button>
							</Stack>,
						],
					}))} />
			)}
		</>
	);
}

/** Shows a token to copy: a new one, or one copied again when the browser would not put it on the clipboard. */
function TokenDialog({ token, name, isNew = false, onClose }: { token: string; name?: string; isNew?: boolean; onClose: (value?: unknown) => void }) {
	const toast = useToast();
	const [copied, setCopied] = useState(false);
	async function copy(text: string) {
		try {
			await navigator.clipboard.writeText(text);
			setCopied(true);
			toast('Token copied.');
		} catch {
			toast('Copy did not work: select the token and copy it yourself.', true);
		}
	}
	return (
		<Dialog open onClose={() => onClose()} fullWidth maxWidth="sm">
			<DialogTitle>{name ? `Your token "${name}"` : 'Your token'}</DialogTitle>
			<DialogContent>
				<Alert severity="info" sx={{ mb: 2 }}>
					{isNew ? 'Copy it now. You can copy it again later from this page with your password. ' : ''}Keep it secret: anyone who has it can use Arrow as you.
				</Alert>
				<CopyField value={token} onCopy={copy} />
			</DialogContent>
			<DialogActions sx={{ px: 3, pb: 2 }}>
				<Button variant={copied ? 'contained' : 'outlined'} onClick={() => onClose()}>Done</Button>
			</DialogActions>
		</Dialog>
	);
}

// --- Profile & security ------------------------------------------------------------------------------

function Profile({ account, reload }: TabProps) {
	const { user } = account;
	const openDialog = useDialogs();
	const toast = useToast();

	async function changePassword() {
		const done = await openDialog(close => (
			<FormDialog title="Change password" onClose={close} maxWidth="xs" onSubmit={values => api('/api/me/password', { method: 'POST', body: values })}>
				<TextField name="current" label="Current password" type="password" autoComplete="current-password" required autoFocus />
				<TextField name="password" label="New password" type="password" autoComplete="new-password" required helperText="At least 8 characters." slotProps={{ htmlInput: { minLength: 8 } }} />
			</FormDialog>
		));
		if (done) {
			toast('Password changed. Other devices were signed out.');
			await reload();
		}
	}

	return (
		<>
			<PageHead title={<>Profile & <GradientText still>security</GradientText></>} subtitle="Your name, your sign-in, and your password." />
			<Columns>
				<Panel title="Profile">
					<Stack spacing={2}>
						<TextField label="Email or username" value={user.email} disabled />
						<NameField user={user} onSaved={reload} />
						<Typography variant="body2" color="text.secondary">{`Member since ${formatDate(user.createdAt)}${user.role === 'admin' ? ' · Administrator' : ''}`}</Typography>
					</Stack>
				</Panel>
				<Panel title="Password">
					<Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>Changing it signs you out everywhere else, including VS Code. Your API tokens keep working.</Typography>
					<Button variant="outlined" onClick={changePassword}>Change password…</Button>
				</Panel>
			</Columns>
		</>
	);
}

function NameField({ user, onSaved }: { user: User; onSaved: () => Promise<void> }) {
	const toast = useToast();
	const [name, setName] = useState(user.name);
	useEffect(() => setName(user.name), [user.name]);
	async function save() {
		try {
			await api('/api/me', { method: 'POST', body: { name } });
			toast('Name saved.');
			await onSaved();
		} catch (err) {
			toast((err as Error).message, true);
		}
	}
	return (
		<Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
			<TextField label="Name" value={name} onChange={e => setName(e.target.value)} autoComplete="name" slotProps={{ htmlInput: { maxLength: 80 } }} />
			<Button variant="outlined" onClick={save} disabled={name === user.name} sx={{ height: 40 }}>Save</Button>
		</Stack>
	);
}

export default function AccountApp() {
	return <PageRoot mode="dark" theme={neonTheme}><PortalPage /></PageRoot>;
}
