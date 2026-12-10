# Nexora for VS Code

An AI coding agent for VS Code, with chats in editor tabs and a sessions panel in the side bar. It uses an Nexora model server, either your team's or one on your own PC, so your code goes only to that server and never to a third party.

Nexora reads and searches your workspace, edits files after showing you the diff, and runs commands with your permission.

## Install and connect

1. Get `nexora.vsix` from your administrator, then install it: in VS Code, open the Extensions view, click **···** and choose **Install from VSIX…**. Or run `code --install-extension nexora.vsix`.
2. Press **Ctrl+Shift+P** and run **Nexora: Connect to Server**. Enter the server address (e.g. `https://nexora.example.com`) and choose **Sign in with your Nexora account**.
3. Your browser opens. Sign in, or create an account, and click **Authorize**. The browser hands you back to VS Code. If it doesn't, copy the code the page shows and run **Nexora: Enter Sign-In Code**.

VS Code keeps the sign-in in its secret storage. The **Account & Usage** section of the Nexora panel shows your account, your plan and how much of its limits you've used, with **Upgrade plan…**, **Manage account**, **Admin console** (for admins) and **Sign out**. A plan you ask for changes when an administrator approves it. An API key from your administrator still works: choose **Use an API key** when connecting.

For a server on your own PC, start it as described in [../server/README.md](../server/README.md). The default address is `http://127.0.0.1:8679`.

## Build

```
npm install
npm run package                 # builds nexora.vsix
code --install-extension nexora.vsix
```

For development, open this folder in VS Code and press F5, or run `code --extensionDevelopmentPath=<this folder>`.

## Using it

Click the Nexora icon in the activity bar. The panel has two sections:

- **Server & Usage**: whether the server is up and which model it runs (**View details** for the engine, runtime and uptime), how full the current chat's context window is, tokens generated in the current 5-hour and 7-day windows, and the speed of the last response. The model is local, so there are no limits. To see the windows as bars, set a budget with `nexora.usageLimits.fiveHourTokens` and `nexora.usageLimits.weeklyTokens`.
- **Session Manager**: your conversations in this workspace.
  - **New session** opens a chat in an editor tab.
  - Click a conversation to open it, or to bring its tab forward if it is already open.
  - The dot shows its state: hollow means saved, filled means open in a tab, pulsing means Nexora is working in it. **Active** counts the ones working; click it to show only open sessions.
  - Filter, search, and **New group** to sort conversations into groups. Drag conversations onto a group.
  - Right-click a conversation to rename, ungroup or delete it.

Chats open in editor tabs: from **New session**, the Nexora button at the top right of any editor, `/tab`, **Ctrl+Alt+Shift+A**, or **Ctrl+Alt+A** (goes to the chat you used last). Each tab is its own conversation. Several can be open at once; if two are working at the same time, the model server answers them one after the other. Files opened from a tab open in another editor group, so the chat stays visible. Tabs that are open when VS Code closes come back with their conversation. In a chat tab, the clock button in the editor title bar shows past conversations.

| | |
|---|---|
| **Enter** / **Shift+Enter** | Send (or queue, while Nexora works) / new line |
| **@** | Add a file to the message, e.g. `@src/app.ts` or `@src/app.ts#L10-40` |
| **Ctrl+Alt+K** | Add the editor selection to the message |
| **/** | Commands: `/new`, `/clear`, `/plan`, `/ask`, `/auto`, `/yolo`, `/history`, `/tab`, `/memory` |
| **Shift+Tab** | Switch mode |
| **Esc** | Stop Nexora, or decline an approval prompt |
| **↑** | Edit queued messages, or the previous message |

You can keep typing while Nexora works. **Enter** queues the message, and it is shown above the input box. Nexora reads queued messages at its next step: after the tools it is running finish, or when it would otherwise end its turn. To redirect Nexora without interrupting it, just queue a message. Click **×** to remove a queued message, or press **↑** in the empty input box to take the queued messages back for editing. **Esc** stops Nexora and puts the queued messages back in the input box instead of sending them.

The chip under the input shows the open file or the selected lines, which Nexora sees with your message. Click the chip to leave it out.

### Modes

| Mode | File edits | Commands |
|---|---|---|
| Ask before edits | Each edit is shown in the chat and in a diff editor, and waits for your answer | Asks first |
| Edit automatically | Applied without asking | Asks first |
| Plan mode | Not available: Nexora only reads, then proposes a plan | Not available |
| Auto mode | Applied without asking, except risky ones | Run without asking, except risky ones |

In auto mode a safety check still stops Nexora before risky actions, and the approval card says why. Risky actions include deleting files recursively or by force, `git push`, `reset --hard` and other history rewrites, publishing and deploying, `sudo` and system changes, global installs, piping downloads into a shell, sending data over the network, touching `.env` files or SSH keys, and writing outside the workspace. Edits ask first when they touch `.git/`, `.env` files, `.vscode/` or CI workflows. The check matches patterns in the command line. It is a guard rail, not a sandbox.

When Nexora asks for permission, answer with **1** (yes), **2** (yes, don't ask again in this chat) or **3** / **Esc** (no). After a no, Nexora stops and waits for you to say what to do instead.

### How Nexora works through a task

For a task with several steps, Nexora first reads the code, then writes a task list that appears in the chat as a checklist. It ticks off each task as it goes and runs the build or tests to check its work. It keeps going until every task is done, and stops early only if it needs something from you or you decline an action. If the model stops with tasks still open, Nexora sends it back to work, up to 3 times per message. In plan mode, Nexora can write the task list but does not carry it out.

Edits go through VS Code's editor, so **Ctrl+Z** undoes them.

Edits show their changed lines in the chat. Click a command's result line to see the command and its full output.

### Memory

Nexora remembers things between conversations. As it works, it saves facts worth keeping: who you are and how you like to work, corrections you gave it and approaches you confirmed, project decisions and constraints the code doesn't show, and links to outside resources. Every new conversation starts with what it remembers, so you don't have to repeat yourself. To have Nexora keep something, tell it "remember …". To have it drop something, tell it "forget …".

It doesn't save what the code or git history already record, the progress of the current task, or secrets. A save shows in the chat as a **Remember** line. Saves need no approval, and Nexora can save in plan mode too.

Each memory is a small Markdown file. The files live in VS Code's storage for the extension, one folder per workspace, not in your project. `MEMORY.md` in that folder lists them all. Open it with `/memory` or **Nexora: Open Memory**, then edit or delete the files to change what Nexora remembers. Turn memory off with `nexora.memory.enabled`.

### Saved sessions

Every conversation is saved as a file, one JSON file per session, in VS Code's storage for the extension, with a folder per workspace (on Windows `%APPDATA%\Code\User\globalStorage\nexora.nexora\sessions\<workspace>-<hash>\`). **Nexora: Reveal Saved Sessions Folder** opens it. Nexora saves after every reply and every tool result, not only when it finishes. Each save goes to a temporary file first and then replaces the old one, so a crash never leaves a broken file. Conversations from older versions are moved into files on first start.

If VS Code, Windows or the computer goes down while Nexora is working, nothing is lost. On the next start, the tabs come back with their conversations. Nexora marks the step it was in as interrupted, and asks whether to **Continue**: it then picks up where it stopped, with its task list. Or send "continue" in the chat yourself. Nexora doesn't carry on by itself after a restart, because it could be running commands while you're away.

Open past conversations from the Session Manager, or with the clock button in a chat tab's title bar. Nexora keeps the 200 most recent per workspace.

## Settings

| Setting | Default | |
|---|---|---|
| `nexora.serverUrl` | `http://127.0.0.1:8679` | API server. Set it with **Nexora: Connect to Server** |
| `nexora.model` | server default | Also selectable at the bottom of the panel |
| `nexora.temperature` | 0.2 | |
| `nexora.maxSteps` | 50 | Most model calls per message |
| `nexora.autoApproveEdits` | false | Start in "Edit automatically" mode |
| `nexora.autoApproveCommands` | false | Run commands without asking |
| `nexora.commandTimeoutSeconds` | 120 | |
| `nexora.memory.enabled` | true | Remember facts between conversations (see **Memory**) |
| `nexora.usageLimits.fiveHourTokens`, `nexora.usageLimits.weeklyTokens` | 0 | Optional budgets, shown as bars under Server & Usage |
| `nexora.updates.autoCheck` | true | Check the server for a newer version every half hour |
| `nexora.updates.autoInstall` | true | Install a newer version without asking, then offer the reload that starts it |

The API key is not a setting: **Nexora: Connect to Server** keeps it in VS Code's secret storage. A key left in the old `nexora.apiKey` setting is moved there on start-up.

## Development

```
npm run build        # bundle to dist/
npm run watch
npm run typecheck
npm test             # unit tests (no server needed)
npm run test:e2e     # runs the agent in VS Code against the real server
```

| File | |
|---|---|
| `src/extension.ts` | Activation, commands, status bar |
| `src/chatView.ts` | The panel: webview, approvals and diffs, @-mentions, saved conversations |
| `src/agent.ts` | Agent loop: model call → tool calls → repeat |
| `src/tools.ts` | list_files, read_file, search, edit_file, write_file, run_command, todo_write, memory_write, memory_read, memory_delete |
| `src/client.ts`, `src/sse.ts` | API server client and stream parsing |
| `src/history.ts` | Keeps the conversation inside the model's context window |
| `src/sessionStore.ts` | Saved sessions: one file per conversation, repaired after an interrupted shutdown |
| `src/memory.ts` | Persistent memory: memory files, the MEMORY.md index, the memory section of the system prompt |
| `webview/` | Panel UI |
