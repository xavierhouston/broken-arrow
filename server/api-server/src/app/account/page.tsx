import type { Metadata } from 'next';
import ClientPage from '../client-page';

export const metadata: Metadata = { title: 'Account · Nexora' };

/** The customer portal (src/web/account.tsx). */
export default function Page() {
	return <ClientPage page="account" />;
}
