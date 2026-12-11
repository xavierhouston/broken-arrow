import type { Metadata } from 'next';
import ClientPage from '../client-page';

export const metadata: Metadata = { title: 'Sign in · Arrow' };

/** Sign in, and the browser half of VS Code's sign-in (src/web/login.tsx). */
export default function Page() {
	return <ClientPage page="login" />;
}
