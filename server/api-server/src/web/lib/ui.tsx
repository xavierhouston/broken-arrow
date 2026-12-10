'use client';

// The look shared by the Nexora web pages (MUI), and the pieces they all use: toasts, dialogs, the top bar,
// usage meters, stat tiles and tables.

import createCache, { type EmotionCache } from '@emotion/cache';
import { CacheProvider } from '@emotion/react';
import Logout from '@mui/icons-material/Logout';
import Alert from '@mui/material/Alert';
import AppBar from '@mui/material/AppBar';
import Avatar from '@mui/material/Avatar';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import CssBaseline from '@mui/material/CssBaseline';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import LinearProgress from '@mui/material/LinearProgress';
import Link from '@mui/material/Link';
import Snackbar from '@mui/material/Snackbar';
import Stack from '@mui/material/Stack';
import { alpha, createTheme, type Theme, type ThemeOptions, ThemeProvider } from '@mui/material/styles';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Toolbar from '@mui/material/Toolbar';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import type { Breakpoint } from '@mui/material/styles';
import {
	createContext, type DependencyList, type FormEvent, type MouseEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from 'react';
import { compact, formatDate, initials, signOut } from './core';
import type { UsageDay, UsageWindow } from './types';

/** A style object for MUI's sx prop. */
type Sx = Record<string, unknown>;
export type Mode = 'light' | 'dark';

// --- Theme -------------------------------------------------------------------------------------------

const fontFamily = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
export const monoFont = 'ui-monospace, "Cascadia Code", Consolas, monospace';

/** extra: theme options merged over the shared ones (a page's own look, e.g. neonTheme from neon.jsx). */
function makeTheme(mode: Mode, extra: ThemeOptions = {}): Theme {
	const dark = mode === 'dark';
	return createTheme({
		palette: {
			mode,
			primary: { main: dark ? '#2bb8a6' : '#1a8f81', dark: dark ? '#4fd0bf' : '#137365', contrastText: '#ffffff' },
			error: { main: dark ? '#f07a6c' : '#c0392b' },
			warning: { main: dark ? '#e3a94a' : '#a86b00' },
			success: { main: dark ? '#6fcf7e' : '#2f8a3e' },
			background: { default: dark ? '#1c1b19' : '#faf9f6', paper: dark ? '#262522' : '#ffffff' },
			text: { primary: dark ? '#ecebe6' : '#1d1c1a', secondary: dark ? '#a19f97' : '#6b6962' },
			divider: dark ? '#3a3934' : '#e3e1da',
		},
		shape: { borderRadius: 8 },
		typography: {
			fontFamily,
			h1: { fontSize: 26, fontWeight: 650, letterSpacing: '-0.02em' },
			h2: { fontSize: 18, fontWeight: 600 },
			h3: { fontSize: 15, fontWeight: 600 },
			button: { textTransform: 'none', fontWeight: 500 },
		},
		components: {
			MuiButton: { defaultProps: { disableElevation: true } },
			MuiCard: { defaultProps: { variant: 'outlined' } },
			MuiPaper: { styleOverrides: { outlined: { borderRadius: 10 } } },
			MuiTextField: { defaultProps: { size: 'small', fullWidth: true } },
			MuiChip: { defaultProps: { size: 'small' }, styleOverrides: { root: { fontWeight: 600 } } },
			MuiTableCell: { styleOverrides: { head: { fontWeight: 600, color: dark ? '#a19f97' : '#6b6962', fontSize: 13 } } },
			MuiTooltip: { defaultProps: { arrow: true } },
		},
	}, extra);
}

// The page's CSP allows only styles carrying this nonce; MUI's styles are added through emotion with it. Made once,
// on first use in the browser (the nonce is in the page's <meta name="csp-nonce">).
let styleCache: EmotionCache | undefined;

function getStyleCache(): EmotionCache {
	styleCache ??= createCache({
		key: 'nexora',
		nonce: document.querySelector('meta[name="csp-nonce"]')?.getAttribute('content') ?? undefined,
		prepend: true,
	});
	return styleCache;
}

// --- Toasts and dialogs ------------------------------------------------------------------------------

type Toast = (message: string, isError?: boolean) => void;
/** Shows a dialog: render gets the function that closes it with a value. */
export type OpenDialog = <T = unknown>(render: (close: (value?: T) => void) => ReactNode) => Promise<T | undefined>;

const ToastContext = createContext<Toast>(() => { });
const DialogContext = createContext<OpenDialog>(() => Promise.resolve(undefined));

/** toast(message, isError?) */
export const useToast = () => useContext(ToastContext);

/**
 * openDialog(close => <SomeDialog onClose={close} />): shows a dialog and resolves with the value it is closed with.
 */
export const useDialogs = () => useContext(DialogContext);

function Providers({ children }: { children: ReactNode }) {
	const [toast, setToast] = useState<{ message: string; isError: boolean; key: number } | undefined>(undefined);
	const [dialogs, setDialogs] = useState<{ id: number; node: ReactNode }[]>([]);
	const nextId = useRef(0);

	const showToast = useCallback<Toast>((message, isError = false) => setToast({ message, isError, key: Date.now() }), []);
	const openDialog = useCallback(<T,>(render: (close: (value?: T) => void) => ReactNode) => new Promise<T | undefined>(resolve => {
		const id = ++nextId.current;
		const close = (value?: T) => {
			setDialogs(list => list.filter(d => d.id !== id));
			resolve(value);
		};
		setDialogs(list => [...list, { id, node: render(close) }]);
	}), []);

	return (
		<ToastContext.Provider value={showToast}>
			<DialogContext.Provider value={openDialog}>
				{children}
				{dialogs.map(d => <Box key={d.id}>{d.node}</Box>)}
				<Snackbar
					key={toast?.key}
					open={!!toast}
					autoHideDuration={toast?.isError ? 6000 : 3000}
					onClose={(_, reason) => reason !== 'clickaway' && setToast(undefined)}
					anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}>
					<Alert severity={toast?.isError ? 'error' : 'success'} variant="filled" onClose={() => setToast(undefined)} sx={{ minWidth: 260 }}>
						{toast?.message}
					</Alert>
				</Snackbar>
			</DialogContext.Provider>
		</ToastContext.Provider>
	);
}

/**
 * The root of every page: the theme, the style cache with the page's CSP nonce, toasts and dialogs.
 * mode: 'light' or 'dark' to fix the colors; by default they follow the system setting. theme: see makeTheme.
 */
export function PageRoot({ mode, theme: extra, children }: { mode?: Mode; theme?: ThemeOptions; children: ReactNode }) {
	const systemDark = useMediaQuery('(prefers-color-scheme: dark)', { noSsr: true });
	const dark = mode ? mode === 'dark' : systemDark;
	const theme = useMemo(() => makeTheme(dark ? 'dark' : 'light', extra), [dark, extra]);
	return (
		<CacheProvider value={getStyleCache()}>
			<ThemeProvider theme={theme}>
				<CssBaseline enableColorScheme />
				<Providers>{children}</Providers>
			</ThemeProvider>
		</CacheProvider>
	);
}


/**
 * A dialog with a form. Fields are plain inputs with a `name` (MUI TextField, Select, Checkbox); on submit their
 * values are collected by name, checkboxes as true/false, and passed to onSubmit. Throwing keeps the dialog open and
 * shows the error; whatever onSubmit returns closes it with that value.
 */
/** The values of a FormDialog's fields, by name: text as strings, checkboxes as true/false. */
export type FormValues = Record<string, string | boolean> & { [name: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

export function FormDialog({ title, submitText = 'Save', danger = false, onSubmit = () => true, onClose, children, maxWidth = 'sm' }: {
	title: ReactNode;
	submitText?: string;
	danger?: boolean;
	onSubmit?: (values: FormValues) => unknown;
	onClose: (value?: any) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
	children?: ReactNode;
	maxWidth?: Breakpoint;
}) {
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);
	const formRef = useRef<HTMLFormElement>(null);

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const form = formRef.current!;
		const values: FormValues = Object.fromEntries(new FormData(form).entries()) as FormValues;
		for (const box of form.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name]')) {
			values[box.name] = box.checked;
		}
		setBusy(true);
		setError('');
		try {
			const result = await onSubmit(values);
			onClose(result ?? values);
		} catch (err) {
			setError((err as Error).message);
			setBusy(false);
		}
	}

	return (
		<Dialog open onClose={() => !busy && onClose(undefined)} fullWidth maxWidth={maxWidth}>
			<form ref={formRef} onSubmit={submit} noValidate={false}>
				<DialogTitle>{title}</DialogTitle>
				<DialogContent>
					<Stack spacing={2} sx={{ pt: 1 }}>
						{children}
						{error && <Alert severity="error">{error}</Alert>}
					</Stack>
				</DialogContent>
				<DialogActions sx={{ px: 3, pb: 2 }}>
					<Button onClick={() => onClose(undefined)} disabled={busy}>Cancel</Button>
					<Button type="submit" variant="contained" color={danger ? 'error' : 'primary'} disabled={busy}
						startIcon={busy ? <CircularProgress size={14} color="inherit" /> : undefined}>
						{submitText}
					</Button>
				</DialogActions>
			</form>
		</Dialog>
	);
}

/** Resolves true when confirmed. */
export function confirm(openDialog: OpenDialog, { title, message, confirmText = 'Confirm', danger = true }: { title: ReactNode; message: ReactNode; confirmText?: string; danger?: boolean }): Promise<boolean> {
	return openDialog<unknown>(close => (
		<FormDialog title={title} submitText={confirmText} danger={danger} onSubmit={() => true} onClose={close} maxWidth="xs">
			<Typography color="text.secondary">{message}</Typography>
		</FormDialog>
	)).then(result => result === true);
}

// --- Data loading ------------------------------------------------------------------------------------

export interface Loaded<T> {
	data?: T;
	error?: Error & { status?: number };
	loading: boolean;
	reload: (options?: { quiet?: boolean }) => Promise<void>;
}

/** Runs `load` when `deps` change. reload() runs it again; quiet reloads keep showing the old data meanwhile. */
export function useLoad<T>(load: () => Promise<T>, deps: DependencyList = []): Loaded<T> {
	const [state, setState] = useState<Omit<Loaded<T>, 'reload'>>({ loading: true });
	const counter = useRef(0);
	const run = useCallback(async ({ quiet = false } = {}) => {
		const id = ++counter.current;
		if (!quiet) {
			setState(s => ({ ...s, loading: true }));
		}
		try {
			const data = await load();
			if (id === counter.current) {
				setState({ data, loading: false });
			}
		} catch (error) {
			if (id === counter.current) {
				setState(s => ({ ...s, error: error as Error, loading: false }));
			}
		}
	}, deps); // eslint-disable-line react-hooks/exhaustive-deps
	useEffect(() => { void run(); }, [run]);
	return { ...state, reload: run };
}

export function Loading() {
	return <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}><CircularProgress size={28} /></Box>;
}

// --- Page pieces -------------------------------------------------------------------------------------

/** The brand name as it is written next to the logo: NEXORA, spaced out. In sentences it is Nexora. */
export function Wordmark() {
	return <Box component="span" sx={{ fontWeight: 800, letterSpacing: '0.16em', mr: '-0.16em' }}>NEXORA</Box>;
}

export function Logo({ size = 26 }) {
	return <Box component="img" src="/static/logo.png" alt="" sx={{ width: size, height: size, display: 'block' }} />;
}

/**
 * The logo's click: on another page, an ordinary navigation to `home`; already on `home` (on any tab, such as
 * #billing), back to its first tab, the dashboard, at the top, without reloading the page.
 */
function goHome(event: MouseEvent<HTMLAnchorElement>, home: string) {
	if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
		return; // A new tab or window: let the browser open it.
	}
	if (location.pathname.replace(/\/+$/, '') !== home.replace(/\/+$/, '')) {
		return;
	}
	event.preventDefault();
	if (location.hash || location.search) {
		history.pushState(null, '', home);
		window.dispatchEvent(new HashChangeEvent('hashchange'));
	}
	window.scrollTo({ top: 0, behavior: 'smooth' });
}

/** The bar at the top of the account and admin pages. */
export function TopBar({ home, admin = false, email, children }: { home: string; admin?: boolean; email?: string; children?: ReactNode }) {
	return (
		<AppBar position="sticky" color="inherit" elevation={0} sx={{ borderBottom: 1, borderColor: 'divider', bgcolor: 'background.paper' }}>
			<Toolbar sx={{ gap: 2 }}>
				<Link href={home} onClick={e => goHome(e, home)} underline="none" color="inherit" sx={{ display: 'flex', alignItems: 'center', gap: 1.25, fontWeight: 650, fontSize: 17 }}>
					<Logo /> <Wordmark /> {admin && <Chip label="Admin" color="primary" variant="outlined" />}
				</Link>
				<Box sx={{ flex: 1 }} />
				{children && (
					// The page's links, as pills in one frosted group.
					<Box component="nav" aria-label="Pages" sx={theme => ({
						display: 'flex', alignItems: 'center', gap: 0.5, p: 0.5, borderRadius: 999,
						border: `1px solid ${alpha(theme.palette.text.primary, 0.09)}`, background: alpha(theme.palette.text.primary, 0.035), backdropFilter: 'blur(14px)',
						'& a.MuiLink-root': {
							px: 1.5, py: 0.6, borderRadius: 999, fontSize: 14, fontWeight: 600, lineHeight: 1.4, textDecoration: 'none', whiteSpace: 'nowrap',
							color: 'text.secondary', transition: 'color 0.2s, background 0.2s, box-shadow 0.2s',
							'&:hover': {
								color: 'text.primary', textDecoration: 'none',
								background: `linear-gradient(90deg, ${alpha(theme.palette.primary.main, 0.16)}, ${alpha(theme.palette.secondary.main, 0.12)})`,
								boxShadow: `inset 0 0 0 1px ${alpha(theme.palette.primary.main, 0.4)}, 0 0 16px -4px ${alpha(theme.palette.primary.main, 0.6)}`,
							},
							'&:focus-visible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 2 },
						},
					})}>
						{children}
					</Box>
				)}
				{email && (
					<Stack direction="row" spacing={1} sx={theme => ({
						display: { xs: 'none', sm: 'flex' }, alignItems: 'center', pl: 0.75, pr: 1.5, py: 0.5, borderRadius: 999, maxWidth: 260,
						border: `1px solid ${alpha(theme.palette.text.primary, 0.09)}`, background: alpha(theme.palette.text.primary, 0.035),
					})}>
						<Box sx={theme => ({
							width: 24, height: 24, borderRadius: '50%', display: 'grid', placeItems: 'center', flexShrink: 0, fontSize: 11, fontWeight: 800,
							color: theme.palette.primary.contrastText,
							background: `linear-gradient(135deg, ${theme.palette.primary.main}, ${theme.palette.secondary.main})`,
							boxShadow: `0 0 12px -2px ${alpha(theme.palette.primary.main, 0.7)}`,
						})}>
							{email[0].toUpperCase()}
						</Box>
						<Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>{email}</Typography>
					</Stack>
				)}
				<Button size="small" variant="outlined" color="inherit" startIcon={<Logout sx={{ fontSize: '16px !important' }} />} onClick={() => void signOut()}
					sx={theme => ({
						borderRadius: 999, px: 1.75, py: 0.6, fontWeight: 650, whiteSpace: 'nowrap',
						borderColor: alpha(theme.palette.text.primary, 0.14), background: alpha(theme.palette.text.primary, 0.035),
						'&:hover': { color: theme.palette.error.main, borderColor: alpha(theme.palette.error.main, 0.6), background: alpha(theme.palette.error.main, 0.1), boxShadow: `0 0 16px -4px ${alpha(theme.palette.error.main, 0.6)}` },
					})}>
					Sign out
				</Button>
			</Toolbar>
		</AppBar>
	);
}

export function PageHead({ title, subtitle, children }: { title: ReactNode; subtitle?: ReactNode; children?: ReactNode }) {
	return (
		<Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ alignItems: { sm: 'flex-end' }, mb: 3 }}>
			<Box sx={{ flex: 1 }}>
				<Typography variant="h1" component="h1">{title}</Typography>
				{subtitle && <Typography color="text.secondary" sx={{ mt: 0.75 }}>{subtitle}</Typography>}
			</Box>
			{children && <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>{children}</Stack>}
		</Stack>
	);
}

/** A card with an optional title and something on the right of it. */
export function Panel({ title, action, children, sx }: { title?: ReactNode; action?: ReactNode; children?: ReactNode; sx?: Sx }) {
	return (
		<Card sx={{ height: '100%', ...sx }}>
			<CardContent sx={{ p: 2.5, '&:last-child': { pb: 2.5 } }}>
				{(title || action) && (
					<Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1.5 }}>
						{title && <Typography variant="h2" component="h2" sx={{ flex: 1 }}>{title}</Typography>}
						{action}
					</Stack>
				)}
				{children}
			</CardContent>
		</Card>
	);
}

export function Section({ title, subtitle, children }: { title?: ReactNode; subtitle?: ReactNode; children?: ReactNode }) {
	return (
		<Box component="section" sx={{ mt: 4 }}>
			{title && <Typography variant="h2" component="h2" sx={{ mb: subtitle ? 0.5 : 1.5 }}>{title}</Typography>}
			{subtitle && <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>{subtitle}</Typography>}
			{children}
		</Box>
	);
}

/** Responsive grid of equal columns, at least `min` px wide. */
export function Columns({ min = 300, gap = 2, children, sx }: { min?: number; gap?: number; children?: ReactNode; sx?: Sx }) {
	return <Box sx={{ display: 'grid', gridTemplateColumns: `repeat(auto-fit, minmax(min(${min}px, 100%), 1fr))`, gap, ...sx }}>{children}</Box>;
}

export function StatTile({ label, value, sub, children }: { label: ReactNode; value: ReactNode; sub?: ReactNode; children?: ReactNode }) {
	return (
		<Card>
			<CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
				<Typography variant="body2" color="text.secondary">{label}</Typography>
				<Box sx={{ mt: 0.5, fontSize: 26, fontWeight: 600, letterSpacing: '-0.02em', lineHeight: 1.3 }}>{value}</Box>
				{children}
				{sub && <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.25 }}>{sub}</Typography>}
			</CardContent>
		</Card>
	);
}

/** Two-column label/value list. rows: [label, value] pairs; falsy rows are skipped. */
/** A row of KeyValues; falsy rows are skipped. */
export type KeyValueRow = [ReactNode, ReactNode] | false | null | undefined | '' | 0;

export function KeyValues({ rows }: { rows: KeyValueRow[] }) {
	return (
		<Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 2.5, rowGap: 0.75, m: 0, fontSize: 14 }}>
			{rows.filter((row): row is [ReactNode, ReactNode] => !!row).map(([k, v]) => [
				<Box component="dt" key={`${k}-k`} sx={{ color: 'text.secondary' }}>{k}</Box>,
				<Box component="dd" key={`${k}-v`} sx={{ m: 0, wordBreak: 'break-word' }}>{v}</Box>,
			])}
		</Box>
	);
}

type ChipColor = 'default' | 'primary' | 'secondary' | 'error' | 'info' | 'success' | 'warning';
const statusColors: Record<string, ChipColor> = { pending: 'warning', approved: 'success', rejected: 'error', cancelled: 'default' };

export function StatusChip({ status, color }: { status: string; color?: ChipColor }) {
	return <Chip label={status} color={color ?? statusColors[status] ?? 'default'} variant={color === 'default' || (!color && !statusColors[status]) ? 'outlined' : 'filled'} />;
}

/** A usage bar for one window of a plan. */
export function UsageMeter({ label, window: w }: { label: string; window: UsageWindow }) {
	const limit = w.limit ?? null;
	const limited = limit !== null;
	const fraction = limit === null ? 0 : limit === 0 ? 1 : Math.min(1, w.outputTokens / limit);
	const resets = w.resetsAt ? `Frees up from ${formatDate(w.resetsAt, true)}` : 'Starts with your next request';
	return (
		<Box sx={{ '& + &': { mt: 2 } }}>
			<Stack direction="row" spacing={1} sx={{ justifyContent: 'space-between', mb: 0.75, fontSize: 14 }}>
				<Typography variant="body2" sx={{ fontWeight: 600 }}>{label}</Typography>
				<Typography variant="body2" color="text.secondary">
					{limited ? `${compact(w.outputTokens)} of ${compact(limit)} tokens` : `${compact(w.outputTokens)} tokens · no limit`}
				</Typography>
			</Stack>
			{limited && <LinearProgress variant="determinate" value={fraction * 100} color={fraction > 0.9 ? 'error' : 'primary'} sx={{ height: 8, borderRadius: 4 }} />}
			<Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.75 }}>
				{`${w.requests} request${w.requests === 1 ? '' : 's'} · ${compact(w.promptTokens)} read · ${resets}`}
			</Typography>
		</Box>
	);
}

/** Generated tokens per day: one thin bar a day, hover for the numbers. */
export function DailyChart({ days, label }: { days: UsageDay[]; label?: string }) {
	label ??= `Generated tokens per day, last ${days.length} days`;
	const peak = Math.max(1, ...days.map(d => d.outputTokens));
	return (
		<Box sx={{ display: 'flex', alignItems: 'flex-end', gap: '2px', height: 150, pt: 1 }} role="img" aria-label={label}>
			{days.map(d => (
				<Tooltip key={d.start} title={`${formatDate(d.start)}: ${d.outputTokens.toLocaleString()} tokens, ${d.requests} requests`}>
					<Box sx={{ flex: 1, height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
						<Box sx={{ width: '100%', maxWidth: 32, borderRadius: '4px 4px 0 0', bgcolor: d.outputTokens ? 'primary.main' : 'action.hover', height: `${Math.max(2, (d.outputTokens / peak) * 100)}%`, '&:hover': { bgcolor: d.outputTokens ? 'primary.dark' : 'action.selected' } }} />
						<Typography variant="caption" color="text.secondary" sx={{ fontSize: 11 }}>{new Date(d.start + 12 * 3600_000).toLocaleDateString([], { day: 'numeric' })}</Typography>
					</Box>
				</Tooltip>
			))}
		</Box>
	);
}

/** A used-of-total bar, e.g. RAM. */
export function UsedBar({ fraction }: { fraction: number }) {
	const value = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) * 100 : 0;
	return <LinearProgress variant="determinate" value={value} color={value > 90 ? 'error' : 'primary'} sx={{ height: 6, borderRadius: 3, mt: 1 }} />;
}

export function UserAvatar({ user, size = 36 }: { user: { name?: string; email?: string }; size?: number }) {
	return (
		<Avatar sx={theme => ({ width: size, height: size, fontSize: size * 0.38, fontWeight: 700, bgcolor: alpha(theme.palette.primary.main, 0.15), color: 'primary.dark' })}>
			{initials(user)}
		</Avatar>
	);
}

/**
 * A table in a card. columns: header labels. rows: arrays of cells (or { cells, onClick, key }).
 */
export type Cell = ReactNode;
export type TableRowSpec = Cell[] | { cells: Cell[]; onClick?: () => void; key?: string | number };

export function DataTable({ columns, rows, empty = 'Nothing here.' }: { columns: ReactNode[]; rows: TableRowSpec[]; empty?: ReactNode }) {
	return (
		<TableContainer component={Card}>
			<Table size="small">
				<TableHead>
					<TableRow>{columns.map((c, i) => <TableCell key={i}>{c}</TableCell>)}</TableRow>
				</TableHead>
				<TableBody>
					{rows.length === 0 && (
						<TableRow><TableCell colSpan={columns.length} sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{empty}</TableCell></TableRow>
					)}
					{rows.map((row, i) => {
						const { cells, onClick, key } = Array.isArray(row) ? { cells: row } : row;
						return (
							<TableRow key={key ?? i} hover={!!onClick} onClick={onClick} sx={{ cursor: onClick ? 'pointer' : undefined, '&:last-child td': { borderBottom: 0 } }}>
								{cells.map((cell, j) => <TableCell key={j} sx={{ py: 1.25, verticalAlign: 'top' }}>{cell}</TableCell>)}
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</TableContainer>
	);
}

/** Main text with a muted line under it, for table cells. */
export function TwoLines({ main, sub }: { main: ReactNode; sub?: ReactNode }) {
	return (
		<>
			<Box>{main}</Box>
			{sub && <Typography variant="caption" color="text.secondary" component="div">{sub}</Typography>}
		</>
	);
}
