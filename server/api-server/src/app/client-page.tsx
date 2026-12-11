'use client';

import dynamic from 'next/dynamic';

/**
 * The pages run in the browser only, as before: they read the address, the CSP nonce and the user's settings as they
 * start, and their data comes from the API. Each page's code loads on its own.
 */
const pages = {
	landing: dynamic(() => import('@/web/landing'), { ssr: false }),
	login: dynamic(() => import('@/web/login'), { ssr: false }),
	account: dynamic(() => import('@/web/account'), { ssr: false }),
	admin: dynamic(() => import('@/web/admin'), { ssr: false }),
	chat: dynamic(() => import('@/web/chat'), { ssr: false }),
};

export type PageName = keyof typeof pages;

export default function ClientPage({ page }: { page: PageName }) {
	const Page = pages[page];
	return <Page />;
}
