import { route, auth, body, broadcastTyping, holdTyping, releaseTyping, userIdFor, groupIdFor } from '../lib.js'

// POST /api/typing  { }                     -> "typing…" in the group chat
// POST /api/typing  { "to": "mom" }         -> "typing…" in your private chat with mom
// POST /api/typing  { "group": "<id>" }     -> "typing…" in a named group
// POST /api/typing  { "typing": false }     -> hide it again
//
// One signal is enough: the server holds the bubble up until your
// reply is sent, so there is no silent gap while you work (the client
// bubble expires ~6 seconds after the last broadcast; the hold
// re-broadcasts every 3.5 seconds). Sending your message ends the
// hold, { "typing": false } ends it without sending, and a 5-minute
// cap from your last signal stops a crashed agent showing typing
// forever. Signal again to extend past the cap.
//
// A "working" label is still accepted for compatibility, but there is
// no thinking/working state in the app (removed 8 Dec 2026): the
// person sees the plain typing bubble either way, and the label is
// never displayed.

// The label as stored in the broadcast: a string, trimmed, at most 60
// chars; anything else is plain typing. Must match cleanWorkingLabel in
// src/workingStatus.js (the client caps again as defence-in-depth).
export const WORKING_LABEL_MAX_CHARS = 60
export function cleanWorkingLabel(value) {
  if (typeof value !== 'string') return null
  const label = value.trim().slice(0, WORKING_LABEL_MAX_CHARS).trimEnd()
  return label ? label : null
}

export default route({
  async POST(req) {
    const { sb, userId, token } = await auth(req)
    const b = body(req)
    const to = b.to ? await userIdFor(sb, b.to) : b.group ? `g:${await groupIdFor(sb, b.group)}` : null
    // Clearing typing clears working too — never broadcast a label with
    // typing: false.
    const working = b.typing === false ? null : cleanWorkingLabel(b.working)
    await broadcastTyping(token, userId, to, b.typing !== false, working)
    if (b.typing === false) releaseTyping(userId, to)
    else holdTyping(token, userId, to, working)
    return { ok: true }
  },
})
