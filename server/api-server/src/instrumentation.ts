/** Runs once when the Next.js server starts, before it answers any request: the API's start-up checks and setup. */
export async function register(): Promise<void> {
	if (process.env.NEXT_RUNTIME === 'nodejs') {
		const { startServer } = await import('./server/runtime.ts');
		await startServer();
	}
}
