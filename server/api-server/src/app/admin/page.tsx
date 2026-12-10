import type { Metadata } from 'next';
import ClientPage from '../client-page';

export const metadata: Metadata = { title: 'Admin console · Nexora' };

/** The admin console (src/web/admin.tsx). */
export default function Page() {
	return <ClientPage page="admin" />;
}
