import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
	title: 'Nexora',
	icons: { icon: { url: '/static/favicon.png', type: 'image/png' }, apple: '/static/apple-touch-icon.png' },
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1, colorScheme: 'light dark' };

/**
 * The shell of every page. The pages draw themselves in the browser (src/web), styled by MUI, whose styles carry the
 * nonce of this page load (set by src/proxy.ts); <meta name="csp-nonce"> hands it to MUI's style cache.
 */
export default async function RootLayout({ children }: { children: ReactNode }) {
	const nonce = (await headers()).get('x-nonce') ?? '';
	return (
		<html lang="en">
			<head>
				<meta name="csp-nonce" content={nonce} />
			</head>
			<body>
				{children}
				<noscript>Nexora needs JavaScript.</noscript>
			</body>
		</html>
	);
}
