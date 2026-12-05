import Fastify from 'fastify';
import { getLogger } from '../logging/appLogger.js';

const log = getLogger('bot-api');

import { getOrCreateSession, bumpGuildPlanTokens, playbackFor, resolveGuildSessionEntry } from '../playback/sessions.js';
import { recommendHooks } from './recommendHooks.js';
import { findSessionInChannel, joinFreeBot } from './botPool.js';
import { resolveWebPermission } from './webPermission.js';
import {
  getGuildSettings,
  setAutoplayMode,
  setPersonalize,
  getCommandPermissions,
  setDefaultCommandPermission,
  setUserCommandPermission,
  setCommandVisibility,
  resolveCommandPermission,
  resolveAdminRoleId,
} from '../shared/settings.js';
import { getEffectiveCommandVisibility, isMatrixManagedCommand } from './permissions.js';


const AUTOPLAY_MODES = new Set(['off', 'auto', 'recommend']);

const DEFAULT_BOT_API_PORT = 8787;
const LOOPBACK_HOST = '127.0.0.1';

// Strip matrix-excluded commands (e.g. adminrole) from persisted permission
// maps before handing them to the admin UI. New writes are already rejected by
// requireKnownCommand, but older guild-settings.json rows can still contain
// those keys — leaving them in the response would re-surface them in the panel
// even though commands[] no longer lists them.
function filterManagedCommandPermissions({ defaults, overrides }) {
  const filteredDefaults = Object.fromEntries(
    Object.entries(defaults).filter(([name]) => isMatrixManagedCommand(name))
  );
  const filteredOverrides = {};
  for (const [userId, commandMap] of Object.entries(overrides)) {
    if (!commandMap || typeof commandMap !== 'object') continue;
    const filtered = Object.fromEntries(
      Object.entries(commandMap).filter(([name]) => isMatrixManagedCommand(name))
    );
    if (Object.keys(filtered).length > 0) filteredOverrides[userId] = filtered;
  }
  return { defaults: filteredDefaults, overrides: filteredOverrides };
}

function parsePort(value) {
  const port = Number.parseInt(value ?? String(DEFAULT_BOT_API_PORT), 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid BOT_API_PORT: ${value}`);
  }
  return port;
}

function getBearerToken(request) {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return null;
  return token;
}

// sessionKey names the bot session (bot + guild) whose playback is shown;
// guild-level settings are reported from guildId either way.
function serializeSession(playback, guildId, sessionKey) {
  // autoplayMode/personalize are guild-level settings, not session state, so
  // they're reported even when the bot isn't currently in a VC for the guild.
  const settings = guildId ? getGuildSettings(guildId) : {};
  const autoplaySettings = { autoplayMode: settings.autoplayMode ?? 'off', personalize: settings.personalize ?? false };
  const state = sessionKey ? playback.getState(sessionKey) : { active: false };
  if (!state.active) return { active: false, ...autoplaySettings };
  return {
    active: true,
    current: state.current,
    upcoming: state.upcoming,
    playerStatus: state.status,
    loopMode: state.loopMode,
    ...autoplaySettings,
  };
}

async function fetchMember(client, guildId, userId) {
  const guild = await client.guilds.fetch(guildId);
  const member = await guild.members.fetch(userId);
  return { guild, member };
}

// The session a Web caller addresses: the bot in their VC, else the guild's
// first session (which the VC check then rejects unless they're an admin).
function resolveMemberSessionEntry(sessions, guildId, member) {
  return resolveGuildSessionEntry(sessions, guildId, member?.voice?.channelId ?? null);
}

// target (optional) pins the permission check to the session the caller is
// about to mutate, so authorization and mutation always see the same bot.
async function resolvePermission({ client, sessions, guildId, userId, adminRoleId, member = null, target }) {
  const effectiveAdminRoleId = resolveAdminRoleId(guildId, adminRoleId);
  if (!member) ({ member } = await fetchMember(client, guildId, userId));
  const session = target !== undefined ? target?.session : resolveMemberSessionEntry(sessions, guildId, member)?.session;
  return resolveWebPermission({
    member,
    session,
    adminRoleId: effectiveAdminRoleId,
  });
}

// The session a Web enqueue (import / saved playlist) lands on, matching
// POST /import/:guildId/enqueue: in a VC, only the bot already in that VC;
// otherwise the guild's session the caller addresses. A caller in a VC with
// no bot yet is allowed, since the enqueue starts a new session there with a
// free bot (or answers no_free_bot) instead of touching another VC's bot.
function resolveEnqueueTarget(sessions, guildId, member) {
  const channelId = member?.voice?.channelId ?? null;
  return channelId ? findSessionInChannel(sessions, guildId, channelId) : resolveMemberSessionEntry(sessions, guildId, member);
}

async function resolveEnqueuePermission({ client, sessions, guildId, userId, adminRoleId }) {
  const { member } = await fetchMember(client, guildId, userId);
  const target = resolveEnqueueTarget(sessions, guildId, member);
  if (!target && member?.voice?.channelId) {
    const extended = resolveWebPermission({ member, session: null, adminRoleId: resolveAdminRoleId(guildId, adminRoleId) }).extended;
    return { basic: true, extended, allowed: true, reason: null };
  }
  return resolvePermission({ client, sessions, guildId, userId, adminRoleId, member, target: target ?? null });
}

// Mirrors permissions.js#checkCommandAllowed's decision (admin-role bypass,
// then the per-user/default allow-deny matrix) but as a plain boolean check
// with no interaction to reply on. Enforced directly by every mutating
// endpoint below (not just exposed via GET /command-permission for the web
// dashboard's own pre-checks) so a command denial can't be bypassed by any
// caller of this API, present or future, regardless of what the web layer
// remembers to check. member can be passed in to reuse an already-fetched
// one instead of triggering a second REST lookup for the same user.
async function resolveCommandAllowed({ client, guildId, userId, command, adminRoleId, member }) {
  const effectiveAdminRoleId = resolveAdminRoleId(guildId, adminRoleId);
  if (!member) {
    ({ member } = await fetchMember(client, guildId, userId));
  }
  if (effectiveAdminRoleId && member.roles.cache.has(effectiveAdminRoleId)) return true;
  return resolveCommandPermission(guildId, userId, command) !== 'deny';
}

function requireBodyUserId(request, reply) {
  const userId = request.body?.userId;
  if (typeof userId !== 'string' || userId.length === 0) {
    reply.code(400).send({ error: 'userId_required' });
    return null;
  }
  return userId;
}

// Returns { target: { key, session }, member } for the session the caller
// addresses (the bot in their VC, else the guild's first), or replies 404.
async function requireSession({ client, sessions, guildId, userId, reply }) {
  if (!resolveGuildSessionEntry(sessions, guildId, null)) {
    reply.code(404).send({ error: 'session_not_found' });
    return null;
  }
  const { member } = await fetchMember(client, guildId, userId);
  const target = resolveMemberSessionEntry(sessions, guildId, member);
  if (!target) {
    reply.code(404).send({ error: 'session_not_found' });
    return null;
  }
  return { target, member };
}

// command is optional: when given, this also enforces the per-command
// allow/deny matrix (same one Discord slash commands go through), so a
// denied command can't be reached via any HTTP action that maps to it.
async function requireAllowed({ client, sessions, guildId, userId, adminRoleId, reply, command, member = null, target }) {
  const permission = await resolvePermission({ client, sessions, guildId, userId, adminRoleId, member, target });
  if (!permission.allowed) {
    reply.code(403).send({ error: 'forbidden', permission });
    return null;
  }
  if (command && !(await resolveCommandAllowed({ client, guildId, userId, command, adminRoleId, member }))) {
    reply.code(403).send({ error: 'forbidden', reason: 'command_denied' });
    return null;
  }
  return permission;
}

// Admin-only endpoints (command permission matrix, reply visibility) always
// re-verify the caller has the guild's admin role, never the weaker
// basic (in-VC) permission that requireAllowed accepts.
async function requireAdmin({ client, sessions, guildId, userId, adminRoleId, reply }) {
  const permission = await resolvePermission({ client, sessions, guildId, userId, adminRoleId });
  if (!permission.extended) {
    reply.code(403).send({ error: 'forbidden', permission });
    return null;
  }
  return permission;
}

function requireAdminUserId(request, reply) {
  const adminUserId = request.body?.adminUserId ?? request.query?.adminUserId;
  if (typeof adminUserId !== 'string' || adminUserId.length === 0) {
    reply.code(400).send({ error: 'adminUserId_required' });
    return null;
  }
  return adminUserId;
}

async function enqueueTracks(playback, guildId, sessionKey, tracks) {
  await playback.enqueue(sessionKey, tracks);
  return {
    enqueuedCount: tracks.length,
    matchedCount: tracks.length,
    failedCount: 0,
    state: serializeSession(playback, guildId, sessionKey),
  };
}

export function buildBotApi({
  client,
  sessions,
  token = process.env.BOT_API_TOKEN,
  adminRoleId = process.env.ADMIN_ROLE_ID,
  getOrCreateSessionFn = getOrCreateSession,
  commandNames = [],
} = {}) {
  if (!client) throw new Error('buildBotApi requires client');
  if (!sessions) throw new Error('buildBotApi requires sessions');

  // Drop privileged setup commands (e.g. adminrole) so they never appear in
  // the permission/visibility admin UI and cannot be denied via the matrix.
  const managedCommandNames = commandNames.filter(isMatrixManagedCommand);

  // All live player/queue operations go through the in-process playback
  // facade — routes never touch session.player / session.queue directly.
  const playback = playbackFor(sessions);
  const guildSessionKey = (guildId) => resolveGuildSessionEntry(sessions, guildId, null)?.key ?? null;

  const app = Fastify({ logger: false });

  app.addHook('onRequest', async (request, reply) => {
    request.startedAt = process.hrtime.bigint();
    if (request.url === '/healthz') return;
    if (!token || getBearerToken(request) !== token) {
      log.warn({ event: 'botapi.auth_rejected', method: request.method, route: request.routeOptions?.url }, '未認可の Bot API 呼び出し');
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });

  app.addHook('onResponse', async (request, reply) => {
    if (request.url === '/healthz') return;
    const status = reply.statusCode;
    const durationMs = Math.round(Number(process.hrtime.bigint() - request.startedAt) / 1e6);
    // Successful polling is frequent; keep it at debug and surface failures.
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'debug';
    log[level]({ event: 'botapi.request', method: request.method, route: request.routeOptions?.url, status, durationMs });
  });

  app.addHook('onError', async (request, _reply, err) => {
    log.error({ event: 'botapi.request_error', method: request.method, route: request.routeOptions?.url, err });
  });

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/state/:guildId', async (request) => {
    const { guildId } = request.params;
    const userId = typeof request.query?.userId === 'string' && request.query.userId ? request.query.userId : null;
    if (!userId) return serializeSession(playback, guildId, guildSessionKey(guildId));
    // Same target as /control and /queue resolve for this user, so the
    // dashboard shows (and indexes into) the queue its edits will change.
    const member = await fetchMember(client, guildId, userId).then((r) => r.member).catch(() => null);
    const key = member ? resolveMemberSessionEntry(sessions, guildId, member)?.key ?? null : guildSessionKey(guildId);
    return serializeSession(playback, guildId, key);
  });

  app.get('/permission', async (request, reply) => {
    const { guildId, userId } = request.query;
    if (typeof guildId !== 'string' || typeof userId !== 'string') {
      reply.code(400).send({ error: 'guildId_and_userId_required' });
      return;
    }
    if (request.query.intent === 'enqueue') {
      return resolveEnqueuePermission({ client, sessions, guildId, userId, adminRoleId });
    }
    return resolvePermission({ client, sessions, guildId, userId, adminRoleId });
  });

  app.get('/command-permission', async (request, reply) => {
    const { guildId, userId, command } = request.query;
    if (typeof guildId !== 'string' || typeof userId !== 'string' || typeof command !== 'string') {
      reply.code(400).send({ error: 'guildId_userId_and_command_required' });
      return;
    }
    const allowed = await resolveCommandAllowed({ client, guildId, userId, command, adminRoleId });
    return { allowed };
  });

  app.post('/control/:guildId/:action', async (request, reply) => {
    const userId = requireBodyUserId(request, reply);
    if (!userId) return;
    const guildId = request.params.guildId;
    const action = request.params.action;

    // autoplayMode/personalize are guild-level settings, not playback state,
    // so they must be configurable even when the bot has no active session
    // for the guild (unlike every other action below, which mutates a live
    // player/queue and therefore requires one).
    if (action === 'autoplay') {
      const permission = await requireAllowed({ client, sessions, guildId, userId, adminRoleId, reply, command: 'autoplay' });
      if (!permission) return;
      const { mode, personalize } = request.body ?? {};
      if (mode !== undefined) {
        if (!AUTOPLAY_MODES.has(mode)) {
          reply.code(400).send({ error: 'invalid_autoplay_mode' });
          return;
        }
        await setAutoplayMode(guildId, mode);
      }
      if (personalize !== undefined) {
        await setPersonalize(guildId, personalize === true);
      }
      // Queue-exhaustion planning already in flight read the old settings
      // before its first await; invalidate it so it can't act on values the
      // user just changed from the dashboard.
      bumpGuildPlanTokens(sessions, guildId);
      return { ok: true, state: serializeSession(playback, guildId, guildSessionKey(guildId)) };
    }

    const resolved = await requireSession({ client, sessions, guildId, userId, reply });
    if (!resolved) return;
    const { target, member } = resolved;
    const permission = await requireAllowed({ client, sessions, guildId, userId, adminRoleId, reply, command: action, member, target });
    if (!permission) return;

    switch (action) {
      case 'pause':
        return { ok: playback.pause(target.key), state: serializeSession(playback, guildId, target.key) };
      case 'resume':
        return { ok: playback.resume(target.key), state: serializeSession(playback, guildId, target.key) };
      case 'skip':
        await playback.skip(target.key);
        return { ok: true, state: serializeSession(playback, guildId, target.key) };
      case 'stop':
        // playback.stop's onStop hook mirrors commands/stop.js: it
        // invalidates in-flight autoplay planning and drops pending
        // recommendation prompts, so a stale continuation can't undo it.
        await playback.stop(target.key);
        return { ok: true, state: serializeSession(playback, guildId, target.key) };
      default:
        reply.code(404).send({ error: 'unknown_action' });
    }
  });

  app.post('/queue/:guildId/:action', async (request, reply) => {
    const userId = requireBodyUserId(request, reply);
    if (!userId) return;
    const guildId = request.params.guildId;
    const resolved = await requireSession({ client, sessions, guildId, userId, reply });
    if (!resolved) return;
    const { target, member } = resolved;
    const action = request.params.action;
    const permission = await requireAllowed({ client, sessions, guildId, userId, adminRoleId, reply, command: 'queue', member, target });
    if (!permission) return;

    if (action === 'remove') {
      const index = Number.parseInt(String(request.body?.index), 10);
      const ok = playback.removeUpcoming(target.key, index);
      return { ok, state: serializeSession(playback, guildId, target.key) };
    }
    if (action === 'move') {
      const fromIndex = Number.parseInt(String(request.body?.fromIndex), 10);
      const toIndex = Number.parseInt(String(request.body?.toIndex), 10);
      const ok = playback.moveUpcoming(target.key, fromIndex, toIndex);
      return { ok, state: serializeSession(playback, guildId, target.key) };
    }
    reply.code(404).send({ error: 'unknown_action' });
  });

  app.post('/import/:guildId/enqueue', async (request, reply) => {
    const userId = requireBodyUserId(request, reply);
    if (!userId) return;
    const guildId = request.params.guildId;
    const tracks = request.body?.tracks;
    if (!Array.isArray(tracks)) {
      reply.code(400).send({ error: 'tracks_required' });
      return;
    }

    const { guild, member } = await fetchMember(client, guildId, userId);
    // In a VC: the bot already there, else a new session from a free bot.
    // Not in a VC: the guild's existing session (admins may feed it from
    // anywhere; requireAllowed rejects everyone else).
    const existing = resolveEnqueueTarget(sessions, guildId, member);
    if (existing) {
      const permission = await requireAllowed({ client, sessions, guildId, userId, adminRoleId, reply, command: 'play', member, target: existing });
      if (!permission) return;
      return enqueueTracks(playback, guildId, existing.key, tracks);
    }

    // No live session yet means requireAllowed's VC/admin check above never
    // ran for this branch either — but 'play' being denied must still block
    // starting a brand new session the same way it blocks adding to an
    // existing one. member is reused here (not re-fetched) since it was
    // already looked up just above for the VC-membership check below.
    const allowed = await resolveCommandAllowed({ client, guildId, userId, command: 'play', adminRoleId, member });
    if (!allowed) {
      reply.code(403).send({ error: 'forbidden', reason: 'command_denied' });
      return;
    }
    const channel = member.voice?.channel;
    if (!channel) {
      reply.code(409).send({ error: 'user_not_in_voice' });
      return;
    }

    const session = await joinFreeBot({
      sessions,
      guildId,
      channelId: channel.id,
      fallbackGuild: guild,
      join: (picked) => getOrCreateSessionFn({ botId: picked.botId, guildId, guild: picked.guild ?? guild, textGuild: guild, channel, recommendHooks }),
    });
    if (!session) {
      reply.code(409).send({ error: 'no_free_bot' });
      return;
    }
    return enqueueTracks(playback, guildId, session.key, tracks);
  });

  function requireKnownCommand(command, reply) {
    if (typeof command !== 'string' || !managedCommandNames.includes(command)) {
      reply.code(400).send({ error: 'unknown_command' });
      return false;
    }
    return true;
  }

  app.get('/admin/:guildId/permissions', async (request, reply) => {
    const adminUserId = requireAdminUserId(request, reply);
    if (!adminUserId) return;
    const guildId = request.params.guildId;
    if (!(await requireAdmin({ client, sessions, guildId, userId: adminUserId, adminRoleId, reply }))) return;
    const { defaults, overrides } = filterManagedCommandPermissions(getCommandPermissions(guildId));
    return { commands: managedCommandNames, defaults, overrides };
  });

  app.post('/admin/:guildId/permissions/default', async (request, reply) => {
    const adminUserId = requireAdminUserId(request, reply);
    if (!adminUserId) return;
    const guildId = request.params.guildId;
    if (!(await requireAdmin({ client, sessions, guildId, userId: adminUserId, adminRoleId, reply }))) return;
    const { command, value } = request.body ?? {};
    if (!requireKnownCommand(command, reply)) return;
    if (value !== 'allow' && value !== 'deny') {
      reply.code(400).send({ error: 'invalid_permission_value' });
      return;
    }
    await setDefaultCommandPermission(guildId, command, value);
    return { ok: true };
  });

  app.post('/admin/:guildId/permissions/user', async (request, reply) => {
    const adminUserId = requireAdminUserId(request, reply);
    if (!adminUserId) return;
    const guildId = request.params.guildId;
    if (!(await requireAdmin({ client, sessions, guildId, userId: adminUserId, adminRoleId, reply }))) return;
    const { userId, command, value } = request.body ?? {};
    if (typeof userId !== 'string' || userId.length === 0) {
      reply.code(400).send({ error: 'userId_required' });
      return;
    }
    if (!requireKnownCommand(command, reply)) return;
    if (value !== 'allow' && value !== 'deny' && value !== null) {
      reply.code(400).send({ error: 'invalid_permission_value' });
      return;
    }
    await setUserCommandPermission(guildId, userId, command, value);
    return { ok: true };
  });

  app.get('/admin/:guildId/visibility', async (request, reply) => {
    const adminUserId = requireAdminUserId(request, reply);
    if (!adminUserId) return;
    const guildId = request.params.guildId;
    if (!(await requireAdmin({ client, sessions, guildId, userId: adminUserId, adminRoleId, reply }))) return;
    const visibility = Object.fromEntries(
      managedCommandNames.map((name) => [name, getEffectiveCommandVisibility(guildId, name)])
    );
    return visibility;
  });

  app.post('/admin/:guildId/visibility', async (request, reply) => {
    const adminUserId = requireAdminUserId(request, reply);
    if (!adminUserId) return;
    const guildId = request.params.guildId;
    if (!(await requireAdmin({ client, sessions, guildId, userId: adminUserId, adminRoleId, reply }))) return;
    const { command, value } = request.body ?? {};
    if (!requireKnownCommand(command, reply)) return;
    if (value !== 'public' && value !== 'personal') {
      reply.code(400).send({ error: 'invalid_visibility_value' });
      return;
    }
    await setCommandVisibility(guildId, command, value);
    return { ok: true };
  });

  return app;
}

export async function startBotApi(options) {
  const app = buildBotApi(options);
  const port = parsePort(process.env.BOT_API_PORT);
  await app.listen({ host: LOOPBACK_HOST, port });
  log.info({ event: 'botapi.listening', host: LOOPBACK_HOST, port }, 'Bot API 待受開始');
  return app;
}
