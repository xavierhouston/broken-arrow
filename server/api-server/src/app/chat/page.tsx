import type { Metadata } from 'next';
import ClientPage from '../client-page';

export const metadata: Metadata = { title: 'Chat · Arrow' };

/** The web chat (src/web/chat.tsx). */
export default function Page() {
	return <ClientPage page="chat" />;
}
