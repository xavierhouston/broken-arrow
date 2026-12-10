import type { Metadata } from 'next';
import ClientPage from './client-page';

export const metadata: Metadata = {
	title: 'Nexora · AI coding agent for VS Code',
	description: 'Nexora is an AI coding agent for VS Code. It reads your code, edits files and runs commands on your machine.',
};

/** The public landing page (src/web/landing.tsx). */
export default function Page() {
	return <ClientPage page="landing" />;
}
