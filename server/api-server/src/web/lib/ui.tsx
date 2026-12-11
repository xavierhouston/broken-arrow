'use client';

// The look shared by the Arrow web pages (MUI), and the pieces they all use: toasts, dialogs, the top bar,
// usage meters, stat tiles and tables.

import createCache, { type EmotionCache } from '@emotion/cache';
import { CacheProvider } from '@emotion/react';
import { AccountIcon, AdminIcon, ChevronDownIcon, LogOutIcon } from './icons';
import Alert from '@mui/material/Alert';
import AppBar from '@mui/material/AppBar';
import Avatar from '@mui/material/Avatar';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonBase from '@mui/material/ButtonBase';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import CssBaseline from '@mui/material/CssBaseline';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import LinearProgress from '@mui/material/LinearProgress';
import Link from '@mui/material/Link';
import ListItemIcon from '@mui/material/ListItemIcon';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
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
	createContext, type DependencyList, type FormEvent, type MouseEvent, type ReactNode, useCallback, useContext, useEffect, useId, useMemo, useRef, useState,
} from 'react';
import { compact, formatDate, identicon, initials, signOut } from './core';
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
			primary: { main: dark ? '#ff6a2b' : '#d9480f', dark: dark ? '#ff8f5a' : '#137365', contrastText: '#ffffff' },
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

/** The logo's outline, traced from the artwork; its box is cropped tight to the mark (about 20.6 wide, 24 high). */
const logoPath = 'M12.00 -0.00 11.40 0.12 10.88 0.35 2.85 5.62 2.40 6.08 2.01 6.67 1.77 7.35 1.69 8.03 1.70 16.35 1.77 16.88 1.85 17.18 2.14 17.77 2.48 18.21 3.00 18.69 10.20 23.50 10.57 23.71 11.10 23.90 11.40 23.84 11.62 23.85 11.80 23.77 12.07 23.59 12.30 23.56 12.45 23.44 12.75 23.34 12.90 23.22 13.64 23.10 13.95 22.85 14.17 22.79 14.47 22.60 14.77 22.53 15.07 22.27 15.30 22.20 15.82 21.91 15.97 21.74 16.27 21.60 16.95 21.14 17.10 21.10 17.62 20.67 18.00 20.52 18.90 19.83 19.12 19.75 19.50 19.48 19.84 19.35 20.18 19.03 20.47 18.88 20.70 18.66 20.93 18.58 21.26 18.22 21.35 17.93 21.54 17.70 21.81 17.25 21.85 17.02 21.94 16.80 21.94 16.27 22.01 15.82 21.95 15.07 22.05 14.77 22.01 14.10 22.02 13.42 22.15 12.30 22.17 11.03 22.22 10.80 22.20 7.50 22.08 6.90 21.93 6.52 21.47 5.85 20.93 5.38 13.65 0.50 12.90 0.13 12.38 0.01ZM11.32 1.47 4.65 5.68 3.87 6.22 3.86 6.38 3.97 6.48 5.77 7.57 6.71 8.25 6.85 8.62 6.84 8.78 6.57 9.07 6.22 9.15 6.00 9.11 5.17 8.62 4.58 8.33 3.15 7.49 3.07 7.48 2.96 7.57 2.90 7.95 2.90 16.43 2.98 16.72 3.07 16.81 3.15 16.80 6.08 15.11 6.38 15.05 6.67 15.13 6.91 15.38 6.96 15.60 6.93 15.82 6.78 16.05 6.52 16.23 4.05 17.61 3.94 17.70 3.93 17.85 4.58 18.33 9.22 21.46 11.25 22.76 11.39 22.72 11.44 22.57 11.49 18.82 11.59 18.60 11.85 18.42 12.15 18.39 12.45 18.50 12.60 18.68 12.67 18.97 12.63 22.43 12.65 22.57 12.75 22.67 12.82 22.66 13.28 22.37 19.89 18.00 19.90 17.85 19.80 17.75 17.40 16.28 17.20 16.12 17.07 15.90 17.05 15.60 17.15 15.38 17.32 15.20 17.55 15.11 17.85 15.12 20.70 16.84 20.85 16.85 20.93 16.78 21.01 16.20 21.01 7.95 20.95 7.57 20.85 7.48 20.77 7.48 17.85 9.17 17.55 9.19 17.32 9.11 17.15 8.92 17.06 8.70 17.09 8.40 17.23 8.17 17.93 7.72 20.02 6.48 20.14 6.38 20.12 6.22 16.27 3.66 12.90 1.47 12.78 1.50 12.71 1.65 12.71 4.50 12.62 5.47 12.53 5.60 12.45 5.62 12.15 5.59 11.92 5.67 11.78 5.65 11.53 5.33 11.51 5.25 11.54 1.65 11.47 1.48ZM12.07 6.29 11.85 6.35 11.60 6.60 11.53 6.83 11.54 7.57 11.47 7.73 11.40 7.76 11.32 7.72 10.86 7.35 10.57 7.31 10.42 7.35 10.20 7.50 10.08 7.80 10.10 8.03 10.17 8.17 11.49 9.45 11.52 9.60 11.52 10.80 11.47 10.95 11.32 10.98 11.17 10.90 10.42 10.45 10.12 10.20 9.75 8.55 9.63 8.32 9.38 8.15 9.15 8.13 9.00 8.17 8.79 8.32 8.69 8.47 8.65 8.78 8.78 9.30 8.70 9.44 8.55 9.41 7.95 9.07 7.65 9.00 7.42 9.04 7.20 9.20 7.08 9.38 7.02 9.60 7.09 9.90 7.20 10.04 7.42 10.20 7.86 10.42 7.96 10.50 7.99 10.57 7.96 10.65 7.88 10.71 7.30 10.95 7.09 11.17 7.04 11.32 7.04 11.55 7.11 11.70 7.27 11.85 7.50 11.93 7.72 11.92 9.38 11.32 9.53 11.37 10.50 11.92 10.68 12.07 10.68 12.15 10.57 12.26 9.60 12.85 9.38 12.95 9.22 12.93 7.72 12.35 7.50 12.35 7.20 12.51 7.08 12.67 7.02 12.82 7.02 12.97 7.09 13.20 7.27 13.38 7.88 13.62 7.97 13.72 7.96 13.80 7.88 13.88 7.35 14.17 7.11 14.40 7.03 14.70 7.10 14.92 7.35 15.17 7.65 15.22 7.88 15.17 8.55 14.79 8.62 14.76 8.70 14.79 8.75 14.92 8.60 15.52 8.68 15.82 8.85 16.00 9.00 16.07 9.15 16.09 9.37 16.05 9.58 15.90 9.70 15.67 10.04 14.25 10.14 13.95 11.25 13.25 11.40 13.27 11.45 13.35 11.46 13.50 11.46 14.55 11.42 14.85 10.14 16.05 10.02 16.27 10.01 16.43 10.08 16.65 10.20 16.80 10.35 16.89 10.50 16.92 10.72 16.90 10.88 16.83 11.25 16.52 11.32 16.50 11.40 16.55 11.44 16.65 11.45 17.40 11.51 17.62 11.62 17.77 11.78 17.88 12.00 17.93 12.30 17.89 12.45 17.79 12.57 17.62 12.65 17.40 12.64 16.72 12.72 16.57 12.82 16.56 13.22 16.88 13.50 16.96 13.72 16.91 13.88 16.81 14.00 16.65 14.06 16.50 14.05 16.27 13.92 16.05 12.66 14.85 12.64 13.42 12.67 13.28 12.75 13.23 12.90 13.27 13.96 13.95 14.04 14.10 14.38 15.67 14.51 15.90 14.77 16.07 15.07 16.07 15.22 16.00 15.40 15.82 15.48 15.52 15.35 14.92 15.45 14.81 15.60 14.85 16.12 15.17 16.35 15.24 16.57 15.24 16.72 15.18 16.98 14.92 17.05 14.62 16.96 14.32 16.80 14.16 16.33 13.88 16.23 13.72 16.27 13.63 16.80 13.38 16.98 13.20 17.04 13.05 17.04 12.82 16.88 12.51 16.72 12.42 16.43 12.36 14.92 12.91 14.77 12.93 13.57 12.23 13.47 12.07 13.65 11.89 14.70 11.31 16.35 11.94 16.57 11.95 16.80 11.86 16.96 11.70 17.05 11.47 16.99 11.17 16.80 10.95 16.20 10.69 16.11 10.57 16.20 10.46 16.90 10.05 17.05 9.82 17.09 9.60 17.04 9.38 16.95 9.22 16.72 9.06 16.50 9.02 16.27 9.05 15.60 9.44 15.45 9.46 15.39 9.38 15.40 9.30 15.55 8.70 15.47 8.40 15.30 8.22 15.15 8.15 14.85 8.14 14.65 8.25 14.46 8.47 14.03 10.20 13.88 10.35 13.12 10.82 12.90 10.96 12.75 10.98 12.66 10.88 12.65 10.80 12.67 9.60 12.71 9.45 14.05 8.10 14.12 7.95 14.14 7.72 14.04 7.50 13.95 7.41 13.80 7.31 13.57 7.26 13.35 7.32 12.90 7.70 12.82 7.74 12.75 7.71 12.69 7.57 12.71 6.83 12.63 6.60 12.53 6.46 12.38 6.35Z';
export const brandColor = '#fc550e';
export const brandFont = '"Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif';

/** The mark alone, as a square image, for places that show it by itself. */
export function Logo({ size = 26 }) {
	return <Box component="img" src="/static/logo.png" alt="" sx={{ width: size, height: size, display: 'block' }} />;
}

/** The mark alone, cropped tight, in the logo's orange-to-red gradient: for setting beside the name. */
export function LogoMark({ height = 18 }: { height?: number }) {
	const gradient = `arrow-logo-${useId().replace(/:/g, '')}`;
	return (
		<Box component="svg" viewBox="1.6 0 20.7 24" aria-hidden sx={{ height, width: height * 20.7 / 24, display: 'block', flexShrink: 0 }}>
			<defs>
				<linearGradient id={gradient} x1="2.9" y1="5.68" x2="20.94" y2="18.57" gradientUnits="userSpaceOnUse">
					<stop offset="0" stopColor="#fa8100" /><stop offset="1" stopColor="#fa1001" />
				</linearGradient>
			</defs>
			<path fill={`url(#${gradient})`} fillRule="evenodd" d={logoPath} />
		</Box>
	);
}

/** The brand name as it is written next to the logo: Arrow, in a serif, title case. */
export function Wordmark({ size = 22 }: { size?: number }) {
	return <Box component="span" sx={{ fontFamily: brandFont, fontWeight: 500, fontSize: size, letterSpacing: '-0.01em', lineHeight: 1, color: '#f2efe9' }}>Arrow</Box>;
}

/** The lockup: the orange mark, then the name beside it, sized together. */
export function Brand({ size = 22 }: { size?: number }) {
	return (
		<Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: `${Math.round(size * 0.3)}px` }}>
			<LogoMark height={Math.round(size * 1.15)} /><Wordmark size={size} />
		</Box>
	);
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

/**
 * The bar at the top of the account, admin and chat pages. isAdmin: the signed-in user is an administrator,
 * so the account menu offers the admin console.
 */
export function TopBar({ home, admin = false, email, isAdmin = false, children }: { home: string; admin?: boolean; email?: string; isAdmin?: boolean; children?: ReactNode }) {
	return (
		<AppBar position="sticky" color="inherit" elevation={0} sx={{ borderBottom: 1, borderColor: 'divider', bgcolor: 'background.paper' }}>
			<Toolbar sx={{ gap: 2 }}>
				<Link href={home} onClick={e => goHome(e, home)} underline="none" color="inherit" sx={{ display: 'flex', alignItems: 'center', gap: 1.25, fontWeight: 650, fontSize: 17 }}>
					<Brand size={21} /> {admin && <Chip label="Admin" color="primary" variant="outlined" />}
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
				<AccountMenu email={email} isAdmin={isAdmin} />
			</Toolbar>
		</AppBar>
	);
}

/**
 * The signed-in user's chip (avatar and email). Pressing it opens a menu: My account, Admin console for
 * administrators, and Sign out. Before the account is known (no email yet) it shows only a Sign out button.
 */
export function AccountMenu({ email, isAdmin }: { email?: string; isAdmin: boolean }) {
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	const menuId = useId();
	const open = !!anchor;
	const chip = (theme: Theme) => ({
		display: 'flex', alignItems: 'center', gap: 1, pl: 0.75, pr: { xs: 0.75, sm: 1.25 }, py: 0.5, borderRadius: 999, maxWidth: 280, fontFamily: 'inherit',
		border: `1px solid ${alpha(theme.palette.text.primary, open ? 0.2 : 0.09)}`, background: alpha(theme.palette.text.primary, open ? 0.07 : 0.035),
		transition: 'background 0.2s, border-color 0.2s',
		'&:hover': { background: alpha(theme.palette.text.primary, 0.07), borderColor: alpha(theme.palette.text.primary, 0.2) },
		'&.Mui-focusVisible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 2 },
	});

	if (!email) {
		return (
			<Button size="small" variant="outlined" color="inherit" startIcon={<LogOutIcon sx={{ fontSize: '16px !important' }} />} onClick={() => void signOut()}
				sx={{ borderRadius: 999, px: 1.75, py: 0.6, fontWeight: 650, whiteSpace: 'nowrap' }}>
				Sign out
			</Button>
		);
	}
	return (
		<>
			<ButtonBase onClick={e => setAnchor(e.currentTarget)} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
				aria-label={`Account menu for ${email}`} sx={chip}>
				<UserAvatar user={{ email }} size={24} />
				<Typography variant="body2" noWrap sx={{ fontWeight: 600, display: { xs: 'none', sm: 'block' } }}>{email}</Typography>
				<ChevronDownIcon sx={{ fontSize: 18, color: 'text.secondary', display: { xs: 'none', sm: 'block' }, transition: 'transform 0.2s', transform: open ? 'rotate(180deg)' : 'none' }} />
			</ButtonBase>
			<Menu id={menuId} anchorEl={anchor} open={open} onClose={() => setAnchor(null)}
				anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }} transformOrigin={{ vertical: 'top', horizontal: 'right' }}
				slotProps={{ paper: { sx: { mt: 1, minWidth: 220, borderRadius: 2 } } }}>
				<Box sx={{ px: 2, py: 1 }}>
					<Typography variant="caption" color="text.secondary">Signed in as</Typography>
					<Typography variant="body2" noWrap sx={{ fontWeight: 600, maxWidth: 240 }}>{email}</Typography>
				</Box>
				<Divider />
				<MenuItem component="a" href="/account" onClick={() => setAnchor(null)}>
					<ListItemIcon><AccountIcon fontSize="small" /></ListItemIcon>
					My account
				</MenuItem>
				{isAdmin && (
					<MenuItem component="a" href="/admin" onClick={() => setAnchor(null)}>
						<ListItemIcon><AdminIcon fontSize="small" /></ListItemIcon>
						Admin console
					</MenuItem>
				)}
				<Divider />
				<MenuItem onClick={() => { setAnchor(null); void signOut(); }} sx={{ color: 'error.main' }}>
					<ListItemIcon sx={{ color: 'inherit' }}><LogOutIcon fontSize="small" /></ListItemIcon>
					Sign out
				</MenuItem>
			</Menu>
		</>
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

/** The user's generated avatar (see identicon in core.ts). Screen readers get their initials. */
export function UserAvatar({ user, size = 36 }: { user: { name?: string; email?: string }; size?: number }) {
	const icon = identicon(user);
	return (
		<Avatar role="img" aria-label={initials(user)} sx={{ width: size, height: size, bgcolor: icon.background }}>
			<svg viewBox="-1 -1 7 7" width="100%" height="100%" shapeRendering="crispEdges" aria-hidden="true">
				{icon.cells.map(([x, y]) => (
					<rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill={icon.color} />
				))}
			</svg>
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
