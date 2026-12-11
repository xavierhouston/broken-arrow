// The shapes of the API's answers that the pages use. They mirror src/server/store.ts and src/server/api.ts (kept
// as a copy here so no server code ends up in the browser's bundle).

export type Role = 'user' | 'admin';
export type UserStatus = 'active' | 'disabled';
export type RequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface User {
	id: number;
	email: string;
	name: string;
	role: Role;
	status: UserStatus;
	planId: string | null;
	planExpiresAt: number | null;
	createdAt: number;
	lastSeenAt: number | null;
}

/** A user in the admin console's list: with their last week's use and the plan they are on now. */
export interface AdminUser extends User {
	weekOutputTokens: number;
	weekPromptTokens: number;
	weekRequests: number;
	effectivePlanId: string | null;
}

export interface Plan {
	id: string;
	name: string;
	description: string;
	price: string;
	/** null: no limit. */
	fiveHourTokens: number | null;
	weeklyTokens: number | null;
	sort: number;
	isDefault: boolean;
	active: boolean;
}

/** A plan as the public landing page sees it. */
export type PublicPlan = Pick<Plan, 'id' | 'name' | 'description' | 'price' | 'fiveHourTokens' | 'weeklyTokens' | 'isDefault'>;

/** A plan in the admin console, with how many users are on it. */
export interface AdminPlan extends Plan {
	users: number;
}

export interface Session {
	id: number;
	kind: 'web' | 'vscode' | 'token';
	label: string;
	createdAt: number;
	lastUsedAt: number;
	/** null: never. */
	expiresAt: number | null;
	/** API tokens: whether it can be copied again (with the password). */
	copyable?: boolean;
	/** The session this page is using. */
	current?: boolean;
}

/** GET /api/me/tokens: the user's API tokens, how many they may have, and the lifetimes on offer (days; 0: none). */
export interface TokenList {
	tokens: Session[];
	max: number;
	days: number[];
}

export interface SubscriptionRequest {
	id: number;
	userId: number;
	email: string;
	name: string;
	planId: string;
	planName: string;
	currentPlanId: string | null;
	note: string;
	months: number | null;
	status: RequestStatus;
	adminNote: string;
	createdAt: number;
	decidedAt: number | null;
	decidedBy: string | null;
	expiresAt: number | null;
}

/** One rolling window of a plan: what was used in it and its limit. */
export interface UsageWindow {
	promptTokens: number;
	outputTokens: number;
	requests: number;
	oldest: number | null;
	limit: number | null;
	resetsAt: number | null;
}

export interface UsageDay {
	start: number;
	promptTokens: number;
	outputTokens: number;
	requests: number;
	users: number;
}

export interface ExtensionInfo {
	url: string;
	size: number;
	updatedAt: number;
	/** The extension's version in the file, or null when the server cannot read it. */
	version: string | null;
	id: string | null;
}

/** GET /api/me: the signed-in user's account. */
export interface Account {
	user: User;
	plan: Plan | undefined;
	subscribed: boolean;
	planExpiresAt: number | null;
	usage: { fiveHour: UsageWindow; weekly: UsageWindow };
	pendingRequest: SubscriptionRequest | null;
	plans: Plan[];
	billingNote: string;
	extension: ExtensionInfo | null;
	registration?: 'open' | 'closed';
}

/** GET /api/public. */
export interface PublicInfo {
	plans: PublicPlan[];
	registration: 'open' | 'closed';
	extension: ExtensionInfo | null;
}

export interface AuditEntry {
	id: number;
	t: number;
	actor: string;
	action: string;
	detail: string;
}

// --- The AI server, as the admin console's Model server tab sees it -------------------------------

export interface GpuReading {
	index: number;
	name: string;
	utilization: number | null;
	memoryUsedMb: number;
	memoryTotalMb: number;
	temperatureC: number | null;
	powerW: number | null;
}

export interface HistoryPoint {
	t: number;
	cpu: number | null;
	mem: number | null;
	gpu: number | null;
	vram: number | null;
	temp: number | null;
	tps: number | null;
	active: number;
}

export interface WatchdogSettings {
	enabled: boolean;
	restartOnCrash: boolean;
	minTokensPerSecond: number | null;
	slowWindowMinutes: number;
	slowMinRequests: number;
	stallSeconds: number | null;
	unresponsiveChecks: number;
	checkSeconds: number;
	maxGpuTempC: number | null;
	resumeGpuTempC: number;
	cooldownMinutes: number;
	maxRestartsPerHour: number;
}

export interface WatchdogEvent {
	t: number;
	kind: string;
	reason: string;
}

export interface WatchdogState {
	status: string;
	settings: WatchdogSettings;
	problems?: string[];
	events?: WatchdogEvent[];
	restartsLastHour: number;
	lastCheckAt: number | null;
}

/** GET /api/admin/ai/metrics. */
export interface Metrics {
	unreachable?: boolean;
	error?: string;
	time: number;
	engine?: {
		state: string;
		model: string | null;
		error: string | null;
		stopped: { by: string; at: number; reason: string } | null;
		readyAt: number | null;
		loadSeconds: number | null;
		restarts: number;
		activeRequests: number;
		runtime?: string;
		defaultModel?: string;
		maxLoadedModels?: number | null;
		memoryBudgetBytes?: number;
	};
	/** One per loaded model, the one used last first. */
	engines?: {
		model: string | null;
		state: string;
		port: number;
		error: string | null;
		readyAt: number | null;
		loadSeconds: number | null;
		activeRequests: number;
		lastUsedAt: number | null;
		memoryBytes: number | null;
	}[];
	system: {
		cpuPercent: number | null;
		cpuCount: number;
		memTotalBytes: number;
		memUsedBytes: number;
		gpus?: GpuReading[];
		gpuError: string | null;
	};
	performance: {
		tokensPerSecond: number | null;
		promptPerSecond: number | null;
		requests: number;
		active: number;
		errors: number;
		medianDurationMs: number | null;
		outputTokens: number;
		promptTokens: number;
	};
	history: HistoryPoint[];
	watchdog: WatchdogState;
	usage?: UsageDay | null;
}

/** GET /api/admin/ai/server: the AI server process, through its supervisor. */
export interface PowerStatus {
	supervisor: boolean;
	error?: string;
	state?: string;
	pid?: number | null;
	startedAt?: number | null;
	lines?: string[];
	lastExit?: { at: number; code: number | null; signal: string | null } | null;
	turnedOff?: { by?: string; at?: number; reason?: string } | null;
}

/** GET /api/admin/models. */
export interface ModelList {
	error?: string;
	data?: {
		id: string;
		nexora?: { context_size?: number; size_bytes?: number; default?: boolean; loaded?: boolean };
	}[];
}
