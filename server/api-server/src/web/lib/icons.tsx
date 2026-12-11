'use client';

// The web pages' icons: Lucide outline icons, wrapped so they take the same props as MUI's icons did
// (fontSize, color, sx) and size themselves the same way, at 1em of a font size MUI's buttons, menus and
// icon buttons already set. Add an icon here rather than importing lucide-react in a page.

import Box from '@mui/material/Box';
import type { SxProps, Theme } from '@mui/material/styles';
import {
	ArrowRight, ArrowUp, Brain, Check, ChartLine, ChevronDown, Circle, CircleCheck, CircleStop, CircleUserRound, Copy, Cpu, Download,
	Lock, LogOut, type LucideIcon, Menu, MessageCircle, MonitorSmartphone, PanelLeftClose, PanelLeftOpen, Pencil, Play, Plus,
	Power, Puzzle, RotateCcw, RotateCw, Search, ShieldUser, Square, SquarePen, Terminal, Trash2,
} from 'lucide-react';
import type { ElementType, JSX } from 'react';

export interface IconProps {
	/** As on MUI icons: small 20px, medium 24px (the default), large 35px, or inherit the parent's font size. */
	fontSize?: 'inherit' | 'small' | 'medium' | 'large';
	color?: 'inherit' | 'primary' | 'secondary' | 'error' | 'action' | 'disabled';
	/** Fill the shape, e.g. a solid stop square. */
	fill?: string;
	strokeWidth?: number;
	sx?: SxProps<Theme>;
	className?: string;
}

export type IconComponent = (props: IconProps) => JSX.Element;

const sizes = { inherit: 'inherit', small: '1.25rem', medium: '1.5rem', large: '2.1875rem' } as const;
const colors = { primary: 'primary.main', secondary: 'secondary.main', error: 'error.main', action: 'action.active', disabled: 'text.disabled' } as const;

function icon(glyph: LucideIcon, name: string): IconComponent {
	function Icon({ fontSize = 'medium', color, fill = 'none', strokeWidth = 2, sx, className }: IconProps) {
		const lucide = { size: '1em', fill, strokeWidth, focusable: 'false' };
		return (
			<Box component={glyph as ElementType} aria-hidden="true" className={className} {...lucide}
				sx={[
					{ width: '1em', height: '1em', flexShrink: 0, display: 'inline-block', userSelect: 'none', fontSize: sizes[fontSize] },
					color && color !== 'inherit' ? { color: colors[color] } : {},
					...(Array.isArray(sx) ? sx : [sx]),
				]} />
		);
	}
	Icon.displayName = `${name}Icon`;
	return Icon;
}

export const AccountIcon = icon(CircleUserRound, 'Account');
export const AddIcon = icon(Plus, 'Add');
export const AdminIcon = icon(ShieldUser, 'Admin');
export const ArrowRightIcon = icon(ArrowRight, 'ArrowRight');
export const ArrowUpIcon = icon(ArrowUp, 'ArrowUp');
export const ThinkingIcon = icon(Brain, 'Thinking');
export const ChatIcon = icon(MessageCircle, 'Chat');
export const CheckIcon = icon(Check, 'Check');
export const CheckCircleIcon = icon(CircleCheck, 'CheckCircle');
export const ChevronDownIcon = icon(ChevronDown, 'ChevronDown');
export const CircleIcon = icon(Circle, 'Circle');
export const CopyIcon = icon(Copy, 'Copy');
export const CpuIcon = icon(Cpu, 'Cpu');
export const DeleteIcon = icon(Trash2, 'Delete');
export const DevicesIcon = icon(MonitorSmartphone, 'Devices');
export const DownloadIcon = icon(Download, 'Download');
export const EditIcon = icon(Pencil, 'Edit');
export const ExtensionIcon = icon(Puzzle, 'Extension');
export const InsightsIcon = icon(ChartLine, 'Insights');
export const LockIcon = icon(Lock, 'Lock');
export const LogOutIcon = icon(LogOut, 'LogOut');
export const MenuIcon = icon(Menu, 'Menu');
export const NewChatIcon = icon(SquarePen, 'NewChat');
export const PlayIcon = icon(Play, 'Play');
export const PowerIcon = icon(Power, 'Power');
export const RefreshIcon = icon(RotateCw, 'Refresh');
export const RestartIcon = icon(RotateCcw, 'Restart');
export const SearchIcon = icon(Search, 'Search');
export const SidebarCloseIcon = icon(PanelLeftClose, 'SidebarClose');
export const SidebarOpenIcon = icon(PanelLeftOpen, 'SidebarOpen');
export const StopIcon = icon(Square, 'Stop');
export const StopCircleIcon = icon(CircleStop, 'StopCircle');
export const TerminalIcon = icon(Terminal, 'Terminal');
