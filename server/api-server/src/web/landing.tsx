'use client';

// The public landing page at /: what Arrow is, how to start, the plans and their limits, and questions people ask.
// Styled in a dark "web3" look of its own (neon gradients, glass, a 3D code editor the agent types into); the customer portal and the admin console share it (lib/neon.tsx).

import { keyframes } from '@emotion/react';
import type { IconComponent } from './lib/icons';
import { ArrowRightIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, CpuIcon, DevicesIcon, ExtensionIcon, InsightsIcon, LockIcon, TerminalIcon } from './lib/icons';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import AppBar from '@mui/material/AppBar';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Container from '@mui/material/Container';
import GlobalStyles from '@mui/material/GlobalStyles';
import Link from '@mui/material/Link';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import { useTheme } from '@mui/material/styles';
import Toolbar from '@mui/material/Toolbar';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { AgentScene } from './lib/agentScene';
import { api, currentAccount, limitText } from './lib/core';
import type { HeroScene } from './lib/heroScene';
import { Backdrop, Glass, GlassButton, GlowButton, GradientText, gradient, glass, neon, pageBg, pulse, shimmer } from './lib/neon';
import type { Account, PublicInfo, PublicPlan } from './lib/types';
import { AccountMenu, Brand, Columns, LogoMark, monoFont, PageRoot } from './lib/ui';

const headerHeight = 64;

// --- The look ----------------------------------------------------------------------------------------

const marquee = keyframes({ from: { transform: 'translateX(0)' }, to: { transform: 'translateX(-50%)' } });
const stageProgress = keyframes({ from: { transform: 'scaleX(0)' }, to: { transform: 'scaleX(1)' } });

/** Counts up to `to` when it first scrolls into view. */
function CountUp({ to, reducedMotion }: { to: number; reducedMotion: boolean }) {
	const ref = useRef<HTMLSpanElement>(null);
	const [value, setValue] = useState(reducedMotion ? to : 0);
	useEffect(() => {
		if (reducedMotion) {
			setValue(to);
			return undefined;
		}
		let raf = 0;
		const observer = new IntersectionObserver(entries => {
			if (!entries.some(e => e.isIntersecting)) {
				return;
			}
			observer.disconnect();
			const start = performance.now();
			const step = (now: number) => {
				const t = Math.min(1, (now - start) / 1400);
				setValue(Math.round(to * (1 - (1 - t) ** 3)));
				if (t < 1) {
					raf = requestAnimationFrame(step);
				}
			};
			raf = requestAnimationFrame(step);
		});
		observer.observe(ref.current!);
		return () => { observer.disconnect(); cancelAnimationFrame(raf); };
	}, [to, reducedMotion]);
	return <span ref={ref}>{value}</span>;
}

// --- Page --------------------------------------------------------------------------------------------

/** Where a plan's button goes: the account page opens that plan's request; people without an account make one first. */
function planHref(plan: PublicPlan, signedIn: boolean): string {
	const target = `/account?plan=${encodeURIComponent(plan.id)}`;
	return signedIn ? target : `/register?next=${encodeURIComponent(target)}`;
}

function LandingPage() {
	const [info, setInfo] = useState<PublicInfo | undefined>(undefined); // { plans, registration } from /api/public
	const [infoError, setInfoError] = useState('');
	const [account, setAccount] = useState<Account | null | undefined>(undefined); // undefined: not known yet; null: signed out
	const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)', { noSsr: true });

	useEffect(() => {
		api<PublicInfo>('/api/public').then(setInfo, (err: Error) => setInfoError(err.message));
		currentAccount().then(a => setAccount(a ?? null), () => setAccount(null));
	}, []);

	// In-page links (#agent, #chat, ...) glide to their section instead of jumping, unless the visitor asked
	// for reduced motion. They aim at the section's content, not its top: sections start with tall padding,
	// so lining up the section's edge left empty space under the header and cut off the content's bottom.
	// Content that fits below the sticky header is centred there; taller content centres its data-scroll-focus
	// element if it has one, and otherwise starts just under the header.
	useEffect(() => {
		const onClick = (e: MouseEvent) => {
			if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
				return;
			}
			const link = (e.target as Element | null)?.closest?.('a[href^="#"]');
			const id = link?.getAttribute('href')?.slice(1);
			const target = id ? document.getElementById(id) : null;
			if (!target) {
				return;
			}
			e.preventDefault();
			const room = window.innerHeight - headerHeight;
			const content = (target.firstElementChild as HTMLElement | null) ?? target;
			const box = content.getBoundingClientRect();
			// A section can mark its centrepiece (the chat window in #chat) with data-scroll-focus: when the
			// whole section doesn't fit, centre that instead, so it is in full view.
			const focus = target.querySelector<HTMLElement>('[data-scroll-focus]');
			const aim = box.height > room && focus && focus.offsetHeight <= room ? focus.getBoundingClientRect() : box;
			const gap = aim.height <= room ? (room - aim.height) / 2 : 16;
			window.scrollTo({ top: window.scrollY + aim.top - headerHeight - gap, behavior: reducedMotion ? 'auto' : 'smooth' });
			history.pushState(null, '', `#${id}`);
		};
		document.addEventListener('click', onClick);
		return () => document.removeEventListener('click', onClick);
	}, [reducedMotion]);

	const signedIn = !!account;
	const canRegister = info ? info.registration === 'open' : true;

	return (
		<Box sx={{ position: 'relative', bgcolor: pageBg, color: '#eef3f8', minHeight: '100vh', overflow: 'hidden', '& section': { scrollMarginTop: `${headerHeight}px` } }}>
			<GlobalStyles styles={{ body: { backgroundColor: pageBg } }} />
			<Backdrop reducedMotion={reducedMotion} />
			<Box sx={{ position: 'relative', zIndex: 1 }}>
				<Header account={account} canRegister={canRegister} />
				<Hero signedIn={signedIn} canRegister={canRegister} reducedMotion={reducedMotion} />
				<Capabilities reducedMotion={reducedMotion} />
				<AgentShowcase reducedMotion={reducedMotion} />
				<Features />
				<ChatShowcase signedIn={signedIn} canRegister={canRegister} />
				<Steps />
				<Pricing info={info} error={infoError} signedIn={signedIn} canRegister={canRegister} />
				<Faq defaultPlan={info?.plans.find(p => p.isDefault)} />
				<CallToAction signedIn={signedIn} canRegister={canRegister} />
				<Footer />
			</Box>
		</Box>
	);
}

// --- Header ------------------------------------------------------------------------------------------

const navLinks: [string, string][] = [['See it work', '#agent'], ['Features', '#features'], ['How it works', '#how'], ['Pricing', '#pricing'], ['FAQ', '#faq'], ['Chat', '#chat']];

function Header({ account, canRegister }: { account: Account | null | undefined; canRegister: boolean }) {
	return (
		<AppBar position="sticky" color="transparent" elevation={0}
			sx={{ bgcolor: 'rgba(6,7,12,0.55)', backdropFilter: 'blur(14px) saturate(140%)', borderBottom: '1px solid rgba(255,255,255,0.07)' }}>
			<Container maxWidth="lg">
				<Toolbar disableGutters sx={{ gap: 3, minHeight: headerHeight }}>
					<Link href="/" underline="none" color="inherit" sx={{ display: 'flex', alignItems: 'center', gap: 1.25, fontWeight: 700, fontSize: 19, letterSpacing: '-0.01em' }}>
						<Brand size={24} />
					</Link>
					<Stack component="nav" direction="row" spacing={3} sx={{ display: { xs: 'none', md: 'flex' } }}>
						{navLinks.map(([label, href]) => (
							<Link key={href} href={href} underline="none" sx={{ fontSize: 15, color: 'rgba(232,240,248,0.65)', transition: 'color 0.2s', '&:hover': { color: neon.orange } }}>{label}</Link>
						))}
					</Stack>
					<Box sx={{ flex: 1 }} />
					{account === undefined ? null : account ? (
						<AccountMenu email={account.user.email} isAdmin={account.user.role === 'admin'} />
					) : (
						<Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
							<Button href="/login" color="inherit" sx={{ color: 'rgba(232,240,248,0.85)' }}>Sign in</Button>
							{canRegister && <GlowButton href="/register" size="medium" sx={{ px: 2 }}>Get started</GlowButton>}
						</Stack>
					)}
				</Toolbar>
			</Container>
		</AppBar>
	);
}

// --- Hero --------------------------------------------------------------------------------------------

const stats: [number, string, string][] = [
	[6, 'built-in tools', 'read, search, edit, write, list, run'],
	[3, 'working modes', 'ask first, auto-edit, or plan only'],
	[0, 'third parties', 'your code goes only to Arrow'],
];

function Hero({ signedIn, canRegister, reducedMotion }: { signedIn: boolean; canRegister: boolean; reducedMotion: boolean }) {
	const theme = useTheme();
	const wide = useMediaQuery(theme.breakpoints.up('md'));
	const canvas = useRef<HTMLCanvasElement>(null);
	const scene = useRef<HeroScene | null>(null);

	useEffect(() => {
		let cancelled = false;
		import('./lib/heroScene').then(({ startHeroScene }) => {
			if (!cancelled) {
				scene.current = startHeroScene(canvas.current!, { reducedMotion, side: wide ? 'right' : 'center' });
			}
		}).catch(() => { }); // No WebGL: the glows behind the page are enough.
		return () => {
			cancelled = true;
			scene.current?.dispose();
			scene.current = null;
		};
	}, [reducedMotion]); // eslint-disable-line react-hooks/exhaustive-deps

	useEffect(() => {
		scene.current?.setSide(wide ? 'right' : 'center');
	}, [wide]);

	return (
		<Box component="section" sx={{ position: 'relative', minHeight: { md: `calc(100vh - ${headerHeight}px)` }, display: 'flex', alignItems: 'center' }}>
			<Box component="canvas" ref={canvas} aria-hidden="true" sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block', opacity: { xs: 0.3, md: 1 } }} />
			<Container maxWidth="lg" sx={{ position: 'relative', py: { xs: 9, md: 8 } }}>
				<Box sx={{ maxWidth: 640 }}>
					<Box sx={{ ...glass, borderRadius: '999px', display: 'inline-flex', alignItems: 'center', gap: 1.25, pl: 1.25, pr: 2, py: 0.75, mb: 3, fontSize: 14, color: 'rgba(232,240,248,0.85)' }}>
						<Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: neon.orange, animation: reducedMotion ? 'none' : `${pulse} 2s infinite` }} />
						AI coding agent · Built for VS Code
					</Box>
					<Typography component="h1" sx={{ fontSize: { xs: 42, sm: 56, md: 72 }, fontWeight: 800, lineHeight: 1.02, letterSpacing: '-0.045em' }}>
						Hand the busywork to an agent that codes <GradientText>inside your editor</GradientText>
					</Typography>
					<Typography sx={{ mt: 3, fontSize: { xs: 17, md: 20 }, lineHeight: 1.6, color: 'rgba(226,234,244,0.72)', maxWidth: 560 }}>
						Arrow reads your project, edits files and runs commands in VS Code, on your machine. Ask in plain words; review every change it makes.
					</Typography>
					<Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ mt: 4.5 }}>
						{signedIn
							? <GlowButton href="/account" endIcon={<ArrowRightIcon />}>Go to your account</GlowButton>
							: canRegister
								? <GlowButton href="/register" endIcon={<ArrowRightIcon />}>Create a free account</GlowButton>
								: <GlowButton href="/login" endIcon={<ArrowRightIcon />}>Sign in</GlowButton>}
						<GlassButton href="#agent">Watch it work</GlassButton>
					</Stack>
					<Box sx={{ mt: { xs: 5, md: 7 }, display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, 1fr)' }, gap: 1.5 }}>
						{stats.map(([value, title, sub]) => (
							<Glass key={title} sx={{ px: 2.25, py: 1.75, borderRadius: '16px' }}>
								<Typography sx={{ fontSize: 34, fontWeight: 800, lineHeight: 1.1, letterSpacing: '-0.03em' }}>
									<GradientText><CountUp to={value} reducedMotion={reducedMotion} /></GradientText>
									<Box component="span" sx={{ fontSize: 15, fontWeight: 650, ml: 1, color: '#eef3f8', letterSpacing: 0 }}>{title}</Box>
								</Typography>
								<Typography sx={{ fontSize: 13, color: 'rgba(226,234,244,0.55)', mt: 0.5 }}>{sub}</Typography>
							</Glass>
						))}
					</Box>
				</Box>
			</Container>
		</Box>
	);
}

// --- Capabilities strip ------------------------------------------------------------------------------

const capabilities = ['read_file', 'search', 'edit_file', 'write_file', 'list_files', 'run_command', 'Diff before every edit', 'Ctrl+Z undoes edits',
	'@-mention files', '/plan', '/ask', '/auto', 'Task checklists', 'Queued messages', 'Saved conversations', 'Chats in editor tabs'];

function Capabilities({ reducedMotion }: { reducedMotion: boolean }) {
	const row = (
		<Stack direction="row" spacing={1.5} sx={{ pr: 1.5, flexShrink: 0 }}>
			{capabilities.map(c => (
				<Box key={c} sx={{ ...glass, borderRadius: '999px', px: 2, py: 0.9, whiteSpace: 'nowrap', fontSize: 14, fontFamily: c.includes('_') || c.startsWith('/') ? monoFont : undefined,
					color: c.includes('_') || c.startsWith('/') ? neon.orange : 'rgba(232,240,248,0.8)' }}>
					{c}
				</Box>
			))}
		</Stack>
	);
	return (
		<Box aria-label="What Arrow can do" sx={{ py: 3, borderTop: '1px solid rgba(255,255,255,0.06)', borderBottom: '1px solid rgba(255,255,255,0.06)', overflow: 'hidden',
			maskImage: 'linear-gradient(to right, transparent, black 10%, black 90%, transparent)' }}>
			<Box sx={{ display: 'flex', width: 'max-content', animation: reducedMotion ? 'none' : `${marquee} 40s linear infinite`, '&:hover': { animationPlayState: 'paused' } }}>
				{row}
				<Box aria-hidden="true" sx={{ display: 'flex' }}>{row}</Box>
			</Box>
		</Box>
	);
}

// --- The agent at work (three.js) --------------------------------------------------------------------

const agentStages: [string, string][] = [
	['Reads your project', 'It searches your workspace and opens the files that matter for your request.'],
	['Plans the change', 'It works out what to change, and where, before it touches anything.'],
	['Edits with a diff', 'Every edit shows up as a diff in VS Code. You can have it ask before each one.'],
	['Runs your tests', 'With your permission, it runs your build or tests and reads the results to check its work.'],
];
/** Seconds per stage; the same as the scene's own clock (lib/agentScene.js). */
const agentStageSeconds = [4.5, 3.5, 4.5, 4.5];

function AgentShowcase({ reducedMotion }: { reducedMotion: boolean }) {
	const holder = useRef<HTMLDivElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const scene = useRef<AgentScene | null>(null);
	const [near, setNear] = useState(false);
	const [stage, setStage] = useState(0);
	const [failed, setFailed] = useState(false);

	// Load three.js only when the section is about to scroll into view.
	useEffect(() => {
		const observer = new IntersectionObserver(entries => {
			if (entries.some(e => e.isIntersecting)) {
				setNear(true);
				observer.disconnect();
			}
		}, { rootMargin: '300px' });
		observer.observe(holder.current!);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (!near) {
			return undefined;
		}
		let cancelled = false;
		import('./lib/agentScene').then(({ startAgentScene }) => {
			if (!cancelled) {
				scene.current = startAgentScene(canvas.current!, { dark: true, reducedMotion, onStage: setStage });
			}
		}).catch(() => setFailed(true)); // No WebGL: the captions still tell the story.
		return () => {
			cancelled = true;
			scene.current?.dispose();
			scene.current = null;
		};
	}, [near, reducedMotion]);

	return (
		<Box component="section" id="agent" sx={{ py: { xs: 9, md: 12 } }}>
			<Container maxWidth="lg">
				<SectionHead eyebrow="See it work" title={<>From your request to <GradientText>passing tests</GradientText></>} subtitle="What Arrow does after you press Enter." />
				<Glass sx={{ p: { xs: 2, md: 3 }, borderRadius: '28px' }}>
					<Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '320px 1fr' }, gap: { xs: 3, md: 4 }, alignItems: 'center' }}>
						<Stack component="ol" spacing={1} sx={{ p: 0, m: 0, listStyle: 'none', order: { xs: 2, md: 1 } }}>
							{agentStages.map(([title, text], i) => {
								const active = i === stage;
								return (
									<Box component="li" key={title}>
										<Box component="button" type="button" onClick={() => scene.current ? scene.current.setStage(i) : setStage(i)} aria-current={active ? 'step' : undefined}
											sx={{
												all: 'unset', boxSizing: 'border-box', width: '100%', cursor: 'pointer', display: 'block', p: 2, borderRadius: '14px', position: 'relative', overflow: 'hidden',
												background: active ? 'linear-gradient(90deg, rgba(252,85,14,0.14), rgba(194,65,12,0.08))' : 'transparent',
												border: `1px solid ${active ? `${neon.orange}55` : 'transparent'}`,
												transition: 'background 0.3s, border-color 0.3s',
												'&:hover': { background: active ? undefined : 'rgba(255,255,255,0.04)' },
												'&:focus-visible': { outline: `2px solid ${neon.orange}`, outlineOffset: 2 },
											}}>
											<Stack direction="row" spacing={1.5} sx={{ alignItems: 'baseline' }}>
												<Typography sx={{ fontFamily: monoFont, fontSize: 13, color: active ? neon.orange : 'rgba(226,234,244,0.4)', fontWeight: 700 }}>{`0${i + 1}`}</Typography>
												<Box>
													<Typography sx={{ fontWeight: 650, fontSize: 16, color: active ? '#fff' : 'rgba(226,234,244,0.6)' }}>{title}</Typography>
													<Typography sx={{ fontSize: 14, lineHeight: 1.55, mt: 0.25, color: 'rgba(226,234,244,0.6)', display: active ? 'block' : { xs: 'none', md: 'block' } }}>{text}</Typography>
												</Box>
											</Stack>
											{active && !reducedMotion && !failed && (
												<Box key={`${stage}`} sx={{
													position: 'absolute', left: 0, bottom: 0, height: 3, background: gradient, width: '100%', transformOrigin: 'left',
													animation: `${stageProgress} ${agentStageSeconds[i]}s linear forwards`,
												}} />
											)}
										</Box>
									</Box>
								);
							})}
						</Stack>
						<Box ref={holder} sx={{ order: { xs: 1, md: 2 }, position: 'relative', height: { xs: 300, sm: 380, md: 460 } }}>
							{!failed && <Box component="canvas" ref={canvas} role="img" aria-label={`Illustration: ${agentStages[stage][0]}`} sx={{ width: '100%', height: '100%', display: 'block' }} />}
							{failed && <EditorPreview />}
						</Box>
					</Box>
				</Glass>
			</Container>
		</Box>
	);
}

/** A still illustration of a conversation with Arrow, for browsers without WebGL. */
function EditorPreview() {
	const steps: [string, string, string?][] = [['Read', 'src/forms/signup.ts'], ['Edited', 'src/forms/signup.ts', '+18 −3'], ['Ran', 'npm test', '42 passed']];
	return (
		<Glass aria-hidden="true" sx={{ height: '100%', p: 2.5, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
			<Box sx={{ ml: 'auto', maxWidth: '85%', px: 1.75, py: 1.25, borderRadius: '12px', bgcolor: 'rgba(255,255,255,0.06)', fontSize: 14 }}>
				Add email validation to the sign-up form and make sure the tests still pass.
			</Box>
			<Stack spacing={1} sx={{ mt: 2 }}>
				{steps.map(([verb, target, note]) => (
					<Stack key={verb} direction="row" spacing={1} sx={{ alignItems: 'center', fontFamily: monoFont, fontSize: 13 }}>
						<CheckIcon sx={{ fontSize: 16, color: neon.orange }} />
						<Box component="span" sx={{ color: 'rgba(226,234,244,0.55)' }}>{verb}</Box>
						<Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{target}</Box>
						{note && <Box component="span" sx={{ color: neon.peach }}>{note}</Box>}
					</Stack>
				))}
			</Stack>
		</Glass>
	);
}

// --- Features ----------------------------------------------------------------------------------------

const features: [IconComponent, string, string, string][] = [
	[ExtensionIcon, 'Lives in VS Code', 'Install one extension. Chats open in editor tabs beside your code, with your sessions in the side bar.', neon.orange],
	[TerminalIcon, 'Does the work, not just suggests it', 'It reads the files it needs, edits them, and runs your build and tests to check its own changes.', neon.peach],
	[DevicesIcon, 'Your machine stays yours', 'Its tools run in your VS Code, on your computer. Edits show you a diff first, and commands ask your permission.', neon.rust],
	[CpuIcon, 'Dedicated GPU servers', 'The model runs on GPUs we operate for Arrow, shared only by Arrow’s users.', neon.amber],
	[InsightsIcon, 'Clear, visible limits', 'Each plan has a token allowance per 5 hours and per week. Your account shows how much you have used.', neon.peach],
	[LockIcon, 'Sign in through the browser', 'VS Code gets its own sign-in. See every device on your account and sign any of them out.', neon.orange],
];

function Features() {
	return (
		<Box component="section" id="features" sx={{ py: { xs: 9, md: 12 } }}>
			<Container maxWidth="lg">
				<SectionHead eyebrow="Features" title={<>An assistant that <GradientText>finishes the task</GradientText></>} subtitle="Describe what you want. Arrow plans it, makes the changes, and checks them." />
				<Columns min={300} gap={2.5}>
					{features.map(([Icon, title, text, color]) => (
						<Glass key={title} hover sx={{ p: 3.5 }}>
							<Box aria-hidden="true" sx={{ position: 'absolute', top: -60, right: -60, width: 160, height: 160, borderRadius: '50%', background: color, opacity: 0.14, filter: 'blur(40px)' }} />
							<Box sx={{ width: 48, height: 48, borderRadius: '14px', display: 'grid', placeItems: 'center', mb: 2.5, color: '#fff',
								background: `linear-gradient(135deg, ${color}, ${color}55)`, boxShadow: `0 8px 24px -6px ${color}aa` }}>
								<Icon />
							</Box>
							<Typography component="h3" sx={{ fontSize: 18, fontWeight: 700, mb: 1 }}>{title}</Typography>
							<Typography sx={{ fontSize: 15, lineHeight: 1.65, color: 'rgba(226,234,244,0.65)' }}>{text}</Typography>
						</Glass>
					))}
				</Columns>
			</Container>
		</Box>
	);
}

// --- Chat in the browser -----------------------------------------------------------------------------

const chatPoints: [string, string][] = [
	['Nothing to install', 'Sign in and start typing. Works on any computer or phone with a browser.'],
	['Answers as they are written', 'Replies stream in word by word, formatted with headings, lists, tables and code you can copy in one click.'],
	['Pick up where you left off', 'Past chats stay in the sidebar. Edit a question, ask again, or stop an answer at any time.'],
	['One plan for both', 'Chat counts against the same allowance as VS Code, so your account shows all your usage in one place.'],
];

function ChatShowcase({ signedIn, canRegister }: { signedIn: boolean; canRegister: boolean }) {
	const href = signedIn ? '/chat' : `${canRegister ? '/register' : '/login'}?next=${encodeURIComponent('/chat')}`;
	return (
		<Box component="section" id="chat" sx={{ py: { xs: 9, md: 12 } }}>
			<Container maxWidth="lg">
				<SectionHead eyebrow="Chat" title={<>Ask Arrow anything, <GradientText>right in your browser</GradientText></>}
					subtitle="Not every question needs your editor. Explain a concept, draft a function or review a snippet, on the same model that powers the VS Code agent." />
				<Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1.1fr' }, gap: { xs: 5, md: 8 }, alignItems: 'center' }}>
					<Box>
						<Stack component="ul" spacing={2} sx={{ p: 0, m: 0, mb: 4, listStyle: 'none' }}>
							{chatPoints.map(([title, text]) => (
								<Stack component="li" key={title} direction="row" spacing={1.5} sx={{ alignItems: 'flex-start' }}>
									<Box sx={{ mt: '2px', width: 22, height: 22, flexShrink: 0, borderRadius: '50%', display: 'grid', placeItems: 'center', background: gradient, boxShadow: `0 0 14px ${neon.orange}88` }}>
										<CheckIcon sx={{ fontSize: 14, color: '#1c0b05' }} />
									</Box>
									<Box>
										<Typography sx={{ fontWeight: 700, fontSize: 16 }}>{title}</Typography>
										<Typography sx={{ fontSize: 15, lineHeight: 1.6, color: 'rgba(226,234,244,0.62)' }}>{text}</Typography>
									</Box>
								</Stack>
							))}
						</Stack>
						<GlowButton href={href} endIcon={<ArrowRightIcon />}>{signedIn ? 'Open chat' : 'Start chatting'}</GlowButton>
					</Box>
					<ChatPreview />
				</Box>
			</Container>
		</Box>
	);
}

/** A still picture of the web chat: a question, a formatted answer with code, and the message box. */
function ChatPreview() {
	const code = ['function debounce(fn, ms) {', '  let timer;', '  return (...args) => {', '    clearTimeout(timer);', '    timer = setTimeout(() => fn(...args), ms);', '  };', '}'];
	return (
		<Glass aria-hidden="true" data-scroll-focus="" sx={{ p: { xs: 2, sm: 3 }, display: 'flex', flexDirection: 'column', gap: 2.25, boxShadow: `0 40px 90px -40px ${neon.orange}77` }}>
			<Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
				{['#ff5f57', '#febc2e', '#28c840'].map(c => <Box key={c} sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: c, opacity: 0.8 }} />)}
				<Box sx={{ flex: 1, textAlign: 'center', fontSize: 12, color: 'rgba(226,234,244,0.45)', fontFamily: monoFont }}>arrow / chat</Box>
			</Stack>
			<Box sx={{ ml: 'auto', maxWidth: '82%', px: 1.75, py: 1.25, borderRadius: '14px', fontSize: 14.5, bgcolor: 'rgba(252,85,14,0.12)', border: '1px solid rgba(252,85,14,0.25)' }}>
				How do I debounce a search box in JavaScript?
			</Box>
			<Stack direction="row" spacing={1.5} sx={{ alignItems: 'flex-start' }}>
				<Box sx={{ mt: 0.25 }}><LogoMark height={20} /></Box>
				<Box sx={{ flex: 1, minWidth: 0, fontSize: 14.5, lineHeight: 1.6 }}>
					<Box>Wait until the user stops typing, then search once. A small helper does it:</Box>
					<Box sx={{ my: 1.25, borderRadius: '10px', border: '1px solid rgba(255,255,255,0.08)', bgcolor: 'rgba(0,0,0,0.4)', overflow: 'hidden' }}>
						<Box sx={{ px: 1.5, py: 0.5, fontSize: 11.5, fontFamily: monoFont, color: 'rgba(226,234,244,0.45)', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>javascript</Box>
						<Box component="pre" sx={{ m: 0, p: 1.5, fontFamily: monoFont, fontSize: 12.5, lineHeight: 1.55, overflowX: 'auto', color: '#e8f0f8' }}>
							{code.map((line, i) => <Box key={i} component="span" sx={{ display: 'block', color: i === 0 ? neon.amber : undefined }}>{line}</Box>)}
						</Box>
					</Box>
					<Box>Then call <Box component="code" sx={{ fontFamily: monoFont, fontSize: 13, px: 0.5, borderRadius: 0.5, bgcolor: 'rgba(255,255,255,0.08)' }}>debounce(search, 300)</Box> from the input&apos;s handler.</Box>
				</Box>
			</Stack>
			<Box sx={{ display: 'flex', alignItems: 'center', gap: 1, p: 0.75, pl: 2, borderRadius: '16px', border: `1px solid ${neon.orange}55`, background: 'rgba(255,255,255,0.04)', boxShadow: `0 0 24px -10px ${neon.orange}88` }}>
				<Box sx={{ flex: 1, fontSize: 14.5, color: 'rgba(226,234,244,0.45)' }}>How can I help you today?</Box>
				<Box sx={{ width: 32, height: 32, borderRadius: '10px', display: 'grid', placeItems: 'center', background: gradient, color: '#1c0b05' }}>
					<ArrowUpIcon sx={{ fontSize: 18 }} />
				</Box>
			</Box>
		</Glass>
	);
}

// --- How it works ------------------------------------------------------------------------------------

const steps: [string, string][] = [
	['Create your account', 'Sign up with your email. You start on the free plan.'],
	['Install the extension', 'Add the Arrow extension to VS Code.'],
	['Connect and sign in', 'Run “Arrow: Connect to Server”. Your browser opens; click Authorize.'],
	['Start asking', 'Start a new session and describe the change you want.'],
];

function Steps() {
	return (
		<Box component="section" id="how" sx={{ py: { xs: 9, md: 12 } }}>
			<Container maxWidth="lg">
				<SectionHead eyebrow="How it works" title={<>Up and running in <GradientText>minutes</GradientText></>} />
				<Box component="ol" sx={{ position: 'relative', display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr', md: 'repeat(4, 1fr)' }, gap: 3, p: 0, m: 0, listStyle: 'none' }}>
					<Box aria-hidden="true" sx={{ display: { xs: 'none', md: 'block' }, position: 'absolute', top: 27, left: '12%', right: '12%', height: 2, background: gradient, opacity: 0.6, boxShadow: `0 0 18px ${neon.peach}` }} />
					{steps.map(([title, text], i) => (
						<Box component="li" key={title} sx={{ position: 'relative', textAlign: { md: 'center' } }}>
							<Box sx={{
								width: 56, height: 56, borderRadius: '50%', display: 'grid', placeItems: 'center', mx: { md: 'auto' }, mb: 2.5, fontWeight: 800, fontSize: 20, color: '#fff',
								background: pageBg, border: `2px solid ${[neon.orange, neon.peach, neon.rust, neon.amber][i]}`, boxShadow: `0 0 24px ${[neon.orange, neon.peach, neon.rust, neon.amber][i]}88, inset 0 0 14px ${[neon.orange, neon.peach, neon.rust, neon.amber][i]}55`,
							}}>
								{i + 1}
							</Box>
							<Typography component="h3" sx={{ fontSize: 18, fontWeight: 700, mb: 0.75 }}>{title}</Typography>
							<Typography sx={{ fontSize: 15, lineHeight: 1.6, color: 'rgba(226,234,244,0.62)' }}>{text}</Typography>
						</Box>
					))}
				</Box>
			</Container>
		</Box>
	);
}

// --- Pricing -----------------------------------------------------------------------------------------

function Pricing({ info, error, signedIn, canRegister }: { info: PublicInfo | undefined; error: string; signedIn: boolean; canRegister: boolean }) {
	return (
		<Box component="section" id="pricing" sx={{ py: { xs: 9, md: 12 } }}>
			<Container maxWidth="lg">
				<SectionHead eyebrow="Pricing" title={<>Pick the plan that <GradientText>fits your work</GradientText></>} subtitle="Start free. Move to a bigger plan when you need more of the model." />
				{error && <Alert severity="error">{`The plans could not be loaded: ${error}`}</Alert>}
				{!info && !error && (
					<Columns min={260} gap={2.5}>
						{[0, 1, 2].map(i => <Skeleton key={i} variant="rounded" height={360} sx={{ bgcolor: 'rgba(255,255,255,0.06)', borderRadius: '20px' }} />)}
					</Columns>
				)}
				{info && (
					<Columns min={260} gap={2.5} sx={{ alignItems: 'stretch' }}>
						{info.plans.map((plan, i) => (
							<PlanCard key={plan.id} plan={plan} showPrice={info.plans.some(p => p.price)} featured={info.plans.length > 2 && i === 1} signedIn={signedIn} canRegister={canRegister} />
						))}
					</Columns>
				)}
				<Typography sx={{ mt: 3.5, textAlign: 'center', fontSize: 14, color: 'rgba(226,234,244,0.5)' }}>
					Limits count the tokens the model writes, over a rolling 5-hour window and a rolling 7-day window. Paid plans are confirmed by our team before they start.
				</Typography>
			</Container>
		</Box>
	);
}

/** showPrice: some plan has a price label (set in the admin console); without any, the cards leave the price out. */
function PlanCard({ plan, showPrice, featured, signedIn, canRegister }: { plan: PublicPlan; showPrice: boolean; featured: boolean; signedIn: boolean; canRegister: boolean }) {
	const price = plan.price || (plan.isDefault ? (plan.name.trim().toLowerCase() === 'free' ? 'No cost' : 'Free') : '–');
	const label = plan.isDefault ? (signedIn ? 'Go to your account' : 'Start free') : `Choose ${plan.name}`;
	const href = plan.isDefault ? (signedIn ? '/account' : '/register') : planHref(plan, signedIn);
	const disabled = !signedIn && !canRegister;
	const body = (
		<Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', p: 3.5 }}>
			<Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
				<Typography component="h3" sx={{ fontSize: 20, fontWeight: 700, flex: 1 }}>{plan.name}</Typography>
				{featured && <Box sx={{ background: gradient, color: '#1c0b05', fontSize: 12, fontWeight: 800, px: 1.25, py: 0.4, borderRadius: '999px', letterSpacing: '0.04em' }}>POPULAR</Box>}
			</Stack>
			{showPrice && <Typography sx={{ mt: 2, fontSize: 38, fontWeight: 800, letterSpacing: '-0.03em', lineHeight: 1.1 }}>{featured ? <GradientText>{price}</GradientText> : price}</Typography>}
			{plan.description && <Typography sx={{ mt: showPrice ? 0.75 : 1.25, fontSize: 15, color: 'rgba(226,234,244,0.62)' }}>{plan.description}</Typography>}
			<Box sx={{ my: 2.5, height: '1px', background: 'linear-gradient(90deg, rgba(255,255,255,0.14), transparent)' }} />
			<Stack component="ul" spacing={1.25} sx={{ mb: 3.5, p: 0, mt: 0, listStyle: 'none', fontSize: 15 }}>
				{[`${limitText(plan.fiveHourTokens)} per 5 hours`, `${limitText(plan.weeklyTokens)} per week`, 'Arrow in VS Code', 'Sign in on all your devices'].map(item => (
					<Stack component="li" key={item} direction="row" spacing={1.25} sx={{ alignItems: 'center' }}>
						<Box sx={{ width: 20, height: 20, borderRadius: '50%', display: 'grid', placeItems: 'center', flexShrink: 0, background: `${neon.orange}22`, border: `1px solid ${neon.orange}66` }}>
							<CheckIcon sx={{ fontSize: 13, color: neon.orange }} />
						</Box>
						<span>{item}</span>
					</Stack>
				))}
			</Stack>
			<Box sx={{ flex: 1 }} />
			{featured
				? <GlowButton href={disabled ? undefined : href} disabled={disabled} fullWidth>{disabled ? 'Sign-ups are closed' : label}</GlowButton>
				: <GlassButton href={disabled ? undefined : href} disabled={disabled} fullWidth>{disabled ? 'Sign-ups are closed' : label}</GlassButton>}
		</Box>
	);
	if (!featured) {
		return <Glass hover>{body}</Glass>;
	}
	// The featured plan: an animated gradient border around a glass card.
	return (
		<Box sx={{
			p: '1.5px', borderRadius: '22px', background: `linear-gradient(135deg, ${neon.orange}, ${neon.peach}, ${neon.rust}, ${neon.amber}, ${neon.orange})`, backgroundSize: '300% 300%',
			animation: `${shimmer} 6s ease infinite`, boxShadow: `0 24px 70px -24px ${neon.rust}cc`, transition: 'transform 0.25s', '&:hover': { transform: 'translateY(-4px)' },
			'@media (prefers-reduced-motion: reduce)': { animation: 'none' },
		}}>
			<Box sx={{ height: '100%', borderRadius: '20.5px', background: 'linear-gradient(180deg, rgba(16,18,30,0.96), rgba(10,11,20,0.96))' }}>{body}</Box>
		</Box>
	);
}

// --- FAQ ---------------------------------------------------------------------------------------------

function Faq({ defaultPlan }: { defaultPlan: PublicPlan | undefined }) {
	const fallback = defaultPlan?.name ?? 'the free';
	const questions = [
		['What can Arrow do?', 'Arrow is a coding agent. Ask it to fix a bug, add a feature, write tests or explain code. It reads the files it needs, shows you each edit as a diff, and with your permission runs commands such as your build or tests to check the result. Ctrl+Z undoes its edits like your own.'],
		['Where does my code go?', 'Arrow’s tools run in your VS Code, on your computer. To answer you, the agent sends the model what it needs, such as the parts of files it has read, and the server sends back the answer. Your code goes only to the Arrow server, never to a third party, and the server cannot reach into your machine.'],
		['What happens when I reach my limit?', 'Arrow tells you when your allowance frees up again. Limits use rolling windows, so usage from more than 5 hours (or 7 days) ago stops counting on its own. For more, move to a bigger plan.'],
		['How do I pay for a plan?', 'Choose a plan from your account page. Our team reviews the request and switches your plan on; you’ll see it on your account page as soon as it is active. There is no card payment on this site.'],
		['What happens when a plan ends?', `Paid plans run for the period that was approved. When it ends, your account moves back to ${defaultPlan ? `the ${fallback}` : fallback} plan automatically, and you can renew from your account page.`],
		['Can I use Arrow without VS Code?', 'Yes. Open Chat in your browser to ask questions, get explanations and code snippets, and keep a list of past chats. Web chat uses the same plan and limits as VS Code. It cannot read or edit files on your computer; for that, use the extension. Your chats are kept in your browser, not on our servers.'],
		['Which editors does Arrow work with?', 'Arrow is an extension for Visual Studio Code.'],
	];
	return (
		<Box component="section" id="faq" sx={{ py: { xs: 9, md: 12 } }}>
			<Container maxWidth="md">
				<SectionHead eyebrow="FAQ" title={<>Questions <GradientText>people ask</GradientText></>} />
				<Stack spacing={1.5}>
					{questions.map(([question, answer]) => (
						<Accordion key={question} disableGutters elevation={0} sx={{
							...glass, borderRadius: '16px !important', color: 'inherit', '&::before': { display: 'none' }, transition: 'border-color 0.2s',
							'&.Mui-expanded': { borderColor: `${neon.orange}55` },
						}}>
							<AccordionSummary expandIcon={<ChevronDownIcon sx={{ color: neon.orange }} />} sx={{ px: 3, py: 0.5 }}>
								<Typography sx={{ fontWeight: 650, fontSize: 16 }}>{question}</Typography>
							</AccordionSummary>
							<AccordionDetails sx={{ px: 3, pt: 0, pb: 2.5 }}>
								<Typography sx={{ lineHeight: 1.7, color: 'rgba(226,234,244,0.68)' }}>{answer}</Typography>
							</AccordionDetails>
						</Accordion>
					))}
				</Stack>
			</Container>
		</Box>
	);
}

// --- Closing call to action and footer ---------------------------------------------------------------

function CallToAction({ signedIn, canRegister }: { signedIn: boolean; canRegister: boolean }) {
	return (
		<Box component="section" sx={{ py: { xs: 9, md: 12 } }}>
			<Container maxWidth="lg">
				<Glass sx={{
					borderRadius: '32px', textAlign: 'center', px: { xs: 3, md: 8 }, py: { xs: 7, md: 10 },
					background: `radial-gradient(ellipse 60% 80% at 20% 0%, ${neon.orange}33, transparent 60%), radial-gradient(ellipse 60% 80% at 85% 100%, ${neon.rust}40, transparent 60%), rgba(255,255,255,0.03)`,
				}}>
					<Box aria-hidden="true" sx={{
						position: 'absolute', inset: 0, opacity: 0.5,
						backgroundImage: 'linear-gradient(rgba(255,255,255,0.05) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.05) 1px, transparent 1px)',
						backgroundSize: '40px 40px', maskImage: 'radial-gradient(ellipse at center, black, transparent 70%)',
					}} />
					<Box sx={{ position: 'relative' }}>
						<Typography component="h2" sx={{ fontSize: { xs: 32, md: 52 }, fontWeight: 800, letterSpacing: '-0.04em', lineHeight: 1.08 }}>
							Ready to ship with <GradientText>Arrow</GradientText>?
						</Typography>
						<Typography sx={{ mt: 2, fontSize: { xs: 16, md: 18 }, color: 'rgba(226,234,244,0.7)' }}>
							Create an account, install the extension, and ask for your first change.
						</Typography>
						<GlowButton href={signedIn ? '/account' : canRegister ? '/register' : '/login'} endIcon={<ArrowRightIcon />} sx={{ mt: 4.5 }}>
							{signedIn ? 'Go to your account' : canRegister ? 'Get started free' : 'Sign in'}
						</GlowButton>
					</Box>
				</Glass>
			</Container>
		</Box>
	);
}

function Footer() {
	return (
		<Box component="footer" sx={{ borderTop: '1px solid rgba(255,255,255,0.07)', py: 4 }}>
			<Container maxWidth="lg">
				<Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ alignItems: { sm: 'center' } }}>
					<Stack direction="row" spacing={2} sx={{ alignItems: 'center', flex: 1 }}>
						<Brand size={18} />
						<Typography variant="body2" sx={{ color: 'rgba(226,234,244,0.5)' }}>{`© ${new Date().getFullYear()} Arrow`}</Typography>
					</Stack>
					<Stack direction="row" spacing={3}>
						{[['Pricing', '#pricing'], ['FAQ', '#faq'], ['Chat', '/chat'], ['Sign in', '/login'], ['Your account', '/account']].map(([label, href]) => (
							<Link key={label} href={href} variant="body2" underline="none" sx={{ color: 'rgba(226,234,244,0.55)', '&:hover': { color: neon.orange } }}>{label}</Link>
						))}
					</Stack>
				</Stack>
			</Container>
		</Box>
	);
}

function SectionHead({ eyebrow, title, subtitle }: { eyebrow: string; title: ReactNode; subtitle?: string }) {
	return (
		<Box sx={{ textAlign: 'center', maxWidth: 720, mx: 'auto', mb: { xs: 5, md: 7 } }}>
			<Box sx={{ ...glass, borderRadius: '999px', display: 'inline-block', px: 1.75, py: 0.5, color: neon.orange, fontWeight: 700, fontSize: 13, letterSpacing: '0.1em', textTransform: 'uppercase' }}>
				{eyebrow}
			</Box>
			<Typography component="h2" sx={{ mt: 2, fontSize: { xs: 30, md: 46 }, fontWeight: 800, letterSpacing: '-0.035em', lineHeight: 1.1 }}>{title}</Typography>
			{subtitle && <Typography sx={{ mt: 1.75, fontSize: 17, color: 'rgba(226,234,244,0.65)' }}>{subtitle}</Typography>}
		</Box>
	);
}

export default function LandingApp() {
	return <PageRoot mode="dark"><LandingPage /></PageRoot>;
}
