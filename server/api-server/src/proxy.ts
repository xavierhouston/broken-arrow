import { type NextRequest, NextResponse } from 'next/server';

/**
 * The web pages' Content Security Policy. Scripts and styles come only from this server, except the ones Next.js and
 * MUI add while the page runs: those carry this response's nonce, which is new for every page load. The layout puts
 * the nonce in <meta name="csp-nonce"> for MUI's style cache; Next.js reads it from the request's CSP header.
 */
export function proxy(request: NextRequest) {
	const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
	const dev = process.env.NODE_ENV === 'development';
	const csp = [
		"default-src 'self'",
		// In development React needs eval for its error overlays, and Next.js adds styles without the nonce.
		`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
		dev ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' 'nonce-${nonce}'`,
		"img-src 'self' data: blob:",
		"font-src 'self' data:",
		"connect-src 'self'",
		"object-src 'none'",
		"frame-ancestors 'none'",
		"base-uri 'none'",
		"form-action 'self'",
	].join('; ');

	const headers = new Headers(request.headers);
	headers.set('x-nonce', nonce);
	headers.set('content-security-policy', csp);
	const response = NextResponse.next({ request: { headers } });
	response.headers.set('content-security-policy', csp);
	response.headers.set('cache-control', 'no-cache');
	return response;
}

export const config = {
	// The pages only: not the API, the model routes, sign-in, downloads or static files.
	matcher: [
		{
			source: '/((?!api/|auth/|v1/|models|infill|health|download/|static/|_next/|favicon).*)',
			missing: [
				{ type: 'header', key: 'next-router-prefetch' },
				{ type: 'header', key: 'purpose', value: 'prefetch' },
			],
		},
	],
};
