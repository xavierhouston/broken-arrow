/**
 * The check behind auto mode: decides which actions still need the user even though auto mode is on.
 * It looks for actions that are hard to undo, reach outside the workspace, or send data away.
 * Anything it does not flag runs without asking. It is a guard rail, not a sandbox.
 */

export interface Risk {
	/** Why the action needs the user, shown in the approval card, e.g. "deletes files recursively". */
	readonly reason: string;
}

/** remote: the rule does not apply when every address in the command is this machine, e.g. testing a local server. */
const rules: { pattern: RegExp; reason: string; remote?: boolean }[] = [
	// Deleting
	{ pattern: /\brm\b[^|;&\n]*\s(-\w*[rR]\w*\b|--recursive)/, reason: 'deletes files recursively' },
	{ pattern: /\brm\b[^|;&\n]*\s(-\w*f\w*\b|--force)/, reason: 'force-deletes files' },
	{ pattern: /\b(Remove-Item|ri|rd|rmdir|del|erase)\b[^|;&\n]*\s-(Recurse|r)\b/i, reason: 'deletes files recursively' },
	{ pattern: /\b(rmdir|rd)\s+\/s\b/i, reason: 'deletes a folder and everything in it' },
	{ pattern: /\b(del|erase)\s+(\/\w\s+)*\/[sq]\b/i, reason: 'deletes files in bulk' },
	{ pattern: /\bfind\b[^|;&\n]*\s-delete\b/, reason: 'deletes the files it finds' },
	{ pattern: /\b(mkfs(\.\w+)?|diskpart|fdisk|Format-Volume|Clear-Disk)\b|\bformat\s+[a-z]:/i, reason: 'can erase a disk' },
	{ pattern: /\bdd\b[^|;&\n]*\bof=/, reason: 'writes raw data to a device or file' },
	// Git history and remotes
	{ pattern: /\bgit\s+push\b/, reason: 'pushes to a remote repository' },
	{ pattern: /\bgit\s+reset\b[^|;&\n]*--hard\b/, reason: 'discards uncommitted changes' },
	{ pattern: /\bgit\s+clean\b[^|;&\n]*-\w*f/, reason: 'deletes untracked files' },
	{ pattern: /\bgit\s+(checkout|restore)\b[^|;&\n]*(\s--\s|\s\.\s*$|\s\.$)/, reason: 'discards uncommitted changes' },
	{ pattern: /\bgit\s+branch\b[^|;&\n]*\s-D\b/, reason: 'force-deletes a branch' },
	{ pattern: /\bgit\s+(rebase|filter-branch|filter-repo)\b/, reason: 'rewrites git history' },
	{ pattern: /\bgit\s+stash\s+(drop|clear)\b/, reason: 'deletes stashed changes' },
	// Publishing and deploying
	{ pattern: /\b(npm|pnpm|yarn)\s+publish\b|\bvsce\s+publish\b|\btwine\s+upload\b|\bcargo\s+publish\b|\bgem\s+push\b|\bdotnet\s+nuget\s+push\b/, reason: 'publishes a package' },
	{ pattern: /\bdocker\s+(push|system\s+prune|volume\s+(rm|prune))\b|\bdocker\s+compose\b[^|;&\n]*\bdown\b[^|;&\n]*\s-v\b/, reason: 'changes shared images or deletes Docker data' },
	{ pattern: /\b(kubectl|helm)\s+(apply|delete|install|upgrade|uninstall|rollout)\b|\bterraform\s+(apply|destroy)\b/, reason: 'changes deployed infrastructure' },
	{ pattern: /\bgh\s+(pr\s+(create|merge|close)|release\s+create|repo\s+(create|delete))\b/, reason: 'acts on GitHub' },
	// Privilege and the system
	{ pattern: /(^|[\s;&|(])(sudo|su|doas|runas)\s/, reason: 'runs as another user' },
	{ pattern: /Start-Process\b[^|;&\n]*-Verb\s+RunAs/i, reason: 'runs as administrator' },
	{ pattern: /\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b/i, reason: 'shuts down or restarts the computer' },
	{ pattern: /\b(reg\s+(add|delete|import)|Set-ItemProperty\b[^|;&\n]*HK(LM|CU)|New-ItemProperty|Remove-ItemProperty)\b/i, reason: 'changes the Windows registry' },
	{ pattern: /\b(setx|Set-ExecutionPolicy|bcdedit|netsh|sc\s+(create|delete|config)|schtasks\s+\/create|crontab\s+-r?)\b/i, reason: 'changes system settings' },
	{ pattern: /\bchmod\b[^|;&\n]*(-R|777)|\bchown\b[^|;&\n]*-R|\bicacls\b|\btakeown\b/i, reason: 'changes file permissions' },
	{ pattern: /\b(kill|pkill|killall|taskkill|Stop-Process)\b/i, reason: 'stops running processes' },
	// Installing globally
	{ pattern: /\b(npm|pnpm)\s+(i|install|add)\b[^|;&\n]*\s(-g|--global)\b|\byarn\s+global\s+add\b/, reason: 'installs a package for the whole system' },
	{ pattern: /\b(apt|apt-get|yum|dnf|pacman|brew|choco|winget|scoop)\s+(install|remove|uninstall|upgrade|purge)\b/i, reason: 'installs or removes system software' },
	// Running downloaded code, sending data away
	{ pattern: /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^;&\n]*\|\s*(sh|bash|zsh|python\d?|node|iex|Invoke-Expression)\b/i, reason: 'runs code downloaded from the internet' },
	{ pattern: /\b(iex|Invoke-Expression)\b/i, reason: 'runs code built from a string' },
	{ pattern: /\bcurl\b[^|;&\n]*\s(-d|--data\S*|-F|--form|-T|--upload-file|-X\s*(POST|PUT|PATCH|DELETE))\b/i, reason: 'sends data over the network', remote: true },
	{ pattern: /\b(Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^|;&\n]*-Method\s+(Post|Put|Patch|Delete)\b/i, reason: 'sends data over the network', remote: true },
	{ pattern: /\b(scp|rsync|ftp|sftp|ssh)\s/, reason: 'connects to another machine' },
	// Secrets
	{ pattern: /(^|[\s/\\'"])(\.env(?!\.(example|sample|template)\b)(\.[\w.-]+)?|id_rsa|id_ed25519|\.npmrc|\.netrc|\.pypirc|credentials(\.json)?)(?=$|[\s'"])|[\s'"~/\\]\.(aws|ssh|gnupg)([/\\]|$)/i, reason: 'touches secrets or credentials' },
];

/** Returns why the command needs the user, or undefined when auto mode may run it. */
export function commandRisk(command: string): Risk | undefined {
	for (const rule of rules) {
		if (rule.pattern.test(command) && !(rule.remote && onlyLocalAddresses(command))) {
			return { reason: rule.reason };
		}
	}
	if (/(^|[^<>\d&])>>?\s*['"]?([a-z]:[\\/]|\/(?!dev\/null)|~|\\\\|\.\.[\\/])/i.test(command)) {
		return { reason: 'writes to a file outside the workspace' };
	}
	return undefined;
}

const localHost = /^(localhost|[\w.-]+\.localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|host\.docker\.internal)$/i;

/** True when the command talks only to this machine: it names addresses, and every one is local. */
export function onlyLocalAddresses(command: string): boolean {
	const hosts = [...command.matchAll(/\b(?:https?|wss?):\/\/(\[[^\]]+\]|[^/:\s'"`]+)/gi)].map(m => m[1]);
	if (hosts.length === 0) {
		// curl also takes an address without a scheme, e.g. localhost:8080/api.
		return /(^|[\s'"])(localhost|127\.0\.0\.1)(:\d+)?([/\s'"]|$)/i.test(command)
			&& !/(^|[\s'"])[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?\//i.test(command);
	}
	return hosts.every(host => localHost.test(host));
}

/** Returns why the edit needs the user, or undefined when auto mode may make it. file: workspace-relative. */
export function editRisk(file: string): Risk | undefined {
	const parts = file.replace(/\\/g, '/').toLowerCase().split('/');
	const name = parts[parts.length - 1];
	if (parts.includes('.git')) {
		return { reason: 'changes the git repository itself' };
	}
	if (/^\.env(\..+)?$/.test(name) && !/\.(example|sample|template)$/.test(name) || /^(id_rsa|id_ed25519|\.npmrc|\.netrc|\.pypirc|credentials\.json)$/.test(name)) {
		return { reason: 'changes a file with secrets' };
	}
	if (parts.includes('.vscode') || parts.includes('.github') && parts.includes('workflows') || parts.includes('.husky')) {
		return { reason: 'changes editor settings, hooks or CI that can run code' };
	}
	return undefined;
}

/** True when the command line chains several commands, so a "don't ask again" for its first one does not cover it all. */
export function isCompound(command: string): boolean {
	return /&&|\|\||;|\||`|\$\(/.test(command);
}

/**
 * What a "don't ask again" for a command covers, as shown to the user: the program and subcommand,
 * e.g. "npm test". A leading variable assignment ("$job = ", "FOO=1 ") is skipped.
 */
export function commandPrefix(command: string): string {
	const body = command.trim()
		.replace(/^\$[\w:]+\s*=\s*/, '')
		.replace(/^(\w+=\S*\s+)+/, '');
	return body.split(/\s+/).slice(0, 2).join(' ');
}

/** "Don't ask again" for a command covers the same program and subcommand, e.g. "npm test". */
export function commandKey(command: string): string {
	return commandPrefix(command).toLowerCase();
}
