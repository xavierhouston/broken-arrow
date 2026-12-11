// The dark neon look shared by the landing page, the sign-in page, the customer portal and the admin console: colors, glass, gradient
// text, glowing buttons, the page backdrop, and the MUI theme options that dress the shared UI pieces (cards, tables,
// tabs, toggles, dialogs) in the same style.

'use client';

import { keyframes } from '@emotion/react';
import Box from '@mui/material/Box';
import Button, { type ButtonProps } from '@mui/material/Button';
import type { BoxProps } from '@mui/material/Box';
import type { Palette, PaletteColor, ThemeOptions } from '@mui/material/styles';
import type { ReactNode } from 'react';

/** A style object for MUI's sx prop. */
type Sx = Record<string, unknown>;

export const neon = { orange: '#fc550e', peach: '#ff8a4c', rust: '#c2410c', amber: '#fdba74' };
export const pageBg = '#06070c';
export const gradient = `linear-gradient(100deg, ${neon.orange} 0%, ${neon.peach} 45%, ${neon.rust} 100%)`;
export const glass = {
	background: 'linear-gradient(180deg, rgba(255,255,255,0.065), rgba(255,255,255,0.02))',
	border: '1px solid rgba(255,255,255,0.09)',
	backdropFilter: 'blur(14px)',
	borderRadius: '20px',
};
export const glowShadow = (color: string, strength = 0.45): string => `0 0 0 1px ${color}55, 0 18px 50px -18px ${color}${Math.round(strength * 255).toString(16).padStart(2, '0')}`;
const noMotion = '@media (prefers-reduced-motion: reduce)';

export const shimmer = keyframes({ '0%': { backgroundPosition: '0% 50%' }, '50%': { backgroundPosition: '100% 50%' }, '100%': { backgroundPosition: '0% 50%' } });
export const pulse = keyframes({ '0%': { boxShadow: `0 0 0 0 ${neon.orange}aa` }, '70%': { boxShadow: `0 0 0 10px ${neon.orange}00` }, '100%': { boxShadow: `0 0 0 0 ${neon.orange}00` } });
export const drift = keyframes({ '0%': { transform: 'translate(0, 0) scale(1)' }, '50%': { transform: 'translate(40px, -30px) scale(1.08)' }, '100%': { transform: 'translate(0, 0) scale(1)' } });

/** still: no shimmer (the customer portal keeps its look but does not move). */
export function GradientText({ children, still = false, sx }: { children?: ReactNode; still?: boolean; sx?: Sx }) {
	return (
		<Box component="span" sx={{
			background: gradient, backgroundSize: '200% 200%', WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent',
			animation: still ? 'none' : `${shimmer} 8s ease infinite`, [noMotion]: { animation: 'none' }, ...sx,
		}}>
			{children}
		</Box>
	);
}

export function GlowButton({ children, sx, ...props }: Omit<ButtonProps, 'sx'> & { sx?: Sx }) {
	return (
		<Button variant="contained" size="large" {...props} sx={{
			background: gradient, backgroundSize: '200% 200%', color: '#1c0b05', fontWeight: 700, px: 3, borderRadius: '12px',
			boxShadow: `0 10px 30px -10px ${neon.orange}cc, inset 0 0 0 1px rgba(255,255,255,0.25)`,
			transition: 'transform 0.2s, box-shadow 0.2s, background-position 0.6s',
			'&:hover': { backgroundPosition: '100% 50%', transform: 'translateY(-1px)', boxShadow: `0 14px 40px -10px ${neon.peach}ee, inset 0 0 0 1px rgba(255,255,255,0.35)` },
			'&.Mui-disabled': { background: 'rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.4)' },
			...sx,
		}}>
			{children}
		</Button>
	);
}

export function GlassButton({ children, sx, ...props }: Omit<ButtonProps, 'sx'> & { sx?: Sx }) {
	return (
		<Button variant="outlined" size="large" color="inherit" {...props} sx={{
			...glass, borderRadius: '12px', px: 3, fontWeight: 600, color: '#e8f6ff',
			'&:hover': { borderColor: `${neon.peach}88`, background: 'rgba(255,138,76,0.08)' },
			...sx,
		}}>
			{children}
		</Button>
	);
}

/** A glass panel; hover: lifts and its edge glows. */
export function Glass({ children, hover = false, sx, ...props }: Omit<BoxProps, 'sx'> & { hover?: boolean; sx?: Sx }) {
	return (
		<Box {...props} sx={{
			...glass, position: 'relative', overflow: 'hidden',
			transition: 'transform 0.25s, box-shadow 0.25s, border-color 0.25s',
			...(hover ? { '&:hover': { transform: 'translateY(-4px)', borderColor: `${neon.orange}66`, boxShadow: glowShadow(neon.orange, 0.35) } } : {}),
			...sx,
		}}>
			{children}
		</Box>
	);
}

/** An animated gradient border around its content (the highlighted card of a set). */
export function GlowBorder({ children, radius = 20, still = false, sx }: { children?: ReactNode; radius?: number; still?: boolean; sx?: Sx }) {
	return (
		<Box sx={{
			p: '1.5px', borderRadius: `${radius + 1.5}px`, background: `linear-gradient(135deg, ${neon.orange}, ${neon.peach}, ${neon.rust}, ${neon.amber}, ${neon.orange})`, backgroundSize: '300% 300%',
			animation: still ? 'none' : `${shimmer} 6s ease infinite`, boxShadow: `0 24px 70px -24px ${neon.rust}cc`, [noMotion]: { animation: 'none' }, ...sx,
		}}>
			<Box sx={{ height: '100%', borderRadius: `${radius}px`, background: 'linear-gradient(180deg, rgba(16,18,30,0.97), rgba(10,11,20,0.97))' }}>{children}</Box>
		</Box>
	);
}

/** The page's background: a faint grid and slow, blurred neon glows. fixed: stays put while the page scrolls. */
export function Backdrop({ reducedMotion, fixed = false }: { reducedMotion: boolean; fixed?: boolean }) {
	const blob = (color: string, size: number, top: number | string, left: number | string, delay: number) => (
		<Box sx={{
			position: 'absolute', top, left, width: size, height: size, borderRadius: '50%', background: color, opacity: fixed ? 0.16 : 0.22, filter: 'blur(110px)',
			animation: reducedMotion ? 'none' : `${drift} 18s ease-in-out ${delay}s infinite`,
		}} />
	);
	return (
		<Box aria-hidden="true" sx={{ position: fixed ? 'fixed' : 'absolute', inset: 0, pointerEvents: 'none', zIndex: 0, overflow: 'hidden' }}>
			<Box sx={{
				position: 'absolute', inset: 0,
				backgroundImage: 'linear-gradient(rgba(255,255,255,0.035) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.035) 1px, transparent 1px)',
				backgroundSize: '64px 64px',
				maskImage: fixed ? 'radial-gradient(ellipse 90% 80% at 60% 0%, black 10%, transparent 75%)' : 'linear-gradient(to bottom, black 0%, rgba(0,0,0,0.4) 40%, transparent 75%)',
			}} />
			{fixed ? (
				<>
					{blob(neon.orange, 520, -200, '10%', 0)}
					{blob(neon.rust, 600, '30%', '65%', -6)}
					{blob(neon.peach, 420, '70%', '-8%', -11)}
				</>
			) : (
				<>
					{blob(neon.orange, 520, -160, '-8%', 0)}
					{blob(neon.rust, 620, 120, '55%', -6)}
					{blob(neon.peach, 460, '38%', '-12%', -11)}
					{blob(neon.amber, 420, '62%', '70%', -3)}
					{blob(neon.rust, 520, '84%', '10%', -8)}
				</>
			)}
		</Box>
	);
}

// --- Theme -------------------------------------------------------------------------------------------

const line = 'rgba(255,255,255,0.09)';
const glassCard = {
	background: 'linear-gradient(180deg, rgba(255,255,255,0.055), rgba(255,255,255,0.018))',
	border: `1px solid ${line}`,
	backdropFilter: 'blur(14px)',
	borderRadius: 18,
};

/** MUI theme options for the neon look, merged over the shared theme (see mount's `theme` option in ui.jsx). */
export const neonTheme: ThemeOptions = {
	palette: {
		mode: 'dark',
		primary: { main: neon.orange, dark: '#ff7a3d', contrastText: '#1c0b05' },
		secondary: { main: neon.rust },
		info: { main: neon.peach },
		error: { main: '#f87171' },
		warning: { main: '#fbbf24' },
		success: { main: '#4ade80' },
		background: { default: pageBg, paper: '#0c111d' },
		text: { primary: '#e8f0f8', secondary: 'rgba(214,226,240,0.62)', disabled: 'rgba(214,226,240,0.32)' },
		divider: 'rgba(255,255,255,0.08)',
		action: { hover: 'rgba(255,255,255,0.05)', selected: 'rgba(252,85,14,0.1)' },
	},
	shape: { borderRadius: 12 },
	typography: {
		h1: { fontSize: 32, fontWeight: 800, letterSpacing: '-0.035em' },
		h2: { fontSize: 18, fontWeight: 700, letterSpacing: '-0.01em' },
		h3: { fontSize: 16, fontWeight: 700 },
		button: { textTransform: 'none', fontWeight: 650 },
	},
	components: {
		MuiCssBaseline: { styleOverrides: { body: { backgroundColor: pageBg } } },
		MuiPaper: { styleOverrides: { root: { backgroundImage: 'none' }, outlined: { borderColor: line } } },
		MuiCard: {
			styleOverrides: {
				root: { ...glassCard, transition: 'border-color 0.25s, box-shadow 0.25s', '&:hover': { borderColor: 'rgba(252,85,14,0.28)', boxShadow: `0 18px 50px -28px ${neon.orange}88` } },
			},
		},
		MuiAppBar: { styleOverrides: { root: { backgroundColor: 'rgba(6,7,12,0.6) !important', backdropFilter: 'blur(14px) saturate(140%)', borderColor: 'rgba(255,255,255,0.07) !important' } } },
		MuiButton: {
			styleOverrides: {
				root: ({ ownerState }) => ({
					borderRadius: 10,
					...(ownerState.variant === 'contained' && (ownerState.color ?? 'primary') === 'primary' && {
						background: gradient, backgroundSize: '200% 200%', color: '#1c0b05',
						boxShadow: `0 8px 24px -10px ${neon.orange}cc, inset 0 0 0 1px rgba(255,255,255,0.22)`,
						transition: 'box-shadow 0.2s, background-position 0.6s, transform 0.2s',
						'&:hover': { backgroundPosition: '100% 50%', transform: 'translateY(-1px)', boxShadow: `0 12px 32px -10px ${neon.peach}ee, inset 0 0 0 1px rgba(255,255,255,0.3)` },
						'&.Mui-disabled': { background: 'rgba(255,255,255,0.07)', color: 'rgba(255,255,255,0.35)', boxShadow: 'none' },
					}),
					...(ownerState.variant === 'outlined' && ['primary', 'inherit', undefined].includes(ownerState.color) && {
						borderColor: 'rgba(255,255,255,0.16)', background: 'rgba(255,255,255,0.03)', color: '#e8f6ff',
						'&:hover': { borderColor: `${neon.peach}99`, background: 'rgba(255,138,76,0.08)' },
						'&.Mui-disabled': { borderColor: 'rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.35)' },
					}),
				}),
			},
		},
		MuiTabs: {
			styleOverrides: { indicator: { background: gradient, boxShadow: `0 0 12px ${neon.orange}aa`, borderRadius: 3 } },
		},
		MuiTab: {
			styleOverrides: {
				root: { color: 'rgba(214,226,240,0.6)', fontWeight: 600, transition: 'color 0.2s, background 0.2s', '&:hover': { color: '#e8f0f8' }, '&.Mui-selected': { color: '#ffffff', background: 'linear-gradient(90deg, rgba(252,85,14,0.1), transparent)' } },
			},
		},
		MuiLinearProgress: {
			styleOverrides: {
				root: { backgroundColor: 'rgba(255,255,255,0.08)' },
				bar: ({ ownerState }) => (ownerState.color === 'primary' ? { background: gradient, boxShadow: `0 0 12px ${neon.orange}88` } : {}),
			},
		},
		MuiAlert: {
			styleOverrides: {
				root: ({ ownerState, theme }) => {
					if (ownerState.variant === 'filled') {
						return {};
					}
					const tone = (theme.palette[(ownerState.severity ?? 'success') as keyof Palette] as PaletteColor | undefined)?.main ?? neon.orange;
					return {
						borderRadius: 14, backdropFilter: 'blur(14px)',
						border: `1px solid ${tone}44`,
						background: `linear-gradient(90deg, ${tone}1f, rgba(255,255,255,0.02))`,
					};
				},
			},
		},
		MuiChip: { styleOverrides: { root: { borderRadius: 999, fontWeight: 650 } } },
		MuiToggleButtonGroup: { styleOverrides: { root: { background: 'rgba(255,255,255,0.03)', borderRadius: 10 } } },
		MuiToggleButton: {
			styleOverrides: {
				root: {
					borderColor: 'rgba(255,255,255,0.12)', color: 'rgba(214,226,240,0.65)', fontWeight: 600, textTransform: 'none',
					'&:hover': { background: 'rgba(255,138,76,0.08)', color: '#e8f0f8' },
					'&.Mui-selected, &.Mui-selected:hover': { color: '#ffffff', background: `linear-gradient(90deg, ${neon.orange}2e, ${neon.rust}24)`, boxShadow: `inset 0 0 0 1px ${neon.orange}66` },
				},
			},
		},
		MuiTableCell: {
			styleOverrides: {
				root: { borderColor: 'rgba(255,255,255,0.07)' },
				head: { color: 'rgba(214,226,240,0.5)', fontSize: 12, letterSpacing: '0.06em', textTransform: 'uppercase' },
			},
		},
		MuiTableRow: { styleOverrides: { root: { transition: 'background 0.2s', '&:hover': { background: 'rgba(255,255,255,0.025)' } } } },
		MuiOutlinedInput: {
			styleOverrides: {
				root: {
					borderRadius: 10, background: 'rgba(255,255,255,0.03)',
					'& .MuiOutlinedInput-notchedOutline': { borderColor: 'rgba(255,255,255,0.14)' },
					'&:hover:not(.Mui-disabled) .MuiOutlinedInput-notchedOutline': { borderColor: 'rgba(255,138,76,0.5)' },
					'&.Mui-focused .MuiOutlinedInput-notchedOutline': { borderColor: neon.orange, boxShadow: `0 0 0 3px ${neon.orange}22` },
				},
			},
		},
		MuiDialog: {
			styleOverrides: {
				paper: { background: 'linear-gradient(180deg, rgba(20,26,42,0.97), rgba(10,13,22,0.97))', border: `1px solid ${line}`, borderRadius: 20, boxShadow: `0 30px 80px -20px #000, 0 0 0 1px ${neon.rust}33` },
			},
		},
		MuiMenu: { styleOverrides: { paper: { border: `1px solid ${line}`, background: '#0e1422' } } },
		MuiTooltip: { styleOverrides: { tooltip: { background: 'rgba(12,17,29,0.96)', border: `1px solid ${line}`, fontSize: 12 }, arrow: { color: 'rgba(12,17,29,0.96)' } } },
		MuiLink: { styleOverrides: { root: { textDecorationColor: `${neon.orange}66` } } },
	},
};
