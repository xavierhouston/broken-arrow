import type { Metadata } from 'next';
import ClientPage from '../client-page';

export const metadata: Metadata = { title: 'Sign in · Nexora' };

/** Creating an account: the sign-in page in its sign-up mode (src/web/login.tsx). */
export default function Page() {
	return <ClientPage page="login" />;
}
