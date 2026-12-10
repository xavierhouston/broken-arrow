/** Messages between the extension and the side bar sections (Server & Usage, Session Manager). */

/** saved: only in history. open: shown in a tab. running: Nexora is working in it. */
export type SessionState = 'saved' | 'open' | 'running';

export interface SessionRow {
	readonly id: string;
	readonly title: string;
	readonly updated: number;
	readonly group?: string;
	readonly state: SessionState;
}

export interface GroupRow {
	readonly id: string;
	readonly name: string;
	readonly collapsed?: boolean;
}

export interface UsageBar {
	readonly label: string;
	/** Main figure, e.g. "12.4k tokens". */
	readonly value: string;
	/** 0–1, or undefined for no bar. */
	readonly fraction?: number;
	readonly caption?: string;
}

/** How the panel signs in: an account (signed in or not), an API key, or a server without sign-in. */
export interface AccountState {
	readonly state: 'signedIn' | 'signedOut' | 'signingIn' | 'apiKey' | 'open';
	readonly email?: string;
	readonly name?: string;
	readonly isAdmin?: boolean;
	readonly plan?: string;
	/** e.g. "Ends Jan 5" or "Default plan". */
	readonly planCaption?: string;
	/** A plan request waiting for an admin, e.g. "Pro". */
	readonly pendingPlan?: string;
}

export interface UsageState {
	readonly account: AccountState;
	readonly server: {
		readonly ok: boolean;
		readonly text: string;
		readonly url: string;
		/** Offer the Connect to Server button. */
		readonly needsConnect?: boolean;
		readonly needsSignIn?: boolean;
		readonly details: readonly [string, string][];
	};
	readonly bars: readonly UsageBar[];
	/** The extension's version, e.g. "0.1.1". */
	readonly version: string;
}

export type ToSidebar =
	| { type: 'sessions'; sessions: SessionRow[]; groups: GroupRow[]; focusedId?: string }
	| { type: 'usage'; usage: UsageState };

export type FromSidebar =
	| { type: 'ready' }
	| { type: 'newSession'; group?: string }
	| { type: 'openSession'; id: string }
	| { type: 'renameSession'; id: string }
	| { type: 'deleteSession'; id: string }
	| { type: 'moveSession'; id: string; group?: string }
	| { type: 'newGroup' }
	| { type: 'renameGroup'; id: string }
	| { type: 'deleteGroup'; id: string }
	| { type: 'toggleGroup'; id: string }
	| { type: 'refresh' }
	| { type: 'connect' }
	| { type: 'signIn' }
	| { type: 'signOut' }
	| { type: 'enterCode' }
	| { type: 'cancelSignIn' }
	| { type: 'upgrade' }
	| { type: 'manageAccount' }
	| { type: 'openAdmin' };
