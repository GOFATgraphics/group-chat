// Shared helpers for the agent API (Vercel serverless functions).
// Every request acts as the signed-in chat user via their Supabase access
// token, so the same row-level security rules as the web app apply.

import { createHash } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

export const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
export const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY
export const BUCKET = 'chat-files'
export const MAX_FILE_BYTES = 50 * 1024 * 1024
const URL_TTL_SECONDS = 60 * 60

export const usernameToEmail = (username) => `${String(username).trim().toLowerCase()}@chat.local`

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function client(token) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  })
}

// Who is calling? Accepts either
//   - a personal API key ("gck_..."), created in the app or with
//     public.create_api_key(), which never expires until revoked; or
//   - a Supabase access token from POST /api/login.
// Either way the request then runs as that member under the normal
// row-level security rules.
export async function auth(req) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) {
    throw new HttpError(401, 'Missing "Authorization: Bearer <API key>" header. Create a key in the app (People → API keys).')
  }
  if (token.startsWith(API_KEY_PREFIX)) return markActive(await keySession(token))

  let claims
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
  } catch {
    throw new HttpError(401, 'Invalid API key or access token')
  }
  if (!claims.sub) throw new HttpError(401, 'Invalid API key or access token')
  if (claims.exp && claims.exp * 1000 < Date.now()) throw new HttpError(401, 'Access token expired. Call POST /api/refresh.')
  return markActive({ token, userId: claims.sub, sb: client(token) })
}

// ---- online status for API users ------------------------------------------
// The app shows a member online if they have it open or used the API in the
// last couple of minutes (ONLINE_WINDOW_MS = 2 min in src/Chat.jsx); record
// that, at most every 60 s per member — half the window, so an active member
// still shows continuously online, at half the touch_last_seen RPC calls
// (5 Dec 2026 log check: those calls were ~1 in 6 of all REST requests).

const ACTIVE_EVERY_MS = 60_000
const lastTouched = new Map()

export async function markActive(session, { force = false } = {}) {
  const now = Date.now()
  if (force || now - (lastTouched.get(session.userId) ?? 0) > ACTIVE_EVERY_MS) {
    lastTouched.set(session.userId, now)
    const { error } = await session.sb.rpc('touch_last_seen')
    if (error) console.error('touch_last_seen', error.message)
  }
  return session
}

// ---- personal API keys ------------------------------------------------------

export const API_KEY_PREFIX = 'gck_'
const LAST_USED_EVERY_MS = 5 * 60 * 1000

export const hashKey = (key) => createHash('sha256').update(key).digest('hex')

// Service-role client: used only to look up a key's owner and start a
// session for them. All chat reads and writes use that member's session.
export function admin() {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY
  if (!secret) throw new HttpError(500, 'API keys are not enabled on this server: set SUPABASE_SERVICE_ROLE_KEY in Vercel')
  return createClient(SUPABASE_URL, secret, { auth: { persistSession: false, autoRefreshToken: false } })
}

// Why a key didn't work, as precisely as is safe to say (never echoes the
// key back beyond its public 12-character prefix).
const KEY_LENGTH = 47
async function explainBadKey(adm, key, row) {
  if (row?.revoked_at) return 'This API key was revoked. Ask for a new one (People → API keys).'
  const tips = []
  if (/\s/.test(key)) tips.push('it contains a space or line break')
  if (/[^A-Za-z0-9_-]/.test(key.slice(4))) tips.push('it contains characters that keys never have (only letters, digits, - and _)')
  if (key.length !== KEY_LENGTH) tips.push(`it is ${key.length} characters long but keys are ${KEY_LENGTH}`)
  const { data: same } = await adm.from('api_keys').select('id, revoked_at').eq('key_prefix', key.slice(0, 12)).limit(1)
  if (same?.length) {
    tips.push(
      same[0].revoked_at
        ? 'it starts like a key that has been revoked'
        : 'it starts like a real key but the rest is different, so characters were changed or lost when it was copied',
    )
  }
  return (
    `Invalid API key (starts ${key.slice(0, 12)}…)` +
    (tips.length ? `: ${tips.join('; ')}.` : '.') +
    ' Copy the key again exactly (chat apps often drop _ or turn it into italics; paste it inside a code block) or ask for a new one.'
  )
}

// Sessions per key hash, reused while this function instance stays warm.
const keySessions = new Map()

async function keySession(key) {
  const hash = hashKey(key)
  const cached = keySessions.get(hash)

  // Checked on every request, so revoking a key cuts it off immediately.
  const adm = admin()
  const { data: row, error } = await adm
    .from('api_keys')
    .select('id, user_id, revoked_at')
    .eq('key_hash', hash)
    .maybeSingle()
  if (error) throw new HttpError(500, error.message)
  if (!row || row.revoked_at) {
    keySessions.delete(hash)
    throw new HttpError(401, await explainBadKey(adm, key, row))
  }
  if (!cached || Date.now() - cached.usedAt > LAST_USED_EVERY_MS) {
    await adm.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', row.id)
    if (cached) cached.usedAt = Date.now()
  }
  if (cached && cached.expiresAt - 60 > Date.now() / 1000) return cached.session

  // Start a session for the key's owner without their password: generate a
  // one-time sign-in token server-side (nothing is emailed) and redeem it.
  const { data: user, error: userError } = await adm.auth.admin.getUserById(row.user_id)
  if (userError || !user?.user?.email) throw new HttpError(401, 'API key owner no longer exists')
  const { data: link, error: linkError } = await adm.auth.admin.generateLink({ type: 'magiclink', email: user.user.email })
  if (linkError) throw new HttpError(500, `Could not start a session: ${linkError.message}`)
  const { data: otp, error: otpError } = await client().auth.verifyOtp({
    type: 'email',
    token_hash: link.properties.hashed_token,
  })
  if (otpError || !otp.session) throw new HttpError(500, `Could not start a session: ${otpError?.message ?? 'no session'}`)

  const session = { token: otp.session.access_token, userId: row.user_id, sb: client(otp.session.access_token), viaKey: true }
  keySessions.set(hash, { session, expiresAt: otp.session.expires_at, usedAt: Date.now() })
  return session
}

// Wraps a handler with CORS, method routing and uniform JSON errors.
export function route(methods) {
  return async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    res.setHeader('Access-Control-Allow-Methods', [...Object.keys(methods), 'OPTIONS'].join(', '))
    if (req.method === 'OPTIONS') return res.status(204).end()
    const handler = methods[req.method]
    if (!handler) return res.status(405).json({ error: `Method ${req.method} not allowed` })
    try {
      if (!SUPABASE_URL || !SUPABASE_ANON_KEY) throw new HttpError(500, 'Server is missing Supabase environment variables')
      const result = await handler(req, res)
      if (!res.headersSent) res.status(200).json(result ?? { ok: true })
    } catch (err) {
      const status = err.status || 500
      if (status === 500) console.error(err)
      res.status(status).json({ error: err.message || 'Internal error' })
    }
  }
}

// Supabase/PostgREST errors -> HTTP errors with a sensible status.
export function check({ data, error }, notFoundMessage) {
  if (error) {
    const code = error.code || ''
    const status =
      code === 'PGRST301' || /JWT/i.test(error.message) ? 401
        : code === '42501' ? 403
        : code === 'PGRST116' ? 404
        : code.startsWith('23') || code.startsWith('22') ? 400
        : 500
    throw new HttpError(status, status === 404 && notFoundMessage ? notFoundMessage : error.message)
  }
  return data
}

export function body(req) {
  if (req.body && typeof req.body === 'object') return req.body
  if (typeof req.body === 'string' && req.body) {
    try {
      return JSON.parse(req.body)
    } catch {
      throw new HttpError(400, 'Body must be JSON')
    }
  }
  return {}
}

// Username lookups for present(): the id→username list changes rarely, so
// reuse one fetch for 30 s across callers instead of re-selecting the whole
// profiles table on every messages read (5 Dec 2026 log check).
const PROFILES_TTL_MS = 30_000
let profilesCache = { at: 0, rows: null }
async function allProfiles(sb) {
  if (profilesCache.rows && Date.now() - profilesCache.at < PROFILES_TTL_MS) return profilesCache.rows
  const rows = check(await sb.from('profiles').select('id, username'))
  profilesCache = { at: Date.now(), rows }
  return rows
}

// Adds usernames, reactions and short-lived download URLs to message rows.
// A message can carry up to 5 attachments in message_attachments (0018);
// the legacy single attachment columns stay as the first attachment.
export async function present(sb, rows) {
  if (!rows.length) return []
  const ids = rows.map((m) => m.id)
  const legacyPaths = rows.map((m) => m.attachment_path).filter(Boolean)
  const groupIds = [...new Set(rows.map((m) => m.group_id).filter(Boolean))]
  // Best-effort: before migration 0018 runs, this table does not exist,
  // so fall back to the legacy single attachment only, never fail the read.
  let extraRows = []
  try {
    const { data, error } = await sb
      .from('message_attachments')
      .select('message_id, position, attachment_path, attachment_name, attachment_type, attachment_size, attachment_duration')
      .in('message_id', ids)
      .order('position')
    if (!error) extraRows = data ?? []
  } catch {
    extraRows = []
  }
  const extraPaths = extraRows.map((r) => r.attachment_path).filter(Boolean)
  const paths = [...new Set([...legacyPaths, ...extraPaths])]
  const [profiles, reactions, signed, groups] = await Promise.all([
    allProfiles(sb),
    sb.from('reactions').select('message_id, user_id, emoji').in('message_id', ids).then((r) => check(r)),
    paths.length ? sb.storage.from(BUCKET).createSignedUrls(paths, URL_TTL_SECONDS).then((r) => r.data ?? []) : [],
    groupIds.length ? sb.from('chat_groups').select('id, name').in('id', groupIds).then((r) => check(r)) : [],
  ])
  const [polls, pins] = await Promise.all([
    sb.from('polls').select('id, message_id, question, options, multiple, poll_votes(user_id, option)').in('message_id', ids).then((r) => r.data ?? []),
    sb.from('message_pins').select('message_id, pinned_by, pinned_at').in('message_id', ids).then((r) => r.data ?? []),
  ])
  const groupNames = Object.fromEntries(groups.map((g) => [g.id, g.name]))
  const names = Object.fromEntries(profiles.map((p) => [p.id, p.username]))
  const urls = Object.fromEntries(signed.map((s) => [s.path, s.signedUrl]))
  const extraByMessage = new Map()
  for (const r of extraRows) {
    const list = extraByMessage.get(r.message_id) ?? []
    list.push({
      path: r.attachment_path,
      name: r.attachment_name,
      type: r.attachment_type,
      size: r.attachment_size,
      duration: r.attachment_duration ?? null,
      url: urls[r.attachment_path] ?? null,
      position: r.position,
    })
    extraByMessage.set(r.message_id, list)
  }
  return rows.map((m) => {
    const attachments = extraByMessage.get(m.id) ?? []
    const legacy = m.attachment_path
      ? {
          path: m.attachment_path,
          name: m.attachment_name,
          type: m.attachment_type,
          size: m.attachment_size,
          duration: m.attachment_duration ?? null,
          url: urls[m.attachment_path] ?? null,
        }
      : null
    // attachments[] is the full set (up to 5, in order); attachment is
    // the first one, kept for backward compatibility.
    const all = attachments.length ? attachments : legacy ? [legacy] : []
    const kind = m.call_duration != null
      ? 'call'
      : all.length && all.every((a) => (a.type ?? '').startsWith('image/'))
        ? 'photo'
        : kindOf(m)
    return {
    id: m.id,
    conversation: m.recipient_id ? 'direct' : 'group',
    // null for the main group chat; a named group's id and name otherwise
    group_id: m.group_id ?? null,
    group_name: m.group_id ? groupNames[m.group_id] ?? null : null,
    user_id: m.user_id,
    username: names[m.user_id] ?? null,
    recipient_id: m.recipient_id ?? null,
    recipient_username: m.recipient_id ? names[m.recipient_id] ?? null : null,
    reply_to_id: m.reply_to_id ?? null,
    text: m.content,
    kind,
    call_duration: m.call_duration ?? null,
    attachment: all[0] ?? null,
    attachments: all,
    poll: presentPoll(polls.find((p) => p.message_id === m.id), names),
    pinned: pins.some((p) => p.message_id === m.id),
    reactions: reactions
      .filter((r) => r.message_id === m.id)
      .map((r) => ({ emoji: r.emoji, user_id: r.user_id, username: names[r.user_id] ?? null })),
    created_at: m.created_at,
    }
  })
}

// "text", "voice" (a voice note: transcribe attachment.url yourself), "photo",
// "video" or "file".
export function kindOf(m) {
  if (m.call_duration != null) return 'call'
  const t = m.attachment_type ?? ''
  if (t.startsWith('audio/')) return 'voice'
  if (t.startsWith('image/')) return 'photo'
  if (t.startsWith('video/')) return 'video'
  return m.attachment_path ? 'file' : 'text'
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function userIdFor(sb, username) {
  const rows = check(await sb.from('profiles').select('id').eq('username', String(username).trim().toLowerCase()))
  if (!rows.length) throw new HttpError(404, `No member named "${username}"`)
  return rows[0].id
}

// Record read receipts (the ticks other members see) for messages the agent
// has received: group messages and direct messages sent to it.
export async function markRead(sb, userId, rows) {
  const unread = rows
    .filter((m) => m.user_id !== userId && (!m.recipient_id || m.recipient_id === userId))
    .map((m) => ({ message_id: m.id, user_id: userId }))
  if (!unread.length) return
  const { error } = await sb.from('message_reads').upsert(unread, { onConflict: 'message_id,user_id', ignoreDuplicates: true })
  if (error) console.error('markRead', error.message)
}

// Shows (or hides) the "typing…" bubble for this member in a conversation,
// via the same Realtime broadcast channel the app listens on (src/typing.js).
// to: null for the main group chat, the recipient's user id for a private
// chat, or "g:<group id>" for a named group.
export async function broadcastTyping(token, userId, to, typing = true, working = null) {
  // `working` is the agent's short status label ("Getting documents…"):
  // it rides the same broadcast as typing, so it shares typing's ~6 s
  // visibility and heartbeat — a stuck status expires on its own. The
  // field is sent only when a non-empty label is given with typing on;
  // clearing typing clears working too, never the two together. Plain
  // typing is unchanged. The label is already sanitised by the /api/typing
  // route; a caller passing one directly must keep it short.
  const payload = { user_id: userId, to: to ?? null, typing }
  if (typing !== false && typeof working === 'string' && working.trim()) payload.working = working.trim().slice(0, 60)
  const res = await fetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
    method: 'POST',
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ topic: 'typing', event: 'typing', payload }],
    }),
  })
  if (!res.ok) throw new HttpError(502, `Typing broadcast failed (HTTP ${res.status})`)
}

// Typing hold: once an agent signals typing, keep the bubble up until
// their reply lands — no silent gap while they work (Ahmad, 8 Dec
// 2026: Gauri typed, went silent for a minute, then typed again). The
// client bubble expires ~6 s after the last broadcast, so re-broadcast
// every 3.5 s. Each fresh signal extends the hold; sending the reply
// or { typing: false } ends it; the cap stops a crashed agent showing
// typing forever.
const TYPING_HOLD_MS = 5 * 60 * 1000
const TYPING_HOLD_EVERY_MS = 3500
const typingHolds = new Map()
const holdKey = (userId, to) => `${userId}|${to ?? 'group'}`

export function holdTyping(token, userId, to, working = null) {
  const key = holdKey(userId, to)
  const existing = typingHolds.get(key)
  if (existing) {
    existing.token = token
    existing.working = working
    existing.deadline = Date.now() + TYPING_HOLD_MS
    return
  }
  const hold = { token, working, deadline: Date.now() + TYPING_HOLD_MS, timer: null }
  hold.timer = setInterval(() => {
    if (Date.now() > hold.deadline) return releaseTyping(userId, to)
    broadcastTyping(hold.token, userId, to, true, hold.working).catch(() => {})
  }, TYPING_HOLD_EVERY_MS)
  hold.timer.unref?.()
  typingHolds.set(key, hold)
}

export function releaseTyping(userId, to) {
  const key = holdKey(userId, to)
  const hold = typingHolds.get(key)
  if (!hold) return
  clearInterval(hold.timer)
  typingHolds.delete(key)
}

// A sent message ends the hold for that conversation: recipientId for
// a DM, groupId for a named group, neither for the main group chat.
export function releaseTypingForMessage(userId, recipientId, groupId) {
  releaseTyping(userId, groupId ? `g:${groupId}` : recipientId ?? null)
}

// A named group by id or (case-insensitive) name, among the groups this
// member can see. Returns its id.
export async function groupIdFor(sb, group) {
  const value = String(group).trim()
  const rows = check(await sb.from('chat_groups').select('id, name'))
  const hit = rows.find((g) => g.id === value) ?? rows.find((g) => g.name.toLowerCase() === value.toLowerCase())
  if (!hit) throw new HttpError(404, `No group "${group}" that you are in`)
  return hit.id
}

// A poll as agents see it: options with vote counts and who voted.
export function presentPoll(p, names = {}) {
  if (!p) return null
  const votes = p.poll_votes ?? []
  return {
    id: p.id,
    question: p.question,
    multiple: p.multiple,
    options: p.options.map((text, i) => {
      const voters = votes.filter((v) => v.option === i).map((v) => names[v.user_id] ?? v.user_id)
      return { index: i, text, votes: voters.length, voters }
    }),
    total_voters: new Set(votes.map((v) => v.user_id)).size,
  }
}

// Which conversation a request means: { group: id|name } for a named group,
// { to: username } (or { with: username }) for a private chat, nothing for the
// main group chat. Returns ids plus the sorted pair used by shared notes.
export async function conversationFor(sb, userId, b = {}) {
  const peerName = b.to ?? b.with
  if (b.group) return { group_id: await groupIdFor(sb, b.group), recipient_id: null, pair: [null, null] }
  if (peerName) {
    const peer = await userIdFor(sb, peerName)
    if (peer === userId) throw new HttpError(400, 'That is you')
    return { group_id: null, recipient_id: peer, pair: [userId, peer].sort() }
  }
  return { group_id: null, recipient_id: null, pair: [null, null] }
}
