/**
 * Where a saved conversation lives, and what it takes to get the next message into it. Pure: no hub, no I/O.
 *
 * Four facts stay apart, because a conversation outlives its process:
 *   identity      the provider's session id, never a name or a folder;
 *   interface     the app the conversation belongs to, and the one seen last when that is another;
 *   activity      whether a process is working on it now;
 *   reachability  how the next message gets in.
 *
 * A conversation that belongs to a desktop app or an IDE is reopened there: no terminal command is offered for
 * one and the hub never continues one through a CLI. A conversation whose app the hub never saw is not guessed
 * from its provider.
 */

const DESKTOP = {
  claude: { id: 'claude-desktop', kind: 'desktop', label: 'Claude Desktop' },
  codex: { id: 'codex-desktop', kind: 'desktop', label: 'ChatGPT app' },
};
const TERMINAL = { id: 'terminal', kind: 'terminal', label: 'terminal' };
const UNKNOWN = { id: 'unknown', kind: 'unknown', label: 'app not seen yet' };
const ide = (label) => ({ id: 'ide', kind: 'ide', label });
const capital = (t) => t.replace(/^./, (c) => c.toUpperCase());

/**
 * As much of an id as tells conversations apart on a screen; it addresses none. A version 7 id, which every Codex thread
 * has, begins with the time it was made: eight characters are the same for about a minute, thirteen for a millisecond.
 */
export const shortId = (s) => {
  const id = String(s?.sessionId || s?.id || '').replace(/^\w+:/, '');
  return id.slice(0, /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(id) ? 13 : 8);
};
export const titleOf = (s) => (s?.name ? s.name : `${s?.project || 'Session'} ${shortId(s)}`.trim());

/** The app one recorded origin value names (Claude's entrypoint, Codex's originator), or null for a value that names none. */
export function appOf(agent, value) {
  const v = String(value || '').toLowerCase();
  if (!v) return null;
  if (v.includes('desktop')) return DESKTOP[agent] || { id: 'desktop', kind: 'desktop', label: 'desktop app' };
  if (v.includes('vscode')) return ide('VS Code');
  if (v.includes('jetbrains')) return ide('JetBrains IDE');
  if (/^(cli|sdk-cli|codex[_-](exec|tui|cli_rs))$/.test(v)) return TERMINAL;
  return null;
}

/** The app a hub launch asked for, when the conversation itself never named one. */
function launchedApp(s) {
  const p = String(s?.launch?.provider || '');
  if (p === 'claude-desktop' || p === 'codex-app') return DESKTOP[s.agent] || { id: 'desktop', kind: 'desktop', label: 'desktop app' };
  return /-cli$/.test(p) ? TERMINAL : null;
}

/**
 * What one observation (a hook's environment, a registry entry) proves about a desktop home: the entrypoint and
 * host session id to keep, or null. Only the session's own entrypoint proves one. A host session id is the desktop
 * app's record of the conversation, kept as supporting evidence beside it: alone it proves nothing, because a CLI
 * started inside the app's shell, or by a hub that runs there, inherits it from the environment.
 */
export function desktopEvidence(agent, { entrypoint = null, hostSessionId = null } = {}) {
  return appOf(agent, entrypoint)?.kind === 'desktop' ? { entrypoint, hostSessionId: hostSessionId || null } : null;
}

/**
 * The app a conversation belongs to: { id, kind: desktop | terminal | ide | unknown, label, lastSeen }.
 * `s.desktop` is the evidence the hub kept the first time the conversation showed a desktop home; a later
 * terminal attempt changes `s.entrypoint` (the interface seen last) and never that. `lastSeen` is set when the
 * two differ. A conversation this hub's own CLI launch started (`s.hubStarted`, or a `*-cli` launch) is a terminal
 * one even when its process inherited a desktop environment. One that named no app itself takes the app its
 * launch asked for.
 */
export function interfaceOf(s) {
  if (!s) return { ...UNKNOWN, lastSeen: null };
  const seen = appOf(s.agent, s.entrypoint) || appOf(s.agent, s.originator);
  if (s.desktop) {
    const home = DESKTOP[s.agent] || { id: 'desktop', kind: 'desktop', label: 'desktop app' };
    return { ...home, lastSeen: seen && seen.id !== home.id ? seen : null };
  }
  // Started by this hub's own CLI launch: a terminal conversation, whatever environment that process inherited.
  const launched = launchedApp(s);
  if (s.hubStarted || launched?.kind === 'terminal') return { ...TERMINAL, lastSeen: null };
  if (seen) return { ...seen, lastSeen: null };
  if (launched) return { ...launched, lastSeen: null };
  // An origin the table does not know is still named, never turned into a terminal.
  const named = String(s.originator || s.entrypoint || '').trim();
  return { ...UNKNOWN, ...(named ? { label: named } : {}), lastSeen: null };
}

/** A conversation of a desktop app that was opened in a terminal last. */
export const inTerminal = (s) => { const app = interfaceOf(s); return app.kind === 'desktop' && app.lastSeen?.kind === 'terminal'; };

/** Only these may be continued by a command the hub runs or prints. */
export const cliResumable = (s) => { const k = interfaceOf(s).kind; return k !== 'desktop' && k !== 'ide'; };

/** The command that continues this conversation in a terminal, or null for an agent without one. */
export function terminalCommand(agent, id) {
  const bare = String(id || '').replace(/^\w+:/, '');
  if (!bare) return null;
  return agent === 'claude' ? `claude --resume ${bare}` : agent === 'codex' ? `codex resume ${bare}` : null;
}

/** An address verified to reopen exactly this conversation. A link that starts a new chat is never one. */
export function openUrlOf(s) {
  const url = String(s?.openUrl || '');
  return /^(claude|codex):\/\/\S+$/.test(url) && !/^(claude:\/\/code\/new|codex:\/\/threads\/new)\b/.test(url) ? url : null;
}

/**
 * How an ended conversation comes back:
 *   short     a few words ("reopen in Claude Desktop");
 *   text      what to do, naming the conversation;
 *   wake      what to do when opening it is not enough (null where the command itself takes a turn);
 *   command   a terminal command: only where a terminal is where it ran, or might be (`commandNote`);
 *   open      a verified address of this exact conversation, or null.
 */
export function recoveryOf(s) {
  const app = interfaceOf(s);
  const name = `"${titleOf(s)}"`;
  const id = shortId(s);
  const wake = 'If a waiting message does not arrive once it is open, send it any message: opening alone may not wake it.';
  if (app.kind === 'desktop') return { app, short: `reopen in ${app.label}`, text: `Open ${name} (${id}) in the ${app.label} sidebar.`, wake, command: null, commandNote: null, open: openUrlOf(s) };
  if (app.kind === 'ide') return { app, short: `reopen in ${app.label}`, text: `Open ${name} (${id}) again in ${app.label}.`, wake, command: null, commandNote: null, open: openUrlOf(s) };
  const command = terminalCommand(s?.agent, s?.sessionId || s?.id);
  if (app.kind === 'terminal') return { app, short: 'resume in a terminal', text: `Resume ${name} (${id}) in a terminal.`, wake: null, command, commandNote: null, open: null };
  return { app, short: 'reopen where it ran', text: `Open ${name} (${id}) again in the app where you started it. The hub has not seen which one that is.`, wake, command, commandNote: 'only if it ran in a terminal', open: openUrlOf(s) };
}

export function activityOf(s) {
  if (!s || s.status === 'ended') return 'ended';
  if (s.attention) return 'needs-input';
  return s.status === 'working' ? 'working' : 'idle';
}

/**
 * What happens to a message sent to this session now: { key, label, next, command, open }.
 *   key    now | busy | queue | turn | reopen | muted | flow | worker | uncertain;
 *   label  a few words;
 *   next   what has to happen before it is delivered (null when nothing has to).
 * `live` is what only the hub knows: { held, mailbox, run: { id, role } | null, worker: { id, coordinator } | null,
 * identity: { state, note }, behindQueue }. `flow`, `worker`, `uncertain` and a desktop conversation open in a terminal hold
 * back messages from other sessions only; the flow's own instructions, a coordinator's messages to its worker and the
 * owner's notes still go at a turn boundary.
 */
export function reachOf(s, live = {}) {
  // Forgotten by the owner, or never reported: nothing is sent anywhere, and nothing revives it but its own hooks.
  if (!s) return { key: 'reopen', label: 'Not known to the hub', next: 'The hub does not list this conversation: it was forgotten or has not reported yet. A message for it waits and goes to it when that conversation reports under this id again: open it where it ran and send it any message.', command: null, open: null };
  const r = recoveryOf(s);
  // The command that continues a terminal conversation is the same while it runs and after it ended.
  const none = { command: r.command, open: null };
  const muted = s.muted ? 'Unmute it: deliveries wait while it is muted.' : null;
  if (s.status === 'ended') {
    const bound = live.run ? `Flow run ${live.run.id} waits for it${live.run.role ? ` as ${live.run.role}` : ''}.` : null;
    // An ended conversation always says how it comes back, whatever else holds its messages.
    const doubt = live.identity?.state === 'uncertain' ? live.identity.note : null;
    return { key: 'reopen', label: r.app.kind === 'unknown' || doubt ? 'Waiting for the original session' : capital(r.short), next: [r.text, r.wake, doubt, bound, muted].filter(Boolean).join(' '), command: r.command, open: r.open };
  }
  if (live.identity?.state === 'uncertain') return { key: 'uncertain', label: 'Waiting for the original session', next: live.identity.note, ...none };
  if (muted) return { key: 'muted', label: 'Muted', next: muted, ...none };
  if (live.run) return { key: 'flow', label: `Busy in flow run ${live.run.id}`, next: `It takes part in flow run ${live.run.id}${live.run.role ? ` as ${live.run.role}` : ''}. A message from another session waits until that run ends; the run's own instructions and your notes still go at its turn boundaries.`, ...none };
  if (live.worker) return { key: 'worker', label: 'Working for its coordinator', next: `It is worker ${live.worker.id} of ${live.worker.coordinator}. A request from another session is refused while it is: its coordinator reaches it with agenthub_agent_send, and your notes still go at its turn boundaries.`, ...none };
  if (inTerminal(s)) return { key: 'reopen', label: capital(r.short), next: `It was opened in a terminal last. A message from another session waits until it is open in ${r.app.label} again. ${r.text} ${r.wake}`, command: r.command, open: r.open };
  if (live.held) return { key: 'now', label: 'Reachable now', next: null, ...none };
  // Codex holds a message from another session that no turn has started with (hub.codexQueueHoldsLinks). The hub
  // cannot ask Codex whether that entry is still there, so the wait says how it ends either way.
  const behind = live.behindQueue ? 'A message from another session waits behind one Codex already holds, and goes with the turn that starts with that one. If Codex never runs it (it was removed there, or its turn began while the hub was down), the newer message goes once this thread has ended a turn and started another: send the thread a message in Codex.' : null;
  if (s.attention) return { key: 'busy', label: 'Waiting for your input', next: 'Answer it in the conversation. A message waits until its current turn ends.', ...none };
  if (s.status === 'working') return { key: 'busy', label: 'Queued behind its current turn', next: behind || 'Nothing to do: it gets the message when its current turn ends.', ...none };
  if (live.mailbox) return { key: 'now', label: 'Reachable now', next: null, ...none };
  if (s.agent === 'codex') return { key: 'queue', label: 'Through the Codex queue', next: behind || 'It starts when Codex runs the thread\'s next turn.', ...none };
  const app = interfaceOf(s);
  const where = app.kind === 'desktop' || app.kind === 'ide' ? ` in ${app.label}` : '';
  return { key: 'turn', label: 'Needs a turn', next: `Send any message in "${titleOf(s)}"${where}: it is open, but nothing is listening for deliveries.`, ...none };
}

/** The four facts of one session, as the hub publishes them (docs/api.md: Sessions). */
export function describe(s, live = {}) {
  return { app: interfaceOf(s), activity: activityOf(s), reach: reachOf(s, live), identity: live.identity || { state: 'confirmed', note: null } };
}
