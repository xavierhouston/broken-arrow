import type { NextConfig } from 'next';

/**
 * The Nexora API server as a Next.js app: the web pages (src/app, src/web) and the API (src/app route handlers, which
 * hand requests to src/server/api.ts). scripts/start.mjs runs the standalone build on NEXORA_API_HOST:NEXORA_API_PORT.
 */
const nextConfig: NextConfig = {
	// A self-contained server in .next/standalone: runs with Node alone, no npm install, so it works offline and in Docker.
	output: 'standalone',
	// Model answers stream token by token (server-sent events); compressing would hold them back.
	compress: false,
	poweredByHeader: false,
	// mysql2 stays a package in .next/standalone/node_modules, so the account commands (src/server/cli.ts) find it too.
	serverExternalPackages: ['mysql2'],
	// Never ship the accounts database, the extension file or the old sources with the build (or into a Docker image).
	outputFileTracingExcludes: { '*': ['data/**', 'web/**', 'test/**', '*.zip'], 'next-server': ['data/**'] },
	// The extension calls /v1/chat/completions, /auth/token… exactly; trailing slashes are trimmed by the API, not redirected.
	skipTrailingSlashRedirect: true,
	async headers() {
		const security = [
			{ key: 'x-content-type-options', value: 'nosniff' },
			{ key: 'referrer-policy', value: 'no-referrer' },
			{ key: 'x-frame-options', value: 'DENY' },
		];
		return [{ source: '/:path*', headers: security }];
	},
};

export default nextConfig;
