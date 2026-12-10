'use client';

// Admin console: users, plan requests, plans, the model server, settings and the activity log.
// Dressed in the landing page's dark neon look (lib/neon.tsx), like the customer portal, and kept still: no 3D scenes or animation.

import { keyframes } from '@emotion/react';
import PlayArrow from '@mui/icons-material/PlayArrow';
import PowerSettingsNew from '@mui/icons-material/PowerSettingsNew';
import Refresh from '@mui/icons-material/Refresh';
import RestartAlt from '@mui/icons-material/RestartAlt';
import Search from '@mui/icons-material/Search';
import StopCircleOutlined from '@mui/icons-material/StopCircleOutlined';
import Alert from '@mui/material/Alert';
import Badge from '@mui/material/Badge';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import InputAdornment from '@mui/material/InputAdornment';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import { alpha, useTheme } from '@mui/material/styles';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import { type ComponentType, createContext, type MutableRefObject, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
	api, bytesText, compact, currentAccount, duration, formatDate, goToSignIn, limitText, percentText, plural, timeAgo,
} from './lib/core';
import type { ApiError } from './lib/core';
import { Backdrop, glass, GradientText, neon, neonTheme } from './lib/neon';
import type {
	Account, AdminPlan, AdminUser, AuditEntry, HistoryPoint, Metrics, ModelList, Plan, PowerStatus, Session, SubscriptionRequest, UsageDay, User, WatchdogSettings, WatchdogState,
} from './lib/types';
import {
	Columns, confirm, DailyChart, DataTable, FormDialog, type FormValues, KeyValues, Loading, monoFont, PageHead, PageRoot, Panel, Section, StatTile, StatusChip, TopBar, TwoLines,
	UsageMeter, UsedBar, UserAvatar, useDialogs, useLoad, useToast,
} from './lib/ui';

type ChipColor = 'default' | 'primary' | 'secondary' | 'error' | 'info' | 'success' | 'warning';

/** GET /api/admin/overview. */
interface OverviewData {
	users: { total: number; admins: number; disabled: number; activeWeek: number; newWeek: number };
	pendingRequests: number;
	plans: { id: string; name: string; users: number }[];
	usage: UsageDay[];
	api: { uptimeSeconds: number; requests: number; inFlight: number; errors: number; auth: 'accounts' | 'off'; apiKeys: number };
	ai: { engine?: string; model?: string; error?: string };
}

/** GET /api/admin/settings. */
interface SettingsData {
	registration: 'open' | 'closed';
	auth: 'accounts' | 'off';
	apiKeys: number;
	adminEmails: string[];
	billingNote: string;
}

/** GET /api/admin/users/:id. */
interface UserDetail extends Account {
	sessions: Session[];
	requests: SubscriptionRequest[];
}

const tabs: { id: string; label: string; Page: ComponentType }[] = [
	{ id: 'overview', label: 'Overview', Page: Overview },
	{ id: 'requests', label: 'Plan requests', Page: Requests },
	{ id: 'users', label: 'Users', Page: Users },
	{ id: 'plans', label: 'Plans', Page: Plans },
	{ id: 'server', label: 'Model server', Page: ModelServer },
	{ id: 'settings', label: 'Settings', Page: Settings },
	{ id: 'activity', label: 'Activity', Page: Activity },
];

/** What every tab needs: who is signed in, the plans, and a way to refresh the pending-request count. */
interface AdminContextValue {
	me: User;
	plans: AdminPlan[];
	reloadPlans: () => Promise<void>;
	refreshPending: () => Promise<void>;
}

const AdminContext = createContext<AdminContextValue | undefined>(undefined);
const useAdmin = (): AdminContextValue => useContext(AdminContext)!;

function tabFromHash() {
	return tabs.find(t => `#${t.id}` === location.hash) ?? tabs[0];
}

/** Runs an admin action: shows its error, or the success message, then refreshes. */
function useAct() {
	const toast = useToast();
	return useCallback(async (action: () => Promise<unknown>, success?: string, after?: () => unknown) => {
		try {
			await action();
			if (success) {
				toast(success);
			}
		} catch (err) {
			toast((err as Error).message, true);
		}
		await after?.();
	}, [toast]);
}

// --- Shell -------------------------------------------------------------------------------------------

function AdminPage() {
	const [me, setMe] = useState<User | undefined>(undefined);
	const [error, setError] = useState<Error | undefined>(undefined);

	useEffect(() => {
		currentAccount().then(account => account ? setMe(account.user) : goToSignIn(), setError);
	}, []);

	return (
		<>
			<Backdrop fixed reducedMotion />
			<Box sx={{ position: 'relative', zIndex: 1 }}>
				<TopBar home="/" admin email={me?.email}>
					<Link href="/" variant="body2" underline="hover" sx={{ display: { xs: 'none', sm: 'inline' } }}>Nexora home</Link>
					<Link href="/account" variant="body2" underline="hover">Your account</Link>
				</TopBar>
				{error && <Box sx={{ p: 3 }}><Alert severity="error">{error.message}</Alert></Box>}
				{!me && !error && <Loading />}
				{me && me.role !== 'admin' && (
					<Box sx={{ maxWidth: 520, mx: 'auto', p: 3 }}>
						<Panel title="Administrators only">
							<Typography color="text.secondary" sx={{ mb: 2 }}>Your account is not an administrator on this server.</Typography>
							<Button variant="outlined" href="/account">Go to your account</Button>
						</Panel>
					</Box>
				)}
				{me?.role === 'admin' && <Console me={me} />}
			</Box>
		</>
	);
}

function Console({ me }: { me: User }) {
	const theme = useTheme();
	const wide = useMediaQuery(theme.breakpoints.up('md'));
	const [tab, setTab] = useState(tabFromHash);
	const [plans, setPlans] = useState<AdminPlan[] | undefined>(undefined);
	const [pending, setPending] = useState(0);

	const reloadPlans = useCallback(() => api<{ plans: AdminPlan[] }>('/api/admin/plans').then(d => setPlans(d.plans)).catch(() => { }), []);
	const refreshPending = useCallback(() => api<{ requests: SubscriptionRequest[] }>('/api/admin/requests?status=pending').then(d => setPending(d.requests.length)).catch(() => { }), []);

	useEffect(() => {
		void reloadPlans();
		void refreshPending();
		const onHash = () => setTab(tabFromHash());
		window.addEventListener('hashchange', onHash);
		return () => window.removeEventListener('hashchange', onHash);
	}, [reloadPlans, refreshPending]);

	useEffect(() => {
		void refreshPending();
	}, [tab, refreshPending]);

	const Page = tab.Page;
	return (
		<AdminContext.Provider value={{ me, plans: plans ?? [], reloadPlans, refreshPending }}>
			<Box sx={{ display: 'flex', flexDirection: wide ? 'row' : 'column', minHeight: 'calc(100vh - 64px)' }}>
				<Box component="nav" aria-label="Admin console" sx={{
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
						{tabs.map(t => (
							<Tab key={t.id} value={t.id} label={t.id === 'requests' && pending > 0
								? <Badge badgeContent={pending} color="primary" sx={{ '& .MuiBadge-badge': { right: -14, top: 9 } }}>{t.label}</Badge>
								: t.label} />
						))}
					</Tabs>
				</Box>
				<Box component="main" sx={{ flex: 1, minWidth: 0, p: { xs: 2, md: 4 }, maxWidth: 1240 }}>
					{plans ? <Page key={tab.id} /> : <Loading />}
				</Box>
			</Box>
		</AdminContext.Provider>
	);
}

function planNameOf(plans: Plan[], id: string | null | undefined): string {
	return plans.find(p => p.id === id)?.name ?? id ?? 'Default';
}

/** Plan choices for a TextField select. */
function planMenuItems(plans: Plan[], { includeDefault = false }: { includeDefault?: boolean } = {}) {
	const defaultPlan = plans.find(p => p.isDefault);
	return [
		includeDefault && <MenuItem key="" value="">{`Default plan (${defaultPlan?.name ?? 'none'})`}</MenuItem>,
		...plans.map(p => <MenuItem key={p.id} value={p.id}>{`${p.name}${p.active ? '' : ' (hidden)'}`}</MenuItem>),
	].filter(Boolean);
}

function ErrorOrLoading({ error, loading }: { error?: ApiError; loading: boolean }) {
	if (error) {
		if (error.status === 401) {
			goToSignIn();
		}
		return <Alert severity="error">{error.message}</Alert>;
	}
	return loading ? <Loading /> : null;
}

// --- Overview ----------------------------------------------------------------------------------------

function Overview() {
	const { plans } = useAdmin();
	const { data, error, loading } = useLoad(() => api<OverviewData>('/api/admin/overview'));
	if (!data) {
		return <ErrorOrLoading error={error} loading={loading} />;
	}
	const today = data.usage.at(-1);
	const fortnight = data.usage.reduce((sum, d) => sum + d.outputTokens, 0);
	const engine = data.ai.engine ?? 'unknown';

	return (
		<>
			<PageHead title={<>Server <GradientText still>overview</GradientText></>} subtitle="How Nexora is being used on this server." />
			<Columns min={170} gap={1.5}>
				<StatTile label="Users" value={<GradientText still>{data.users.total}</GradientText>} sub={`${data.users.newWeek} new this week · ${plural(data.users.admins, 'admin')}`} />
				<StatTile label="Active this week" value={<GradientText still>{data.users.activeWeek}</GradientText>} sub={`${data.users.disabled} disabled`} />
				<StatTile label="Pending requests" value={<GradientText still>{data.pendingRequests}</GradientText>} sub={data.pendingRequests ? <Link href="#requests">Review now</Link> : 'Nothing to review'} />
				<StatTile label="Tokens today" value={<GradientText still>{compact(today?.outputTokens ?? 0)}</GradientText>} sub={`${today?.requests ?? 0} requests · ${today?.users ?? 0} users`} />
				<StatTile label="Tokens, 14 days" value={<GradientText still>{compact(fortnight)}</GradientText>} sub="Generated by the model" />
			</Columns>
			<Columns sx={{ mt: 2 }}>
				<Panel title="Generated tokens per day">
					<DailyChart days={data.usage} />
				</Panel>
				<Panel title="Model server" action={<Button size="small" variant="outlined" href="#server">Usage and controls</Button>}>
					<KeyValues rows={[
						['Engine', <EngineChip state={engine} />],
						['Model', data.ai.model ?? '–'],
						['API uptime', duration(data.api.uptimeSeconds)],
						['Requests served', data.api.requests.toLocaleString()],
						['Sign-in', data.api.auth === 'off' ? 'Off: anyone may use the model' : `Accounts${data.api.apiKeys ? ` + ${data.api.apiKeys} API key(s)` : ''}`],
						data.ai.error && ['Error', data.ai.error],
					]} />
				</Panel>
			</Columns>
			<Section title="Users per plan">
				<Columns min={170} gap={1.5}>
					{data.plans.map(p => <StatTile key={p.id} label={p.name} value={<GradientText still>{p.users}</GradientText>} sub={plans.find(x => x.id === p.id)?.isDefault ? 'Default plan' : undefined} />)}
				</Columns>
			</Section>
		</>
	);
}

const engineColors: Record<string, ChipColor> = { ready: 'success', loading: 'warning', stopped: 'warning', error: 'error', unreachable: 'error' };

function EngineChip({ state, large = false }: { state: string; large?: boolean }) {
	return <Chip label={state} color={engineColors[state] ?? 'default'} variant={engineColors[state] ? 'filled' : 'outlined'} size={large ? 'medium' : 'small'} />;
}

// --- Plan requests -----------------------------------------------------------------------------------

const requestFilters = ['pending', 'approved', 'rejected', 'cancelled', 'all'];

function Requests() {
	const { plans, refreshPending } = useAdmin();
	const openDialog = useDialogs();
	const toast = useToast();
	const [filter, setFilter] = useState('pending');
	const { data, error, loading, reload } = useLoad(() => api<{ requests: SubscriptionRequest[] }>(`/api/admin/requests${filter === 'all' ? '' : `?status=${filter}`}`), [filter]);

	const after = async () => {
		await reload({ quiet: true });
		await refreshPending();
	};

	async function approve(r: SubscriptionRequest) {
		const done = await openDialog(close => (
			<FormDialog title={`Approve ${r.planName} for ${r.name || r.email}`} submitText="Approve" onClose={close}
				onSubmit={values => api(`/api/admin/requests/${r.id}/approve`, { method: 'POST', body: { months: Number(values.months), note: values.note } })}>
				<TextField select name="months" label="For how long" defaultValue={String(r.months ?? 0)}
					helperText={`${r.months ? `They asked for ${r.months} month${r.months === 1 ? '' : 's'}. ` : ''}When it ends, the user goes back to the default plan.`}>
					<MenuItem value="0">No end date</MenuItem>
					<MenuItem value="1">1 month</MenuItem>
					<MenuItem value="3">3 months</MenuItem>
					<MenuItem value="6">6 months</MenuItem>
					<MenuItem value="12">12 months</MenuItem>
				</TextField>
				<TextField name="note" label="Note to the user (optional)" multiline minRows={2} slotProps={{ htmlInput: { maxLength: 500 } }} />
			</FormDialog>
		));
		if (done) {
			toast(`${r.email} is now on ${r.planName}.`);
			await after();
		}
	}

	async function reject(r: SubscriptionRequest) {
		const done = await openDialog(close => (
			<FormDialog title={`Reject ${r.planName} for ${r.name || r.email}`} submitText="Reject" danger onClose={close}
				onSubmit={values => api(`/api/admin/requests/${r.id}/reject`, { method: 'POST', body: { note: values.note } })}>
				<TextField name="note" label="Reason, shown to the user (optional)" multiline minRows={2} slotProps={{ htmlInput: { maxLength: 500 } }} />
			</FormDialog>
		));
		if (done) {
			toast('Request rejected.');
			await after();
		}
	}

	return (
		<>
			<PageHead title={<>Plan <GradientText still>requests</GradientText></>} subtitle="Users ask for a plan; approve it to move them onto it." />
			<ToggleButtonGroup size="small" exclusive value={filter} onChange={(_, value) => value && setFilter(value)} sx={{ mb: 2 }}>
				{requestFilters.map(f => <ToggleButton key={f} value={f} sx={{ px: 2 }}>{f[0].toUpperCase() + f.slice(1)}</ToggleButton>)}
			</ToggleButtonGroup>
			{!data ? <ErrorOrLoading error={error} loading={loading} /> : (
				<DataTable columns={['User', 'Asks for', 'Note', 'Asked', 'Status', '']} empty={filter === 'pending' ? 'No requests waiting.' : 'No requests.'}
					rows={data.requests.map(r => ({
						key: r.id,
						cells: [
							<TwoLines main={r.name || r.email} sub={r.name ? r.email : undefined} />,
							<TwoLines main={<b>{`${r.planName}${r.months ? `, ${r.months} mo` : ''}`}</b>} sub={`now on ${planNameOf(plans, r.currentPlanId)}`} />,
							<Typography variant="body2" color="text.secondary">{r.note || '–'}</Typography>,
							timeAgo(r.createdAt),
							<Box>
								<StatusChip status={r.status} />
								{r.decidedBy && <Typography variant="caption" color="text.secondary" component="div">{`by ${r.decidedBy}${r.expiresAt ? `, until ${formatDate(r.expiresAt)}` : ''}`}</Typography>}
								{r.adminNote && <Typography variant="caption" color="text.secondary" component="div">{`“${r.adminNote}”`}</Typography>}
							</Box>,
							r.status === 'pending' && (
								<Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
									<Button size="small" variant="contained" onClick={() => approve(r)}>Approve</Button>
									<Button size="small" variant="outlined" color="inherit" onClick={() => reject(r)} sx={{ borderColor: 'divider' }}>Reject</Button>
								</Stack>
							),
						],
					}))} />
			)}
		</>
	);
}

// --- Users -------------------------------------------------------------------------------------------

function suggestPassword() {
	const bytes = crypto.getRandomValues(new Uint8Array(12));
	return btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, '').slice(0, 14);
}

function Users() {
	const { plans } = useAdmin();
	const openDialog = useDialogs();
	const toast = useToast();
	const [search, setSearch] = useState('');
	const [query, setQuery] = useState('');
	const { data, error, loading, reload } = useLoad(() => api<{ users: AdminUser[] }>(`/api/admin/users?q=${encodeURIComponent(query)}`), [query]);

	useEffect(() => {
		const timer = setTimeout(() => setQuery(search), 250);
		return () => clearTimeout(timer);
	}, [search]);

	async function addUser() {
		const done = await openDialog(close => (
			<FormDialog title="Add user" submitText="Add user" onClose={close} onSubmit={values => api('/api/admin/users', { method: 'POST', body: values })}>
				<Columns min={200}>
					<TextField name="email" label="Email or username" required autoFocus slotProps={{ htmlInput: { autoCapitalize: 'none' } }} />
					<TextField name="name" label="Name" />
				</Columns>
				<TextField name="password" label="Password" required defaultValue={suggestPassword()} helperText="Give it to the user; they can change it on their account page." slotProps={{ htmlInput: { minLength: 8 } }} />
				<Columns min={200}>
					<TextField select name="planId" label="Plan" defaultValue="">{planMenuItems(plans, { includeDefault: true })}</TextField>
					<TextField select name="role" label="Role" defaultValue="user">
						<MenuItem value="user">User</MenuItem>
						<MenuItem value="admin">Admin</MenuItem>
					</TextField>
				</Columns>
			</FormDialog>
		));
		if (done) {
			toast('User added.');
			await reload({ quiet: true });
		}
	}

	async function openUser(id: number) {
		await openDialog(close => <UserDialog id={id} onClose={close} />);
		await reload({ quiet: true });
	}

	const users = data?.users ?? [];
	return (
		<>
			<PageHead title={<GradientText still>Users</GradientText>} subtitle={data ? `${plural(users.length, 'account')}${query ? ' found' : ''}.` : undefined}>
				<Button variant="contained" onClick={addUser}>Add user</Button>
			</PageHead>
			<TextField type="search" placeholder="Search email, username or name" value={search} onChange={e => setSearch(e.target.value)} sx={{ maxWidth: 320, mb: 2 }}
				slotProps={{ input: { startAdornment: <InputAdornment position="start"><Search fontSize="small" /></InputAdornment> } }} />
			{!data ? <ErrorOrLoading error={error} loading={loading} /> : (
				<DataTable columns={['User', 'Plan', 'Tokens, 7 days', 'Last seen', 'Joined']} empty="No users match."
					rows={users.map(u => ({
						key: u.id,
						onClick: () => openUser(u.id),
						cells: [
							<Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
								<UserAvatar user={u} size={30} />
								<TwoLines
									main={<Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
										<span>{u.name || u.email}</span>
										{u.role === 'admin' && <Chip label="Admin" color="primary" variant="outlined" />}
										{u.status !== 'active' && <Chip label="Disabled" color="error" />}
									</Stack>}
									sub={u.name ? u.email : undefined} />
							</Stack>,
							<TwoLines main={planNameOf(plans, u.effectivePlanId)} sub={u.planExpiresAt && u.planId === u.effectivePlanId ? `until ${formatDate(u.planExpiresAt)}` : undefined} />,
							<TwoLines main={compact(u.weekOutputTokens)} sub={`${u.weekRequests} requests`} />,
							timeAgo(u.lastSeenAt),
							formatDate(u.createdAt),
						],
					}))} />
			)}
		</>
	);
}

function UserDialog({ id, onClose }: { id: number; onClose: (value?: unknown) => void }) {
	const { me, plans } = useAdmin();
	const openDialog = useDialogs();
	const act = useAct();
	const { data, error, loading, reload } = useLoad(() => api<UserDetail>(`/api/admin/users/${id}`), [id]);
	const [planId, setPlanId] = useState<string | undefined>(undefined);
	const [expiry, setExpiry] = useState<string | undefined>(undefined);

	if (!data) {
		return (
			<Dialog open onClose={() => onClose()} fullWidth maxWidth="sm">
				<DialogContent><ErrorOrLoading error={error} loading={loading} /></DialogContent>
				<DialogActions><Button onClick={() => onClose()}>Close</Button></DialogActions>
			</Dialog>
		);
	}

	const { user, plan, usage, sessions, requests } = data;
	const self = user.id === me.id;
	const chosenPlan = planId ?? user.planId ?? '';
	const chosenExpiry = expiry ?? (user.planExpiresAt ? new Date(user.planExpiresAt).toISOString().slice(0, 10) : '');
	const update = (body: Record<string, unknown>, success: string) => act(() => api(`/api/admin/users/${id}`, { method: 'POST', body }), success, () => reload({ quiet: true }));

	async function resetPassword() {
		const done = await openDialog(close => (
			<FormDialog title={`Reset password for ${user.email}`} submitText="Set password" onClose={close} maxWidth="xs"
				onSubmit={values => api(`/api/admin/users/${id}`, { method: 'POST', body: { password: values.password } })}>
				<TextField name="password" label="New password" required defaultValue={suggestPassword()} helperText="They are signed out everywhere. Give them this password." slotProps={{ htmlInput: { minLength: 8 } }} />
			</FormDialog>
		));
		if (done) {
			await act(async () => { }, 'Password set.', () => reload({ quiet: true }));
		}
	}

	async function remove() {
		if (await confirm(openDialog, { title: `Delete ${user.email}?`, message: 'Their account, sign-ins, requests and usage history are removed. This cannot be undone.', confirmText: 'Delete user' })) {
			await act(() => api(`/api/admin/users/${id}`, { method: 'DELETE' }), 'User deleted.');
			onClose();
		}
	}

	return (
		<Dialog open onClose={() => onClose()} fullWidth maxWidth="sm">
			<DialogContent>
				<Stack spacing={3}>
					<Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
						<UserAvatar user={user} size={44} />
						<Box sx={{ flex: 1, minWidth: 0 }}>
							<Typography variant="h2" noWrap>{user.name || user.email}</Typography>
							<Typography variant="body2" color="text.secondary">{`${user.email} · joined ${formatDate(user.createdAt)} · last seen ${timeAgo(user.lastSeenAt)}`}</Typography>
						</Box>
						{user.role === 'admin' && <Chip label="Admin" color="primary" variant="outlined" />}
						{user.status !== 'active' && <Chip label="Disabled" color="error" />}
					</Stack>

					<Box>
						<Typography variant="h3" sx={{ mb: 1.5 }}>{`Usage on ${plan?.name ?? 'no plan'}`}</Typography>
						<UsageMeter label="Last 5 hours" window={usage.fiveHour} />
						<UsageMeter label="Last 7 days" window={usage.weekly} />
					</Box>

					<Box>
						<Typography variant="h3" sx={{ mb: 1.5 }}>Plan</Typography>
						<Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr auto' }, gap: 1.5, alignItems: 'start' }}>
							<TextField select label="Plan" value={chosenPlan} onChange={e => setPlanId(e.target.value)}>{planMenuItems(plans, { includeDefault: true })}</TextField>
							<TextField type="date" label="Ends (optional)" value={chosenExpiry} onChange={e => setExpiry(e.target.value)} slotProps={{ inputLabel: { shrink: true } }} />
							<Button variant="outlined" sx={{ height: 40 }} onClick={() => update(
								{ planId: chosenPlan || null, planExpiresAt: chosenExpiry ? new Date(`${chosenExpiry}T23:59:59`).getTime() : null },
								'Plan saved.',
							)}>Save plan</Button>
						</Box>
					</Box>

					<Box>
						<Typography variant="h3" sx={{ mb: 1 }}>{`Signed in on ${plural(sessions.length, 'device')}`}</Typography>
						{sessions.length
							? <Box component="ul" sx={{ m: 0, pl: 2.5, color: 'text.secondary', fontSize: 14 }}>{sessions.map(s => <li key={s.id}>{`${s.label || s.kind} · last used ${timeAgo(s.lastUsedAt)}`}</li>)}</Box>
							: <Typography variant="body2" color="text.secondary">None.</Typography>}
					</Box>

					{requests.length > 0 && (
						<Box>
							<Typography variant="h3" sx={{ mb: 1 }}>Plan requests</Typography>
							<Box component="ul" sx={{ m: 0, pl: 2.5, color: 'text.secondary', fontSize: 14 }}>
								{requests.slice(0, 5).map(r => <li key={r.id}>{`${r.planName}: ${r.status}, ${formatDate(r.createdAt)}`}</li>)}
							</Box>
						</Box>
					)}

					<Box>
						<Typography variant="h3" sx={{ mb: 1.5 }}>Actions</Typography>
						<Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
							{!self && <Button size="small" variant="outlined" onClick={() => update({ role: user.role === 'admin' ? 'user' : 'admin' }, 'Role changed.')}>{user.role === 'admin' ? 'Remove admin' : 'Make admin'}</Button>}
							<Button size="small" variant="outlined" onClick={resetPassword}>Reset password…</Button>
							<Button size="small" variant="outlined" onClick={() => act(() => api(`/api/admin/users/${id}/signout`, { method: 'POST' }), 'Signed out.', () => reload({ quiet: true }))}>Sign out everywhere</Button>
							{!self && <Button size="small" variant="outlined" color="error" onClick={() => update({ status: user.status === 'active' ? 'disabled' : 'active' }, user.status === 'active' ? 'User disabled and signed out.' : 'User enabled.')}>{user.status === 'active' ? 'Disable' : 'Enable'}</Button>}
							{!self && <Button size="small" variant="outlined" color="error" onClick={remove}>Delete…</Button>}
						</Stack>
					</Box>
				</Stack>
			</DialogContent>
			<Divider />
			<DialogActions sx={{ px: 3, py: 1.5 }}><Button onClick={() => onClose()}>Close</Button></DialogActions>
		</Dialog>
	);
}

// --- Plans -------------------------------------------------------------------------------------------

function Plans() {
	const { plans, reloadPlans } = useAdmin();
	const openDialog = useDialogs();
	const act = useAct();
	const toast = useToast();
	const { data, error, loading, reload } = useLoad(() => api<{ plans: AdminPlan[] }>('/api/admin/plans'));
	const after = async () => {
		await reload({ quiet: true });
		await reloadPlans();
	};

	async function editPlan(plan?: AdminPlan) {
		const done = await openDialog(close => (
			<FormDialog title={plan ? `Edit ${plan.name}` : 'New plan'} onClose={close}
				onSubmit={values => api('/api/admin/plans', {
					method: 'POST',
					body: {
						...values,
						id: plan?.id ?? values.id,
						isDefault: plan?.isDefault || values.isDefault,
						fiveHourTokens: values.fiveHourTokens === '' ? null : Number(values.fiveHourTokens),
						weeklyTokens: values.weeklyTokens === '' ? null : Number(values.weeklyTokens),
					},
				})}>
				<Columns min={200}>
					<TextField name="name" label="Name" required defaultValue={plan?.name ?? ''} autoFocus slotProps={{ htmlInput: { maxLength: 40 } }} />
					<TextField name="id" label="Id" required defaultValue={plan?.id ?? ''} disabled={!!plan} helperText={plan ? 'Cannot be changed.' : 'e.g. team'}
						slotProps={{ htmlInput: { pattern: '[a-z0-9][a-z0-9\\-]*', maxLength: 32 } }} />
				</Columns>
				<TextField name="description" label="Description" defaultValue={plan?.description ?? ''} slotProps={{ htmlInput: { maxLength: 200 } }} />
				<Columns min={200}>
					<TextField name="fiveHourTokens" label="Tokens per 5 hours" type="number" placeholder="No limit" defaultValue={plan?.fiveHourTokens ?? ''} slotProps={{ htmlInput: { min: 0, step: 1000 }, inputLabel: { shrink: true } }} />
					<TextField name="weeklyTokens" label="Tokens per week" type="number" placeholder="No limit" defaultValue={plan?.weeklyTokens ?? ''} slotProps={{ htmlInput: { min: 0, step: 1000 }, inputLabel: { shrink: true } }} />
				</Columns>
				<Columns min={200}>
					<TextField name="price" label="Price label (optional)" placeholder="e.g. $20 / month" defaultValue={plan?.price ?? ''} helperText="Shown only; nobody is charged." slotProps={{ htmlInput: { maxLength: 40 } }} />
					<TextField name="sort" label="Order" type="number" defaultValue={String(plan?.sort ?? plans.length)} />
				</Columns>
				<Stack direction="row" spacing={3} useFlexGap sx={{ flexWrap: 'wrap' }}>
					<FormControlLabel control={<Checkbox name="active" defaultChecked={plan ? plan.active : true} />} label="Users can ask for it" />
					<FormControlLabel control={<Checkbox name="isDefault" defaultChecked={!!plan?.isDefault} disabled={!!plan?.isDefault} />} label="Default plan" />
				</Stack>
			</FormDialog>
		));
		if (done) {
			toast('Plan saved.');
			await after();
		}
	}

	async function deletePlan(plan: AdminPlan) {
		if (await confirm(openDialog, {
			title: `Delete ${plan.name}?`,
			message: 'Requests waiting for this plan are rejected. To keep it for current users but stop new requests, edit it and untick "Users can ask for it" instead.',
			confirmText: 'Delete plan',
		})) {
			await act(() => api(`/api/admin/plans/${plan.id}`, { method: 'DELETE' }), 'Plan deleted.', after);
		}
	}

	return (
		<>
			<PageHead title={<GradientText still>Plans</GradientText>} subtitle="What users can ask for, and the token limits that come with each plan.">
				<Button variant="contained" onClick={() => editPlan()}>New plan</Button>
			</PageHead>
			{!data ? <ErrorOrLoading error={error} loading={loading} /> : (
				<DataTable columns={['Plan', '5-hour limit', 'Weekly limit', 'Users', '']} empty="No plans."
					rows={data.plans.map(p => ({
						key: p.id,
						cells: [
							<TwoLines
								main={<Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
									<b>{p.name}</b>
									{p.isDefault && <Chip label="Default" color="primary" variant="outlined" />}
									{!p.active && <Chip label="Hidden" variant="outlined" />}
								</Stack>}
								sub={[p.id, p.price, p.description].filter(Boolean).join(' · ')} />,
							limitText(p.fiveHourTokens),
							limitText(p.weeklyTokens),
							p.users,
							<Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
								<Button size="small" variant="outlined" onClick={() => editPlan(p)}>Edit</Button>
								{!p.isDefault && <Button size="small" variant="outlined" color="error" onClick={() => deletePlan(p)}>Delete</Button>}
							</Stack>,
						],
					}))} />
			)}
			<Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
				Limits count tokens the model generates. Leave a limit empty for no limit; 0 means no model use. New users, and users whose plan ends, are on the default plan.
			</Typography>
		</>
	);
}

// --- Model server ------------------------------------------------------------------------------------

/** How often the Model server tab asks for the live readings (engine, machine, speed, power), and for the rest (models, output). */
const livePollMs = 2000;
const slowPollMs = 10_000;

/**
 * Loads the Model server tab. The live readings come every time; the model list and the engine output, which are
 * bigger and change less, only when `slow` is older than slowPollMs (or reset to force them).
 */
/** The parts of the Model server tab fetched only every slowPollMs. */
interface SlowParts {
	at: number;
	models: ModelList;
	logText: string;
}

interface ServerData {
	metrics: Metrics;
	power: PowerStatus;
	models: ModelList;
	logText: string;
	/** When this reading arrived. */
	receivedAt: number;
}

async function loadServer(slow: MutableRefObject<SlowParts | undefined>): Promise<ServerData> {
	const now = Date.now();
	const full = !slow.current || now - slow.current.at >= slowPollMs;
	const [metrics, power, models, logs] = await Promise.all([
		// Not reachable: only these two fields; the tab then shows ServerDown, which reads no others.
		api<Metrics>('/api/admin/ai/metrics').catch((err: Error) => ({ unreachable: true, error: err.message }) as Metrics),
		api<PowerStatus>('/api/admin/ai/server').catch((err: Error): PowerStatus => ({ supervisor: false, error: err.message })),
		full ? api<ModelList>('/api/admin/models').catch((err: Error): ModelList => ({ error: err.message, data: [] })) : undefined,
		full ? api<{ lines?: string[] }>('/api/logs?n=200').catch((err: Error) => ({ lines: [`Logs unavailable: ${err.message}`] })) : undefined,
	]);
	if (full || !slow.current) {
		slow.current = { at: now, models: models ?? {}, logText: Array.isArray(logs?.lines) ? logs.lines.join('\n') : '' };
	}
	return { metrics, power, models: slow.current.models, logText: slow.current.logText, receivedAt: Date.now() };
}

/** The AI server process, as its supervisor sees it. */
const powerStates: Record<string, { label: string; color: ChipColor }> = {
	on: { label: 'On', color: 'success' },
	starting: { label: 'Starting', color: 'warning' },
	restarting: { label: 'Restarting after a crash', color: 'warning' },
	stopping: { label: 'Turning off', color: 'warning' },
	off: { label: 'Off', color: 'default' },
	failed: { label: 'Crashed', color: 'error' },
	external: { label: 'On, not managed', color: 'info' },
};
const powerBusy = new Set<string | undefined>(['starting', 'restarting', 'stopping']);
const livePulse = keyframes({ '0%, 100%': { opacity: 1 }, '50%': { opacity: 0.35 } });

/** Turns the AI server process on or off, or restarts it, through its supervisor. */
type PowerAction = 'on' | 'off' | 'restart';

function usePower(refresh: () => Promise<void>) {
	const openDialog = useDialogs();
	const act = useAct();
	return useCallback(async (action: PowerAction) => {
		if (action === 'on') {
			await act(() => api('/api/admin/ai/server/on', { method: 'POST', body: {} }), 'Turning on. Loading the model can take a few minutes.', refresh);
			return;
		}
		const texts = action === 'off'
			? {
				title: 'Turn off the AI server?', submit: 'Turn off', done: 'The AI server is off.',
				message: 'The AI server process shuts down, which unloads the model and frees the GPU and its memory. Users cannot use the model until an admin turns it on again here. It stays off even if the server machine restarts.',
			}
			: {
				title: 'Restart the AI server?', submit: 'Restart', done: 'Restarted. Loading the model can take a few minutes.',
				message: 'The AI server process shuts down and starts again, then loads the default model. Requests running now are cut off. Use this when restarting only the engine does not help.',
			};
		const done = await openDialog(close => (
			<FormDialog title={texts.title} submitText={texts.submit} danger onClose={close} maxWidth="xs"
				onSubmit={values => api(`/api/admin/ai/server/${action}`, { method: 'POST', body: values }).then(() => true)}>
				<Typography color="text.secondary">{texts.message}</Typography>
				{action === 'off' && <TextField name="reason" label="Reason (optional, for the activity log)" placeholder="e.g. maintenance" slotProps={{ htmlInput: { maxLength: 200 } }} />}
			</FormDialog>
		));
		if (done === true) {
			await act(async () => { }, texts.done, refresh);
		}
	}, [openDialog, act, refresh]);
}

function PowerChip({ state, large = false }: { state: string; large?: boolean }) {
	const s = powerStates[state] ?? { label: state, color: 'default' };
	return <Chip label={s.label} color={s.color} variant={s.color === 'default' ? 'outlined' : 'filled'} size={large ? 'medium' : 'small'} />;
}

function ModelServer() {
	const slow = useRef<SlowParts | undefined>(undefined);
	const { data, error, loading, reload } = useLoad(() => loadServer(slow));
	// After an action, everything is fetched again at once, the model list and output included.
	const refresh = useCallback(() => {
		if (slow.current) {
			slow.current.at = 0;
		}
		return reload({ quiet: true });
	}, [reload]);

	// Live view: a new reading every livePollMs while the tab is open, each asked for once the last one has arrived
	// (so a slow server is never asked twice at once). Paused while the browser tab is hidden or a dialog is open,
	// so what a dialog says does not change under the reader; caught up at once on coming back.
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let stopped = false;
		const tick = async () => {
			if (!document.hidden && !document.querySelector('.MuiDialog-root')) {
				await reload({ quiet: true });
			}
			if (!stopped) {
				timer = setTimeout(tick, livePollMs);
			}
		};
		const onVisible = () => {
			if (!document.hidden) {
				clearTimeout(timer);
				void tick();
			}
		};
		timer = setTimeout(tick, livePollMs);
		document.addEventListener('visibilitychange', onVisible);
		return () => {
			stopped = true;
			clearTimeout(timer);
			document.removeEventListener('visibilitychange', onVisible);
		};
	}, [reload]);

	if (!data) {
		return <ErrorOrLoading error={error} loading={loading} />;
	}
	const { metrics, models, power, logText, receivedAt } = data;
	const live = <LiveBadge receivedAt={receivedAt} failed={!!error} />;

	if (metrics.unreachable || !metrics.engine) {
		return <ServerDown metrics={metrics} power={power} logText={logText} refresh={refresh} live={live} />;
	}
	return <ServerView metrics={metrics} models={models} power={power} logText={logText} refresh={refresh} live={live} />;
}

/** Shows that the numbers are live, and when they stopped being: the last reading is more than a few polls old. */
function LiveBadge({ receivedAt, failed }: { receivedAt: number; failed: boolean }) {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	const age = Math.max(0, now - receivedAt);
	const stale = failed || age > 3 * livePollMs + 1000;
	const color = stale ? '#fbbf24' : neon.teal;
	return (
		<Tooltip title={`Updated ${new Date(receivedAt).toLocaleTimeString()}. Readings refresh every ${livePollMs / 1000} s while this tab is open.`}>
			<Stack direction="row" spacing={1} role="status" sx={{
				alignItems: 'center', px: 1.5, height: 36, borderRadius: 999, fontSize: 13, fontWeight: 650, whiteSpace: 'nowrap',
				border: `1px solid ${color}55`, background: `${color}14`, color,
			}}>
				<Box sx={{
					width: 8, height: 8, borderRadius: '50%', bgcolor: color, boxShadow: `0 0 8px ${color}`,
					animation: stale ? 'none' : `${livePulse} 2s ease-in-out infinite`, '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
				}} />
				{stale ? `Reconnecting… last update ${Math.round(age / 1000)} s ago` : 'Live'}
			</Stack>
		</Tooltip>
	);
}

/** The AI server does not answer: it is off, starting, crashed, or its supervisor is not running. */
interface ServerViewProps {
	metrics: Metrics;
	power: PowerStatus;
	logText: string;
	refresh: () => Promise<void>;
	live: ReactNode;
}

function ServerDown({ metrics, power, logText, refresh, live }: ServerViewProps) {
	const setPower = usePower(refresh);
	const state = power.supervisor ? power.state : undefined;
	const output = power.supervisor && power.lines?.length ? power.lines.join('\n') : logText;
	const lastExit = power.lastExit && `It last exited ${timeAgo(power.lastExit.at)} with ${power.lastExit.signal ?? `code ${power.lastExit.code}`}.`;
	return (
		<>
			<PageHead title={<>Model <GradientText still>server</GradientText></>} subtitle="The AI server that runs the models on the GPU.">
				{power.supervisor && !powerBusy.has(state) && (state === 'off' || state === 'failed'
					? <Button variant="contained" startIcon={<PowerSettingsNew />} onClick={() => setPower('on')}>Turn on</Button>
					: state !== 'external' && <Button variant="outlined" color="error" startIcon={<PowerSettingsNew />} onClick={() => setPower('off')}>Turn off</Button>)}
				{power.supervisor && state === 'restarting' && <Button variant="outlined" color="error" startIcon={<PowerSettingsNew />} onClick={() => setPower('off')}>Turn off</Button>}
				{live}
				<Button variant="outlined" color="inherit" startIcon={<Refresh />} onClick={refresh} sx={{ borderColor: 'divider' }}>Refresh</Button>
			</PageHead>
			{!power.supervisor ? (
				<Alert severity="error">
					<b>The AI server is not reachable.</b> {metrics.error ?? ''}
					<Box sx={{ mt: 1 }}>
						It can be turned on from here only when its supervisor runs on the server machine, and the supervisor is not answering
						either. On the server machine, start it with server\start-ai-server.cmd (Windows, or Start-ScheduledTask NexoraAiServer),
						or sudo systemctl start nexora-ai (Linux). After that, you can turn the AI server on and off here.
					</Box>
				</Alert>
			) : state === 'off' ? (
				<Alert severity="warning">
					<b>The AI server is off.</b>{' '}
					{power.turnedOff?.by ? `Turned off by ${power.turnedOff.by}${power.turnedOff.at ? ` ${timeAgo(power.turnedOff.at)}` : ''}${power.turnedOff.reason ? `: ${power.turnedOff.reason}` : ''}. ` : ''}
					Users cannot use the model until it is turned on.
				</Alert>
			) : state === 'failed' ? (
				<Alert severity="error"><b>The AI server keeps crashing,</b> so its supervisor stopped starting it. {lastExit} Check its output below, then turn it on again.</Alert>
			) : state === 'restarting' ? (
				<Alert severity="warning"><b>The AI server crashed</b> and is being started again. {lastExit}</Alert>
			) : state === 'stopping' ? (
				<Alert severity="info"><b>The AI server is turning off.</b> Unloading the model can take a moment.</Alert>
			) : state === 'external' ? (
				<Alert severity="warning"><b>An AI server is running, but the API server cannot get its status.</b> {metrics.error ?? ''}</Alert>
			) : (
				<Alert severity="info"><b>The AI server is starting.</b> It answers once its process is up; then the model loads.</Alert>
			)}
			<Section title={power.supervisor ? 'Recent AI server output' : 'Recent engine output'}><LogView text={output} /></Section>
		</>
	);
}

function ServerView({ metrics, models, power, logText, refresh, live }: ServerViewProps & { models: ModelList }) {
	const openDialog = useDialogs();
	const act = useAct();
	const setPower = usePower(refresh);
	const { system, performance: perf, history, watchdog } = metrics;
	const engine = metrics.engine!; // ModelServer shows this view only when the AI server reports its engine.
	const state = engine.state;
	const stopped = state === 'stopped';
	const gpus = system.gpus ?? [];

	async function control(action: 'start' | 'stop' | 'restart') {
		if (action === 'start') {
			await act(() => api('/api/admin/ai/start', { method: 'POST', body: {} }), 'Starting. Loading the model can take a few minutes.', refresh);
			return;
		}
		const texts = action === 'stop'
			? { title: 'Stop the AI engine?', submit: 'Stop', done: 'Stopped.', message: 'The model is unloaded and the GPU freed. Users get an error until an admin starts it again; it does not start by itself on their next request.' }
			: { title: 'Restart the AI engine?', submit: 'Restart', done: 'Restarting.', message: `Requests running now (${engine.activeRequests}) are cut off and the model is loaded again${engine.loadSeconds ? `, which took ${engine.loadSeconds} s last time` : ''}.` };
		const values = await openDialog(close => (
			<FormDialog title={texts.title} submitText={texts.submit} danger onClose={close} maxWidth="xs">
				<Typography color="text.secondary">{texts.message}</Typography>
				{action === 'stop' && <TextField name="reason" label="Reason (optional, shown in errors users see)" placeholder="e.g. maintenance" slotProps={{ htmlInput: { maxLength: 200 } }} />}
			</FormDialog>
		));
		if (values) {
			await act(() => api(`/api/admin/ai/${action}`, { method: 'POST', body: values }), texts.done, refresh);
		}
	}

	const memPercent = 100 * system.memUsedBytes / system.memTotalBytes;
	return (
		<>
			<PageHead title={<>Model <GradientText still>server</GradientText></>} subtitle="The AI server that runs the models on the GPU: how hard it is working, how fast it answers, and control over it.">
				{(stopped || state === 'idle' || state === 'error') && <Button variant="contained" startIcon={<PlayArrow />} onClick={() => control('start')}>Start</Button>}
				{!stopped && state !== 'idle' && <Button variant="outlined" startIcon={<RestartAlt />} onClick={() => control('restart')}>Restart</Button>}
				{!stopped && <Button variant="outlined" color="error" startIcon={<StopCircleOutlined />} onClick={() => control('stop')}>Stop</Button>}
				{live}
				<Button variant="outlined" color="inherit" startIcon={<Refresh />} onClick={refresh} sx={{ borderColor: 'divider' }}>Refresh</Button>
			</PageHead>

			<Paper variant="outlined" sx={{ ...glass, borderRadius: '14px', p: 1.5, mb: 2 }}>
				<Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ alignItems: { sm: 'center' } }}>
					<Typography sx={{ fontWeight: 600 }}>AI server</Typography>
					{power.supervisor ? <PowerChip state={power.state ?? ''} /> : <Chip label="On" color="success" size="small" />}
					<Typography variant="body2" color="text.secondary" sx={{ flex: 1 }}>
						{!power.supervisor
							? 'Not started by its supervisor, so it cannot be turned off or on from here. Start it with server\\start-ai-server.cmd or the service to get these controls.'
							: power.state === 'external'
								? 'Running, but not started by its supervisor, so it cannot be turned off from here. Close its window or stop its old service, then turn it on here.'
								: [power.startedAt && `up ${duration((metrics.time - power.startedAt) / 1000)}`, power.pid && `process ${power.pid}`, 'Turning it off frees the GPU and RAM; Stop above only unloads the model.'].filter(Boolean).join(' · ')}
					</Typography>
					{power.supervisor && power.state === 'on' && <>
						<Button size="small" variant="outlined" startIcon={<RestartAlt />} onClick={() => setPower('restart')}>Restart server</Button>
						<Button size="small" variant="outlined" color="error" startIcon={<PowerSettingsNew />} onClick={() => setPower('off')}>Turn off</Button>
					</>}
				</Stack>
			</Paper>

			<Stack spacing={1.5} sx={{ mb: 2, '&:empty': { display: 'none' } }}>
				{stopped && engine.stopped && <Alert severity="warning"><b>{`Stopped by ${engine.stopped.by} ${timeAgo(engine.stopped.at)}: `}</b>{engine.stopped.reason}. Users cannot use the model until it is started.</Alert>}
				{state === 'error' && engine.error && <Alert severity="error"><b>The engine failed: </b>{engine.error}</Alert>}
				{watchdog.status === 'gave up'
					? <Alert severity="error">The watchdog restarted the engine too often in the last hour and stopped trying. Check the output below, then restart it yourself.</Alert>
					: watchdog.problems && watchdog.problems.length > 0 && <Alert severity="warning"><b>Watchdog: </b>{watchdog.problems.join(' ')}</Alert>}
			</Stack>

			<Columns min={190} gap={1.5}>
				<StatTile label="Engine" value={<EngineChip state={state} large />}
					sub={[engine.model, engine.readyAt && `up ${duration((metrics.time - engine.readyAt) / 1000)}`, engine.restarts && plural(engine.restarts, 'restart')].filter(Boolean).join(' · ') || 'No model loaded'} />
				<StatTile label="Generation speed" value={perf.tokensPerSecond === null ? '–' : `${perf.tokensPerSecond} tok/s`}
					sub={perf.tokensPerSecond === null ? 'No requests in 15 min' : `median, 15 min${perf.promptPerSecond !== null ? ` · reads ${compact(Math.round(perf.promptPerSecond))} tok/s` : ''}`} />
				<StatTile label="Requests, 15 min" value={perf.requests}
					sub={`${perf.active} running · ${perf.errors} failed${perf.medianDurationMs !== null ? ` · ${(perf.medianDurationMs / 1000).toFixed(1)} s typical` : ''}`} />
				<StatTile label="Tokens, 15 min" value={compact(perf.outputTokens)}
					sub={`${compact(perf.promptTokens)} read${metrics.usage ? ` · ${compact(metrics.usage.outputTokens)} in 24 h` : ''}`} />
			</Columns>
			<Columns min={190} gap={1.5} sx={{ mt: 1.5 }}>
				<StatTile label="CPU" value={percentText(system.cpuPercent)} sub={`${system.cpuCount} cores`}><UsedBar fraction={(system.cpuPercent ?? 0) / 100} /></StatTile>
				<StatTile label="RAM" value={percentText(memPercent)} sub={`${bytesText(system.memUsedBytes)} of ${bytesText(system.memTotalBytes)}`}><UsedBar fraction={memPercent / 100} /></StatTile>
				{gpus.length === 0 && <StatTile label="GPU" value="–" sub={system.gpuError ?? 'No reading'} />}
				{gpus.flatMap(g => {
					const suffix = gpus.length > 1 ? ` ${g.index}` : '';
					const vram = 100 * g.memoryUsedMb / g.memoryTotalMb;
					return [
						<StatTile key={`gpu${g.index}`} label={`GPU${suffix}`} value={percentText(g.utilization)} sub={g.name}><UsedBar fraction={(g.utilization ?? 0) / 100} /></StatTile>,
						<StatTile key={`vram${g.index}`} label={`VRAM${suffix}`} value={percentText(vram)}
							sub={Number.isFinite(vram) ? `${bytesText(g.memoryUsedMb * 2 ** 20)} of ${bytesText(g.memoryTotalMb * 2 ** 20)}` : '–'}><UsedBar fraction={vram / 100} /></StatTile>,
						<StatTile key={`temp${g.index}`} label={`GPU temperature${suffix}`} value={g.temperatureC === null ? '–' : `${g.temperatureC} °C`}
							sub={[g.powerW !== null && `${Math.round(g.powerW)} W`, watchdog.settings.maxGpuTempC && `stops at ${watchdog.settings.maxGpuTempC} °C`].filter(Boolean).join(' · ') || undefined} />,
					];
				})}
			</Columns>

			<Section title="Last hour">
				<Columns>
					<Trend history={history} field="tps" title="Generation speed" format={v => `${v} tok/s`} />
					<Trend history={history} field="cpu" title="CPU" format={v => `${v}%`} max={100} />
					<Trend history={history} field="mem" title="RAM" format={v => `${v}%`} max={100} />
					{gpus.length > 0 && <Trend history={history} field="gpu" title="GPU" format={v => `${v}%`} max={100} />}
					{gpus.length > 0 && <Trend history={history} field="vram" title="VRAM" format={v => `${v}%`} max={100} />}
					{gpus.length > 0 && <Trend history={history} field="temp" title="GPU temperature" format={v => `${v} °C`} max={100} />}
				</Columns>
			</Section>

			<Columns sx={{ mt: 4 }}>
				<WatchdogPanel watchdog={watchdog} refresh={refresh} />
				<Panel title="Models">
					{models.error ? <Alert severity="error">{models.error}</Alert> : (
						<Stack divider={<Divider flexItem />} spacing={1.25}>
							{(models.data ?? []).map(m => (
								<Stack key={m.id} direction="row" spacing={1} sx={{ alignItems: 'center' }}>
									<Box sx={{ flex: 1, minWidth: 0 }}>
										<Typography sx={{ fontFamily: monoFont, fontSize: 14 }} noWrap>{m.id}</Typography>
										<Typography variant="caption" color="text.secondary">
											{[m.nexora?.context_size && `${compact(m.nexora.context_size)} context`, m.nexora?.size_bytes && `${(m.nexora.size_bytes / 1e9).toFixed(1)} GB`, m.nexora?.default && 'default'].filter(Boolean).join(' · ')}
										</Typography>
									</Box>
									{m.nexora?.loaded
										? <Chip label="Loaded" color="success" />
										: <LoadButton model={m.id} onDone={refresh} />}
								</Stack>
							))}
						</Stack>
					)}
				</Panel>
			</Columns>

			<Section title="Watchdog actions">
				<DataTable columns={['When', 'What', 'Why']} empty="Nothing yet: the engine has not needed help."
					rows={(watchdog.events ?? []).map((e, i) => ({
						key: `${e.t}-${i}`,
						cells: [
							<Tooltip title={new Date(e.t).toLocaleString()}><span>{timeAgo(e.t)}</span></Tooltip>,
							<Chip label={e.kind} color={({ restart: 'warning', stop: 'warning', start: 'success', 'gave up': 'error', error: 'error' } as Record<string, ChipColor>)[e.kind] ?? 'default'} variant="outlined" />,
							<Typography variant="body2" color="text.secondary">{e.reason}</Typography>,
						],
					}))} />
			</Section>

			<Section title="Recent engine output"><LogView text={logText} /></Section>
		</>
	);
}

function LoadButton({ model, onDone }: { model: string; onDone: () => Promise<void> }) {
	const act = useAct();
	const [busy, setBusy] = useState(false);
	return (
		<Button size="small" variant="outlined" disabled={busy} onClick={async () => {
			setBusy(true);
			await act(() => api('/api/admin/ai/start', { method: 'POST', body: { model } }), `Loading ${model}. It can take a few minutes.`, onDone);
			setBusy(false);
		}}>{busy ? 'Loading…' : 'Load'}</Button>
	);
}

/** llama.cpp output. Stays at the bottom as new lines arrive, unless the reader scrolled up. */
function LogView({ text }: { text: string }) {
	const ref = useRef<HTMLPreElement>(null);
	const atBottom = useRef(true);
	useLayoutEffect(() => {
		if (ref.current && atBottom.current) {
			ref.current.scrollTop = ref.current.scrollHeight;
		}
	}, [text]);
	return (
		<Paper variant="outlined" ref={ref}
			onScroll={e => { const el = e.currentTarget; atBottom.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 4; }}
			sx={{ m: 0, p: 2, maxHeight: 480, overflow: 'auto', bgcolor: 'rgba(3,5,10,0.6)', borderRadius: '14px', color: 'rgba(214,236,232,0.85)', fontFamily: monoFont, fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
			component="pre">
			{text || 'No output.'}
		</Paper>
	);
}

/**
 * One measure over the last hour, as a thin bar per minute; hover a bar for its value. `max` fixes the scale
 * (100 for percentages); otherwise it follows the data. One series, so the title names it and there is no legend.
 */
type TrendField = Exclude<keyof HistoryPoint, 't' | 'active'>;

function Trend({ history, field, title, format, max }: { history: HistoryPoint[]; field: TrendField; title: string; format: (value: number) => string; max?: number }) {
	const theme = useTheme();
	const now = Date.now();
	const minutes = Array.from({ length: 60 }, (_, i) => {
		const from = now - (60 - i) * 60_000;
		const values = history.filter(p => p.t > from && p.t <= from + 60_000 && p[field] !== null && p[field] !== undefined).map(p => p[field] as number);
		return { from, value: values.length ? Math.round(10 * values.reduce((a, b) => a + b, 0) / values.length) / 10 : null };
	});
	const known = minutes.filter((m): m is { from: number; value: number } => m.value !== null);
	const top = max ?? Math.max(1, ...known.map(m => m.value));
	const latest = known.at(-1);
	return (
		<Panel>
			<Stack direction="row" sx={{ justifyContent: 'space-between', mb: 1.25 }}>
				<Typography variant="body2" sx={{ fontWeight: 600 }}>{title}</Typography>
				<Typography variant="body2" color="text.secondary">{latest ? `now ${format(latest.value)}` : 'no data'}</Typography>
			</Stack>
			<Box role="img" aria-label={`${title}, last hour${latest ? `; latest ${format(latest.value)}` : ''}`}
				sx={{ display: 'flex', alignItems: 'flex-end', gap: '2px', height: 72, borderBottom: 1, borderColor: 'divider' }}>
				{minutes.map(m => (
					<Tooltip key={m.from} title={`${new Date(m.from + 60_000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}: ${m.value === null ? 'no data' : format(m.value)}`} disableInteractive>
						<Box sx={{ flex: 1, minWidth: 0, height: '100%', display: 'flex', alignItems: 'flex-end', '&:hover > div': m.value === null ? { bgcolor: 'action.selected' } : { boxShadow: `0 0 10px ${neon.teal}aa`, filter: 'brightness(1.2)' } }}>
							<Box sx={{
								width: '100%', borderRadius: '2px 2px 0 0',
								...(m.value === null ? { bgcolor: alpha(theme.palette.text.primary, 0.08) } : { background: `linear-gradient(180deg, ${neon.teal}, ${neon.cyan} 60%, ${neon.violet})` }),
								height: m.value === null ? '2px' : `${Math.max(2, Math.min(100, (m.value / top) * 100))}%`,
							}} />
						</Box>
					</Tooltip>
				))}
			</Box>
			<Stack direction="row" sx={{ justifyContent: 'space-between', mt: 0.5 }}>
				{['60 min ago', max ? `scale 0–${max}` : `top ${format(Math.round(top * 10) / 10)}`, 'now'].map(t => <Typography key={t} variant="caption" color="text.secondary" sx={{ fontSize: 11 }}>{t}</Typography>)}
			</Stack>
		</Panel>
	);
}

const watchdogColors: Record<string, ChipColor> = { watching: 'success', off: 'default', 'gave up': 'error' };

function WatchdogPanel({ watchdog, refresh }: { watchdog: WatchdogState; refresh: () => Promise<void> }) {
	const openDialog = useDialogs();
	const act = useAct();
	const toast = useToast();
	const s = watchdog.settings;
	const off = (value: number | null) => value === null || value === 0 ? 'off' : undefined;

	async function edit() {
		const number = (name: keyof WatchdogSettings, label: string, props: { input?: Record<string, number>; placeholder?: string; required?: boolean; helper?: string } = {}) => (
			<TextField name={name} label={label} type="number" defaultValue={s[name] === null ? '' : String(s[name])} slotProps={{ htmlInput: props.input, inputLabel: { shrink: true } }}
				placeholder={props.placeholder} required={props.required} helperText={props.helper} />
		);
		const done = await openDialog(close => (
			<FormDialog title="Watchdog rules" onClose={close}
				onSubmit={(values: FormValues) => {
					const body: Record<string, unknown> = { enabled: values.enabled, restartOnCrash: values.restartOnCrash };
					for (const key of ['minTokensPerSecond', 'slowWindowMinutes', 'slowMinRequests', 'stallSeconds', 'unresponsiveChecks', 'checkSeconds', 'maxGpuTempC', 'resumeGpuTempC', 'cooldownMinutes', 'maxRestartsPerHour']) {
						body[key] = values[key] === '' ? null : Number(values[key]);
					}
					return api('/api/admin/ai/watchdog', { method: 'POST', body });
				}}>
				<Typography variant="body2" color="text.secondary">Leave a field empty to turn that rule off. Changes apply at once and are kept when the AI server restarts.</Typography>
				<Stack direction="row" spacing={3} useFlexGap sx={{ flexWrap: 'wrap' }}>
					<FormControlLabel control={<Checkbox name="enabled" defaultChecked={s.enabled} />} label="Watchdog on" />
					<FormControlLabel control={<Checkbox name="restartOnCrash" defaultChecked={s.restartOnCrash} />} label="Restart after a crash" />
				</Stack>
				<Columns min={220}>
					{number('minTokensPerSecond', 'Restart below (tokens/s)', { placeholder: 'Off', input: { min: 0.1, step: 0.1 }, helper: 'Only requests that ran alone count.' })}
					{number('slowWindowMinutes', 'Judged over (minutes)', { required: true, input: { min: 1, max: 60 } })}
					{number('slowMinRequests', 'With at least (requests)', { required: true, input: { min: 1 } })}
					{number('stallSeconds', 'Stalled after (seconds)', { placeholder: 'Off', input: { min: 30 }, helper: 'A streaming answer with no output for this long.' })}
					{number('unresponsiveChecks', 'Not answering after (checks)', { required: true, input: { min: 0 }, helper: '0 turns it off.' })}
					{number('checkSeconds', 'Check every (seconds)', { required: true, input: { min: 5, max: 600 } })}
					{number('maxGpuTempC', 'Stop at GPU temperature (°C)', { placeholder: 'Off', input: { min: 50, max: 120 } })}
					{number('resumeGpuTempC', 'Start again at (°C)', { required: true, input: { min: 30, max: 110 } })}
					{number('cooldownMinutes', 'Wait between actions (minutes)', { required: true, input: { min: 0 } })}
					{number('maxRestartsPerHour', 'Most restarts per hour', { required: true, input: { min: 1, max: 60 }, helper: 'Then it stops trying and leaves it to you.' })}
				</Columns>
			</FormDialog>
		));
		if (done) {
			toast('Watchdog rules saved.');
			await refresh();
		}
	}

	return (
		<Panel title="Watchdog" action={<Chip label={watchdog.status} color={watchdogColors[watchdog.status] ?? 'warning'} variant={watchdog.status === 'off' ? 'outlined' : 'filled'} />}>
			<Typography variant="body2" color="text.secondary">Restarts or stops the engine by itself when its performance is bad.</Typography>
			<Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.5, mb: 2 }}>
				{`${plural(watchdog.restartsLastHour, 'restart')} in the last hour${watchdog.lastCheckAt ? ` · checked ${timeAgo(watchdog.lastCheckAt)}` : ''}`}
			</Typography>
			<KeyValues rows={[
				['Crashes', s.restartOnCrash ? 'restart' : 'off'],
				['Not answering', off(s.unresponsiveChecks) ?? `restart after ${s.unresponsiveChecks} checks (${s.unresponsiveChecks * s.checkSeconds} s)`],
				['Stalled response', off(s.stallSeconds) ?? `restart after ${s.stallSeconds} s without output`],
				['Slow generation', off(s.minTokensPerSecond) ?? `restart below ${s.minTokensPerSecond} tok/s (median of ≥ ${s.slowMinRequests} requests, ${s.slowWindowMinutes} min)`],
				['GPU heat', off(s.maxGpuTempC) ?? `stop at ${s.maxGpuTempC} °C, start again at ${s.resumeGpuTempC} °C`],
				['Limits', `${s.cooldownMinutes} min between actions · at most ${s.maxRestartsPerHour} restarts an hour`],
			]} />
			<Stack direction="row" spacing={1} sx={{ mt: 2 }}>
				<Button size="small" variant="outlined" onClick={() => act(() => api('/api/admin/ai/watchdog', { method: 'POST', body: { enabled: !s.enabled } }), s.enabled ? 'Watchdog off.' : 'Watchdog on.', refresh)}>
					{s.enabled ? 'Turn off' : 'Turn on'}
				</Button>
				<Button size="small" variant="outlined" onClick={edit}>Edit rules…</Button>
			</Stack>
		</Panel>
	);
}

// --- Settings ----------------------------------------------------------------------------------------

function Settings() {
	const act = useAct();
	const { data, error, loading, reload } = useLoad(() => api<SettingsData>('/api/admin/settings'));
	if (!data) {
		return <ErrorOrLoading error={error} loading={loading} />;
	}
	return (
		<>
			<PageHead title={<GradientText still>Settings</GradientText>} subtitle="How people get accounts on this server, and what they read about paying." />
			<Columns>
				<Panel title="New accounts">
					<ToggleButtonGroup exclusive size="small" value={data.registration}
						onChange={(_, value) => value && act(() => api('/api/admin/settings', { method: 'POST', body: { registration: value } }), 'Saved.', () => reload({ quiet: true }))}>
						<ToggleButton value="open" sx={{ px: 2 }}>Anyone can sign up</ToggleButton>
						<ToggleButton value="closed" sx={{ px: 2 }}>Admins add users</ToggleButton>
					</ToggleButtonGroup>
					<Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
						{data.registration === 'open' ? 'Anyone who can reach this server can create an account. They start on the default plan.' : 'Only admins can add users, under Users.'}
					</Typography>
				</Panel>
				<BillingNote value={data.billingNote} onSaved={() => reload({ quiet: true })} />
				<Panel title="Server configuration">
					<KeyValues rows={[
						['Sign-in', data.auth === 'off' ? 'Off (NEXORA_AUTH=off): anyone may use the model' : 'Accounts'],
						['API keys', data.apiKeys ? `${data.apiKeys} key(s) in NEXORA_API_KEYS` : 'None'],
						['Admin emails', data.adminEmails.length ? data.adminEmails.join(', ') : 'Not set: the first account became admin'],
					]} />
					<Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>These come from the server's .env file.</Typography>
				</Panel>
			</Columns>
		</>
	);
}

/** Payment instructions: customers see them on their account page when they choose a plan. */
function BillingNote({ value, onSaved }: { value: string; onSaved: () => Promise<void> }) {
	const act = useAct();
	const [text, setText] = useState(value);
	useEffect(() => setText(value), [value]);
	return (
		<Panel title="Payment instructions">
			<Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
				Customers see this on their account page when they choose a plan, e.g. how to pay and who to contact. There is no card payment on this server.
			</Typography>
			<TextField multiline minRows={4} value={text} onChange={e => setText(e.target.value)} placeholder="e.g. Pay by bank transfer to … with your email as the reference. We switch your plan on within one working day."
				slotProps={{ htmlInput: { maxLength: 2000, 'aria-label': 'Payment instructions' } }} />
			<Button variant="outlined" sx={{ mt: 1.5 }} disabled={text === value}
				onClick={() => act(() => api('/api/admin/settings', { method: 'POST', body: { billingNote: text } }), 'Payment instructions saved.', onSaved)}>Save</Button>
		</Panel>
	);
}

// --- Activity ----------------------------------------------------------------------------------------

function Activity() {
	const { data, error, loading } = useLoad(() => api<{ activity: AuditEntry[] }>('/api/admin/activity'));
	return (
		<>
			<PageHead title={<GradientText still>Activity</GradientText>} subtitle="Sign-ups, plan changes and admin actions, newest first." />
			{!data ? <ErrorOrLoading error={error} loading={loading} /> : (
				<DataTable columns={['When', 'Who', 'What', 'Details']} empty="Nothing yet."
					rows={data.activity.map((a, i) => ({
						key: i,
						cells: [
							<Tooltip title={new Date(a.t).toLocaleString()}><span>{timeAgo(a.t)}</span></Tooltip>,
							a.actor,
							<Chip label={a.action} variant="outlined" />,
							<Typography variant="body2" color="text.secondary">{a.detail || '–'}</Typography>,
						],
					}))} />
			)}
		</>
	);
}

export default function AdminApp() {
	return <PageRoot mode="dark" theme={neonTheme}><AdminPage /></PageRoot>;
}
