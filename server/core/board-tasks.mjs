/**
 * Advisory private-board tasks (docs/api.md: Boards). A claim belongs to a durable owner, an agent or an exact role
 * binding (run, role, session, bound-at), never to a bearer handle or a process: it survives a resume or a credential
 * rotation and ends with the agent or the binding. The hub's own tasks, attempts and deliveries are never changed here.
 */
import { fail, ACTIVE_RUN, pathsOverlap } from './board-common.mjs';

export const ownerKey = owner => owner.kind === 'agent'
  ? JSON.stringify(['agent', owner.agentId])
  : JSON.stringify(['role', owner.runId, owner.role, owner.sessionId, owner.boundAt]);

/** Resolve a current principal to the binding identity that can survive credential rotation. */
export function claimOwnerOf(board, who) {
  if (!who) throw fail(401, 'handle_required', 'claiming or completing a board task requires a current session handle; the owner may release a claim');
  if (who.agentId) return { kind: 'agent', agentId: who.agentId };
  const binding = board.db.runSessions(who.runId).findLast(b => b.role === who.role && b.sessionId === who.sessionId && b.unboundAt == null);
  if (!binding) throw fail(403, 'role_reassigned', 'this role no longer has an open session binding');
  return { kind: 'role', runId: binding.runId, role: binding.role, sessionId: binding.sessionId, boundAt: binding.boundAt };
}

export function claimOwnerLive(board, owner, sc) {
  if (!owner || board.closedReason(sc)) return false;
  if (owner.kind === 'agent') {
    const agent = board.agents.agent(owner.agentId);
    return sc.scope === 'tree' && !!agent && board.agents.live(agent) && board.treeRootOf(agent) === sc.scopeId;
  }
  if (owner.kind !== 'role' || sc.scope !== 'run' || !board.canUseRunScope(owner, sc.scopeId)) return false;
  const row = board.db.runRow(owner.runId);
  const run = board.run(owner.runId);
  if (!row || row.deleted_at != null || !ACTIVE_RUN.includes(run?.status || row.status)) return false;
  return board.db.runSessions(owner.runId).some(b => b.role === owner.role && b.sessionId === owner.sessionId && b.boundAt === owner.boundAt && b.unboundAt == null);
}

/**
 * Release the claims of holders that are gone (an ended agent, a closed binding, a retracted task) before a reader sees
 * or a worker claims an open task. Reads first; a write transaction opens only when something is stale, and each release
 * is conditional on the holder it saw, so a claim that changed meanwhile is left alone.
 */
export function cleanup(board, sc) {
  if (sc.scope === 'shared') return 0;
  const stale = board.db.boardClaimedPosts(sc.scope, sc.scopeId).filter((task) => task.retractedAt || !claimOwnerLive(board, task.claimOwner, sc) || task.claimedBy !== ownerKey(task.claimOwner));
  if (!stale.length) return 0;
  return board.db.tx(() => stale.reduce((released, task) => released + Number(board.db.releaseBoardClaim(task.id, task.claimedBy)), 0));
}

/** Managed experiment tasks add assignment, dependency and path exclusion checks to the atomic claim. */
function cooperativeClaim(board, who, task) {
  const run = task.scope === 'run' && board.run(task.scopeId);
  if (!run?.flow?.collaboration) return;
  const child = board.run(who?.runId), parent = board.cooperativeParent(who);
  const tasks = run.collaboration?.tasks || [], meta = tasks.find(t => t.postId === task.id);
  if (!meta || parent?.id !== run.id || child.collaborationStage !== 'workers') throw fail(409, 'managed_tasks', 'Only active cooperative workers can claim planned tasks');
  if (meta.assignee && meta.assignee !== child.parentRole) throw fail(409, 'task_assignment', `Task ${meta.id} is assigned to ${meta.assignee}`);
  const unfinished = meta.dependsOn.filter(id => {
    const dep = tasks.find(t => t.id === id), post = dep && board.db.boardPost(dep.postId);
    return !post || post.retractedAt || post.state !== 'done';
  });
  if (unfinished.length) throw fail(409, 'task_dependencies', `Finish dependencies first: ${unfinished.join(', ')}`);
  const conflict = board.db.boardClaimedPosts(task.scope, task.scopeId).find(other => other.id !== task.id && meta.paths.some(p => other.paths.some(q => pathsOverlap(p, q))));
  if (conflict) throw fail(409, 'path_claimed', `Overlapping files are owned by task ${conflict.id}`, { postId: conflict.id });
}

/** Atomically claim, release, or finish one task. Only release is available without a handle. */
export function claim(board, principal, id, body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || (body.release !== undefined && typeof body.release !== 'boolean')
    || (body.done !== undefined && typeof body.done !== 'boolean') || (body.release && body.done)) {
    throw fail(400, 'invalid_arguments', 'release and done must be booleans, and cannot both be true');
  }
  const who = principal ? board.identity.revalidate(principal) : null;
  let task = board.db.boardPost(id);
  if (!task) throw fail(404, 'unknown_post', `unknown post ${id}`, { postId: id });
  board.authorize(who, task);
  if (task.kind !== 'task' || task.scope === 'shared') throw fail(400, 'not_task', `post ${id} is not a private-board task`);
  const owner = !who && body.release ? null : claimOwnerOf(board, who);
  const key = owner ? ownerKey(owner) : null;
  // Cleanup commits even when a subsequent claim is refused on a closed board.
  cleanup(board, task);
  board.assertOpen(task);
  let replayed = false;
  board.db.tx(() => {
    task = board.db.boardPost(id);
    if (task.retractedAt || task.state === 'dropped') throw fail(409, 'task_closed', `task ${id} is closed`, { postId: id });
    if (task.state === 'done') {
      if (body.done && key && task.doneBy === key) { replayed = true; return; }
      throw fail(409, 'task_closed', `task ${id} is done`, { postId: id });
    }
    if (body.release) {
      if (task.state === 'open' && !task.claimedBy) { replayed = true; return; }
      if (who && task.claimedBy !== key) throw fail(403, 'not_holder', `task ${id} is held by another participant`, { postId: id, claimedBy: task.claimedBy, claimOwner: task.claimOwner });
      if (!board.db.releaseBoardClaim(id, task.claimedBy)) throw fail(403, 'not_holder', `task ${id} is not held by this participant`, { postId: id });
    } else if (body.done) {
      if (!board.db.finishBoardClaim(id, key, owner, board.now())) throw fail(403, 'not_holder', `task ${id} is not held by this participant`, { postId: id });
    } else {
      cooperativeClaim(board, who, task);
      if (!board.db.claimBoardPost(id, key, owner, board.now())) {
        task = board.db.boardPost(id);
        if (task.state === 'claimed' && task.claimedBy === key) replayed = true;
        else if (task.state === 'claimed') throw fail(409, 'already_claimed', `task ${id} is held by another participant`, { postId: id, claimedBy: task.claimedBy, claimOwner: task.claimOwner });
        else throw fail(409, 'task_closed', `task ${id} is closed`, { postId: id });
      }
    }
  });
  return { post: board.full(board.db.boardPost(id)), replayed };
}

/** A result can finish only a referenced task in its exact board, held by this current participant.
 * Called inside the result insertion transaction, so neither half can commit without the other. */
export function finishTask(board, post, principal) {
  if (post.kind !== 'result' || post.scope === 'shared' || !principal) return 0;
  const who = board.identity.revalidate(principal);
  const owner = claimOwnerOf(board, who), key = ownerKey(owner);
  if (!claimOwnerLive(board, owner, post)) return 0;
  let finished = 0;
  for (const id of new Set(post.evidence.filter(e => e.type === 'post').map(e => e.id))) {
    const task = board.db.boardPost(id);
    if (!task || task.kind !== 'task' || task.scope !== post.scope || task.scopeId !== post.scopeId) continue;
    finished += Number(board.db.finishBoardClaim(id, key, owner, board.now()));
  }
  return finished;
}

/** Called within agent stop/failure/terminal-exit transactions. An attempt resume keeps the owner. */
export function releaseClaimsOfAgent(board, agentId, _reason) {
  return board.db.releaseBoardClaimsOfHolder(ownerKey({ kind: 'agent', agentId }));
}
