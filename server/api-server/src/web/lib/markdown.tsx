'use client';

// A small Markdown renderer for the chat's answers: headings, paragraphs, lists, quotes, rules, tables, fenced code,
// inline code, bold, italic, strikethrough and links. It builds React elements, never HTML, so nothing the model
// writes can run in the page. Code blocks get a copy button.

import { CheckIcon, CopyIcon } from './icons';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import Link from '@mui/material/Link';
import Tooltip from '@mui/material/Tooltip';
import { Fragment, type ReactNode, useState } from 'react';
import { monoFont } from './ui';

type Block =
	| { kind: 'code'; lang: string; text: string }
	| { kind: 'heading'; level: number; text: string }
	| { kind: 'list'; ordered: boolean; start: number; items: string[] }
	| { kind: 'quote'; text: string }
	| { kind: 'table'; head: string[]; rows: string[][] }
	| { kind: 'rule' }
	| { kind: 'para'; text: string };

const fence = /^\s*(```|~~~)\s*([\w+#.-]*)\s*$/;
const bullet = /^\s*[-*+]\s+(.*)$/;
const numbered = /^\s*(\d+)[.)]\s+(.*)$/;
const tableRow = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());

function parseBlocks(source: string): Block[] {
	const lines = source.replace(/\r\n?/g, '\n').split('\n');
	const blocks: Block[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const open = fence.exec(line);
		if (open) {
			const body: string[] = [];
			i++;
			while (i < lines.length && !new RegExp(`^\\s*${open[1]}\\s*$`).test(lines[i])) {
				body.push(lines[i++]);
			}
			i++; // The closing fence (or the end, while it is still streaming).
			blocks.push({ kind: 'code', lang: open[2], text: body.join('\n') });
			continue;
		}
		if (!line.trim()) {
			i++;
			continue;
		}
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2].replace(/\s#+\s*$/, '') });
			i++;
			continue;
		}
		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			blocks.push({ kind: 'rule' });
			i++;
			continue;
		}
		if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
			const head = tableRow(line);
			const rows: string[][] = [];
			i += 2;
			while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
				rows.push(tableRow(lines[i++]));
			}
			blocks.push({ kind: 'table', head, rows });
			continue;
		}
		if (/^\s*>/.test(line)) {
			const body: string[] = [];
			while (i < lines.length && /^\s*>/.test(lines[i])) {
				body.push(lines[i++].replace(/^\s*>\s?/, ''));
			}
			blocks.push({ kind: 'quote', text: body.join('\n') });
			continue;
		}
		const firstBullet = bullet.exec(line);
		const firstNumber = numbered.exec(line);
		if (firstBullet || firstNumber) {
			const ordered = !firstBullet;
			const marker = ordered ? numbered : bullet;
			const items: string[] = [];
			while (i < lines.length) {
				const m = marker.exec(lines[i]);
				if (m) {
					items.push(ordered ? m[2] : m[1]);
				} else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) {
					items[items.length - 1] += `\n${lines[i].trim()}`; // A continuation of the item.
				} else {
					break;
				}
				i++;
			}
			blocks.push({ kind: 'list', ordered, start: ordered ? Number(firstNumber![1]) : 1, items });
			continue;
		}
		const body: string[] = [];
		while (i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !/^#{1,6}\s/.test(lines[i]) && !/^\s*>/.test(lines[i])
			&& !(body.length && (bullet.test(lines[i]) || numbered.test(lines[i])))) {
			body.push(lines[i++]);
		}
		blocks.push({ kind: 'para', text: body.join('\n') });
	}
	return blocks;
}

/** Inline Markdown: `code`, **bold**, *italic*, ~~struck~~, [links](https://…) and bare https:// addresses. */
function inline(text: string, keyBase = ''): ReactNode[] {
	const out: ReactNode[] = [];
	const pattern = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|\*(?!\s)([\s\S]+?)\*|(?<![\w])_(?!\s)([\s\S]+?)_(?![\w])|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|\n/g;
	let last = 0;
	let n = 0;
	for (const m of text.matchAll(pattern)) {
		if (m.index > last) {
			out.push(text.slice(last, m.index));
		}
		const key = `${keyBase}-${n++}`;
		if (m[1]) {
			out.push(<Box key={key} component="code" sx={inlineCode}>{m[2]}</Box>);
		} else if (m[3] ?? m[4]) {
			out.push(<strong key={key}>{inline(m[3] ?? m[4], key)}</strong>);
		} else if (m[5]) {
			out.push(<s key={key}>{inline(m[5], key)}</s>);
		} else if (m[6] ?? m[7]) {
			out.push(<em key={key}>{inline(m[6] ?? m[7], key)}</em>);
		} else if (m[8]) {
			out.push(safeLink(m[9], inline(m[8], key), key));
		} else if (m[10]) {
			out.push(safeLink(m[10], m[10], key));
		} else {
			out.push(<br key={key} />);
		}
		last = m.index + m[0].length;
	}
	if (last < text.length) {
		out.push(text.slice(last));
	}
	return out;
}

/** Only http(s) and mailto links become links; anything else (javascript:, data:) stays text. */
function safeLink(href: string, children: ReactNode, key: string): ReactNode {
	if (!/^(https?:|mailto:)/i.test(href)) {
		return <Fragment key={key}>{children}</Fragment>;
	}
	return <Link key={key} href={href} target="_blank" rel="noopener noreferrer nofollow">{children}</Link>;
}

const inlineCode = { fontFamily: monoFont, fontSize: '0.88em', px: 0.6, py: 0.15, borderRadius: 1, bgcolor: 'rgba(255,255,255,0.08)', wordBreak: 'break-word' };

function CodeBlock({ lang, text }: { lang: string; text: string }) {
	const [copied, setCopied] = useState(false);
	const copy = async () => {
		await navigator.clipboard.writeText(text).catch(() => { });
		setCopied(true);
		setTimeout(() => setCopied(false), 1500);
	};
	return (
		<Box sx={{ my: 1.5, borderRadius: 2, border: 1, borderColor: 'divider', overflow: 'hidden', bgcolor: 'rgba(0,0,0,0.35)' }}>
			<Box sx={{ display: 'flex', alignItems: 'center', px: 1.5, py: 0.25, bgcolor: 'rgba(255,255,255,0.04)', borderBottom: 1, borderColor: 'divider' }}>
				<Box component="span" sx={{ flex: 1, fontSize: 12, color: 'text.secondary', fontFamily: monoFont }}>{lang || 'code'}</Box>
				<Tooltip title={copied ? 'Copied' : 'Copy code'}>
					<IconButton size="small" onClick={copy} aria-label="Copy code">{copied ? <CheckIcon fontSize="inherit" /> : <CopyIcon fontSize="inherit" />}</IconButton>
				</Tooltip>
			</Box>
			<Box component="pre" sx={{ m: 0, p: 1.5, overflowX: 'auto', fontFamily: monoFont, fontSize: 13.5, lineHeight: 1.55 }}>
				<code>{text}</code>
			</Box>
		</Box>
	);
}

function renderBlock(block: Block, key: number): ReactNode {
	switch (block.kind) {
		case 'code':
			return <CodeBlock key={key} lang={block.lang} text={block.text} />;
		case 'heading': {
			const sizes = [22, 19, 17, 15.5, 15, 15];
			return <Box key={key} component={`h${Math.min(block.level + 1, 6)}` as 'h2'} sx={{ fontSize: sizes[block.level - 1], fontWeight: 700, mt: 2.25, mb: 1 }}>{inline(block.text, `h${key}`)}</Box>;
		}
		case 'list':
			return (
				<Box key={key} component={block.ordered ? 'ol' : 'ul'} start={block.ordered ? block.start : undefined} sx={{ my: 1, pl: 3.25, '& li': { my: 0.5 } }}>
					{block.items.map((item, i) => <li key={i}>{inline(item, `l${key}-${i}`)}</li>)}
				</Box>
			);
		case 'quote':
			return <Box key={key} component="blockquote" sx={{ my: 1.5, mx: 0, pl: 2, borderLeft: 3, borderColor: 'primary.main', color: 'text.secondary' }}><Markdown text={block.text} /></Box>;
		case 'table':
			return (
				<Box key={key} sx={{ my: 1.5, overflowX: 'auto' }}>
					<Box component="table" sx={{ borderCollapse: 'collapse', fontSize: 14, '& th, & td': { border: 1, borderColor: 'divider', px: 1.25, py: 0.75, textAlign: 'left', verticalAlign: 'top' }, '& th': { bgcolor: 'rgba(255,255,255,0.05)', fontWeight: 650 } }}>
						<thead><tr>{block.head.map((c, i) => <th key={i}>{inline(c, `t${key}h${i}`)}</th>)}</tr></thead>
						<tbody>{block.rows.map((row, r) => <tr key={r}>{block.head.map((_, c) => <td key={c}>{inline(row[c] ?? '', `t${key}r${r}c${c}`)}</td>)}</tr>)}</tbody>
					</Box>
				</Box>
			);
		case 'rule':
			return <Box key={key} component="hr" sx={{ my: 2, border: 0, borderTop: 1, borderColor: 'divider' }} />;
		default:
			return <Box key={key} component="p" sx={{ my: 1 }}>{inline(block.text, `p${key}`)}</Box>;
	}
}

/** Markdown text as React elements. */
export function Markdown({ text }: { text: string }) {
	return <Box sx={{ lineHeight: 1.65, wordBreak: 'break-word', '& > :first-of-type': { mt: 0 }, '& > :last-child': { mb: 0 } }}>{parseBlocks(text).map(renderBlock)}</Box>;
}
