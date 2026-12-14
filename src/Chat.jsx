import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { supabase, BUCKET, AVATAR_BUCKET, avatarUrl } from './supabase.js'
import Splash from './Splash.jsx'
import ChatList, { listPreview, listTime } from './ChatList.jsx'
import AgentRequest from './AgentRequest.jsx'
import RequestSheet from './RequestSheet.jsx'
import { fetchMyRequests, fetchPendingRequests, approvedAgentIds } from './agentRequests.js'
import { ProjectsList, CreateProject, ProjectDashboard, listProjects, createProject } from './Projects.jsx'
import { Usage, USAGE_DATA } from './Usage.jsx'
import GroupSheet from './Groups.jsx'
import {
  AIBadge,
  IconTile,
  SearchIcon as SearchGlyph,
  NoteIcon,
  ClockIcon,
  PinIcon,
  PollIcon,
  AlarmIcon,
  PeopleIcon,
  XIcon,
  messageKind,
  AppCamera,
  AppPhotos,
  AppFiles,
  AppAudio,
  AppPolls,
  AppSendLater,
} from './icons.jsx'
import { PinStrip, PollCard, PollComposer, NotesSheet, ScheduleSheet, useMessageSearch, Highlighted, itemScope } from './Tools.jsx'
import ApiKeys from './ApiKeys.jsx'
import MyUsage from './MyUsage.jsx'
import { useTyping } from './typing.js'
import { VoicePlayer, VoiceRecorder, MicIcon, canRecordVoice, formatDuration } from './Voice.jsx'
import MediaViewer from './MediaViewer.jsx'
import DocPreview from './DocPreview.jsx'
import LinkPreview, { firstPreviewUrl } from './LinkPreview.jsx'
// The call screen (and the realtime SDK) only loads when a call starts.
// The bridge screen is the live call now: it talks to the real agent turn
// by turn (voice note out, spoken reply back). The old realtime CallScreen
// stays in the repo, unused, until the bridge is verified on a real phone.
const BridgeCallScreen = lazy(() => import('./BridgeCallScreen.jsx'))
import { prepareForUpload, uploadWithProgress, saveMedia, imageLinksIn, withoutMarkdownImages } from './media.js'
import { playPop, playReceive, playSend, setSoundsEnabled, soundsEnabled, unlockAudio } from './sounds.js'

const PAGE_SIZE = 100
const MAX_FILE_BYTES = 25 * 1024 * 1024
const URL_TTL_SECONDS = 60 * 60 * 12
const TAPBACKS = ['❤️', '👍', '👎', '😂', '‼️', '❓', '🔥']
const GROUP_WINDOW_MS = 5 * 60 * 1000
const STAMP_GAP_MS = 15 * 60 * 1000
const LONG_PRESS_MS = 450
const AVATAR_PX = 256
const WIDE_QUERY = '(min-width: 900px)'
const PREVIEW_FIELDS = 'id, user_id, recipient_id, group_id, content, attachment_path, attachment_name, attachment_type, call_duration, created_at'
// group_id MUST be in PREVIEW_FIELDS: loadInbox keys every message by
// notifyTarget(), which checks group_id first. Without it, a message in a
// named group (Mercancia, Business, …) was keyed as the main Group Chat —
// so the named group never got a last message, stayed at the bottom of
// the list with "New group · say hi", and Group Chat stole its preview.

// Cold-start cache for the chat list: the last message of each
// conversation, plus the names and avatar URLs, saved on every change and
// restored on the next open — so the list opens already sorted, with the
// latest chat at the top and pictures in place, instead of alphabetical
// placeholders ("Start a private chat", no times) until loadInbox finishes
// over the network. Per user, best-effort (a bad or stale entry is
// ignored), and the network refresh always overwrites it within seconds.
const INBOX_CACHE_KEY = (userId) => `chat-inbox-cache:${userId}`
const INBOX_CACHE_VERSION = 2
function readInboxCache(userId) {
  if (!userId) return null
  try {
    const parsed = JSON.parse(localStorage.getItem(INBOX_CACHE_KEY(userId)) ?? 'null')
    if (!parsed || parsed.v !== INBOX_CACHE_VERSION) return null
    const lastByKey = parsed.lastByKey && typeof parsed.lastByKey === 'object' ? parsed.lastByKey : {}
    const profiles = parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {}
    const avatars = parsed.avatars && typeof parsed.avatars === 'object' ? parsed.avatars : {}
    // Only trust entries that look like real messages (numeric id + date);
    // anything else is dropped, never rendered.
    for (const [key, m] of Object.entries(lastByKey)) {
      if (!m || typeof m.id !== 'number' || !m.created_at || Number.isNaN(Date.parse(m.created_at))) delete lastByKey[key]
    }
    return { lastByKey, profiles, avatars }
  } catch {
    return null
  }
}

// Cold-start cache for the open conversation: the newest messages of each
// chat, saved on every change and restored when the chat is opened — so
// opening a chat shows its messages at once instead of a blank screen with
// "Loading messages…" for 5–10 seconds while the network fetch runs.
// Same rules as the list cache: per user, best-effort, and the network
// refresh always overwrites within seconds. Only the last 50 real,
// already-sent messages are kept (no optimistic `_status` rows), and no
// signed URLs — those are re-fetched fresh, since they expire.
const CONV_CACHE_KEY = (userId, key) => `chat-conv-cache:${userId}:${key}`
const CONV_CACHE_VERSION = 1
const CONV_CACHE_KEEP = 50
function readConvCache(userId, key) {
  if (!userId || !key) return null
  try {
    const parsed = JSON.parse(localStorage.getItem(CONV_CACHE_KEY(userId, key)) ?? 'null')
    if (!parsed || parsed.v !== CONV_CACHE_VERSION || !Array.isArray(parsed.messages)) return null
    const messages = parsed.messages.filter(
      (m) => m && typeof m.id === 'number' && m.created_at && !Number.isNaN(Date.parse(m.created_at)) && !m._status,
    )
    return messages.length ? messages : null
  } catch {
    return null
  }
}

export default function Chat({ session }) {
  const myId = session.user.id
  const [me, setMe] = useState(undefined)
  const [profiles, setProfiles] = useState(() => readInboxCache(myId)?.profiles ?? {})
  const [avatars, setAvatars] = useState(() => readInboxCache(myId)?.avatars ?? {})
  const [messages, setMessages] = useState([])
  const [reactions, setReactions] = useState({})
  const [urls, setUrls] = useState({})
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  // Online = has the app open (realtime presence) or used the API recently
  // (AI agents); see onlineIds below.
  const [presenceIds, setOnline] = useState([])
  const [lastSeen, setLastSeen] = useState({}) // user id -> ms of last API activity
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setClock(Date.now()), 15_000)
    return () => clearInterval(t)
  }, [])
  const [error, setError] = useState('')
  const [pickerFor, setPickerFor] = useState(null)
  const [showMembers, setShowMembers] = useState(false)
  // A push notification that opens the app carries the conversation in
  // the URL (?view=dm&peer=… or ?view=owner&a=…&b=…), so a cold start
  // from a lock-screen tap lands in the right conversation, not just the
  // group chat. Panel navigation does not rewrite the URL.
  const [view, setView] = useState(() => {
    try {
      const params = new URLSearchParams(window.location.search)
      if (params.get('view') === 'dm' && params.get('peer')) return { type: 'dm', peerId: params.get('peer') }
      if (params.get('view') === 'group' && params.get('group')) return { type: 'group', groupId: params.get('group') }
      if (params.get('view') === 'owner' && params.get('a') && params.get('b')) {
        return { type: 'owner', aId: params.get('a'), bId: params.get('b') }
      }
    } catch {
      // ignore a malformed URL and start in the group chat
    }
    return { type: 'group' }
  })
  // Phones show one screen at a time: the chat list, or the open chat sliding
  // over it. Wide screens show both side by side, so a chat is always open.
  const [wide, setWide] = useState(() => window.matchMedia?.(WIDE_QUERY).matches ?? false)
  useEffect(() => {
    const mq = window.matchMedia?.(WIDE_QUERY)
    if (!mq) return
    const onChange = () => setWide(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  const [screen, setScreen] = useState(() => {
    // A public-signup user starts on the chat pane, never the list: before
    // approval there is no list for them, only the Agent Request screen
    // (see isRestricted below — same @chat.local email check, so the
    // owner and legacy members still start on the list as before).
    const fromLink = new URLSearchParams(window.location.search).get('view')
    const publicSignup = !String(session?.user?.email ?? '').endsWith('@chat.local')
    return fromLink || publicSignup ? 'chat' : 'list'
  })
  // The chat counts as "being read" only while it is on screen.
  const chatActive = wide || screen === 'chat'
  const activeRef = useRef(chatActive)
  activeRef.current = chatActive
  // While the list is on screen it shows new messages itself: no pop-up notice.
  const listVisibleRef = useRef(true)
  listVisibleRef.current = wide || screen === 'list'
  const [showSettings, setShowSettings] = useState(false)
  // Project pages (server-backed, /api/projects): null = chats, otherwise
  // { page: 'list' } | { page: 'create' } | { page: 'dashboard', project }.
  // When set, the whole Project page replaces the chat shell, it is never
  // rendered inside a chat pane or as a modal. Projects are fetched with
  // the signed-in session token, so the server's RLS rules apply.
  const [projectScreen, setProjectScreen] = useState(null)
  const [projects, setProjects] = useState([])
  const [projectsLoading, setProjectsLoading] = useState(false)
  const [projectsError, setProjectsError] = useState('')
  const [createError, setCreateError] = useState('')
  const refreshProjects = useCallback(async () => {
    const token = session?.access_token
    if (!token) {
      setProjectsError('You are not signed in. Sign in again to open projects.')
      return
    }
    setProjectsLoading(true)
    setProjectsError('')
    try {
      setProjects(await listProjects(token))
    } catch (err) {
      setProjectsError(err.message || 'Could not load projects.')
    } finally {
      setProjectsLoading(false)
    }
  }, [session?.access_token])
  useEffect(() => {
    refreshProjects()
  }, [refreshProjects])
  const openProjects = () => {
    refreshProjects()
    setProjectScreen({ page: 'list' })
  }
  // Usage screen, mirroring Projects: null = chats, true = usage page.
  // When set, the whole Usage page replaces the chat shell, it is never
  // rendered inside a chat pane or as a modal. For the owner (Mubarak)
  // the page also loads live per-user totals from GET /api/usage/all;
  // everyone else sees only the static Adam/Ali snapshot (Usage.jsx
  // renders the admin section only when `admin` is passed).
  const [showUsage, setShowUsage] = useState(false)
  const [adminUsage, setAdminUsage] = useState({ loading: false, error: '', data: null })
  // Loads live per-user totals from GET /api/usage/all (owner only).
  // Also passed to the Usage page as `admin.token` (for the grant form)
  // and `admin.onRefresh` (re-load the table after a grant).
  const loadAdminUsage = () => {
    if (!isOwner) return
    const token = session?.access_token
    if (!token) {
      setAdminUsage({ loading: false, error: 'You are not signed in. Sign in again to see everyone’s usage.', data: null })
      return
    }
    setAdminUsage({ loading: true, error: '', data: null, token, onRefresh: loadAdminUsage })
    fetch('/api/usage/all', { headers: { Authorization: `Bearer ${token}` } })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json.error || 'Could not load usage.')
        return json
      })
      .then((json) => setAdminUsage({ loading: false, error: '', data: json, token, onRefresh: loadAdminUsage }))
      .catch((err) => setAdminUsage({ loading: false, error: err.message || 'Could not load usage.', data: null, token, onRefresh: loadAdminUsage }))
  }
  const openUsage = () => {
    setShowUsage(true)
    loadAdminUsage()
  }
  const createProjectAndOpen = async (name) => {
    const token = session?.access_token
    if (!token) {
      setCreateError('You are not signed in. Sign in again to create a project.')
      return
    }
    setCreateError('')
    try {
      const project = await createProject(token, name)
      setProjects((prev) => [...prev, project])
      setProjectScreen({ page: 'dashboard', project })
    } catch (err) {
      setCreateError(err.message || 'Could not create this project.')
    }
  }
  // Conversation key -> its newest message, for the chat list.
  // Restored from the cold-start cache (see readInboxCache above), so the
  // list is sorted correctly on the first paint, before loadInbox returns.
  const [lastByKey, setLastByKey] = useState(() => readInboxCache(myId)?.lastByKey ?? {})
  // Save the list cache whenever it changes. Never an empty one, so a
  // first paint can never wipe a good cache.
  useEffect(() => {
    if (!myId) return
    if (!Object.keys(lastByKey).length && !Object.keys(profiles).length) return
    try {
      localStorage.setItem(
        INBOX_CACHE_KEY(myId),
        JSON.stringify({ v: INBOX_CACHE_VERSION, savedAt: Date.now(), lastByKey, profiles, avatars }),
      )
    } catch {
      // Storage full / private mode: the list just loads from the network.
    }
  }, [myId, lastByKey, profiles, avatars])
  // Named groups you can see: id -> { id, name, created_by, members: [user ids] }
  const [groups, setGroups] = useState({})
  const groupsRef = useRef(groups)
  groupsRef.current = groups
  const groupsLoadedRef = useRef(false)
  const [groupSheet, setGroupSheet] = useState(null) // 'create' | 'add' | null
  // Team tools: pinned messages of the open chat, polls by message id, and
  // which tool sheet is open ('notes' | 'schedule' | 'poll' | 'search').
  const [pins, setPins] = useState([])
  const [polls, setPolls] = useState({})
  const [toolSheet, setToolSheet] = useState(null)
  const [flashId, setFlashId] = useState(null)
  const pendingJumpRef = useRef(null)
  const [dmPeers, setDmPeers] = useState([])
  // Cleared history (migration 0029): conv_key -> highest message id
  // hidden from me in that conversation. Clearing is for me only — the
  // other side and the agents keep everything; the chat stays listed.
  const [clears, setClears] = useState({})
  const clearsRef = useRef(clears)
  clearsRef.current = clears
  const [confirmClear, setConfirmClear] = useState(false)
  useEffect(() => {
    setConfirmClear(false)
  }, [view])
  const [ownerPairs, setOwnerPairs] = useState([])
  const [lightbox, setLightbox] = useState(null) // { url, name, type } for the full-screen viewer
  const [docPreview, setDocPreview] = useState(null) // { url, name, type, size } in-app document preview
  const [uploadProgress, setUploadProgress] = useState({}) // draft id -> 0..1
  // Jump to latest: shown only while the user has scrolled up away from
  // the bottom. It never force-scrolls while reading older messages;
  // stickToBottom (below) is what keeps new messages pinned, and only
  // when the user is already at the bottom.
  const [showJumpToLatest, setShowJumpToLatest] = useState(false)
  const [aiIds, setAiIds] = useState(() => new Set()) // AI members (can be called)
  // AI agent requests (migration 0021): my requests, and — for Mubarak —
  // the pending ones. Until 0021 is applied live the table does not
  // exist and these fetches fail; they are caught and the feature simply
  // stays hidden, so the app never breaks on the old schema.
  const [myRequests, setMyRequests] = useState([])
  const [pendingRequests, setPendingRequests] = useState([])
  const [requestSheet, setRequestSheet] = useState(null) // one request for Mubarak to decide
  const [homeDismissed, setHomeDismissed] = useState(false) // "Browse the group chat instead", this session
  const [callWith, setCallWith] = useState(null) // { id, username } during a live call
  const [sounds, setSounds] = useState(soundsEnabled)
  // Realtime notifications (in-app toast + optional browser Notification).
  // Stored separately from sounds: the sounds toggle controls sounds only,
  // this toggle controls browser notifications only, and the in-app toast
  // still appears even when browser notifications are off.
  const [browserNotifications, setBrowserNotifications] = useState(() => {
    try {
      return localStorage.getItem('chat-notifications') === 'on'
    } catch {
      return false
    }
  })
  const [notificationPermission, setNotificationPermission] = useState(() =>
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  )
  // Web push (lock-screen notifications): a separate opt-in from the
  // browser Notification toggle above. The service worker is registered
  // on load so an existing subscription can be detected, but permission
  // is never requested until the user turns this on, and no key is ever
  // invented: without VITE_VAPID_PUBLIC_KEY the toggle reports that push
  // is not configured yet and stays off.
  const [pushSubscribed, setPushSubscribed] = useState(false)
  const [pushStatus, setPushStatus] = useState('unknown')
  const [pushError, setPushError] = useState('')
  const [notice, setNotice] = useState(null)
  const [unread, setUnread] = useState({})
  const browserNotificationsRef = useRef(browserNotifications)
  browserNotificationsRef.current = browserNotifications
  const noticeTimer = useRef(null)
  // Swipe-to-reply target: the message being quoted in the composer.
  // Cleared whenever the conversation changes, so a reply can only ever
  // quote a message from the conversation it is sent in.
  const [replyTo, setReplyTo] = useState(null)
  const [extraOriginals, setExtraOriginals] = useState({})
  // Read receipts (ticks): message_id -> user ids that have read it.
  // Only readers other than the sender ever get a row (the app never
  // writes a row for the sender themselves), so a sender's ticks are
  // computed from the other participants' rows only.
  const [reads, setReads] = useState({})
  // message_id -> { user_id: read_at }, for "Read 10:09" under your latest message.
  const [readTimes, setReadTimes] = useState({})
  // Messages that arrived while the app was in the background: marked as
  // read only once the screen is actually showing them.
  const pendingReadsRef = useRef([])
  // Messages already marked as read this session, so marking runs once
  // per message even if the same page is reloaded by realtime updates.
  const markedReadRef = useRef(new Set())
  const isOwnerRef = useRef(false)
  useEffect(() => {
    isOwnerRef.current = me?.username === 'mubarak'
  }, [me])
  useEffect(() => {
    setReplyTo(null)
  }, [view])

  const listRef = useRef(null)
  const shellRef = useRef(null)
  const paneRef = useRef(null)
  const edgeRef = useRef(null)
  const stickToBottom = useRef(true)
  const preserveScroll = useRef(null)

  // ---- data helpers --------------------------------------------------------

  const signUrls = useCallback(async (paths) => {
    const todo = paths.filter(Boolean)
    if (!todo.length) return
    const { data } = await supabase.storage.from(BUCKET).createSignedUrls(todo, URL_TTL_SECONDS)
    if (!data) return
    setUrls((prev) => {
      const next = { ...prev }
      for (const item of data) if (item.signedUrl) next[item.path] = item.signedUrl
      return next
    })
  }, [])

  // A photo that fails to load (Safari shows a bare "?" for a broken
  // <img>) gets one fresh signed URL, then gives up: the old URL may have
  // expired or the first fetch may have flaked on a slow connection, but
  // re-signing the same missing file forever would loop, so each path is
  // retried at most once per session.
  const retriedImagesRef = useRef(new Set())
  const retryImage = useCallback(
    (path) => {
      if (!path || retriedImagesRef.current.has(path)) return
      retriedImagesRef.current.add(path)
      signUrls([path])
    },
    [signUrls],
  )

  // Enrich loaded messages with their extra attachments (0018).
  // Best-effort: if the table does not exist yet (migration not run),
  // the query errors and loading continues with legacy attachments only.
  const loadAttachments = useCallback(async (ids) => {
    const numeric = (ids ?? []).filter((id) => typeof id === 'number')
    if (!numeric.length) return
    let rows
    try {
      const { data, error } = await supabase
        .from('message_attachments')
        .select('message_id, position, attachment_path, attachment_name, attachment_type, attachment_size, attachment_duration')
        .in('message_id', numeric)
        .order('position')
      if (error || !data) return
      rows = data
    } catch {
      return
    }
    if (!rows.length) return
    const byId = new Map()
    for (const r of rows) {
      const list = byId.get(r.message_id) ?? []
      list.push(r)
      byId.set(r.message_id, list)
    }
    await signUrls(rows.map((r) => r.attachment_path))
    setMessages((prev) =>
      prev.map((m) => (byId.has(m.id) ? { ...m, attachments: byId.get(m.id) } : m)),
    )
  }, [signUrls])

  const loadReactions = useCallback(async (ids) => {
    if (!ids.length) return
    const { data } = await supabase.from('reactions').select('message_id, user_id, emoji').in('message_id', ids)
    setReactions((prev) => {
      const next = { ...prev }
      for (const id of ids) next[id] = []
      for (const r of data ?? []) {
        // Guard: a reaction row for a message outside the loaded page
        // used to crash here (next[id] undefined, .push throws inside
        // the state updater, which unmounts the tree). Create the bucket
        // instead; it is harmless if that message is never rendered.
        const bucket = next[r.message_id] ?? (next[r.message_id] = [])
        bucket.push({ user_id: r.user_id, emoji: r.emoji })
      }
      return next
    })
  }, [])

  // Same shape as loadReactions, for read receipts: message_id -> the
  // user ids that have read that message. Buckets are reset for the
  // loaded page, then filled from the rows that exist; a message with
  // no rows (including every message sent before this feature) keeps an
  // empty bucket, so its ticks correctly stay grey.
  const loadReads = useCallback(async (ids) => {
    if (!ids.length) return
    const { data } = await supabase.from('message_reads').select('message_id, user_id, read_at').in('message_id', ids)
    setReadTimes((prev) => {
      const next = { ...prev }
      for (const r of data ?? []) next[r.message_id] = { ...(next[r.message_id] ?? {}), [r.user_id]: r.read_at }
      return next
    })
    setReads((prev) => {
      const next = { ...prev }
      for (const id of ids) next[id] = []
      for (const r of data ?? []) {
        const bucket = next[r.message_id] ?? (next[r.message_id] = [])
        if (!bucket.includes(r.user_id)) bucket.push(r.user_id)
      }
      return next
    })
  }, [])

  const profilesRef = useRef(profiles)
  profilesRef.current = profiles

  // ---- conversations -------------------------------------------------------
  // view is { type: 'group' } (the main group chat), { type: 'group', groupId }
  // (a named group), { type: 'dm', peerId }, or
  // { type: 'owner', aId, bId } for a read-only owner view of a private
  // chat between two other members. The owner never appears as a
  // participant in an owner view.
  const isGroup = view.type === 'group'
  const peerId = view.type === 'dm' ? view.peerId : null
  const isOwnerView = view.type === 'owner'
  const groupId = isGroup ? view.groupId ?? null : null
  const typing = useTyping(myId, isGroup ? (groupId ? `g:${groupId}` : null) : peerId ?? undefined)
  const clearTyping = typing.clear


  const ownerA = isOwnerView ? view.aId : null
  const ownerB = isOwnerView ? view.bId : null
  const viewRef = useRef(view)
  viewRef.current = view

  // The owner is detected by profile username, never by a hardcoded UUID.
  const isOwner = me?.username === 'mubarak'

  // New-user privacy (8 Nov 2026): admin-created accounts always sign in
  // as <username>@chat.local (create_chat_user, migration 0001); a public
  // signup uses a real email. The session email is the marker — no new
  // column, no live migration. A restricted user sees ONLY their approved
  // assigned agent DM(s): no Group Chat, no named groups, no human DMs,
  // no unassigned AI. Legacy members (@chat.local) keep the full list and
  // Group Chat as today; the owner is exempt. An unknown email fails
  // closed (restricted): every legacy account has a @chat.local email.
  const isPublicSignup = !String(session?.user?.email ?? '').endsWith('@chat.local')
  const isRestricted = !isOwner && isPublicSignup

  // Mubarak's profile id, for the one exception to the rule above: a
  // restricted user may also see — and open — a DM with Mubarak, but only
  // when there is actually a DM conversation with him (the welcome
  // message sent on approval, migration 0021). No other human gets an
  // exception. Derived from profiles by username, never a hardcoded UUID;
  // null until profiles load. This is a useMemo above the early returns,
  // like the other memos in this component (#310).
  const ownerId = useMemo(
    () => Object.entries(profiles).find(([, name]) => name === 'mubarak')?.[0] ?? null,
    [profiles],
  )

  // How the admin is named in text a restricted user can read: "the
  // Admin" / "The Admin" instead of "Mubarak". Display only — the account
  // stays username "mubarak", and legacy members and the owner still see
  // "Mubarak" everywhere.
  const adminRef = isRestricted ? 'the Admin' : 'Mubarak'

  // Display names for a restricted user: Mubarak shows as "Admin" in list
  // rows, the chat header, message sender names, reply quotes and toasts.
  // displayProfiles is the profiles map with that one name swapped, so
  // any component handed it (Message, ChatList) shows "Admin" without
  // knowing about the rule. Both are display only.
  const displayProfiles = useMemo(
    () => (isRestricted && ownerId ? { ...profiles, [ownerId]: 'Admin' } : profiles),
    [isRestricted, ownerId, profiles],
  )
  const displayName = (id, fallback = '…') =>
    isRestricted && ownerId && id === ownerId ? 'Admin' : (profiles[id] ?? fallback)

  const pairKey = (a, b) => [a, b].sort().join('|')

  const isMessageForView = useCallback(
    (msg, v) => {
      if (v.type === 'group') return msg.recipient_id == null && (msg.group_id ?? null) === (v.groupId ?? null)
      if (v.type === 'owner') {
        return (
          (msg.user_id === v.aId && msg.recipient_id === v.bId) ||
          (msg.user_id === v.bId && msg.recipient_id === v.aId)
        )
      }
      return (
        (msg.user_id === myId && msg.recipient_id === v.peerId) ||
        (msg.user_id === v.peerId && msg.recipient_id === myId)
      )
    },
    [myId],
  )

  // ---- read receipts -------------------------------------------------------
  // Mark other people's messages in the currently viewed conversation as
  // read by me, once per message per session. Never in owner view: the
  // owner is not a participant there, so viewing must not create a read
  // row and must not change anyone's ticks. Own messages are never
  // marked (a sender does not read their own message into blue ticks).
  // A failed upsert (for example, before migration 0007 is applied) is
  // ignored on purpose: it must never crash the chat or block messages.
  const markAsRead = useCallback(
    (rows) => {
      const v = viewRef.current
      if (!v || v.type === 'owner' || !activeRef.current) return
      if (v.type === 'group' && v.groupId && !groupsRef.current[v.groupId]?.members.includes(myId)) return
      const todo = (rows ?? []).filter(
        (m) => m && m.user_id !== myId && isMessageForView(m, v) && !markedReadRef.current.has(m.id),
      )
      if (!todo.length) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        pendingReadsRef.current.push(...todo)
        return
      }
      for (const m of todo) markedReadRef.current.add(m.id)
      // ignoreDuplicates: insert-or-skip. A plain upsert tries to UPDATE an
      // existing row, which the read policies don't allow (it failed with 403).
      supabase
        .from('message_reads')
        .upsert(
          todo.map((m) => ({ message_id: m.id, user_id: myId })),
          { onConflict: 'message_id,user_id', ignoreDuplicates: true },
        )
        .then(() => {})
        .catch(() => {})
    },
    [myId, isMessageForView],
  )

  const dmPeerOf = useCallback(
    (msg) => {
      if (msg.recipient_id == null) return null
      if (msg.user_id === myId) return msg.recipient_id
      if (msg.recipient_id === myId) return msg.user_id
      return null
    },
    [myId],
  )

  const addDmPeer = useCallback((id) => {
    if (!id || id === myId) return
    setDmPeers((prev) => (prev.includes(id) ? prev : [...prev, id]))
  }, [myId])

  // Owner pairs are private chats between two other members. Pairs that
  // include the owner are already listed under Direct messages, so they
  // are not duplicated here.
  const addOwnerPair = useCallback(
    (a, b) => {
      if (!a || !b || a === b || a === myId || b === myId) return
      const key = pairKey(a, b)
      setOwnerPairs((prev) => (prev.some((p) => pairKey(p[0], p[1]) === key) ? prev : [...prev, [a, b].sort()]))
    },
    [myId],
  )

  // ---- realtime notifications --------------------------------------------
  // Unread keys: 'group', 'dm:<peerId>', 'owner:<a>|<b>'. The key, not the
  // message, is what the panel badge and the document title count, so a
  // message in the currently viewed conversation never creates a count.
  const viewKey = (v) => {
    if (v.type === 'group') return v.groupId ? `group:${v.groupId}` : 'group'
    if (v.type === 'owner') return `owner:${[v.aId, v.bId].sort().join('|')}`
    return `dm:${v.peerId}`
  }

  const clearUnread = useCallback((key) => {
    setUnread((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }, [])

  // Target view and label for a message that is NOT in the current view.
  // Group: everyone. DM: only the two participants, enforced by RLS, so
  // this branch is only reached for the viewer's own DMs. Other-member DM:
  // only the owner, labelled as an owner view, never as a participant DM.
  const notifyTarget = useCallback(
    (m) => {
      if (m.group_id) {
        return { key: `group:${m.group_id}`, view: { type: 'group', groupId: m.group_id }, label: groupsRef.current[m.group_id]?.name ?? 'Group', owner: false }
      }
      if (m.recipient_id == null) return { key: 'group', view: { type: 'group' }, label: 'Group Chat', owner: false }
      if (m.user_id !== myId && m.recipient_id !== myId) {
        const [a, b] = [m.user_id, m.recipient_id].sort()
        return { key: `owner:${a}|${b}`, view: { type: 'owner', aId: a, bId: b }, label: null, owner: true }
      }
      const peer = m.user_id === myId ? m.recipient_id : m.user_id
      return { key: `dm:${peer}`, view: { type: 'dm', peerId: peer }, label: null, owner: false }
    },
    [myId],
  )

  // True when this message is inside history I cleared (0029): hidden
  // from my message list, preview, unread counts, pins and search.
  // Owner-view conversations are never cleared.
  const isClearedMsg = useCallback(
    (m) => {
      if (!m || typeof m.id !== 'number') return false
      const { key, owner } = notifyTarget(m)
      if (owner) return false
      const boundary = clearsRef.current[key]
      return boundary != null && m.id <= boundary
    },
    [notifyTarget],
  )

  // ---- chat list ---------------------------------------------------------
  const lastRef = useRef(lastByKey)
  lastRef.current = lastByKey
  const bumpLast = useCallback(
    (m) => {
      const { key } = notifyTarget(m)
      setLastByKey((prev) => {
        const cur = prev[key]
        if (cur && (cur.id === m.id || Date.parse(cur.created_at) > Date.parse(m.created_at))) return prev
        return { ...prev, [key]: m }
      })
    },
    [notifyTarget],
  )

  // Newest message of every conversation, plus unread counts that survive a
  // reload: anything from others newer than the last message you sent or
  // read in that conversation.
  const loadInbox = useCallback(async () => {
    if (!myId) return
    const [{ data: groupRows }, { data: dmRows }, { data: readRows }, { data: clearRows }] = await Promise.all([
      supabase.from('messages').select(PREVIEW_FIELDS).is('recipient_id', null).order('id', { ascending: false }).limit(300),
      supabase.from('messages').select(PREVIEW_FIELDS).not('recipient_id', 'is', null).order('id', { ascending: false }).limit(600),
      supabase.from('message_reads').select('message_id').eq('user_id', myId).order('message_id', { ascending: false }).limit(800),
      // Cleared history (0029). Before the migration the table does not
      // exist and this returns no data — clearing simply stays off.
      supabase.from('chat_clears').select('conv_key, cleared_up_to_id').eq('user_id', myId),
    ])
    const clearMap = {}
    for (const r of clearRows ?? []) clearMap[r.conv_key] = r.cleared_up_to_id
    clearsRef.current = clearMap
    setClears(clearMap)
    // If the open chat painted cleared messages from cache before the
    // clears arrived, take them off screen now.
    setMessages((prev) => prev.filter((m) => typeof m.id !== 'number' || m.id > (clearMap[viewKey(viewRef.current)] ?? -1)))
    const readIds = new Set((readRows ?? []).map((r) => r.message_id))
    const byKey = {}
    for (const m of [...(groupRows ?? []), ...(dmRows ?? [])]) {
      const { key, owner } = notifyTarget(m)
      // Peers register even when every message is cleared, so the chat
      // stays in the list with an empty preview.
      if (owner) addOwnerPair(m.user_id, m.recipient_id)
      else if (m.recipient_id) addDmPeer(m.user_id === myId ? m.recipient_id : m.user_id)
      if (!owner && clearMap[key] != null && m.id <= clearMap[key]) continue
      ;(byKey[key] ??= { owner, rows: [] }).rows.push(m)
    }
    const last = {}
    const counts = {}
    for (const [key, { owner, rows }] of Object.entries(byKey)) {
      rows.sort((a, b) => b.id - a.id)
      last[key] = rows[0]
      if (owner) continue
      // Restricted users only ever get an unread count for their allowed
      // conversations — their approved agent DMs and the Admin DM. A
      // group or other-human count would surface as a badge on the back
      // button for a conversation they cannot open.
      if (isRestricted) {
        const peer = key.startsWith('dm:') ? key.slice(3) : null
        if (!peer || (!approvedAgentIds(myRequests).has(peer) && peer !== ownerId)) continue
      }
      const seen = rows.find((m) => m.user_id === myId || readIds.has(m.id))
      counts[key] = rows.filter((m) => m.user_id !== myId && (!seen || m.id > seen.id)).length
    }
    setLastByKey((prev) => {
      const next = { ...last }
      for (const [key, m] of Object.entries(prev)) {
        // A cached preview inside cleared history never comes back.
        if (clearMap[key] != null && m.id <= clearMap[key]) continue
        if (!next[key] || m.id > next[key].id) next[key] = m
      }
      return next
    })
    setUnread((prev) => {
      const next = { ...prev }
      const open = activeRef.current ? viewKey(viewRef.current) : null
      for (const [key, n] of Object.entries(counts)) {
        if (key === open) continue
        if (n > (next[key] ?? 0)) next[key] = n
      }
      // A cleared chat with nothing newer has no unread, whatever an
      // earlier count said.
      for (const key of Object.keys(clearMap)) if (!(key in counts)) next[key] = 0
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myId, notifyTarget, addDmPeer, addOwnerPair, isRestricted, myRequests, ownerId])

  useEffect(() => {
    loadInbox()
  }, [loadInbox])

  const loadGroups = useCallback(async () => {
    const [{ data: rows, error: gErr }, { data: members }] = await Promise.all([
      supabase.from('chat_groups').select('id, name, created_by, created_at').order('created_at'),
      supabase.from('chat_group_members').select('group_id, user_id, added_at').order('added_at'),
    ])
    if (gErr) return // before migration 0014: no named groups yet
    const next = {}
    for (const g of rows ?? []) next[g.id] = { ...g, members: [] }
    for (const m of members ?? []) next[m.group_id]?.members.push(m.user_id)
    groupsLoadedRef.current = true
    setGroups(next)
  }, [])
  useEffect(() => {
    if (myId) loadGroups()
  }, [myId, loadGroups])

  // ---- named groups (the owner makes and manages them) ----
  async function createGroup({ name, ids }) {
    const { data: g, error: err } = await supabase.from('chat_groups').insert({ name }).select().single()
    if (err) return setError(err.message)
    const { error: mErr } = await supabase
      .from('chat_group_members')
      .insert([...new Set([myId, ...ids])].map((user_id) => ({ group_id: g.id, user_id })))
    if (mErr) setError(mErr.message)
    await loadGroups()
    setGroupSheet(null)
    openConversation({ type: 'group', groupId: g.id })
  }
  async function addToGroup({ ids }) {
    const { error: err } = await supabase
      .from('chat_group_members')
      .insert(ids.map((user_id) => ({ group_id: view.groupId, user_id })))
    if (err) setError(err.message)
    await loadGroups()
    setGroupSheet(null)
  }
  async function removeFromGroup(userId) {
    const g = groups[view.groupId]
    if (!g || !window.confirm(`Remove ${profiles[userId]} from ${g.name}?`)) return
    const { error: err } = await supabase.from('chat_group_members').delete().match({ group_id: g.id, user_id: userId })
    if (err) setError(err.message)
    loadGroups()
  }
  async function leaveGroup() {
    const g = groups[view.groupId]
    if (!g || !window.confirm(`Leave ${g.name}? You won't see its messages anymore.`)) return
    const { error: err } = await supabase.from('chat_group_members').delete().match({ group_id: g.id, user_id: myId })
    if (err) return setError(err.message)
    setShowMembers(false)
    await loadGroups()
  }
  async function renameGroup() {
    const g = groups[view.groupId]
    const name = window.prompt('Group name', g?.name ?? '')?.trim()
    if (!g || !name || name === g.name) return
    const { error: err } = await supabase.from('chat_groups').update({ name: name.slice(0, 60) }).eq('id', g.id)
    if (err) setError(err.message)
    loadGroups()
  }
  async function deleteGroup() {
    const g = groups[view.groupId]
    if (!g || !window.confirm(`Delete ${g.name} and all its messages for everyone? This can't be undone.`)) return
    const { error: err } = await supabase.from('chat_groups').delete().eq('id', g.id)
    if (err) return setError(err.message)
    setShowMembers(false)
    goBack()
    setView({ type: 'group' })
    await loadGroups()
    loadInbox()
  }

  // Removed from (or deleted) the group you're looking at: go back to the list.
  useEffect(() => {
    if (!groupsLoadedRef.current || view.type !== 'group' || !view.groupId) return
    if (!groups[view.groupId]) {
      setView({ type: 'group' })
      setScreen('list')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups])

  const previewOf = (m) => {
    if (m.call_duration != null) return 'Voice call'
    if (m.content?.startsWith('📊 ')) return `Poll: ${m.content.slice(2).trim().replace(/^Poll:\s*/, '')}`
    if (m.content?.startsWith('⏰ ')) return m.content.slice(2).trim()
    if (m.content?.trim()) {
      const text = m.content.trim()
      return text.length > 80 ? `${text.slice(0, 80)}…` : text
    }
    if (attachmentsOf(m).length > 1) return `sent ${attachmentsOf(m).length} photos`
    if (m.attachment_path) {
      if (m.attachment_type?.startsWith('image/')) return 'sent a photo'
      if (m.attachment_type?.startsWith('video/')) return 'sent a video'
      if (m.attachment_type?.startsWith('audio/')) return 'sent a voice note'
      return 'sent a file'
    }
    return 'sent a message'
  }

  // The one way to open a conversation: from the list, a notification, a
  // member's "Message" button, or a notification tap. Reopening the chat that
  // is already loaded is instant (no reload). On phones the chat slides in and
  // gets a history entry, so the back gesture / back button returns to the list.
  const openConversation = useCallback(
    (v) => {
      const same = viewKey(v) === viewKey(viewRef.current)
      if (!same) setView(v)
      setNotice(null)
      setShowMembers(false)
      setShowSettings(false)
      if (!window.matchMedia?.(WIDE_QUERY).matches && history.state?.chatOpen !== true) {
        history.pushState({ chatOpen: true }, '')
      }
      setScreen('chat')
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )
  const openTarget = useCallback((target) => openConversation(target.view), [openConversation])

  const goBack = useCallback(() => {
    setScreen('list')
    if (history.state?.chatOpen) history.back()
  }, [])

  useEffect(() => {
    const onPop = () => {
      if (!history.state?.chatOpen) setScreen('list')
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // A chat opened straight from a notification link still goes back to the list.
  useEffect(() => {
    if (screen === 'chat' && !wide && !history.state?.chatOpen) {
      history.replaceState({}, '')
      history.pushState({ chatOpen: true }, '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Restricted users never sit in the Group Chat or a human DM: once their
  // approved assignments have loaded, move them into their first assigned
  // agent DM (a notification link or a stale view must not be a back door
  // into the group). The one exception is a DM with Mubarak himself, so
  // the user can read the welcome message sent on approval — that view is
  // left alone. Before approval there is nothing to move to — the Agent
  // Request home screen shows instead, whatever the view is. This effect
  // lives above the early returns with every other effect, so the hook
  // order never changes between renders (#310).
  useEffect(() => {
    if (!isRestricted) return
    const approved = approvedAgentIds(myRequests)
    const inAllowedDm =
      view.type === 'dm' &&
      (approved.has(view.peerId) || (ownerId && view.peerId === ownerId && dmPeers.includes(ownerId)))
    if (approved.size > 0 && !inAllowedDm) {
      openConversation({ type: 'dm', peerId: [...approved][0] })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRestricted, myRequests, view, ownerId, dmPeers])

  // The single place a realtime arrival becomes a notification. Own
  // messages and messages in the currently viewed conversation never reach
  // here from the realtime handler, so they get no toast and no count.
  // The toast replaces any previous toast (latest wins, never a stack).
  const notify = useCallback(
    (m) => {
      // Restricted users must never be told about anything outside their
      // allowed conversations: no toast, no browser notification and no
      // unread count for Group Chat, other humans' DMs, or unassigned AI.
      // Their allowed conversations are their approved agent DMs and the
      // Admin DM (the welcome message). Everything else is dropped here,
      // at the single place a realtime arrival becomes a notification.
      if (isRestricted) {
        const peer = m.recipient_id == null ? null : m.user_id === myId ? m.recipient_id : m.user_id
        const allowed =
          peer != null &&
          (m.user_id === myId || m.recipient_id === myId) &&
          (approvedAgentIds(myRequests).has(peer) || peer === ownerId)
        if (!allowed) return
      }
      const target = notifyTarget(m)
      const preview = previewOf(m)
      setUnread((prev) => ({ ...prev, [target.key]: (prev[target.key] ?? 0) + 1 }))
      if (!listVisibleRef.current) {
        setNotice({ key: target.key, view: target.view, senderId: m.user_id, preview, owner: target.owner })
      }
      if (browserNotificationsRef.current && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        // A restricted user sees "Admin" for Mubarak, never his name —
        // including in a browser notification about the welcome DM.
        const sender = isRestricted && m.user_id === ownerId ? 'Admin' : (profilesRef.current[m.user_id] ?? 'Someone')
        const convo = target.owner
          ? 'Owner view'
          : (target.label ??
            (isRestricted && target.view.peerId === ownerId ? 'Admin' : (profilesRef.current[target.view.peerId] ?? 'Private chat')))
        try {
          const n = new Notification(`${sender} · ${convo}`, { body: preview, tag: target.key })
          n.onclick = () => {
            window.focus()
            openTarget(target)
            n.close()
          }
        } catch {
          // Notification construction can throw if permission was revoked
          // between the check and construction; the in-app toast above
          // already shows, so just skip the browser notification.
        }
      }
    },
    [notifyTarget, openTarget, isRestricted, myRequests, ownerId],
  )

  // Short preview used for a reply quote, in the composer and on a sent
  // reply. Text is truncated; attachments get a type word, never a URL.
  const quotePreviewOf = (m) => {
    if (!m) return 'Original message not loaded'
    if (m.call_duration != null) return 'voice call'
    if (m.content?.trim()) {
      const text = m.content.trim().replace(/^📊\s*/, 'Poll: ').replace(/^Poll: Poll:/, 'Poll:').replace(/^⏰\s*/, '')
      return text.length > 60 ? `${text.slice(0, 60)}…` : text
    }
    if (m.attachment_path) {
      if (m.attachment_type?.startsWith('image/')) return 'photo'
      if (m.attachment_type?.startsWith('video/')) return 'video'
      if (m.attachment_type?.startsWith('audio/')) return 'voice note'
      return 'file'
    }
    return 'message'
  }

  // Originals for replies whose quoted message is not in the currently
  // loaded page (older than the page, or a reply that arrived by realtime
  // before its original was loaded). Fetched one at a time through the
  // normal RLS read path, so a viewer only ever sees originals they can
  // already read in this conversation.
  useEffect(() => {
    const known = new Set(messages.map((m) => m.id))
    const missing = [...new Set(messages.filter((m) => m.reply_to_id && !known.has(m.reply_to_id)).map((m) => m.reply_to_id))]
      .filter((id) => !extraOriginals[id])
    if (!missing.length) return
    let cancelled = false
    supabase
      .from('messages')
      .select('*')
      .in('id', missing)
      .then(({ data }) => {
        if (cancelled) return
        setExtraOriginals((prev) => {
          const next = { ...prev }
          for (const row of data ?? []) next[row.id] = row
          return next
        })
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages])

  // A conversation's unread count clears when it is opened, and the current
  // conversation's count clears again when the tab regains focus.
  // Coming onto the screen (opened, or slid back in) marks what's shown as read.
  useEffect(() => {
    if (!chatActive) return
    clearUnread(viewKey(view))
    markAsRead(messagesRef.current)
    refreshReactions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, chatActive])

  useEffect(() => {
    const onFocus = () => {
      if (!document.hidden && activeRef.current) clearUnread(viewKey(viewRef.current))
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Document title carries the total unread count, so a hidden tab still
  // shows at a glance that something arrived.
  const totalUnread = Object.values(unread).reduce((sum, n) => sum + n, 0)
  useEffect(() => {
    document.title = totalUnread > 0 ? `(${totalUnread}) Group Chat` : 'Group Chat'
    return () => {
      document.title = 'Group Chat'
    }
  }, [totalUnread])

  // The toast auto-dismisses after a few seconds; a close button dismisses
  // it immediately (see render). Restart the timer on every new notice.
  useEffect(() => {
    if (!notice) return
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => setNotice(null), 5000)
    return () => clearTimeout(noticeTimer.current)
  }, [notice])

  async function toggleBrowserNotifications(on) {
    if (!on) {
      setBrowserNotifications(false)
      try {
        localStorage.setItem('chat-notifications', 'off')
      } catch {
        // storage unavailable; the toggle just won't persist
      }
      return
    }
    // Permission is requested only when the user turns this on, never on
    // page load, and never again after a denial: a denied toggle simply
    // stays off and the in-app toast keeps working.
    if (typeof Notification === 'undefined') {
      setNotificationPermission('unsupported')
      setError('Browser notifications are not supported here. The in-app notice still works.')
      return
    }
    let permission = Notification.permission
    if (permission === 'default') permission = await Notification.requestPermission()
    setNotificationPermission(permission)
    if (permission !== 'granted') return
    setBrowserNotifications(true)
    try {
      localStorage.setItem('chat-notifications', 'on')
    } catch {
      // storage unavailable; the toggle just won't persist
    }
  }

  // ---- web push ----------------------------------------------------------
  // VAPID public keys are base64url; the Push API needs the raw bytes.
  function urlBase64ToUint8Array(base64) {
    const padding = '='.repeat((4 - (base64.length % 4)) % 4)
    const raw = window.atob(base64.replace(/-/g, '+').replace(/_/g, '/') + padding)
    return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)))
  }

  // FIX (blank-page crash): this used to be a plain function that returned
  // null when service workers or PushManager were unavailable, but the
  // mount effect below calls getPushRegistration().then(...). Calling
  // .then on null throws a synchronous TypeError inside the effect, and
  // with no error boundary React unmounts the whole tree, leaving the
  // white blank page seen live. iOS Safari tabs (and any browser without
  // PushManager) hit exactly this path. Making it async means it always
  // returns a promise, resolving to null when push is unavailable, so the
  // chain below is safe and push simply stays off.
  async function getPushRegistration() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null
    return navigator.serviceWorker.register('/sw.js')
  }

  // Detect an existing subscription on load, without asking for anything:
  // permission is only requested from the toggle below.
  useEffect(() => {
    let cancelled = false
    getPushRegistration()
      .then((reg) => reg?.pushManager.getSubscription())
      .then((sub) => {
        if (cancelled) return
        if (sub) {
          setPushSubscribed(true)
          setPushStatus('on')
        } else {
          setPushStatus('off')
        }
      })
      .catch(() => {
        if (!cancelled) setPushStatus('unsupported')
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A notification tap on an already-open app focuses it and tells it to
  // open the conversation, instead of opening a second tab.
  useEffect(() => {
    const onServiceWorkerMessage = (e) => {
      const v = e.data?.view
      if (e.data?.type !== 'open-conversation' || !v) return
      if (v.type === 'group') openConversation(v.groupId ? { type: 'group', groupId: v.groupId } : { type: 'group' })
      else if (v.type === 'dm' && v.peerId) openConversation({ type: 'dm', peerId: v.peerId })
      else if (v.type === 'owner' && v.aId && v.bId && isOwnerRef.current) {
        openConversation({ type: 'owner', aId: v.aId, bId: v.bId })
      }
    }
    navigator.serviceWorker?.addEventListener('message', onServiceWorkerMessage)
    return () => navigator.serviceWorker?.removeEventListener('message', onServiceWorkerMessage)
  }, [])

  async function togglePush(on) {
    setPushError('')
    if (!on) {
      try {
        const reg = await getPushRegistration()
        const sub = await reg?.pushManager.getSubscription()
        if (sub) {
          await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint)
          await sub.unsubscribe()
        }
      } catch (err) {
        setPushError(err.message)
      }
      setPushSubscribed(false)
      setPushStatus('off')
      return
    }
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') {
      setPushStatus('unsupported')
      setPushError('This browser does not support web push. The in-app notice still works.')
      return
    }
    let permission = Notification.permission
    if (permission === 'default') permission = await Notification.requestPermission()
    setNotificationPermission(permission)
    if (permission !== 'granted') {
      setPushStatus('denied')
      return
    }
    // The public VAPID key comes from the server, which creates the key pair
    // the first time anyone turns push on (api/push/key.js). A key set at
    // build time in VITE_VAPID_PUBLIC_KEY still takes precedence.
    let vapidKey = import.meta.env.VITE_VAPID_PUBLIC_KEY
    if (!vapidKey) {
      try {
        const res = await fetch('/api/push/key')
        const body = await res.json()
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
        vapidKey = body.publicKey
      } catch (err) {
        setPushStatus('unconfigured')
        setPushError(`Push isn't available on this server yet: ${err.message}`)
        return
      }
    }
    try {
      const reg = await getPushRegistration()
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      })
      const json = sub.toJSON()
      const { error: dbErr } = await supabase.from('push_subscriptions').upsert(
        { user_id: myId, endpoint: sub.endpoint, keys: json.keys },
        { onConflict: 'endpoint' },
      )
      if (dbErr) {
        await sub.unsubscribe()
        throw dbErr
      }
      setPushSubscribed(true)
      setPushStatus('on')
    } catch (err) {
      setPushStatus('error')
      setPushError(err.message)
    }
  }

  function filterConversation(query, v) {
    // Cleared history (0029): nothing at or below my clear boundary is
    // ever loaded for me again. Owner views are never cleared.
    const boundary = v.type === 'owner' ? null : clearsRef.current[viewKey(v)]
    if (boundary != null) query = query.gt('id', boundary)
    if (v.type === 'group') {
      return v.groupId ? query.eq('group_id', v.groupId) : query.is('recipient_id', null).is('group_id', null)
    }
    if (v.type === 'owner') {
      return query.or(
        `and(user_id.eq.${v.aId},recipient_id.eq.${v.bId}),and(user_id.eq.${v.bId},recipient_id.eq.${v.aId})`,
      )
    }
    return query.or(
      `and(user_id.eq.${myId},recipient_id.eq.${v.peerId}),and(user_id.eq.${v.peerId},recipient_id.eq.${myId})`,
    )
  }

  function openDm(id) {
    // AI members are DM-able only once Mubarak has approved and assigned
    // them to this user (migration 0021). The owner is exempt. The DB
    // trigger enforces this too — this is the friendly check, so the user
    // sees guidance instead of a failed send.
    if (aiIds.has(id) && !isOwner && !approvedAgentIds(myRequests).has(id)) {
      setError(`This AI agent has not been assigned to you yet — request one from the home screen and wait for ${adminRef} to approve it.`)
      return
    }
    // A restricted (public-signup) user may only open an approved assigned
    // agent DM — never a human DM — with one exception: a DM with Mubarak
    // himself, so the user can read the welcome message sent on approval.
    // (Sending a reply there is allowed: it is the admin. The DB trigger
    // only gates AI recipients, so the message saves like any other DM.)
    if (isRestricted && !approvedAgentIds(myRequests).has(id) && id !== ownerId) {
      setError(`This chat is not available to you — request an AI agent from the home screen and wait for ${adminRef} to approve it.`)
      return
    }
    addDmPeer(id)
    openConversation({ type: 'dm', peerId: id })
  }

  const ensureProfile = useCallback(async (userId) => {
    if (profilesRef.current[userId]) return
    const { data } = await supabase.from('profiles').select('id, username, avatar_path, is_ai, last_seen_at').eq('id', userId).single()
    if (data) applyProfile(data)
  }, [])

  const applyProfile = (row) => {
    setProfiles((p) => ({ ...p, [row.id]: row.username }))
    setAvatars((a) => ({ ...a, [row.id]: avatarUrl(row.avatar_path) }))
    if (row.last_seen_at) setLastSeen((l) => ({ ...l, [row.id]: Date.parse(row.last_seen_at) }))
    if (row.is_ai != null) {
      setAiIds((prev) => {
        if (prev.has(row.id) === row.is_ai) return prev
        const next = new Set(prev)
        if (row.is_ai) next.add(row.id)
        else next.delete(row.id)
        return next
      })
    }
  }

  const addMessage = useCallback(
    (msg) => {
      setMessages((prev) => {
        if (prev.some((m) => m.id === msg.id)) return prev
        // Your own message arriving over realtime before its save finished:
        // it replaces the "sending" bubble in place instead of doubling it.
        const pending = prev.findIndex(
          (m) =>
            m._status &&
            m.user_id === msg.user_id &&
            (msg.attachment_path
              ? m.attachment_path === msg.attachment_path
              : !m._file && (m.content ?? null) === (msg.content ?? null)) &&
            (m.recipient_id ?? null) === (msg.recipient_id ?? null) &&
            (m.group_id ?? null) === (msg.group_id ?? null),
        )
        if (pending === -1) return [...prev, msg]
        const next = prev.slice()
        next[pending] = msg
        return next
      })
      setReactions((prev) => (prev[msg.id] ? prev : { ...prev, [msg.id]: [] }))
      ensureProfile(msg.user_id)
      if (msg.attachment_path) signUrls([msg.attachment_path])
      if (typeof msg.id === 'number') loadAttachments([msg.id])
    },
    [ensureProfile, signUrls, loadAttachments],
  )

  const applyReaction = useCallback((messageId, userId, emoji, present) => {
    setReactions((prev) => {
      const list = prev[messageId] ?? []
      const exists = list.some((r) => r.user_id === userId && r.emoji === emoji)
      if (present === exists) return prev
      return {
        ...prev,
        [messageId]: present
          ? [...list, { user_id: userId, emoji }]
          : list.filter((r) => !(r.user_id === userId && r.emoji === emoji)),
      }
    })
  }, [])

  // ---- initial load + realtime ---------------------------------------------

  // Reload my requests (and Mubarak's pending list) after a submit or a
  // decision, and from the realtime subscription below. A failure is
  // swallowed on purpose: until migration 0021 is applied live the
  // table does not exist, and the feature simply stays hidden.
  const reloadAgentRequests = useCallback(async () => {
    try {
      setMyRequests(await fetchMyRequests(myId))
      if (isOwnerRef.current) setPendingRequests(await fetchPendingRequests())
    } catch {
      // Table not live yet, or a transient failure: not worth an error toast.
    }
  }, [myId])
  const reloadAgentRequestsRef = useRef(() => {})
  reloadAgentRequestsRef.current = reloadAgentRequests

  useEffect(() => {
    let cancelled = false

    async function load() {
      const [{ data: meRow }, { data: profileRows }, { data: dmRows, error: dmErr }, requestRows] = await Promise.all([
        supabase.from('profiles').select('id, username').eq('id', myId).maybeSingle(),
        supabase.from('profiles').select('id, username, avatar_path, is_ai, last_seen_at'),
        supabase
          .from('messages')
          .select('user_id, recipient_id')
          .not('recipient_id', 'is', null)
          .or(`user_id.eq.${myId},recipient_id.eq.${myId}`)
          .limit(1000),
        fetchMyRequests(myId).catch(() => null),
      ])
      if (cancelled) return
      setMe(meRow ?? null)
      if (!meRow) return setLoading(false)
      if (dmErr) setError(dmErr.message)
      setProfiles(Object.fromEntries((profileRows ?? []).map((p) => [p.id, p.username])))
      setAvatars(Object.fromEntries((profileRows ?? []).map((p) => [p.id, avatarUrl(p.avatar_path)])))
      setAiIds(new Set((profileRows ?? []).filter((p) => p.is_ai).map((p) => p.id)))
      setLastSeen(
        Object.fromEntries((profileRows ?? []).filter((p) => p.last_seen_at).map((p) => [p.id, Date.parse(p.last_seen_at)])),
      )
      if (requestRows) setMyRequests(requestRows)
      // Peers the user already has a DM conversation with, from message history.
      const peers = new Set()
      for (const row of dmRows ?? []) {
        if (row.user_id === myId && row.recipient_id) peers.add(row.recipient_id)
        else if (row.recipient_id === myId) peers.add(row.user_id)
      }
      setDmPeers([...peers])
      // Owner only: every private-chat pair between other members, from
      // message history the owner can read once migration 0004 is applied.
      // Before that migration, this query is still limited by the 0003
      // policies, so it simply returns the owner's own pairs, which are
      // filtered out below and never shown in the owner section.
      if (meRow?.username === 'mubarak') {
        const { data: allDmRows } = await supabase
          .from('messages')
          .select('user_id, recipient_id')
          .not('recipient_id', 'is', null)
          .limit(1000)
        const pairs = new Map()
        for (const row of allDmRows ?? []) {
          if (!row.user_id || !row.recipient_id || row.user_id === row.recipient_id) continue
          if (row.user_id === myId || row.recipient_id === myId) continue
          pairs.set(pairKey(row.user_id, row.recipient_id), [row.user_id, row.recipient_id].sort())
        }
        setOwnerPairs([...pairs.values()])
        try {
          setPendingRequests(await fetchPendingRequests())
        } catch {
          // Table not live yet: Mubarak's request list simply stays empty.
        }
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [myId])

  // Escape closes an open sheet, or goes back to the list on a phone.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (document.querySelector('.lightbox, .viewer, .call-screen')) return
      if (showMembers) setShowMembers(false)
      else if (showSettings) setShowSettings(false)
      else if (!wide && screen === 'chat' && !document.activeElement?.closest?.('.composer')) goBack()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showMembers, showSettings, wide, screen, goBack])

  // Load the currently selected conversation (group or one DM) from scratch.
  useEffect(() => {
    if (me === undefined || me === null) return
    let cancelled = false
    // Paint from the conversation cache at once if there is one: the chat
    // opens with its messages already on screen, and the network fetch
    // below refreshes them in the background. Without a cache, keep the
    // old behaviour — blank screen with "Loading messages…" until the
    // fetch returns. Reactions, reads and photos are re-fetched fresh for
    // the cached rows, so nothing stale is shown for long.
    const boundary = view.type === 'owner' ? null : clearsRef.current[viewKey(view)]
    const cachedAll = readConvCache(myId, viewKey(view))
    const cached = cachedAll?.filter((m) => boundary == null || m.id > boundary)
    if (cached?.length) {
      setMessages(cached)
      setHasMore(cached.length === CONV_CACHE_KEEP)
      setLoading(false)
      loadReactions(cached.map((m) => m.id))
      loadReads(cached.map((m) => m.id))
      markAsRead(cached)
      signUrls(cached.map((m) => m.attachment_path))
      loadAttachments(cached.map((m) => m.id))
    } else {
      setLoading(true)
      setMessages([])
      setHasMore(false)
    }
    stickToBottom.current = true
    async function load() {
      const { data: msgRows, error: msgErr } = await filterConversation(
        supabase.from('messages').select('*').order('id', { ascending: false }).limit(PAGE_SIZE),
        view,
      )
      if (cancelled) return
      if (msgErr) setError(msgErr.message)
      const rows = (msgRows ?? []).reverse()
      setMessages(rows)
      setHasMore((msgRows ?? []).length === PAGE_SIZE)
      setLoading(false)
      loadReactions(rows.map((m) => m.id))
      loadReads(rows.map((m) => m.id))
      markAsRead(rows)
      signUrls(rows.map((m) => m.attachment_path))
      loadAttachments(rows.map((m) => m.id))
      if (pendingJumpRef.current) {
        const id = pendingJumpRef.current
        pendingJumpRef.current = null
        jumpTo(id, rows)
      }
    }
    load()
    loadPins()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me, view])

  // Save the open conversation's messages for the next cold open, whenever
  // they change. Only real sent messages, newest 50; never an empty save,
  // so a first paint can never wipe a good cache.
  useEffect(() => {
    if (!myId) return
    const rows = messages.filter((m) => m && typeof m.id === 'number' && !m._status).slice(-CONV_CACHE_KEEP)
    if (!rows.length) return
    try {
      localStorage.setItem(
        CONV_CACHE_KEY(myId, viewKey(view)),
        JSON.stringify({ v: CONV_CACHE_VERSION, savedAt: Date.now(), messages: rows }),
      )
    } catch {
      // Storage full / private mode: the chat just loads from the network.
    }
  }, [myId, messages, view])

  // ---- never miss a message --------------------------------------------------
  // Phones cut the realtime connection whenever the app is in the background
  // or the network blips, and messages sent meanwhile are not replayed. So:
  // after every (re)connect, whenever the app comes back to the screen or
  // back online, and every few seconds while it is open, fetch everything
  // newer than the last message seen and run it through the live handler.
  const seenIdsRef = useRef(new Set())
  const lastIdRef = useRef(null)
  const incomingRef = useRef(null)
  const catchingUpRef = useRef(false)
  // True while the 'group-chat' realtime channel is SUBSCRIBED. The polling
  // timer below uses this to skip its 4-second catch-up while realtime is
  // already delivering messages, reads, reactions and tools live.
  const realtimeLiveRef = useRef(false)
  const messagesRef = useRef(messages)
  messagesRef.current = messages

  useEffect(() => {
    if (!myId) return
    supabase
      .from('messages')
      .select('id')
      .order('id', { ascending: false })
      .limit(1)
      .then(({ data }) => {
        if (lastIdRef.current == null) lastIdRef.current = data?.[0]?.id ?? 0
      })
  }, [myId])

  const catchUp = useCallback(async () => {
    if (catchingUpRef.current || lastIdRef.current == null) return
    catchingUpRef.current = true
    try {
      for (let page = 0; page < 5; page++) {
        const { data, error: err } = await supabase
          .from('messages')
          .select('*')
          .gt('id', lastIdRef.current)
          .order('id')
          .limit(100)
        if (err || !data?.length) break
        for (const m of data) incomingRef.current?.(m)
        if (data.length < 100) break
      }
    } finally {
      catchingUpRef.current = false
    }
  }, [])

  // Read receipts can be missed the same way; refresh them for your own
  // messages in view.
  const refreshReads = useCallback(() => {
    const own = messagesRef.current.filter((m) => m.user_id === myId).map((m) => m.id)
    if (own.length) loadReads(own.slice(-50))
  }, [myId, loadReads])

  // Reactions (tapbacks) can be missed the same way, e.g. an AI reacting
  // while the phone was in the background: re-read them for what's on screen.
  const refreshReactions = useCallback(() => {
    const ids = messagesRef.current.filter((m) => typeof m.id === 'number').slice(-60).map((m) => m.id)
    if (ids.length) loadReactions(ids)
  }, [loadReactions])

  useEffect(() => {
    const onBack = () => {
      if (document.visibilityState !== 'visible') return
      catchUp()
      refreshReads()
      refreshReactions()
      // Skip-and-keep on owner view and on the chat list: markAsRead returns
      // early there (no view, owner view, or chat off-screen), so draining
      // unconditionally would silently drop those reads. On those foregrounds
      // the pending reads stay queued and are flushed on a later foreground
      // into a non-owner chat.
      //
      // Pre-existing limitation, unchanged: returning into a DIFFERENT
      // non-owner chat drains the queue but markAsRead filters rows to the
      // current view, so reads queued under the old view are dropped on this
      // return. Rescuing them would need markAsRead to accept the captured
      // view; deliberately not done here. A future reader should not "fix"
      // the guard back to an unconditional drain.
      if (activeRef.current && viewRef.current && viewRef.current.type !== 'owner') {
        const pending = pendingReadsRef.current
        pendingReadsRef.current = []
        if (pending.length) markAsRead(pending)
      }
    }
    document.addEventListener('visibilitychange', onBack)
    window.addEventListener('focus', onBack)
    window.addEventListener('online', onBack)
    let tick = 0
    let liveTick = 0
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      if (realtimeLiveRef.current) {
        // Realtime already delivers new messages, read receipts, reactions
        // and tools live, so the 4-second poll is redundant. Keep only a
        // slow safety net (one catch-up every ~3 minutes) in case realtime
        // stalls silently without changing status. Returning to the
        // foreground, regaining focus/network, and the SUBSCRIBED handler
        // still catch up immediately.
        if (++liveTick % 45 === 0) catchUp()
        return
      }
      liveTick = 0
      catchUp()
      if (++tick % 3 === 0) {
        refreshReactions()
        refreshReads()
        reloadToolsRef.current()
      }
    }, 4000)
    return () => {
      document.removeEventListener('visibilitychange', onBack)
      window.removeEventListener('focus', onBack)
      window.removeEventListener('online', onBack)
      clearInterval(timer)
    }
  }, [catchUp, refreshReads, refreshReactions, markAsRead])

  useEffect(() => {
    // One handler for every new message, whether it came live over the
    // realtime channel or from catchUp() after the connection dropped.
    const onInsert = (m) => {
        if (seenIdsRef.current.has(m.id)) return
        seenIdsRef.current.add(m.id)
        if (lastIdRef.current == null || m.id > lastIdRef.current) lastIdRef.current = m.id
        clearTyping(m.user_id)
        bumpLast(m)
        const peer = dmPeerOf(m)
        if (peer) {
          // A DM for a peer not currently being viewed still adds that peer
          // to the side panel list, without leaking the message into the
          // current view. If it is from someone else, it also becomes a
          // realtime notification (toast, unread count, optional browser
          // notification) for that DM. Own messages never notify.
          addDmPeer(peer)
          ensureProfile(m.user_id)
          if (!isMessageForView(m, viewRef.current)) {
            if (m.user_id !== myId) {
              playReceive()
              notify(m)
            }
            return
          }
        } else if (m.recipient_id != null) {
          // A DM between two other members: it belongs in the owner's
          // list only, never in the group view or a participant's DM view,
          // and it never names the owner as a participant. The owner, and
          // only the owner, gets a notification labelled as an owner view.
          if (viewRef.current.type === 'owner' && isMessageForView(m, viewRef.current)) {
            playReceive()
            addMessage(m)
            if (!activeRef.current) notify(m)
            return
          }
          addOwnerPair(m.user_id, m.recipient_id)
          ensureProfile(m.user_id)
          if (isOwnerRef.current && m.user_id !== myId) {
            playReceive()
            notify(m)
          }
          return
        } else if (!isMessageForView(m, viewRef.current)) {
          // A group message arriving while another conversation is viewed:
          // it is not added to the current view, but it does notify (named
          // groups: only their members; the owner can see others silently).
          if (m.group_id && !groupsRef.current[m.group_id]) loadGroups()
          if (m.group_id && groupsRef.current[m.group_id] && !groupsRef.current[m.group_id].members.includes(myId)) return
          if (m.user_id !== myId) {
            playReceive()
            notify(m)
          }
          return
        }
        addMessage(m)
        if (m.user_id !== myId) {
          playReceive()
          // Loaded in the background (phone showing the list): it's unread.
          if (activeRef.current) markAsRead([m])
          else notify(m)
        }
    }
    incomingRef.current = onInsert

    const channel = supabase
      .channel('group-chat')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, ({ new: m }) => onInsert(m))
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages' }, ({ old }) => {
        setMessages((prev) => prev.filter((m) => m.id !== old.id))
        if (Object.values(lastRef.current).some((m) => m.id === old.id)) loadInbox()
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'message_reads' }, ({ new: r }) => {
        setReadTimes((prev) => ({ ...prev, [r.message_id]: { ...(prev[r.message_id] ?? {}), [r.user_id]: r.read_at } }))
        setReads((prev) => {
          const list = prev[r.message_id] ?? []
          if (list.includes(r.user_id)) return prev
          return { ...prev, [r.message_id]: [...list, r.user_id] }
        })
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'reactions' }, ({ new: r }) =>
        applyReaction(r.message_id, r.user_id, r.emoji, true),
      )
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'reactions' }, ({ old: r }) =>
        applyReaction(r.message_id, r.user_id, r.emoji, false),
      )
      .on('postgres_changes', { event: '*', schema: 'public', table: 'message_pins' }, () => reloadToolsRef.current())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'polls' }, () => reloadToolsRef.current())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'poll_votes' }, () => reloadToolsRef.current())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_groups' }, () => loadGroups())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_group_members' }, () => {
        loadGroups()
        loadInbox()
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, ({ new: row }) => {
        if (row?.id) applyProfile(row)
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'agent_requests' }, () => reloadAgentRequestsRef.current())
      .on('presence', { event: 'sync' }, () => {
        const ids = new Set(
          Object.values(channel.presenceState())
            .flat()
            .map((p) => p?.user_id)
            .filter(Boolean),
        )
        setOnline([...ids])
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          realtimeLiveRef.current = true
          channel.track({ user_id: myId })
          // (Re)connected: fetch anything sent while the connection was down.
          catchUp()
          refreshReads()
        } else {
          realtimeLiveRef.current = false
          // Dropped or errored: poll once now; the 4-second interval above
          // takes over until realtime resubscribes (its SUBSCRIBED handler
          // catches up again).
          if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') catchUp()
        }
      })

    return () => {
      realtimeLiveRef.current = false
      incomingRef.current = null
      supabase.removeChannel(channel)
    }
  }, [myId, catchUp, refreshReads, addMessage, applyReaction, dmPeerOf, addDmPeer, addOwnerPair, ensureProfile, isMessageForView, notify, markAsRead, bumpLast, loadInbox, loadGroups])

  async function loadOlder() {
    const oldest = messages[0]
    if (!oldest) return
    const { data } = await filterConversation(
      supabase
        .from('messages')
        .select('*')
        .lt('id', oldest.id)
        .order('id', { ascending: false })
        .limit(PAGE_SIZE),
      view,
    )
    const rows = (data ?? []).reverse()
    const el = listRef.current
    preserveScroll.current = el.scrollHeight - el.scrollTop
    setMessages((prev) => [...rows, ...prev])
    setHasMore((data ?? []).length === PAGE_SIZE)
    loadReactions(rows.map((m) => m.id))
    loadReads(rows.map((m) => m.id))
    markAsRead(rows)
    signUrls(rows.map((m) => m.attachment_path))
    loadAttachments(rows.map((m) => m.id))
  }

  // ---- team tools ----------------------------------------------------------

  // Pinned messages of the open chat, newest pin first.
  async function loadPins() {
    const { data } = await supabase
      .from('message_pins')
      .select('message_id, pinned_at, messages!inner(*)')
      .order('pinned_at', { ascending: false })
      .limit(100)
    const v = viewRef.current
    setPins((data ?? []).map((p) => p.messages).filter((m) => m && isMessageForView(m, v) && !isClearedMsg(m)))
  }

  // Polls for the poll messages on screen (their text starts with 📊).
  const loadPolls = useCallback(async (ids) => {
    if (!ids.length) return
    const { data } = await supabase.from('polls').select('id, message_id, question, options, multiple, poll_votes(user_id, option)').in('message_id', ids)
    setPolls((prev) => {
      const next = { ...prev }
      for (const p of data ?? []) next[p.message_id] = p
      return next
    })
  }, [])
  const pollIds = messages.filter((m) => typeof m.id === 'number' && m.content?.startsWith('📊 ')).map((m) => m.id)
  const pollKey = pollIds.join(',')
  useEffect(() => {
    loadPolls(pollIds)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollKey, loadPolls])
  const reloadToolsRef = useRef(() => {})
  reloadToolsRef.current = () => {
    loadPins()
    loadPolls(pollIds)
  }

  async function togglePin(msg) {
    const pinned = pins.some((p) => p.id === msg.id)
    const { error: err } = pinned
      ? await supabase.from('message_pins').delete().eq('message_id', msg.id)
      : await supabase.from('message_pins').insert({ message_id: msg.id })
    if (err) setError(err.message)
    loadPins()
  }

  async function createPoll({ question, options, multiple = false }) {
    question = question?.trim() || 'Poll'
    const summary = question === 'Poll' ? `Poll: ${options.join(', ')}` : question
    const { data: msg, error: err } = await supabase
      .from('messages')
      .insert({ content: `📊 ${summary}`.slice(0, 4000), recipient_id: peerId, group_id: groupId })
      .select()
      .single()
    if (err) return setError(err.message)
    const { error: pErr } = await supabase.from('polls').insert({ message_id: msg.id, question, options, multiple })
    if (pErr) {
      await supabase.from('messages').delete().eq('id', msg.id)
      return setError(pErr.message)
    }
    stickToBottom.current = true
    addMessage(msg)
    loadPolls([msg.id])
    playSend()
    return true
  }

  // Scroll to a message and flash it. If it's older than what's loaded, load
  // the history around it first.
  async function jumpTo(id, rows = messagesRef.current) {
    const show = () =>
      requestAnimationFrame(() => {
        document.getElementById(`msg-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        setFlashId(id)
        setTimeout(() => setFlashId((f) => (f === id ? null : f)), 1800)
      })
    if (rows.some((m) => m.id === id)) return show()
    const v = viewRef.current
    const [{ data: older }, { data: newer }] = await Promise.all([
      filterConversation(supabase.from('messages').select('*').lte('id', id).order('id', { ascending: false }).limit(60), v),
      filterConversation(supabase.from('messages').select('*').gt('id', id).order('id').limit(300), v),
    ])
    const page = [...(older ?? []).reverse(), ...(newer ?? [])]
    if (!page.some((m) => m.id === id)) return setError('That message is no longer available.')
    stickToBottom.current = false
    preserveScroll.current = null
    setMessages(page)
    setHasMore((older ?? []).length === 60)
    loadReactions(page.map((m) => m.id))
    signUrls(page.map((m) => m.attachment_path))
    loadAttachments(page.map((m) => m.id))
    setTimeout(show, 60)
  }

  // Open the chat a message belongs to (from search) and jump to it.
  function openMessage(m) {
    setToolSheet(null)
    const v = m.group_id
      ? { type: 'group', groupId: m.group_id }
      : m.recipient_id == null
        ? { type: 'group' }
        : m.user_id === myId || m.recipient_id === myId
          ? { type: 'dm', peerId: m.user_id === myId ? m.recipient_id : m.user_id }
          : { type: 'owner', aId: [m.user_id, m.recipient_id].sort()[0], bId: [m.user_id, m.recipient_id].sort()[1] }
    if (viewKey(v) === viewKey(viewRef.current)) {
      openConversation(v)
      jumpTo(m.id)
    } else {
      pendingJumpRef.current = m.id
      openConversation(v)
    }
  }

  // ---- scrolling -----------------------------------------------------------

  const scrollToBottom = useCallback(() => {
    const el = listRef.current
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
  }, [])

  // A poll card is taller than its placeholder text: stay pinned to the bottom.
  useLayoutEffect(() => {
    scrollToBottom()
  }, [polls, scrollToBottom])

  // A typing bubble appearing at the bottom keeps the view pinned there.
  const typingCount = typing.typers.length
  useLayoutEffect(() => {
    if (typingCount) scrollToBottom()
  }, [typingCount, scrollToBottom])

  useLayoutEffect(() => {
    const el = listRef.current
    if (!el) return
    if (preserveScroll.current != null) {
      el.scrollTop = el.scrollHeight - preserveScroll.current
      preserveScroll.current = null
    } else {
      scrollToBottom()
    }
  }, [messages, scrollToBottom])

  // Audio can only start after a user gesture; keep the last messages in view
  // when the keyboard opens or the window resizes.
  useEffect(() => {
    window.addEventListener('pointerdown', unlockAudio)
    window.addEventListener('keydown', unlockAudio)
    window.addEventListener('app-viewport', scrollToBottom)
    return () => {
      window.removeEventListener('pointerdown', unlockAudio)
      window.removeEventListener('keydown', unlockAudio)
      window.removeEventListener('app-viewport', scrollToBottom)
    }
  }, [scrollToBottom])

  function onScroll() {
    const el = listRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottom.current = distanceFromBottom < 120
    // Jump to latest appears only when scrolled up away from the bottom.
    // It never appears at the bottom, and it never scrolls on its own:
    // only a tap on it scrolls, so reading older messages is undisturbed.
    setShowJumpToLatest(distanceFromBottom >= 120)
  }

  function jumpToLatest() {
    const el = listRef.current
    stickToBottom.current = true
    setShowJumpToLatest(false)
    // The user has now seen the newest messages: clear this conversation's
    // unread count and mark what is on screen as read, as opening the
    // conversation does elsewhere.
    try {
      clearUnread(viewKey(view))
    } catch {
      // clearUnread is a no-op if the conversation key is unavailable
    }
    markAsRead(messagesRef.current)
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    else scrollToBottom()
  }

  // ---- actions -------------------------------------------------------------

  async function send({ text, file, files, duration }) {
    // Owner view is read-only; the composer is hidden there, and this is
    // the second line of defence if send is ever called from that view.
    if (viewRef.current.type === 'owner') return false
    setError('')

    // A reply only quotes a message from the conversation being sent in.
    // replyTo is cleared on every view change, so this check is a second
    // line: if the quoted message is no longer in this view, send plain.
    const replyToId =
      replyTo && messages.some((m) => m.id === replyTo.id && !m._status) ? replyTo.id : null
    // Multiple pictures: one message, up to 5, never 5 separate messages.
    if (Array.isArray(files) && files.length) {
      const picked = files.slice(0, MAX_ATTACHMENTS)
      if (files.length > MAX_ATTACHMENTS) setError('Maximum 5 pictures at a time')
      if (picked.some((f) => f.size > MAX_FILE_BYTES)) {
        setError('Files must be 25 MB or smaller.')
        return false
      }
      if (picked.length === 1) return send({ text, file: picked[0], duration })
      const tempId = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const localUrls = picked.map((f) => URL.createObjectURL(f))
      const draft = {
        id: tempId,
        user_id: myId,
        recipient_id: peerId,
        group_id: groupId,
        reply_to_id: replyToId,
        content: text || null,
        created_at: new Date().toISOString(),
        attachment_path: `pending/${tempId}`,
        attachment_name: picked[0].name,
        attachment_type: picked[0].type || 'application/octet-stream',
        attachment_size: picked[0].size,
        _status: 'sending',
        _files: picked,
        _localUrls: localUrls,
        _localUrl: localUrls[0],
      }
      stickToBottom.current = true
      setMessages((prev) => [...prev, draft])
      bumpLast(draft)
      setReplyTo(null)
      playSend()
      deliver(draft)
      return true
    }

    // Text: show it straight away, save in the background (deliver below).
    if (!file) {
      const draft = {
        id: `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        user_id: myId,
        recipient_id: peerId,
        group_id: groupId,
        reply_to_id: replyToId,
        content: text || null,
        created_at: new Date().toISOString(),
        _status: 'sending',
      }
      stickToBottom.current = true
      setMessages((prev) => [...prev, draft])
      bumpLast(draft)
      setReplyTo(null)
      playSend()
      deliver(draft)
      return true
    }

    // Photo, video, voice note or file: show it at once from the local copy,
    // then shrink (photos), upload with progress and save in the background.
    if (file.size > MAX_FILE_BYTES) {
      setError('Files must be 25 MB or smaller.')
      return false
    }
    const tempId = `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const draft = {
      id: tempId,
      user_id: myId,
      recipient_id: peerId,
      group_id: groupId,
      reply_to_id: replyToId,
      content: text || null,
      created_at: new Date().toISOString(),
      attachment_path: `pending/${tempId}`,
      attachment_name: file.name,
      attachment_type: file.type || 'application/octet-stream',
      attachment_size: file.size,
      attachment_duration: file.type?.startsWith('audio/') && duration ? duration : null,
      _status: 'sending',
      _file: file,
      _localUrl: URL.createObjectURL(file),
    }
    stickToBottom.current = true
    setMessages((prev) => [...prev, draft])
    bumpLast(draft)
    setReplyTo(null)
    playSend()
    deliver(draft)
    return true
  }

  // Saves an optimistic text message. On success the temporary bubble becomes
  // the real message (or is dropped if realtime already delivered it); on
  // failure it stays, marked "Not delivered", with Tap to retry.
  async function deliver(draft) {
    // Multi-file draft: upload each file, save one message with the
    // first file in its legacy columns, then save every file in
    // message_attachments (0018). On failure, remove what was uploaded
    // and mark the draft failed, never leave orphan uploads unreported.
    if (Array.isArray(draft._files) && draft._files.length) {
      const uploaded = []
      try {
        for (let i = 0; i < draft._files.length; i++) {
          const f = draft._files[i]
          const prepared = await prepareForUpload(f)
          const safeName = prepared.name.replace(/[^\w.-]+/g, '_').slice(-120) || 'file'
          const path = `${myId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`
          await uploadWithProgress(path, prepared, (p) =>
            setUploadProgress((prev) => ({ ...prev, [draft.id]: (i + p) / draft._files.length })),
          )
          uploaded.push({ path, name: prepared.name, type: prepared.type || f.type, size: prepared.size })
        }
      } catch (err) {
        setError(err.message)
        if (uploaded.length) supabase.storage.from(BUCKET).remove(uploaded.map((u) => u.path))
        setMessages((prev) => prev.map((m) => (m.id === draft.id ? { ...m, _status: 'failed' } : m)))
        return
      }
      setUrls((prev) => {
        const next = { ...prev }
        uploaded.forEach((u, i) => { next[u.path] = draft._localUrls?.[i] ?? draft._localUrl })
        return next
      })
      setMessages((prev) =>
        prev.map((m) => (m.id === draft.id ? { ...m, attachment_path: uploaded[0].path, _uploadedPaths: uploaded.map((u) => u.path), _uploads: uploaded } : m)),
      )
      const first = uploaded[0]
      const { data, error: insErr } = await supabase
        .from('messages')
        .insert({
          content: draft.content,
          recipient_id: draft.recipient_id,
          group_id: draft.group_id ?? null,
          reply_to_id: draft.reply_to_id,
          attachment_path: first.path,
          attachment_name: first.name,
          attachment_type: first.type,
          attachment_size: first.size,
        })
        .select()
        .single()
      setUploadProgress((prev) => {
        if (!(draft.id in prev)) return prev
        const next = { ...prev }
        delete next[draft.id]
        return next
      })
      if (insErr || !data) {
        supabase.storage.from(BUCKET).remove(uploaded.map((u) => u.path))
        setMessages((prev) => prev.map((m) => (m.id === draft.id ? { ...m, _status: 'failed' } : m)))
        if (insErr) setError(insErr.message)
        return
      }
      const { error: attErr } = await supabase.from('message_attachments').insert(
        uploaded.map((u, i) => ({
          message_id: data.id,
          position: i,
          attachment_path: u.path,
          attachment_name: u.name,
          attachment_type: u.type,
          attachment_size: u.size,
        })),
      )
      if (attErr) setError(`Message saved, but extra pictures could not be saved: ${attErr.message}`)
      const saved = { ...data, attachments: uploaded.map((u, i) => ({ ...u, position: i })) }
      setMessages((prev) =>
        prev.some((m) => m.id === data.id)
          ? prev.filter((m) => m.id !== draft.id)
          : prev.map((m) => (m.id === draft.id ? saved : m)),
      )
      setReactions((prev) => (prev[data.id] ? prev : { ...prev, [data.id]: [] }))
      return
    }
    let attachment = {}
    if (draft._file) {
      // Upload once; a retry after a failed save reuses the uploaded file.
      let { _uploadedPath: path, _upload: up } = draft
      if (!path) {
        try {
          const prepared = await prepareForUpload(draft._file)
          const safeName = prepared.name.replace(/[^\w.-]+/g, '_').slice(-120) || 'file'
          path = `${myId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`
          await uploadWithProgress(path, prepared, (p) =>
            setUploadProgress((prev) => ({ ...prev, [draft.id]: p })),
          )
          up = { name: prepared.name, type: prepared.type || draft.attachment_type, size: prepared.size }
        } catch (err) {
          setError(err.message)
          setMessages((prev) => prev.map((m) => (m.id === draft.id ? { ...m, _status: 'failed' } : m)))
          return
        }
        // Keep showing the local copy (no flash while the real link loads).
        setUrls((prev) => ({ ...prev, [path]: draft._localUrl }))
        setMessages((prev) =>
          prev.map((m) => (m.id === draft.id ? { ...m, attachment_path: path, _uploadedPath: path, _upload: up } : m)),
        )
      }
      attachment = {
        attachment_path: path,
        attachment_name: up.name,
        attachment_type: up.type,
        attachment_size: up.size,
        ...(draft.attachment_duration ? { attachment_duration: draft.attachment_duration } : {}),
      }
    }
    const { data, error: insErr } = await supabase
      .from('messages')
      .insert({
        content: draft.content,
        recipient_id: draft.recipient_id,
        group_id: draft.group_id ?? null,
        reply_to_id: draft.reply_to_id,
        ...attachment,
      })
      .select()
      .single()
    setUploadProgress((prev) => {
      if (!(draft.id in prev)) return prev
      const next = { ...prev }
      delete next[draft.id]
      return next
    })
    setMessages((prev) => {
      if (insErr || !data) return prev.map((m) => (m.id === draft.id ? { ...m, _status: 'failed' } : m))
      return prev.some((m) => m.id === data.id)
        ? prev.filter((m) => m.id !== draft.id)
        : prev.map((m) => (m.id === draft.id ? data : m))
    })
    if (data) setReactions((prev) => (prev[data.id] ? prev : { ...prev, [data.id]: [] }))
  }

  function retrySend(msg) {
    setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, _status: 'sending' } : m)))

    deliver({ ...msg, _status: 'sending' })
  }

  // A finished call becomes a call card in the private chat; its text is the
  // transcript, so the AI's text agent also knows what was said.
  async function saveCall(peer, { duration, transcript }) {
    setCallWith(null)
    if (!peer || duration < 2) return
    const { data, error: err } = await supabase
      .from('messages')
      .insert({
        recipient_id: peer.id,
        content: (transcript || '(no speech was recorded)').slice(0, 40000),
        call_duration: duration,
      })
      .select()
      .single()
    if (err) return setError(`Couldn't save the call: ${err.message}`)
    stickToBottom.current = true
    addMessage(data)
  }

  // Start a reply from a swipe or from the Reply action. Never in an
  // owner view, where the composer is hidden and read-only.
  function startReply(msg) {
    if (isOwnerView) return
    setReplyTo(msg)
  }

  async function toggleReaction(messageId, emoji) {
    if (viewRef.current.type === 'owner') return
    const mine = (reactions[messageId] ?? []).some((r) => r.user_id === myId && r.emoji === emoji)
    applyReaction(messageId, myId, emoji, !mine)
    if (!mine) playPop()
    const { error: err } = mine
      ? await supabase.from('reactions').delete().match({ message_id: messageId, user_id: myId, emoji })
      : await supabase.from('reactions').insert({ message_id: messageId, emoji })
    if (err) {
      applyReaction(messageId, myId, emoji, mine)
      setError(err.message)
    }
  }

  async function changeAvatar(file) {
    setError('')
    let blob
    try {
      blob = await squareImage(file, AVATAR_PX)
    } catch {
      return setError('That image could not be read. Try a JPEG or PNG.')
    }
    const path = `${myId}/${Date.now()}.jpg`
    const { error: upErr } = await supabase.storage
      .from(AVATAR_BUCKET)
      .upload(path, blob, { contentType: 'image/jpeg' })
    if (upErr) return setError(`Upload failed: ${upErr.message}`)
    await setAvatarPath(path)
  }

  async function setAvatarPath(path) {
    const { data: old } = await supabase.from('profiles').select('avatar_path').eq('id', myId).single()
    const { error: err } = await supabase.from('profiles').update({ avatar_path: path }).eq('id', myId)
    if (err) {
      if (path) supabase.storage.from(AVATAR_BUCKET).remove([path])
      return setError(err.message)
    }
    setAvatars((a) => ({ ...a, [myId]: avatarUrl(path) }))
    if (old?.avatar_path && old.avatar_path !== path) supabase.storage.from(AVATAR_BUCKET).remove([old.avatar_path])
  }

  async function deleteMessage(msg) {
    if (viewRef.current.type === 'owner') return
    if (!window.confirm('Delete this message for everyone?')) return
    const { error: err } = await supabase.from('messages').delete().eq('id', msg.id)
    if (err) return setError(err.message)
    setMessages((prev) => prev.filter((m) => m.id !== msg.id))
    const paths = [...new Set(attachmentsOf(msg).map((a) => a.attachment_path).filter(Boolean))]
    if (paths.length) supabase.storage.from(BUCKET).remove(paths)
  }

  // Clear this chat's history for me only (migration 0029). The chat
  // stays in the list, new messages show as normal, and the other side
  // — including an AI agent's memory — keeps everything.
  async function clearHistory() {
    if (viewRef.current.type === 'owner') return
    const v = viewRef.current
    const key = viewKey(v)
    const { data } = await filterConversation(
      supabase.from('messages').select('id').order('id', { ascending: false }).limit(1),
      v,
    )
    const upTo = data?.[0]?.id ?? lastByKey[key]?.id ?? clearsRef.current[key] ?? 0
    const { error: err } = await supabase
      .from('chat_clears')
      .upsert({ user_id: myId, conv_key: key, cleared_up_to_id: upTo, updated_at: new Date().toISOString() })
    if (err) return setError(err.message)
    const nextClears = { ...clearsRef.current, [key]: upTo }
    clearsRef.current = nextClears
    setClears(nextClears)
    setMessages((prev) => prev.filter((m) => typeof m.id !== 'number' || m.id > upTo))
    setPins((prev) => prev.filter((m) => m.id > upTo))
    setHasMore(false)
    setLastByKey((prev) => {
      if (!prev[key] || prev[key].id > upTo) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    clearUnread(key)
    try {
      localStorage.removeItem(CONV_CACHE_KEY(myId, key))
    } catch {
      // Storage unavailable: the boundary filter on cache read covers it.
    }
    setShowMembers(false)
    setConfirmClear(false)
  }

  // ---- render --------------------------------------------------------------

  const items = useMemo(() => buildItems(messages), [messages])

  // Originals for reply quotes: loaded messages first, then any older
  // original fetched on demand. A missing original renders a fallback
  // quote, never a broken link or a guess at its text.
  // This hook MUST stay above the early returns below: it was previously
  // below them, so the first render (me undefined, Splash) ran fewer hooks
  // than the next render (me loaded), which React rejects with error #310
  // "Rendered more hooks than during the previous render" and unmounts
  // the whole chat. Hooks never run conditionally, in any order.
  const originals = useMemo(() => {
    const map = new Map(messages.map((m) => [m.id, m]))
    for (const [id, row] of Object.entries(extraOriginals)) if (!map.has(Number(id))) map.set(Number(id), row)
    return map
  }, [messages, extraOriginals])

  // ---- AI agent requests: the two memos below MUST stay above the early
  // returns below (same #310 trap as `originals` above): the first render
  // (me undefined, Splash) must run exactly the same hooks as the render
  // after me loads, or React throws "Rendered more hooks than during the
  // previous render" and unmounts the whole chat. They only read state
  // that already exists on the first render (empty aiIds / no requests),
  // so they are safe here. The username is string-coerced so a malformed
  // profile value can never be rendered as a React child either.
  const aiAgents = useMemo(
    () =>
      [...aiIds]
        .map((id) => ({ id, username: String(profiles[id] ?? '…'), avatar: avatars[id] }))
        .sort((a, b) => a.username.localeCompare(b.username)),
    [aiIds, profiles, avatars],
  )
  const myApprovedAgentIds = useMemo(() => approvedAgentIds(myRequests), [myRequests])

  if (me === undefined) return <Splash />
  if (me === null) {
    return (
      <div className="login-page">
        <div className="login-card">
          <img className="login-logo" src="/logo.png" alt="" />
          <h1>No access</h1>
          <p className="muted">
            This account hasn&apos;t been added to the group chat yet. If you just signed up, try signing in again — if it
            still doesn&apos;t work, ask {adminRef} for help.
          </p>
          <button className="primary" onClick={() => supabase.auth.signOut()}>
            Sign out
          </button>
        </div>
      </div>
    )
  }

  // iMessage-style status under your latest message: "Delivered", or
  // "Read 10:09" in a private chat / "Read by …" in the group.
  // (Plain code, not a hook: this runs after the early returns above.)
  let lastOwnId = null
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].user_id === myId) {
      lastOwnId = messages[i].id
      break
    }
  }

  function readStatus(msg) {
    if (msg._status === 'sending') {
      const p = uploadProgress[msg.id]
      return { label: p != null && p < 1 ? `Sending… ${Math.round(p * 100)}%` : 'Sending…' }
    }
    if (msg._status === 'failed') return { label: 'Not delivered', failed: true }
    const readers = (reads[msg.id] ?? []).filter((id) => id !== myId)
    const times = readTimes[msg.id] ?? {}
    const latest = readers
      .map((id) => times[id])
      .filter(Boolean)
      .sort()
      .at(-1)
    const time = latest ? formatReadTime(latest) : ''
    if (view.type === 'group') {
      if (!readers.length) return { label: 'Delivered' }
      const others = otherMemberIds
      if (others.length && others.every((id) => readers.includes(id))) return { label: 'Read by everyone', time, read: true }
      return { label: `Read by ${readers.map((id) => profiles[id] ?? 'someone').join(', ')}`, time, read: true }
    }
    return readers.includes(view.peerId) || aiIds.has(view.peerId)
      ? { label: 'Read', time, read: true }
      : { label: 'Delivered' }
  }

  const memberIds = Object.keys(profiles)
  const currentGroup = groupId ? groups[groupId] ?? null : null
  // People in the conversation on screen: the named group's members, or everyone.
  const groupMemberIds = currentGroup ? currentGroup.members.filter((id) => profiles[id]) : memberIds
  // The owner can look into a named group they're not in, read only.
  const notInGroup = Boolean(groupId && currentGroup && !currentGroup.members.includes(myId))
  const readOnly = isOwnerView || notInGroup
  const groupTitle = groupId ? currentGroup?.name ?? 'Group' : 'Group Chat'
  const groupFaces = (g) => {
    const others = g.members.filter((id) => id !== myId && profiles[id])
    return (others.length >= 2 ? others.slice(0, 2) : [...others, myId].slice(0, 2)).map((id) => ({
      id,
      name: profiles[id],
      src: avatars[id],
    }))
  }
  // (Plain code after the early returns, not a hook.)
  const ONLINE_WINDOW_MS = 2 * 60 * 1000
  const online = [
    ...new Set([
      ...presenceIds,
      ...Object.entries(lastSeen)
        .filter(([, t]) => clock - t < ONLINE_WINDOW_MS)
        .map(([id]) => id),
    ]),
  ]
  // Instant typing for AI chats (Ahmad, 8 Dec 2026): the app shows the
  // typing bubble the moment a person messages an AI agent; the agent's
  // only job is to reply. Shown while the latest message is mine, under
  // 5 minutes old, and no reply has landed yet. The agent's own typing
  // signal still works and simply merges in.
  const lastMessage = messages[messages.length - 1]
  const aiAwaitingReply =
    !isGroup &&
    peerId &&
    aiIds.has(peerId) &&
    lastMessage &&
    lastMessage.user_id === myId &&
    lastMessage._status !== 'failed' &&
    clock - Date.parse(lastMessage.created_at) < 5 * 60 * 1000
  const typers =
    aiAwaitingReply && !typing.typers.includes(peerId) ? [...typing.typers, peerId] : typing.typers
  const typingNames = typers.map((id) => profiles[id]).filter(Boolean)
  const headerTyping = typingNames.length > 0
  // No thinking/working state: an agent's working signal shows exactly
  // like a person typing — the three-dot bubble and a "typing…"
  // subtitle. Nothing is shown until the agent signals.
  const headerSubtitle = headerTyping
    ? isGroup
      ? `${typingNames.join(', ')} ${typingNames.length > 1 ? 'are' : 'is'} typing…`
      : 'typing…'
    : isGroup
      ? `${groupMemberIds.length} people${
          groupMemberIds.filter((id) => online.includes(id)).length
            ? ` · ${groupMemberIds.filter((id) => online.includes(id)).length} online`
            : ''
        }${notInGroup ? ' · read only' : ''}`
      : isOwnerView
        ? 'Owner view · read only'
        : online.includes(peerId)
          ? 'Online'
          : 'Private chat'

  // Everyone else in the group, used only for the read-receipt rule:
  // a group message is blue only once every one of these has read it.
  const otherMemberIds = groupMemberIds.filter((id) => id !== myId)
  const peerName = peerId ? displayName(peerId) : null
  const ownerNameA = ownerA ? profiles[ownerA] ?? '…' : null
  const ownerNameB = ownerB ? profiles[ownerB] ?? '…' : null
  const ownerPairLabel = isOwnerView ? `${ownerNameA} and ${ownerNameB}` : null
  const ownerPairList = ownerPairs
    .filter(([a, b]) => profiles[a] && profiles[b])
    .sort((p, q) => `${profiles[p[0]]} and ${profiles[p[1]]}`.localeCompare(`${profiles[q[0]]} and ${profiles[q[1]]}`))

  const noticeSender = notice ? displayName(notice.senderId, 'Someone') : null
  const noticeLabel = notice
    ? notice.owner
      ? `Owner view · ${profiles[notice.view.aId] ?? '…'} and ${profiles[notice.view.bId] ?? '…'}`
      : notice.view.type === 'group'
        ? notice.view.groupId
          ? groups[notice.view.groupId]?.name ?? 'Group'
          : 'Group Chat'
        : 'Private message'
    : null

  // Swipe from the left edge to go back to the list, following the finger
  // like iOS. (Plain code, not hooks: this runs after the early returns.)
  const setDrag = (dx) => {
    const list = shellRef.current?.querySelector('.pane-list-wrap')
    if (paneRef.current) paneRef.current.style.transform = dx == null ? '' : `translateX(${dx}px)`
    if (list) list.style.transform = dx == null ? '' : `translateX(${-28 + (dx / window.innerWidth) * 28}%)`
    shellRef.current?.classList.toggle('dragging', dx != null)
  }
  const edgeSwipe = wide
    ? {}
    : {
        onTouchStart(e) {
          const t = e.touches[0]
          edgeRef.current = screen === 'chat' && e.touches.length === 1 && t.clientX < 28
            ? { x: t.clientX, y: t.clientY, dx: 0, at: Date.now(), on: false }
            : null
        },
        onTouchMove(e) {
          const g = edgeRef.current
          if (!g) return
          const t = e.touches[0]
          const dx = t.clientX - g.x
          const dy = t.clientY - g.y
          if (!g.on) {
            if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) return (edgeRef.current = null)
            if (dx < 10) return
            g.on = true
          }
          g.dx = Math.max(0, dx)
          setDrag(g.dx)
        },
        onTouchEnd() {
          const g = edgeRef.current
          edgeRef.current = null
          if (!g?.on) return
          const fast = g.dx / Math.max(1, Date.now() - g.at) > 0.5
          setDrag(null)
          if (g.dx > window.innerWidth * 0.33 || (fast && g.dx > 40)) goBack()
        },
        onTouchCancel() {
          edgeRef.current = null
          setDrag(null)
        },
      }

  // ---- chat list rows ----
  const typingIn = (key) =>
    Object.entries(typing.all).some(
      ([id, t]) =>
        t.until > clock - 1000 &&
        (key === 'group'
          ? t.to === null
          : key.startsWith('group:')
            ? t.to === `g:${key.slice(6)}`
            : key === `dm:${id}` && t.to === myId),
    )
  const previewFor = (key, named) => {
    const m = lastByKey[key]
    if (!m) return ''
    const body = listPreview(m)
    if (m.user_id === myId) return `You: ${body}`
    return named ? `${profiles[m.user_id] ?? 'Someone'}: ${body}` : body
  }
  const stamp = (key) => Date.parse(lastByKey[key]?.created_at ?? 0) || 0
  // ---- AI agent requests -------------------------------------------------
  // A new user who has no approved agent and no AI DM history sees the
  // Agent Request home screen instead of the group chat's "No messages
  // yet". The owner (Mubarak) never sees it. A restricted (public-signup)
  // user always sees it until they have an approved agent — dismissing it
  // is not an option for them (there is no group chat to browse instead),
  // so homeDismissed and AI DM history are ignored for them. Legacy
  // members keep the old behaviour: dismissing it, or already having AI
  // DM history, hides it for the session.
  // NOTE: aiAgents / myApprovedAgentIds live above the early returns
  // (see the #310 comment there) — they must not be moved back here.
  const hasAiDmHistory = dmPeers.some((id) => aiIds.has(id))
  const showAgentHome =
    !isOwner && myApprovedAgentIds.size === 0 && (isRestricted || (!homeDismissed && !hasAiDmHistory))
  // On phones the home screen IS the screen: a restricted user on it has
  // no list to go back to, so the shell is forced onto the chat pane even
  // if the screen state says 'list' (browser back / swipe).
  const displayScreen = isRestricted && showAgentHome ? 'chat' : screen

  // The full list (legacy members and the owner). Restricted users get a
  // filtered copy below — never the Group Chat, named groups, human DMs
  // or unassigned AI, only their approved assigned agent DM(s).
  const fullListItems = [
    {
      key: 'group',
      view: { type: 'group' },
      title: 'Group Chat',
      avatar: '/logo-192.png',
      emptyText: 'Say hi to everyone',
    },
    ...Object.values(groups)
      .filter((g) => g.members.includes(myId))
      .map((g) => ({
        key: `group:${g.id}`,
        view: { type: 'group', groupId: g.id },
        title: g.name,
        faces: groupFaces(g),
        emptyText: 'New group · say hi',
      })),
    ...memberIds
      .filter((id) => id !== myId)
      // AI members appear in the list only once Mubarak assigned them to
      // this user (or the user already has DM history with them, e.g.
      // from before migration 0021). The owner sees every AI member.
      .filter((id) => !aiIds.has(id) || isOwner || myApprovedAgentIds.has(id) || dmPeers.includes(id))
      .map((id) => ({
        key: `dm:${id}`,
        view: { type: 'dm', peerId: id },
        title: profiles[id],
        avatar: avatars[id],
        online: online.includes(id),
        ai: aiIds.has(id),
        emptyText: 'Start a private chat',
      })),
  ]
    .map((c) => ({
      ...c,
      preview: previewFor(c.key, c.key === 'group' || c.key.startsWith('group:')),
      kind: messageKind(lastByKey[c.key]),
      time: listTime(lastByKey[c.key]?.created_at),
      unread: unread[c.key] ?? 0,
      typing: typingIn(c.key),
    }))
    .sort((a, b) => stamp(b.key) - stamp(a.key) || (a.key === 'group' ? -1 : b.key === 'group' ? 1 : a.title.localeCompare(b.title)))
  if (isOwner) {
    for (const g of Object.values(groups).filter((x) => !x.members.includes(myId))) {
      const key = `group:${g.id}`
      fullListItems.push({
        key,
        owner: true,
        view: { type: 'group', groupId: g.id },
        title: g.name,
        faces: groupFaces(g),
        preview: previewFor(key, true),
        time: listTime(lastByKey[key]?.created_at),
        unread: 0,
        stamp: stamp(key),
      })
    }
    for (const [a, b] of ownerPairList) {
      const key = `owner:${pairKey(a, b)}`
      fullListItems.push({
        key,
        owner: true,
        view: { type: 'owner', aId: a, bId: b },
        title: `${profiles[a]} & ${profiles[b]}`,
        faces: [a, b].map((id) => ({ id, name: profiles[id], src: avatars[id] })),
        preview: previewFor(key, true),
        time: listTime(lastByKey[key]?.created_at),
        unread: unread[key] ?? 0,
        stamp: stamp(key),
      })
    }
    fullListItems.sort((x, y) => (x.owner && y.owner ? y.stamp - x.stamp : 0))
  }
  // The list a restricted (public-signup) user actually sees: ONLY their
  // approved assigned agent DM(s), plus — and only when there is actually
  // a DM conversation with him — a DM with Mubarak, so the user can read
  // the welcome message sent on approval. That row's title is "Admin":
  // a restricted user never sees the admin's name. Group Chat, named
  // groups, other human DMs and unassigned AI are all filtered out here,
  // even if another filter above let one through (for example an AI whose
  // profile is not yet marked is_ai). The owner block above never runs
  // for a restricted user (isOwner is false), so nothing owner-only can
  // leak into this list either.
  const listItems = isRestricted
    ? fullListItems.filter(
        (c) => c.view.type === 'dm' && myApprovedAgentIds.has(c.view.peerId),
      )
    : fullListItems
  const otherUnread = Object.entries(unread)
    .filter(([key]) => key !== viewKey(view))
    .reduce((sum, [, n]) => sum + n, 0)

  // Project screens: the dashboard has NO Chats / Projects switch
  // above it, on desktop or phone. That switch lived in this file
  // (Chat.jsx, project-switch), not in Projects.jsx, which is why a
  // search of Projects.jsx for the top bar found nothing while live
  // still showed it. Chats and Back to projects live only in the
  // sidebar foot (desktop) and in the side panel (phone); when the
  // sidebar is collapsed, only the small Menu restore button remains
  // at the top. Chat state (view, messages, presence) is kept in this
  // component and is not reset by switching, because projectScreen
  // is only a render switch.
  if (showUsage) {
    return (
      <Usage data={USAGE_DATA} onBack={() => setShowUsage(false)} admin={isOwner ? adminUsage : null} />
    )
  }

  if (projectScreen) {
    if (projectScreen.page === 'list' || (projectScreen.page === 'create' && isRestricted)) {
      return (
        <>
          <ProjectsList
            projects={projects}
            loading={projectsLoading}
            error={projectsError}
            onCreate={() => setProjectScreen({ page: 'create' })}
            canCreate={!isRestricted}
            onOpen={(project) => setProjectScreen({ page: 'dashboard', project })}
            onBack={() => setProjectScreen(null)}
          />
        </>
      )
    }
    if (projectScreen.page === 'create') {
      return (
        <>
          <CreateProject onDone={createProjectAndOpen} onBack={() => setProjectScreen({ page: 'list' })} onBackToChats={() => setProjectScreen(null)} error={createError} />
        </>
      )
    }
    if (projectScreen.page === 'dashboard') {
      return (
        <>
          <ProjectDashboard project={projectScreen.project} token={session?.access_token} onBack={() => setProjectScreen({ page: 'list' })} onBackToChats={() => setProjectScreen(null)} />
        </>
      )
    }
  }

  return (
    <div ref={shellRef} className={`shell ${wide ? 'wide' : `on-${displayScreen}`}`}>
      {/* The Chats list is not rendered at all for a restricted user on the
          Agent Request home screen: on phones the list is the first screen,
          so rendering it — even empty — would still show "Chats" and invite
          browsing. After approval the list shows only their agent DM(s). */}
      {!(isRestricted && showAgentHome) && (
      <div className="pane-list-wrap" inert={!wide && displayScreen === 'chat'}>
        <ChatList
          // Restricted users get no Usage from the list: it shows Adam/Ali
          // token totals (admin info). Projects is different: the entry
          // shows only when the projects fetch returned a project for
          // them (RLS decides — Mark has the Mercancia project, other
          // restricted users get an empty list and no entry).
          onOpenProjects={!isRestricted || projects.length > 0 ? openProjects : null}
          onOpenUsage={isRestricted ? null : openUsage}
          items={listItems}
          me={me.username}
          myAvatar={avatars[myId]}
          activeKey={chatActive ? viewKey(view) : null}
          onOpen={openConversation}
          onSettings={() => setShowSettings(true)}
          onNewGroup={isOwner ? () => setGroupSheet('create') : null}
          agentRequests={isOwner ? pendingRequests : []}
          onOpenRequest={setRequestSheet}
          Avatar={Avatar}
          profiles={displayProfiles}
          avatars={avatars}
          // Restricted users get no message search from the list: it
          // searches every message they can read, including Group Chat
          // history. ChatList disables the search section when this is null.
          onOpenMessage={isRestricted ? null : openMessage}
          isCleared={isClearedMsg}
          chatNameOf={(m) =>
            m.group_id
              ? groups[m.group_id]?.name ?? 'Group'
              : m.recipient_id == null
                ? 'Group Chat'
                : m.user_id === myId || m.recipient_id === myId
                  ? profiles[m.user_id === myId ? m.recipient_id : m.user_id] ?? 'Private chat'
                  : `${profiles[m.user_id]} & ${profiles[m.recipient_id]}`
          }
        />
      </div>
      )}
    <div className="chat pane-chat" ref={paneRef} inert={!(wide || displayScreen === 'chat')} {...edgeSwipe}>
      {/* No top bar on the Agent Request home screen for a restricted user:
          it would show the "Group Chat" title and a Chat info button that
          lists every member. The home screen is the whole screen. */}
      {!(isRestricted && showAgentHome) && (
      <header className="topbar">
        {/* Round glass buttons, iOS style: ‹ back to the chat list (with the
            unread count from other chats), ⋯ chat info. */}
        {!wide && (
          <button
            className="glass-btn left back"
            onClick={goBack}
            aria-label={otherUnread > 0 ? `Back to chats, ${otherUnread} unread` : 'Back to chats'}
          >
            <BackIcon />
            {otherUnread > 0 && <span className="back-count">{otherUnread > 99 ? '99+' : otherUnread}</span>}
          </button>
        )}
        {/* No voice call button on agent chats (hidden for everyone,
            8 Dec 2026): the right button is always chat info. */}
        <button className="glass-btn right" onClick={() => setShowMembers(true)} aria-label="Chat info">
          <DotsIcon />
        </button>
        <button className="topbar-center" onClick={() => setShowMembers(true)}>
          <span className={`topbar-avatar ${isOwnerView || currentGroup ? 'pair' : ''}`}>
            {currentGroup ? (
              groupFaces(currentGroup).map((f) => <Avatar key={f.id} name={f.name} src={f.src} />)
            ) : isGroup ? (
              <img src="/logo-192.png" alt="" />
            ) : isOwnerView ? (
              <>
                <Avatar name={ownerNameA} src={avatars[ownerA]} />
                <Avatar name={ownerNameB} src={avatars[ownerB]} />
              </>
            ) : (
              <Avatar name={peerName} src={avatars[peerId]} />
            )}
          </span>
          <span className="glass-pill">
            <span className="pill-title">{isGroup ? groupTitle : isOwnerView ? ownerPairLabel : peerName}</span>
            <span className={`pill-sub ${headerTyping ? 'typing' : ''}`}>{headerSubtitle}</span>
          </span>
        </button>
      </header>
      )}

      {/* Group pins are hidden on the home screen too — they are Group
          Chat messages a restricted user should not see. */}
      {!(isRestricted && showAgentHome) && (
        <PinStrip pins={pins} profiles={profiles} onJump={(id) => jumpTo(id)} preview={quotePreviewOf} />
      )}

      <main className={`messages ${pins.length ? 'has-pins' : ''}`} ref={listRef} onScroll={onScroll} onClick={() => setPickerFor(null)}>
        {showAgentHome ? (
          <AgentRequest
            me={me}
            myId={myId}
            aiAgents={aiAgents}
            requests={myRequests}
            Avatar={Avatar}
            onStartChat={(id) => {
              setHomeDismissed(true)
              openDm(id)
            }}
            onBrowseGroup={() => setHomeDismissed(true)}
            onRequestSent={reloadAgentRequests}
            canBrowseGroup={!isRestricted}
            adminName={isRestricted ? 'Admin' : 'Mubarak'}
            onSignOut={() => supabase.auth.signOut()}
          />
        ) : (
          <>
        {hasMore && (
          <button className="load-older" onClick={loadOlder}>
            Load earlier messages
          </button>
        )}
        {loading && <div className="empty">Loading messages…</div>}
        {!loading && !messages.length && (
          <div className="empty">
            <img className="empty-logo" src="/logo.png" alt="" />
            {isGroup ? (
              <>No messages yet. Say hi.</>
            ) : isOwnerView ? (
              <>No messages in this private chat between {ownerPairLabel}.</>
            ) : (
              <>No messages yet. This is a private chat between you and {peerName}.</>
            )}
          </div>
        )}
        {items.map((item) =>
          item.type === 'stamp' ? (
            <div key={item.key} className="stamp">
              <b>{item.day}</b> {item.time}
            </div>
          ) : (
            <Message
              key={item.msg.id}
              msg={item.msg}
              first={item.first}
              last={item.last}
              mine={item.msg.user_id === myId}
              read={
                !readOnly &&
                item.msg.user_id === myId &&
                (isGroup
                  ? otherMemberIds.length > 0 &&
                    otherMemberIds.every((id) => (reads[item.msg.id] ?? []).includes(id))
                  : peerId
                    ? (reads[item.msg.id] ?? []).includes(peerId) || aiIds.has(peerId)
                    : false)
              }
              readOnly={readOnly}
              status={!readOnly && item.msg.id === lastOwnId ? readStatus(item.msg) : null}
              tickState={
                item.msg._status ??
                (isGroup
                  ? otherMemberIds.length > 0 && otherMemberIds.every((id) => (reads[item.msg.id] ?? []).includes(id))
                    ? 'read'
                    : (reads[item.msg.id] ?? []).some((id) => id !== myId)
                      ? 'partial'
                      : 'sent'
                  : peerId && ((reads[item.msg.id] ?? []).includes(peerId) || aiIds.has(peerId))
                    ? 'read'
                    : 'sent')
              }
              onRetry={() => retrySend(item.msg)}
              replyOriginal={item.msg.reply_to_id ? originals.get(item.msg.reply_to_id) ?? null : undefined}
              onReply={() => !item.msg._status && startReply(item.msg)}
              highlightMentions={isGroup}
              myId={myId}
              username={displayName(item.msg.user_id)}
              avatar={avatars[item.msg.user_id]}
              profiles={displayProfiles}
              reactions={reactions[item.msg.id] ?? []}
              url={urls[item.msg.attachment_path] ?? item.msg._localUrl}
              urls={urls}
              uploadProgress={uploadProgress[item.msg.id]}
              pickerOpen={pickerFor === item.msg.id}
              onOpenPicker={() => !item.msg._status && setPickerFor(item.msg.id)}
              onClosePicker={() => setPickerFor(null)}
              onReact={(emoji) => toggleReaction(item.msg.id, emoji)}
              onDelete={() => deleteMessage(item.msg)}
              onOpenImage={setLightbox}
              onOpenDoc={setDocPreview}
              onMediaLoad={scrollToBottom}
              onImageError={retryImage}
              poll={polls[item.msg.id]}
              pinned={pins.some((p) => p.id === item.msg.id)}
              onPin={() => togglePin(item.msg)}
              onPollChange={() => loadPolls([item.msg.id])}
              onPollError={setError}
              avatars={avatars}
              flash={flashId === item.msg.id}
            />
          ),
        )}
        {typers.map((id) => {
          // The message-list bubble is always the original three dots,
          // for agents exactly as for people — no thinking state.
          return (
            <div key={`typing-${id}`} className="row theirs first typing-row" aria-label={`${profiles[id] ?? 'Someone'} is typing`}>
              <div className="row-avatar">
                <Avatar name={profiles[id] ?? '?'} src={avatars[id]} />
              </div>
              <div className="stack">
                {isGroup && <div className="sender">{profiles[id] ?? '…'}</div>}
                <div className="pieces">
                  <div className="bubble tail typing-bubble">
                    <span />
                    <span />
                    <span />
                  </div>
                </div>
              </div>
            </div>
          )
        })}

          </>
        )}
      </main>

      {showJumpToLatest && !loading && (
        <button type="button" className="jump-to-latest" onClick={jumpToLatest} aria-label="Jump to latest message">
          ↓ Jump to latest
        </button>
      )}

      {error && (
        <div className="toast" onClick={() => setError('')}>
          {error}
        </div>
      )}

      {notice && (
        <div className="notice-toast" role="status" aria-live="polite">
          <button
            className="notice-main"
            onClick={() => openTarget({ key: notice.key, view: notice.view })}
            aria-label={`Open ${noticeLabel}, new message from ${noticeSender}`}
          >
            <Avatar name={noticeSender} src={avatars[notice.senderId]} />
            <span className="notice-text">
              <span className="notice-sender">
                {noticeSender} · {noticeLabel}
              </span>
              <span className="notice-preview">{notice.preview}</span>
            </span>
          </button>
          <button className="notice-close" onClick={() => setNotice(null)} aria-label="Dismiss notification">
            <XIcon size={14} />
          </button>
        </div>
      )}

      {showAgentHome ? null : readOnly ? (
        <div className="owner-readonly" role="note">
          {notInGroup
            ? "Read-only · you're not in this group."
            : 'Read-only owner view · you cannot send, react, or delete here.'}
        </div>
      ) : (
        <>
          {replyTo && (
            // Reply mode, like iMessage: the chat blurs away, the message you
            // are answering stays sharp just above the keyboard. Tap the blur
            // or ✕ to cancel.
            <div className="reply-focus" onClick={() => setReplyTo(null)}>
              <button className="glass-btn right reply-focus-close" onClick={() => setReplyTo(null)} aria-label="Cancel reply">
                <CloseIcon />
              </button>
              <div className="reply-focus-msg" onClick={(e) => e.stopPropagation()}>
                <div className="stamp">
                  <b>{formatStamp(new Date(replyTo.created_at)).day}</b> {formatStamp(new Date(replyTo.created_at)).time}
                </div>
                <Message
                  msg={replyTo}
                  first
                  last
                  mine={replyTo.user_id === myId}
                  readOnly
                  myId={myId}
                  username={displayName(replyTo.user_id)}
                  avatar={avatars[replyTo.user_id]}
                  profiles={displayProfiles}
                  reactions={reactions[replyTo.id] ?? []}
                  url={urls[replyTo.attachment_path]}
                  urls={urls}
                  replyOriginal={replyTo.reply_to_id ? originals.get(replyTo.reply_to_id) ?? null : undefined}
                  highlightMentions={isGroup}
                  onOpenImage={setLightbox}
                  onOpenDoc={setDocPreview}
                  onMediaLoad={() => {}}
                  tickState={null}
                />
              </div>
            </div>
          )}
          <Composer
            onSend={send}
            replying={Boolean(replyTo)}
            focusKey={replyTo?.id}
            onPoll={createPoll}
            onSchedule={() => setToolSheet('schedule')}
            placeholder={replyTo ? 'Reply' : isGroup ? (currentGroup ? `Message ${currentGroup.name}` : 'Message') : `Message ${peerName}`}
            enableMentions={isGroup}
            members={groupMemberIds
              .slice()
              .sort((a, b) => (profiles[a] ?? '').localeCompare(profiles[b] ?? ''))
              .map((id) => ({ id, username: profiles[id], avatar: avatars[id] }))}
            viewKey={viewKey(view)}
            onTyping={typing.notify}
            onVoiceError={setError}
          />
        </>
      )}

      </div>

      {requestSheet && (
        <RequestSheet
          request={requestSheet}
          requester={{ username: profiles[requestSheet.requested_by], avatar: avatars[requestSheet.requested_by] }}
          aiAgents={aiAgents}
          Avatar={Avatar}
          myId={myId}
          onClose={() => setRequestSheet(null)}
          onDecided={reloadAgentRequests}
        />
      )}

      {showMembers && (
        <div className="sheet-backdrop" onClick={() => setShowMembers(false)}>
          <div className="sheet" role="dialog" aria-label="Chat info" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-grabber" aria-hidden="true" />
            <div className="sheet-head">
              <span>{isGroup ? 'Group info' : isOwnerView ? 'Private chat' : 'Contact'}</span>
              <button className="sheet-done" onClick={() => setShowMembers(false)}>
                Done
              </button>
            </div>
            <div className="info-hero">
              <span className={`info-avatar ${isOwnerView || currentGroup ? 'pair' : ''}`}>
                {currentGroup ? (
                  groupFaces(currentGroup).map((f) => <Avatar key={f.id} name={f.name} src={f.src} />)
                ) : isGroup ? (
                  <img src="/logo-192.png" alt="" />
                ) : isOwnerView ? (
                  <>
                    <Avatar name={ownerNameA} src={avatars[ownerA]} />
                    <Avatar name={ownerNameB} src={avatars[ownerB]} />
                  </>
                ) : (
                  <Avatar name={peerName} src={avatars[peerId]} />
                )}
              </span>
              <span className="info-name">
                {isGroup ? groupTitle : isOwnerView ? ownerPairLabel : peerName}
                {peerId && aiIds.has(peerId) && <AIBadge />}
              </span>
              <span className="info-sub">{headerSubtitle}</span>
            </div>
            <div className="group-actions info-tools">
              <button onClick={() => { setShowMembers(false); setToolSheet('search') }}>
                <IconTile icon={SearchGlyph} color="blue" /> <span>Search this chat</span>
              </button>
              <button onClick={() => { setShowMembers(false); setToolSheet('notes') }}>
                <IconTile icon={NoteIcon} color="yellow" /> <span>Notes, tasks & decisions</span>
              </button>
              {!readOnly && (
                <button onClick={() => { setShowMembers(false); setToolSheet('schedule') }}>
                  <IconTile icon={ClockIcon} color="orange" /> <span>Scheduled messages</span>
                </button>
              )}
              {pins.length > 0 && (
                <button onClick={() => { setShowMembers(false); jumpTo(pins[0].id) }}>
                  <IconTile icon={PinIcon} color="red" /> <span>Pinned</span> <span className="tool-count">{pins.length}</span>
                </button>
              )}
            </div>
            {(isGroup || isOwnerView) && (
              <>
                <div className="sheet-section">{isGroup ? `${groupMemberIds.length} people` : 'In this chat'}</div>
                <ul className="member-list">
                  {isOwner && currentGroup && (
                    <li>
                      <button className="add-people" onClick={() => setGroupSheet('add')}>
                        <span className="add-people-icon">＋</span>
                        Add people
                      </button>
                    </li>
                  )}
                  {(isGroup ? groupMemberIds : [ownerA, ownerB])
                    .slice()
                    .sort((x, y) => (x === myId ? -1 : y === myId ? 1 : (profiles[x] ?? '').localeCompare(profiles[y] ?? '')))
                    .map((id) => (
                      <li key={id}>
                        <span className="member-avatar">
                          <Avatar name={profiles[id]} src={avatars[id]} />
                          {online.includes(id) && <span className="convo-online" />}
                        </span>
                        <span className="member-name">
                          {profiles[id]}
                          {aiIds.has(id) && <AIBadge />}
                          {id === myId && <span className="muted"> (you)</span>}
                        </span>
                        {id !== myId && (
                          <button className="chat-with" onClick={() => openDm(id)}>
                            Message
                          </button>
                        )}
                        {isOwner && currentGroup && id !== myId && (
                          <button className="member-remove" onClick={() => removeFromGroup(id)} aria-label={`Remove ${profiles[id]}`}>
                            −
                          </button>
                        )}
                      </li>
                    ))}
                </ul>
              </>
            )}
            {!isOwnerView && (
              <div className="group-actions">
                {confirmClear ? (
                  <>
                    <p className="setting-note">
                      Clear history in {isGroup ? groupTitle : peerName}? Messages are removed from your view
                      only. The other side keeps theirs, and the chat stays in your list.
                    </p>
                    <button className="danger" onClick={clearHistory}>
                      Yes, clear history
                    </button>
                    <button onClick={() => setConfirmClear(false)}>Cancel</button>
                  </>
                ) : (
                  <button className="danger" onClick={() => setConfirmClear(true)}>
                    Clear history
                  </button>
                )}
              </div>
            )}
            {currentGroup && (
              <div className="group-actions">
                {isOwner && <button onClick={renameGroup}>Rename group</button>}
                {currentGroup.members.includes(myId) && (
                  <button className="danger" onClick={leaveGroup}>
                    Leave group
                  </button>
                )}
                {isOwner && (
                  <button className="danger" onClick={deleteGroup}>
                    Delete group
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {toolSheet === 'notes' && (
        <NotesSheet
          scope={itemScope(view, myId)}
          title={isGroup ? `${groupTitle} · Notes` : isOwnerView ? 'Notes' : `Notes with ${peerName}`}
          readOnly={readOnly}
          profiles={profiles}
          onClose={() => setToolSheet(null)}
          onError={setError}
        />
      )}
      {toolSheet === 'schedule' && (
        <ScheduleSheet target={{ recipient_id: peerId, group_id: groupId }} onClose={() => setToolSheet(null)} onError={setError} />
      )}
      {toolSheet === 'search' && (
        <ChatSearchSheet
          view={view}
          title={isGroup ? groupTitle : isOwnerView ? ownerPairLabel : peerName}
          profiles={profiles}
          isMessageForView={isMessageForView}
          clearedUpTo={isOwnerView ? null : clears[viewKey(view)] ?? null}
          onOpen={openMessage}
          onClose={() => setToolSheet(null)}
        />
      )}

      {groupSheet && (
        <GroupSheet
          mode={groupSheet}
          Avatar={Avatar}
          people={memberIds
            .filter((id) => id !== myId && !(groupSheet === 'add' && currentGroup?.members.includes(id)))
            .sort((x, y) => (profiles[x] ?? '').localeCompare(profiles[y] ?? ''))
            .map((id) => ({ id, name: profiles[id], avatar: avatars[id], ai: aiIds.has(id) }))}
          onCancel={() => setGroupSheet(null)}
          onDone={groupSheet === 'create' ? createGroup : addToGroup}
        />
      )}

      {showSettings && (
        <div className="sheet-backdrop" onClick={() => setShowSettings(false)}>
          <div className="sheet" role="dialog" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-grabber" aria-hidden="true" />
            <div className="sheet-head">
              <span>Settings</span>
              <button className="sheet-done" onClick={() => setShowSettings(false)}>
                Done
              </button>
            </div>
            <MyPhoto
              name={me.username}
              src={avatars[myId]}
              onPick={changeAvatar}
              onRemove={() => setAvatarPath(null)}
            />
            <label className="setting-row">
              <span>Sounds</span>
              <input
                type="checkbox"
                className="switch"
                checked={sounds}
                onChange={(e) => {
                  setSoundsEnabled(e.target.checked)
                  setSounds(e.target.checked)
                  if (e.target.checked) {
                    unlockAudio()
                    playReceive()
                  }
                }}
              />
            </label>
            <label className="setting-row">
              <span>Notifications</span>
              <input
                type="checkbox"
                className="switch"
                checked={browserNotifications && notificationPermission === 'granted'}
                onChange={(e) => toggleBrowserNotifications(e.target.checked)}
              />
            </label>
            {notificationPermission === 'denied' && (
              <p className="setting-note muted">
                Browser notifications are blocked in your browser settings. The in-app notice still works.
              </p>
            )}
            <label className="setting-row">
              <span>Push notifications</span>
              <input
                type="checkbox"
                className="switch"
                checked={pushSubscribed}
                onChange={(e) => togglePush(e.target.checked)}
              />
            </label>
            {pushStatus === 'unconfigured' && <p className="setting-note muted">{pushError}</p>}
            {pushStatus === 'denied' && (
              <p className="setting-note muted">
                Push permission was not granted. The in-app notice still works.
              </p>
            )}
            {pushStatus === 'error' && pushError && <p className="setting-note muted">{pushError}</p>}
            {pushStatus === 'unsupported' && (
              <p className="setting-note muted">This browser does not support web push. The in-app notice still works.</p>
            )}
            {notificationPermission === 'unsupported' && (
              <p className="setting-note muted">This browser does not support browser notifications. The in-app notice still works.</p>
            )}
            <ApiKeys username={me.username} />
            <MyUsage token={session?.access_token} isOwner={isOwner} />
            <button className="sheet-signout" onClick={() => supabase.auth.signOut()}>
              Sign out
            </button>
          </div>
        </div>
      )}

      {lightbox && (
        <MediaViewer
          item={{
            ...lightbox,
            sender: lightbox.msg ? (lightbox.msg.user_id === myId ? 'You' : profiles[lightbox.msg.user_id]) : undefined,
            date: lightbox.msg
              ? new Date(lightbox.msg.created_at).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
              : undefined,
          }}
          onClose={() => setLightbox(null)}
          onReply={lightbox.msg && !readOnly ? () => startReply(lightbox.msg) : undefined}
        />
      )}
      {docPreview && <DocPreview item={docPreview} onClose={() => setDocPreview(null)} />}
      {callWith && (
        <Suspense fallback={<div className="call-screen" />}>
          <BridgeCallScreen
            peer={callWith}
            avatar={avatars[callWith.id]}
            myName={me.username}
            myId={myId}
            messages={messages}
            urls={urls}
            send={send}
            agentTyping={headerTyping}
            onEnded={(result) => saveCall(callWith, result)}
          />
        </Suspense>
      )}
    </div>
  )
}

function Message({
  msg,
  first,
  last,
  mine,
  read = false,
  readOnly = false,
  highlightMentions = false,
  myId,
  username,
  avatar,
  profiles,
  reactions,
  url,
  urls = {},
  pickerOpen,
  onOpenPicker,
  onClosePicker,
  onReact,
  onDelete,
  onOpenImage,
  onOpenDoc,
  onMediaLoad,
  onImageError,
  replyOriginal,
  onReply,
  status = null,
  tickState = 'sent',
  onRetry,
  uploadProgress,
  poll,
  pinned = false,
  onPin,
  onPollChange,
  onPollError,
  avatars = {},
  flash = false,
}) {
  const pressTimer = useRef(null)
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const piecesRef = useRef(null)
  const copiedTimer = useRef(null)
  // Time and ticks show under the last message of each run; tapping any
  // other message reveals its own.
  const [revealed, setRevealed] = useState(false)
  // A photo whose signed URL fails to load: ask for one fresh URL, once.
  // If that still fails, show "Photo couldn't load" instead of Safari's
  // bare "?" for a broken <img>. A new URL resets the state, so a
  // successful re-sign loads the photo instead of staying failed.
  const [imgFailed, setImgFailed] = useState(false)
  const [imgRetried, setImgRetried] = useState(false)
  useEffect(() => {
    setImgFailed(false)
    setImgRetried(false)
  }, [url])
  const onImgError = () => {
    if (!imgRetried) {
      setImgRetried(true)
      onImageError?.(msg.attachment_path)
    } else {
      setImgFailed(true)
    }
  }

  // Selection mode ends when the user taps Done, or taps outside this
  // bubble. Taps inside the bubble must keep working, so the user can drag
  // to select part of the text with the native handles.
  useEffect(() => {
    if (!selecting) return undefined
    const onDown = (e) => {
      if (piecesRef.current && !piecesRef.current.contains(e.target)) setSelecting(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [selecting])
  // Swipe-to-reply, like iMessage: drag a bubble to the right and it follows
  // the finger (with resistance), a curved reply arrow grows in on the left,
  // and letting go past the threshold starts a reply. A mostly vertical drag
  // is a scroll and never replies; touch-action: pan-y keeps scrolling smooth.
  const swipeStart = useRef(null)
  const swipeArmed = useRef(false)
  const [dragX, setDragX] = useState(0)
  const SWIPE_THRESHOLD = 56
  const endSwipe = (fire) => {
    clearTimeout(pressTimer.current)
    const was = swipeStart.current
    swipeStart.current = null
    setDragX(0)
    if (fire && was?.dragging && swipeArmed.current) onReply?.()
    swipeArmed.current = false
  }
  const swipeHandlers = readOnly || selecting
    ? {}
    : {
        onPointerDown: (e) => {
          if (e.pointerType === 'mouse') return
          swipeStart.current = { x: e.clientX, y: e.clientY, dragging: false }
          swipeArmed.current = false
          // Swipe handlers replace the long-press gesture handlers on this
          // element, so start the tapback long-press timer here too.
          pressTimer.current = setTimeout(onOpenPicker, LONG_PRESS_MS)
        },
        onPointerMove: (e) => {
          const start = swipeStart.current
          if (!start) return
          const dx = e.clientX - start.x
          const dy = e.clientY - start.y
          if (!start.dragging) {
            if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) return endSwipe(false)
            if (dx < 8) return
            start.dragging = true
            clearTimeout(pressTimer.current)
          }
          // rubber band: 1:1 up to the threshold, then a third of the extra
          const x = Math.max(0, dx <= SWIPE_THRESHOLD ? dx : SWIPE_THRESHOLD + (dx - SWIPE_THRESHOLD) / 3)
          const armed = x >= SWIPE_THRESHOLD
          if (armed && !swipeArmed.current) navigator.vibrate?.(8)
          swipeArmed.current = armed
          setDragX(x)
        },
        onPointerUp: () => endSwipe(true),
        onPointerCancel: () => endSwipe(false),
      }
  // Multi-attachment (0018): more than one attachment renders as a grid,
  // never as just the first picture. A single attachment keeps the exact
  // legacy rendering below, so old messages do not change.
  const allAttachments = attachmentsOf(msg)
  const hasMulti = allAttachments.length > 1
  const multiUrl = (a) => a._url ?? a._localUrl ?? urls[a.attachment_path] ?? url
  const isImage = !hasMulti && msg.attachment_type?.startsWith('image/')
  const isVideo = !hasMulti && msg.attachment_type?.startsWith('video/')
  const isMedia = !hasMulti && msg.attachment_path && (isImage || isVideo)
  const isVoice = !hasMulti && msg.attachment_path && msg.attachment_type?.startsWith('audio/')
  const isCall = msg.call_duration != null
  const isFile = !hasMulti && msg.attachment_path && !isMedia && !isVoice
  // An image link in the text (e.g. an AI's generated image) shows as a picture.
  const linkedImages = useMemo(() => (msg.call_duration != null ? [] : imageLinksIn(msg.content)), [msg.content, msg.call_duration])
  const previewUrl = useMemo(() => (msg.call_duration != null || msg.attachment_path ? null : firstPreviewUrl(msg.content)), [msg.content, msg.call_duration, msg.attachment_path])
  const onlyPreviewUrl = Boolean(previewUrl && msg.content?.trim() === previewUrl)
  const shownText = useMemo(() => withoutMarkdownImages(msg.content), [msg.content])
  // A scheduled reminder ("⏰ Reminder: …") or a poll still loading ("📊 …")
  // shows an icon header instead of the emoji.
  const special = shownText?.startsWith('⏰ Reminder:') ? 'reminder' : shownText?.startsWith('📊 ') ? 'poll' : null
  const specialText = special === 'reminder' ? shownText.replace(/^⏰ Reminder:\s*/, '') : special === 'poll' ? shownText.slice(2).trim() : null
  // Just one to three emoji, nothing else: shown big without a bubble.
  const jumbo = useMemo(() => (hasMulti || msg.attachment_path || msg.call_duration != null ? 0 : emojiOnlyCount(shownText)), [shownText, msg.attachment_path, msg.call_duration, hasMulti])

  // Plain text for the copy button and the Copy menu item. A reminder or a
  // poll copies its special text (without the icon prefix); any other text
  // message copies its content exactly as written. Never encode this text:
  // encodeURIComponent would turn spaces into %20 in the clipboard.
  const copyableText = special ? specialText : msg.content?.trim() ? msg.content : null
  const hasCopyableText = Boolean(copyableText) && !isVoice && !isCall
  const showCopyState = (ok) => {
    clearTimeout(copiedTimer.current)
    setCopied(ok)
    setCopyFailed(!ok)
    copiedTimer.current = setTimeout(() => {
      setCopied(false)
      setCopyFailed(false)
    }, ok ? 1200 : 4000)
  }
  // Robust clipboard write. The async Clipboard API is tried first. On iOS,
  // where it can fail silently, the fallback focuses a temporary textarea,
  // selects the full range, and only then runs execCommand('copy'). Copied
  // is shown only after one of those two actually succeeds.
  async function writePlainTextToClipboard(text) {
    if (!text) return false
    if (navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        // Fall through to the textarea fallback below.
      }
    }
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.top = '0'
      area.style.left = '0'
      area.style.width = '1px'
      area.style.height = '1px'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.focus()
      area.setSelectionRange(0, area.value.length)
      const ok = document.execCommand('copy')
      area.remove()
      return ok === true
    } catch {
      return false
    }
  }
  async function copyText() {
    if (!copyableText) return
    showCopyState(await writePlainTextToClipboard(copyableText))
  }
  // Media and file messages keep Copy link as a separate action. It copies
  // the file link only, never message text, and never an encoded version
  // of that link.
  async function copyLink() {
    if (!url) return
    showCopyState(await writePlainTextToClipboard(url))
  }

  const grouped = useMemo(() => {
    const map = new Map()
    for (const r of reactions) {
      if (!map.has(r.emoji)) map.set(r.emoji, [])
      map.get(r.emoji).push(r.user_id)
    }
    return [...map.entries()]
  }, [reactions])
  const iReacted = reactions.some((r) => r.user_id === myId)

  // Long-press on touch, right-click or double-click on desktop opens tapbacks.
  // In a read-only owner view, no gesture opens the reaction picker.
  // In selection mode the long-press picker is suspended for this one
  // bubble, so a long press can start a native text selection instead.
  const gestures = readOnly || selecting
    ? {}
    : {
    onPointerDown: (e) => {
      if (e.pointerType === 'mouse') return
      pressTimer.current = setTimeout(onOpenPicker, LONG_PRESS_MS)
    },
    onPointerUp: () => clearTimeout(pressTimer.current),
    onPointerLeave: () => clearTimeout(pressTimer.current),
    onPointerCancel: () => clearTimeout(pressTimer.current),
    onContextMenu: (e) => {
      e.preventDefault()
      onOpenPicker()
    },
    onMouseDown: (e) => {
      if (e.detail > 1) e.preventDefault() // keep double-click from selecting text
    },
    onDoubleClick: () => {
      window.getSelection()?.removeAllRanges()
      onOpenPicker()
    },
  }

  const tail = (isLastPiece) => (last && isLastPiece ? 'tail' : '')

  // Quote for a reply: the original's sender and short preview when it is
  // loaded, a non-clickable fallback when it is deleted or not loaded.
  // Tapping a loaded quote scrolls to the original in this view.
  const quoteOf = (m) => {
    if (m.call_duration != null) return 'voice call'
    if (m.content?.trim()) {
      const text = m.content.trim()
      return text.length > 60 ? `${text.slice(0, 60)}…` : text
    }
    const atts = attachmentsOf(m)
    if (atts.length > 1) return `${atts.length} photos`
    if (m.attachment_path) {
      if (m.attachment_type?.startsWith('image/')) return 'photo'
      if (m.attachment_type?.startsWith('video/')) return 'video'
      if (m.attachment_type?.startsWith('audio/')) return 'voice note'
      return 'file'
    }
    return 'message'
  }
  const scrollToOriginal = () => {
    if (!replyOriginal) return
    document.getElementById(`msg-${replyOriginal.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  return (
    <div
      id={`msg-${msg.id}`}
      className={`row ${flash ? 'flash' : ''} ${mine ? 'mine' : 'theirs'} ${first ? 'first' : ''} ${grouped.length ? 'has-tapback' : ''} ${msg._status ? `is-${msg._status}` : ''}`}
    >
      {!mine && <div className="row-avatar">{last && <Avatar name={username} src={avatar} />}</div>}
      <div className="stack">
        {!mine && first && <div className="sender">{username}</div>}
        {msg.reply_to_id && (
          replyOriginal ? (
            <button className="quote" onClick={scrollToOriginal} title="Go to original message">
              <span className="quote-sender">{profiles[replyOriginal.user_id] ?? '…'}</span>
              <span className="quote-text">{quoteOf(replyOriginal)}</span>
            </button>
          ) : (
            <div className="quote quote-missing" role="note">
              <span className="quote-text">Original message not loaded</span>
            </div>
          )
        )}
        <div
          ref={piecesRef}
          className={`pieces ${selecting ? 'selecting' : ''}`}
          style={dragX ? { transform: `translateX(${dragX}px)`, transition: 'none' } : undefined}
          onClick={(e) => {
            e.stopPropagation()
            if (!selecting && e.detail === 1) setRevealed((r) => !r)
          }}
          {...gestures}
          {...swipeHandlers}
        >
          {dragX > 4 && (
            <span
              className={`swipe-reply-hint ${dragX >= SWIPE_THRESHOLD ? 'armed' : ''}`}
              style={{ opacity: Math.min(1, dragX / SWIPE_THRESHOLD), transform: `translateY(-50%) scale(${0.6 + 0.4 * Math.min(1, dragX / SWIPE_THRESHOLD)})` }}
              aria-hidden="true"
            >
              <ReplyArrow />
            </span>
          )}
          {hasMulti && (
            <div className="media-grid" aria-label={`${allAttachments.length} attachments`}>
              {allAttachments.map((a, i) => {
                const aUrl = multiUrl(a)
                const aType = a.attachment_type ?? ''
                if (aType.startsWith('image/')) {
                  return aUrl ? (
                    <span className="media-wrap media-grid-item" key={a.attachment_path ?? i}>
                      <img
                        className="media"
                        src={aUrl}
                        alt={a.attachment_name ?? 'photo'}
                        loading="lazy"
                        decoding="async"
                        onLoad={onMediaLoad}
                        onError={(e) => {
                          e.currentTarget.style.display = 'none'
                        }}
                        onClick={() => !msg._status && onOpenImage({ url: aUrl, name: a.attachment_name ?? 'photo.jpg', type: 'image', msg })}
                      />
                      {msg._status === 'sending' && <UploadRing progress={uploadProgress} />}
                    </span>
                  ) : (
                    <div className="media placeholder media-grid-item" key={a.attachment_path ?? i} />
                  )
                }
                if (aType.startsWith('video/')) {
                  return (
                    <span className="media-wrap media-grid-item" key={a.attachment_path ?? i}>
                      <video className="media" src={aUrl} controls playsInline preload="metadata" onLoadedMetadata={onMediaLoad} />
                    </span>
                  )
                }
                return (
                  <button
                    type="button"
                    key={a.attachment_path ?? i}
                    className="bubble file media-grid-item"
                    onClick={() => aUrl && onOpenDoc?.({ url: aUrl, name: a.attachment_name ?? 'file', type: aType, size: a.attachment_size })}
                  >
                    <FileIcon />
                    <span className="file-info">
                      <span className="file-name">{a.attachment_name}</span>
                      <span className="file-size">{formatSize(a.attachment_size)}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          {isMedia &&
            (url ? (
              isImage ? (
                imgFailed ? (
                  <div className="media placeholder">Photo couldn’t load</div>
                ) : (
                  <span className="media-wrap">
                    <img
                      className="media"
                      src={url}
                      alt={msg.attachment_name}
                      loading="lazy"
                      decoding="async"
                      onLoad={onMediaLoad}
                      onError={onImgError}
                      onClick={() => !msg._status && onOpenImage({ url, name: msg.attachment_name ?? 'photo.jpg', type: 'image', msg })}
                    />
                    {msg._status === 'sending' && <UploadRing progress={uploadProgress} />}
                  </span>
                )
              ) : (
                <span className="media-wrap">
                  <video className="media" src={url} controls playsInline preload="metadata" onLoadedMetadata={onMediaLoad} />
                  {msg._status === 'sending' && <UploadRing progress={uploadProgress} />}
                </span>
              )
            ) : (
              <div className="media placeholder" />
            ))}
          {isVoice && (
            <div className={`bubble voice ${tail(!msg.content)}`} aria-label={`Voice note, ${formatDuration(msg.attachment_duration)}`}>
              <VoicePlayer url={url} duration={msg.attachment_duration} seed={msg.attachment_path} />
            </div>
          )}
          {isFile && (
            <button
              type="button"
              className={`bubble file ${tail(!msg.content)}`}
              onClick={() => url && onOpenDoc?.({ url, name: msg.attachment_name ?? 'file', type: msg.attachment_type ?? '', size: msg.attachment_size })}
            >
              <FileIcon />
              <span className="file-info">
                <span className="file-name">{msg.attachment_name}</span>
                <span className="file-size">{formatSize(msg.attachment_size)}</span>
              </span>
            </button>
          )}
          {isCall && <CallCard msg={msg} tail={tail(true)} />}
          {poll ? (
            <PollCard poll={poll} myId={myId} profiles={profiles} avatars={avatars} Avatar={Avatar} readOnly={readOnly} mine={mine} onChange={onPollChange} onError={onPollError} />
          ) : shownText && !onlyPreviewUrl && !isCall && (jumbo ? (
            <div className={`jumbo-emoji n${jumbo}`} title={new Date(msg.created_at).toLocaleString()}>
              {shownText.trim()}
            </div>
          ) : (
            <div className={`bubble ${tail(!linkedImages.length && !previewUrl)} ${special ? `special ${special}` : ''}`} title={new Date(msg.created_at).toLocaleString()}>
              {special === 'reminder' && (
                <span className="special-head">
                  <AlarmIcon size={15} /> Reminder
                </span>
              )}
              {special === 'poll' && (
                <span className="special-head">
                  <PollIcon size={15} /> Poll
                </span>
              )}
              {renderMessageContent(special ? specialText : shownText, highlightMentions ? profiles : null)}
            </div>
          ))}
          {pinned && (
            <span className="pin-mark" title="Pinned" aria-label="Pinned">
              <PinIcon size={13} />
            </span>
          )}
          {linkedImages.map((src) => (
            <img
              key={src}
              className="media linked"
              src={src}
              alt=""
              loading="lazy"
              referrerPolicy="no-referrer"
              onLoad={onMediaLoad}
              onError={(e) => (e.currentTarget.style.display = 'none')}
              onClick={() => onOpenImage({ url: src, name: decodeURIComponent(src.split('?')[0].split('/').pop() || 'image'), type: 'image', msg })}
            />
          ))}

          {previewUrl && <LinkPreview url={previewUrl} onLoad={onMediaLoad} />}
          {grouped.length > 0 && (
            <button
              className={`tapback ${iReacted ? 'reacted' : ''}`}
              title={grouped
                .map(([e, users]) => `${e} ${users.map((u) => (u === myId ? 'You' : profiles[u] ?? '…')).join(', ')}`)
                .join('\n')}
              onClick={readOnly ? undefined : onOpenPicker}
            >
              {grouped.slice(0, 3).map(([e]) => (
                <span key={e}>{e}</span>
              ))}
              {reactions.length > 1 && <span className="tapback-count">{reactions.length}</span>}
            </button>
          )}

          {!readOnly && (
            <button className="react-hint" title="React" onClick={onOpenPicker}>
              <SmileIcon />
            </button>
          )}

          {!readOnly && (
            <button className="reply-hint" title="Reply" aria-label="Reply to this message" onClick={onReply}>
              ↩
            </button>
          )}

          {hasCopyableText && !selecting && (
            <button
              className="copy-hint"
              title="Copy"
              aria-label="Copy message"
              onClick={(e) => {
                e.stopPropagation()
                copyText()
              }}
            >
              <ClipboardIcon />
            </button>
          )}

          {selecting && (
            <button
              className="copy-hint select-done"
              title="Done"
              aria-label="Done selecting text"
              onClick={(e) => {
                e.stopPropagation()
                setSelecting(false)
              }}
            >
              Done
            </button>
          )}

          {pickerOpen && !readOnly && (
            <>
              <div className="tapback-bar">
                {TAPBACKS.map((e) => {
                  const on = reactions.some((r) => r.user_id === myId && r.emoji === e)
                  return (
                    <button
                      key={e}
                      className={on ? 'on' : ''}
                      onClick={() => {
                        onReact(e)
                        onClosePicker()
                      }}
                    >
                      {e}
                    </button>
                  )
                })}
              </div>
              <div className="msg-menu">
                {msg.attachment_path && url && (
                  <button
                    onClick={() => {
                      onClosePicker()
                      saveMedia(url, msg.attachment_name ?? 'download', msg.attachment_type ?? '')
                    }}
                  >
                    Save
                  </button>
                )}
                {hasCopyableText && (
                  <button
                    onClick={() => {
                      onClosePicker()
                      copyText()
                    }}
                  >
                    Copy
                  </button>
                )}
                {url && (
                  <button
                    onClick={() => {
                      onClosePicker()
                      copyLink()
                    }}
                  >
                    Copy link
                  </button>
                )}
                {hasCopyableText && (
                  <button
                    onClick={() => {
                      onClosePicker()
                      setSelecting(true)
                    }}
                  >
                    Select text
                  </button>
                )}
                <button
                  onClick={() => {
                    onClosePicker()
                    onReply?.()
                  }}
                >
                  Reply
                </button>
                {onPin && !msg._status && (
                  <button
                    onClick={() => {
                      onClosePicker()
                      onPin()
                    }}
                  >
                    {pinned ? 'Unpin' : 'Pin'}
                  </button>
                )}
                {mine && (
                  <button
                    className="danger"
                    onClick={() => {
                      onClosePicker()
                      onDelete()
                    }}
                  >
                    Delete
                  </button>
                )}
              </div>
            </>
          )}
        </div>
        {(last || revealed || copied || copyFailed || msg._status) && (
          <div className="ticks">
            {copied && <span className="copied-flash">Copied</span>}
            {copyFailed && <span className="copied-flash copy-failed">Copy failed, select the text and copy it by hand</span>}
            <span className="ticks-time">
              {new Date(msg.created_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
            </span>
            {mine && !readOnly && <Ticks state={tickState} />}
          </div>
        )}
        {status &&
          (status.failed ? (
            <button className="read-status failed" onClick={onRetry}>
              <b>Not delivered</b> · Tap to retry
            </button>
          ) : (
            <div className={`read-status ${status.read ? 'read' : ''}`}>
              <b>{status.label}</b>
              {status.time ? ` ${status.time}` : ''}
            </div>
          ))}
      </div>
    </div>
  )
}

const PhoneIcon = () => (
  <svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true">
    <path
      d="M6.6 3.5h2.3l1.4 4.1-1.9 1.4a12 12 0 0 0 6.6 6.6l1.4-1.9 4.1 1.4v2.3c0 1.2-1 2.1-2.2 2A16.5 16.5 0 0 1 4.6 5.7c-.1-1.2.8-2.2 2-2.2z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinejoin="round"
    />
  </svg>
)

// A finished voice call in the chat: who called, how long, and the transcript.
function CallCard({ msg, tail }) {
  const [open, setOpen] = useState(false)
  const secs = Math.round(msg.call_duration)
  const length = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
  return (
    <div className={`bubble call-card ${tail}`}>
      <div className="call-card-head">
        <span className="call-card-icon">
          <PhoneIcon />
        </span>
        <span className="call-card-info">
          <span className="call-card-title">Voice call</span>
          <span className="call-card-sub">{length}</span>
        </span>
      </div>
      {msg.content && (
        <>
          <button
            className="call-card-toggle"
            onClick={(e) => {
              e.stopPropagation()
              setOpen((o) => !o)
            }}
          >
            {open ? 'Hide transcript' : 'Show transcript'}
          </button>
          {open && <div className="call-card-transcript">{msg.content}</div>}
        </>
      )}
    </div>
  )
}

const BackIcon = () => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
    <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
const DotsIcon = () => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
    <circle cx="5.5" cy="12" r="1.9" fill="currentColor" />
    <circle cx="12" cy="12" r="1.9" fill="currentColor" />
    <circle cx="18.5" cy="12" r="1.9" fill="currentColor" />
  </svg>
)

// Circular progress over a photo/video while it uploads.
function UploadRing({ progress }) {
  const p = Math.max(0.04, Math.min(1, progress ?? 0))
  const c = 2 * Math.PI * 16
  return (
    <span className="upload-ring" role="progressbar" aria-valuenow={Math.round(p * 100)} aria-valuemin={0} aria-valuemax={100}>
      <svg viewBox="0 0 40 40">
        <circle cx="20" cy="20" r="16" fill="none" stroke="rgba(255,255,255,0.35)" strokeWidth="3.5" />
        <circle
          cx="20"
          cy="20"
          r="16"
          fill="none"
          stroke="#fff"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeDasharray={`${c * p} ${c}`}
          transform="rotate(-90 20 20)"
        />
      </svg>
    </span>
  )
}

// Message ticks, drawn as icons:
//   sending: clock · sent: one grey check · partial (group, some read): two
//   grey checks · read: two blue checks · failed: red "!"
const TICK_LABELS = { sending: 'Sending', sent: 'Sent', partial: 'Read by some', read: 'Read', failed: 'Not delivered' }
function Ticks({ state }) {
  const label = TICK_LABELS[state] ?? 'Sent'
  if (state === 'failed') {
    return (
      <span className="tick tick-failed" role="img" aria-label={label}>
        !
      </span>
    )
  }
  return (
    <svg className={`tick tick-${state}`} viewBox="0 0 18 12" role="img" aria-label={label}>
      {state === 'sending' ? (
        <>
          <circle cx="9" cy="6" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M9 3.6V6l1.6 1.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </>
      ) : (
        <>
          <path d="M1.5 6.6 4.6 9.6 11 2.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          {state !== 'sent' && (
            <path d="M7.4 9.6 13.8 2.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          )}
        </>
      )}
    </svg>
  )
}

function formatReadTime(iso) {
  const d = new Date(iso)
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  if (d.toDateString() === new Date().toDateString()) return time
  return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`
}

function Composer({ onSend, replying = false, focusKey, onPoll, onSchedule, placeholder = 'Message', enableMentions = false, members = [], viewKey = '', onTyping, onVoiceError }) {
  const [text, setText] = useState('')
  const [file, setFile] = useState(null)
  const [files, setFiles] = useState([])
  const [filePreviews, setFilePreviews] = useState([])
  const [composerNotice, setComposerNotice] = useState('')
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [menu, setMenu] = useState(false)
  const [recording, setRecording] = useState(false)
  const [pollMode, setPollMode] = useState(false)
  // Mention picker state, group chat only. `at` is the index of the '@'
  // being typed, `query` is the text after it, `active` is the keyboard
  // highlight. Null means no picker is open.
  const [mention, setMention] = useState(null)
  const imageInput = useRef(null)
  const cameraInput = useRef(null)
  const videoInput = useRef(null)
  const fileInput = useRef(null)
  const textRef = useRef(null)
  // Starting a reply puts the cursor in the box, ready to type.
  useEffect(() => {
    if (focusKey != null) textRef.current?.focus()
  }, [focusKey])

  useEffect(() => {
    if (!file?.type.startsWith('image/')) return setPreview(null)
    const u = URL.createObjectURL(file)
    setPreview(u)
    return () => URL.revokeObjectURL(u)
  }, [file])

  // Preview thumbnails for a multi-file selection (up to 5 pictures).
  useEffect(() => {
    if (!files.length) return setFilePreviews([])
    const urls = files.map((f) => (f.type?.startsWith('image/') ? URL.createObjectURL(f) : null))
    setFilePreviews(urls)
    return () => urls.forEach((u) => u && URL.revokeObjectURL(u))
  }, [files])

  useEffect(() => {
    const el = textRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`
  }, [text])

  // The picker belongs to one conversation: changing conversation closes
  // it, so a mention started in the group chat never leaks into a DM.
  useEffect(() => {
    setMention(null)
  }, [viewKey])

  const canSend = !busy && (text.trim() || file || files.length > 0)

  // Members matching the typed query, prefix matches first, then the rest
  // alphabetically. An empty query lists everyone, in username order.
  // Like the reference (WhatsApp-style), the first row is always "all"
  // when it matches the query, for mentioning every member in the chat.
  const mentionOptions = useMemo(() => {
    if (!mention) return []
    const q = mention.query.toLowerCase()
    const matches = members.filter((m) => m.username && m.username.toLowerCase().includes(q))
    matches.sort((a, b) => {
      const aStarts = a.username.toLowerCase().startsWith(q)
      const bStarts = b.username.toLowerCase().startsWith(q)
      if (aStarts !== bStarts) return aStarts ? -1 : 1
      return a.username.localeCompare(b.username)
    })
    const all = 'all'.includes(q) ? [{ id: '__all__', username: 'all', avatar: null, all: true }] : []
    return [...all, ...matches]
  }, [mention, members])

  // Recompute the picker from the caret position on every keystroke.
  // Only a '@' at the start or after whitespace starts a mention, and
  // only word characters after it are part of the query, so an email
  // address or a '@' in the middle of a word never opens the picker.
  // Deleting the '@' (or moving the caret away) closes it.
  function updateMention(value, caret) {
    if (!enableMentions) {
      setMention(null)
      return
    }
    const before = value.slice(0, caret)
    const match = /(?:^|\s)@([A-Za-z0-9_.-]*)$/.exec(before)
    if (!match) {
      setMention(null)
      return
    }
    setMention({ at: before.lastIndexOf('@'), query: match[1], active: 0 })
  }

  function selectMention(member) {
    if (!mention) return
    const end = mention.at + 1 + mention.query.length
    const after = text.slice(end)
    const next = `${text.slice(0, mention.at)}@${member.username}${after.startsWith(' ') ? '' : ' '}${after}`
    setText(next)
    setMention(null)
    const caret = mention.at + 1 + member.username.length + 1
    requestAnimationFrame(() => {
      const el = textRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(caret, caret)
    })
  }

  // Typing '@' in the message box opens the same picker, so there is
  // no separate @ button in the composer: the reference shows the list
  // appearing from typing '@' alone.
  async function submit(e) {
    e?.preventDefault()
    // Long text typed (not pasted) into the box: do NOT try to insert
    // it, which would fail the 4000-character check. Turn it into the
    // same pasted-code file, clear the box, and let the user press Send
    // again with a short caption. Never auto-send without that press.
    if (!file && !files.length && text.length > 4000) {
      const f = pastedCodeFile(text)
      setFile(f)
      setText('')
      setComposerNotice(`Long text saved as ${f.name}. Add a short caption and press Send.`)
      return
    }
    if ((file || files.length) && text.length > 4000) {
      // A caption over 4000 characters would fail the DB check even with
      // pictures attached. Stop here instead of sending a doomed message.
      setComposerNotice('That caption is over 4000 characters. Shorten it, or paste the long text on its own so it becomes a file.')
      return
    }
    if (!canSend) return
    setBusy(true)
    onTyping?.(false)
    const ok = await onSend({ text: text.trim(), file, files: files.length ? files : undefined })
    setBusy(false)
    if (ok) {
      setText('')
      setFile(null)
      setFiles([])
      setComposerNotice('')
      setMention(null)
      textRef.current?.focus()
    }
  }

  // One file: preview it in the box with room for a caption. Several
  // (from Photos or Files): preview them as one set, up to 5, and send
  // them as ONE message when the user presses Send, not as 5 messages.
  async function pick(e) {
    const picked = [...(e.target.files ?? [])]
    e.target.value = ''
    setMenu(false)
    if (picked.length === 0) return
    if (picked.length === 1) {
      setFiles([])
      return setFile(picked[0])
    }
    if (picked.length > MAX_ATTACHMENTS) {
      setComposerNotice(`Maximum 5 pictures at a time. The first ${MAX_ATTACHMENTS} were kept.`)
    } else {
      setComposerNotice('')
    }
    setFile(null)
    setFiles(picked.slice(0, MAX_ATTACHMENTS))
  }

  function onPaste(e) {
    const f = [...(e.clipboardData?.files ?? [])][0]
    if (f) {
      e.preventDefault()
      setFile(f)
      return
    }
    // Long pasted code / JSON becomes a file the user can send, instead
    // of pasting into the textarea. Existing caption text is left intact.
    const pasted = e.clipboardData?.getData('text') ?? ''
    if (pasted && shouldConvertPasteToFile(pasted)) {
      e.preventDefault()
      const f = pastedCodeFile(pasted)
      setFile(f)
      setFiles([])
      setComposerNotice(`Long paste saved as ${f.name}. Add a short caption and press Send.`)
    }
  }

  function onComposerKeyDown(e) {
    if (!mention || !enableMentions) {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) submit(e)
      return
    }
    if (e.key === 'ArrowDown' && mentionOptions.length) {
      e.preventDefault()
      setMention((m) => ({ ...m, active: (m.active + 1) % mentionOptions.length }))
      return
    }
    if (e.key === 'ArrowUp' && mentionOptions.length) {
      e.preventDefault()
      setMention((m) => ({ ...m, active: (m.active - 1 + mentionOptions.length) % mentionOptions.length }))
      return
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && mentionOptions.length) {
      e.preventDefault()
      selectMention(mentionOptions[mention.active] ?? mentionOptions[0])
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      setMention(null)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) submit(e)
  }

  if (pollMode) {
    return (
      <div className="composer">
        <PollComposer
          onCancel={() => setPollMode(false)}
          onSend={async (poll) => {
            const ok = await onPoll(poll)
            if (ok) setPollMode(false)
          }}
        />
      </div>
    )
  }

  if (recording) {
    return (
      <div className="composer">
        <VoiceRecorder
          onSend={onSend}
          onCancel={() => setRecording(false)}
          onError={onVoiceError}
          onTyping={onTyping}
        />
      </div>
    )
  }

  return (
    <form
      className={`composer ${replying ? 'replying' : ''}`}
      onSubmit={submit}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        const dropped = [...(e.dataTransfer.files ?? [])]
        if (!dropped.length) return
        if (dropped.length === 1) {
          setFiles([])
          setFile(dropped[0])
        } else {
          if (dropped.length > MAX_ATTACHMENTS) setComposerNotice(`Maximum 5 pictures at a time. The first ${MAX_ATTACHMENTS} were kept.`)
          setFile(null)
          setFiles(dropped.slice(0, MAX_ATTACHMENTS))
        }
      }}
    >
      <button
        type="button"
        className={`circle-btn plus-btn ${menu ? 'open' : ''}`}
        aria-label="Add photo, video or file"
        aria-expanded={menu}
        onClick={() => setMenu((m) => !m)}
      >
        <PlusIcon />
      </button>
      {menu && (
        <div className="attach-backdrop" onClick={() => setMenu(false)}>
          {/* iOS 26 style: a frosted glass panel rising from the + button,
              big round app icons, large labels. */}
          <div className="attach-pop" role="menu" aria-label="Add to message" onClick={(e) => e.stopPropagation()}>
            <button type="button" role="menuitem" onClick={() => cameraInput.current.click()}>
              <AppCamera /> <span>Camera</span>
            </button>
            <button type="button" role="menuitem" onClick={() => imageInput.current.click()}>
              <AppPhotos /> <span>Photos</span>
            </button>
            <button type="button" role="menuitem" onClick={() => fileInput.current.click()}>
              <AppFiles /> <span>Files</span>
            </button>
            {canRecordVoice() && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(false)
                  setRecording(true)
                }}
              >
                <AppAudio /> <span>Audio</span>
              </button>
            )}
            {onPoll && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(false)
                  setPollMode(true)
                }}
              >
                <AppPolls /> <span>Polls</span>
              </button>
            )}
            {onSchedule && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(false)
                  onSchedule()
                }}
              >
                <AppSendLater /> <span>Send Later</span>
              </button>
            )}
          </div>
        </div>
      )}
      <input ref={cameraInput} type="file" accept="image/*" capture="environment" hidden onChange={pick} />
      <input ref={imageInput} type="file" accept="image/*,video/*" multiple hidden onChange={pick} />
      <input ref={videoInput} type="file" accept="video/*" hidden onChange={pick} />
      <input ref={fileInput} type="file" multiple hidden onChange={pick} />

      {enableMentions && mention && (
        <div className="mention-picker" role="listbox" aria-label="Mention a member">
          {mentionOptions.length === 0 ? (
            <div className="mention-empty" role="status">
              No member matches @{mention.query}
            </div>
          ) : (
            mentionOptions.map((m, i) => (
              <button
                key={m.id}
                type="button"
                role="option"
                aria-selected={i === mention.active}
                className={`mention-option ${i === mention.active ? 'active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => selectMention(m)}
                onMouseEnter={() => setMention((prev) => (prev ? { ...prev, active: i } : prev))}
              >
                {m.all ? (
                  <span className="mention-all-icon" aria-hidden="true"><PeopleIcon size={24} /></span>
                ) : (
                  <Avatar name={m.username} src={m.avatar} />
                )}
                <span className="mention-option-text">
                  <span>{m.username}</span>
                  {m.all && <span className="mention-option-sub">Mention all members in this chat</span>}
                </span>
              </button>
            ))
          )}
        </div>
      )}

      <div className={`input-pill ${file || files.length ? 'with-file' : ''}`}>
        {files.length > 0 && (
          <div className="pending pending-multi">
            <div className="pending-grid">
              {files.map((f, i) => (
                <div className="pending-grid-item" key={`${f.name}-${i}`}>
                  {filePreviews[i] ? (
                    <img src={filePreviews[i]} alt="" />
                  ) : (
                    <div className="pending-file">
                      <FileIcon />
                      <span className="file-info">
                        <span className="file-name">{f.name}</span>
                        <span className="file-size">{formatSize(f.size)}</span>
                      </span>
                    </div>
                  )}
                  <button
                    type="button"
                    className="pending-remove"
                    onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))}
                    aria-label={`Remove ${f.name}`}
                  >
                    <XIcon size={12} />
                  </button>
                </div>
              ))}
            </div>
            <span className="pending-count">{files.length} of {MAX_ATTACHMENTS} pictures</span>
          </div>
        )}
        {composerNotice && <div className="composer-notice" role="status">{composerNotice}</div>}
        {file && (
          <div className="pending">
            {preview ? (
              <img src={preview} alt="" />
            ) : (
              <div className="pending-file">
                <FileIcon />
                <span className="file-info">
                  <span className="file-name">{file.name}</span>
                  <span className="file-size">{formatSize(file.size)}</span>
                </span>
              </div>
            )}
            <button type="button" className="pending-remove" onClick={() => setFile(null)} aria-label="Remove">
              <XIcon size={12} />
            </button>
          </div>
        )}
        <div className="input-row">
          <textarea
            ref={textRef}
            rows={1}
            placeholder={placeholder}
            value={text}
            onFocus={() => setMenu(false)}
            onChange={(e) => {
              setText(e.target.value)
              updateMention(e.target.value, e.target.selectionStart ?? e.target.value.length)
              onTyping?.(e.target.value.trim().length > 0)
            }}
            onPaste={onPaste}
            onKeyDown={onComposerKeyDown}
          />
          {canSend || busy ? (
            <button
              className="send-btn"
              aria-label="Send"
              disabled={!canSend}
              onPointerDown={(e) => e.preventDefault()}
            >
              {busy ? <span className="spinner" /> : <ArrowUpIcon />}
            </button>
          ) : canRecordVoice() ? (
            <button
              type="button"
              className="mic-btn"
              aria-label="Record a voice note"
              onClick={() => {
                setMenu(false)
                setRecording(true)
              }}
            >
              <MicIcon />
            </button>
          ) : null}
        </div>
      </div>
    </form>
  )
}

function MyPhoto({ name, src, onPick, onRemove }) {
  const input = useRef(null)
  const [busy, setBusy] = useState(false)

  async function pick(e) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    setBusy(true)
    await onPick(f)
    setBusy(false)
  }

  return (
    <div className="my-photo">
      <button className="my-photo-avatar" onClick={() => input.current.click()} aria-label="Change photo">
        <Avatar name={name} src={src} />
        {busy && <span className="my-photo-busy"><span className="spinner" /></span>}
      </button>
      <div className="my-photo-name">{name}</div>
      <div className="my-photo-actions">
        <button onClick={() => input.current.click()} disabled={busy}>
          {src ? 'Change Photo' : 'Add Photo'}
        </button>
        {src && (
          <button className="danger" onClick={onRemove} disabled={busy}>
            Remove
          </button>
        )}
      </div>
      <input ref={input} type="file" accept="image/*" hidden onChange={pick} />
    </div>
  )
}

function Avatar({ name, src }) {
  if (src) return <img className="avatar" src={src} alt="" loading="lazy" decoding="async" />
  // Guard: [...name] and name.slice throw on undefined/null. Most call
  // sites pass a fallback, but a missing profile must never blank the
  // whole chat, so fall back to '?' here too.
  const safeName = name ?? '?'
  const hue = [...safeName].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7)
  return (
    <span
      className="avatar"
      style={{ background: `linear-gradient(180deg, hsl(${hue} 55% 68%), hsl(${hue} 50% 48%))` }}
    >
      {safeName.slice(0, 1).toUpperCase()}
    </span>
  )
}

// ---- icons ------------------------------------------------------------------

const Chevron = () => (
  <svg className="chevron" viewBox="0 0 8 14" aria-hidden="true">
    <path d="M1 1l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
const PlusIcon = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
    <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
  </svg>
)
const CameraIcon = () => (
  <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
    <path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.6l1.3-2h5.2l1.3 2h1.6A2.5 2.5 0 0 1 20 8.5v8A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
    <circle cx="12" cy="12.5" r="3.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
  </svg>
)
const PhotosIcon = () => (
  <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
    <rect x="3.5" y="5" width="17" height="14" rx="3" fill="none" stroke="currentColor" strokeWidth="1.8" />
    <circle cx="9" cy="10" r="1.7" fill="currentColor" />
    <path d="M4 17l5-4.5 3.5 3 3-2.5L20 17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
  </svg>
)
const VideoIcon = () => (
  <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
    <rect x="3" y="6" width="13" height="12" rx="3" fill="none" stroke="currentColor" strokeWidth="1.8" />
    <path d="M16 10.5l5-3v9l-5-3z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
  </svg>
)
const ClipIcon = () => (
  <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
    <path d="M20 11.5l-7.8 7.8a5 5 0 0 1-7-7L13 4.5a3.3 3.3 0 0 1 4.7 4.7l-7.8 7.8a1.7 1.7 0 0 1-2.4-2.4l7.1-7.1" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
)
const ArrowUpIcon = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <path d="M12 19V5M5.5 11.5L12 5l6.5 6.5" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
const ClipboardIcon = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <rect x="8" y="3" width="10" height="4" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
    <path d="M6 7h12a1.5 1.5 0 0 1 1.5 1.5V20a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 20V8.5A1.5 1.5 0 0 1 6 7z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
    <path d="M9 12h6M9 16h4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
)
const SmileIcon = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.8" />
    <path d="M8.5 14.5c1.8 2 5.2 2 7 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    <circle cx="9" cy="10" r="1.2" fill="currentColor" />
    <circle cx="15" cy="10" r="1.2" fill="currentColor" />
  </svg>
)
const FileIcon = () => (
  <svg className="file-icon" viewBox="0 0 24 30" aria-hidden="true">
    <path d="M3 1h12l8 8v18a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2z" fill="#fff" stroke="#c7c7cc" />
    <path d="M15 1v6a2 2 0 0 0 2 2h6" fill="#e5e5ea" stroke="#c7c7cc" />
  </svg>
)

// ---- helpers ----------------------------------------------------------------

function buildItems(messages) {
  const items = []
  let prev = null
  for (const msg of messages) {
    const d = new Date(msg.created_at)
    const gap = prev ? d - new Date(prev.created_at) : Infinity
    const newDay = !prev || new Date(prev.created_at).toDateString() !== d.toDateString()
    const stamp = newDay || gap > STAMP_GAP_MS
    if (stamp) items.push({ type: 'stamp', key: `stamp-${msg.id}`, ...formatStamp(d) })
    const first = stamp || prev.user_id !== msg.user_id || gap > GROUP_WINDOW_MS
    items.push({ type: 'msg', msg, first })
    prev = msg
  }
  items.forEach((item, i) => {
    if (item.type !== 'msg') return
    const next = items[i + 1]
    item.last = !next || next.type !== 'msg' || next.first
  })
  return items
}

function formatStamp(d) {
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  if (d.toDateString() === today.toDateString()) return { day: 'Today', time }
  if (d.toDateString() === yesterday.toDateString()) return { day: 'Yesterday', time }
  if (today - d < 6 * 24 * 60 * 60 * 1000) return { day: d.toLocaleDateString(undefined, { weekday: 'long' }), time }
  return { day: d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }), time: `at ${time}` }
}

// Center-crop an image file to a square JPEG of the given size.
async function squareImage(file, size) {
  const bitmap = await createImageBitmap(file)
  const side = Math.min(bitmap.width, bitmap.height)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  canvas
    .getContext('2d')
    .drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size)
  bitmap.close()
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), 'image/jpeg', 0.88),
  )
}

function formatSize(bytes) {
  if (bytes == null) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// ---- multiple attachments (0018) -----------------------------------------
// One message can carry up to 5 attachments, in order. The legacy single
// attachment columns are the first attachment, so attachmentsOf() always
// returns a list, even for old messages, and no rendering path ever sees
// only the first picture and hides the rest.
const MAX_ATTACHMENTS = 5
function attachmentsOf(msg) {
  if (!msg) return []
  if (Array.isArray(msg._files) && msg._files.length) {
    return msg._files.map((f, i) => ({
      attachment_path: msg._localPaths?.[i] ?? `pending/${msg.id}-${i}`,
      attachment_name: f.name,
      attachment_type: f.type || 'application/octet-stream',
      attachment_size: f.size,
      _localUrl: msg._localUrls?.[i] ?? msg._localUrl,
    }))
  }
  if (Array.isArray(msg.attachments) && msg.attachments.length) {
    return msg.attachments.map((a) => ({
      attachment_path: a.attachment_path ?? a.path,
      attachment_name: a.attachment_name ?? a.name,
      attachment_type: a.attachment_type ?? a.type,
      attachment_size: a.attachment_size ?? a.size,
      attachment_duration: a.attachment_duration ?? a.duration ?? null,
      _url: a.url ?? null,
    }))
  }
  if (msg.attachment_path) {
    return [{
      attachment_path: msg.attachment_path,
      attachment_name: msg.attachment_name,
      attachment_type: msg.attachment_type,
      attachment_size: msg.attachment_size,
      attachment_duration: msg.attachment_duration ?? null,
    }]
  }
  return []
}

// ---- long pasted code / JSON becomes a file -------------------------------
// A paste longer than 4000 characters would fail the messages content
// check, and a long script pasted as plain text is hard to read and to
// answer about. Turn it into a file the user can caption and send, so
// the AI receives it as a readable attachment (see agent-api.md).
function looksLikeCode(text) {
  const t = text.trim()
  if (!t.includes('\n')) return false
  return /[{}\[\];]/.test(t) && /(function|const |let |var |def |class |import |export |return |=>)/.test(t)
}
function pastedCodeFile(text) {
  const t = text.trim()
  let isJson = false
  try {
    JSON.parse(t)
    isJson = t.startsWith('{') || t.startsWith('[')
  } catch {
    isJson = false
  }
  const name = isJson ? 'pasted-code.json' : 'pasted-code.txt'
  const type = isJson ? 'application/json' : 'text/plain'
  return new File([t], name, { type })
}
function shouldConvertPasteToFile(text) {
  if (text.length > 4000) return true
  if (text.length <= 2000) return false
  const t = text.trim()
  if ((t.startsWith('{') || t.startsWith('[')) && (() => { try { JSON.parse(t); return true } catch { return false } })()) return true
  return looksLikeCode(text)
}

// Render a sent message: links stay links, and, in the group chat only,
// @name tokens that match a real member render as a highlighted mention.
// A mention is non-interactive in this build (no popover, no filtering),
// it changes nothing about who can read the message, and it is stored as
// plain text in the existing content column, so no migration is needed.
// An @name that matches nobody renders as ordinary text, never a guess.
function renderMessageContent(text, profilesMap) {
  // Guard: text.split throws on null/undefined/non-string content. The
  // call sites already guard null, but a bad row must never blank the
  // whole chat, so render nothing for it instead of crashing.
  if (typeof text !== 'string') return []
  const mentionNames = profilesMap
    ? new Set([...Object.values(profilesMap).map((u) => (u ?? '').toLowerCase()), 'all'])
    : null
  const out = []
  let key = 0
  for (const part of text.split(/(https?:\/\/[^\s]+)/g)) {
    if (/^https?:\/\//.test(part)) {
      out.push(
        <a key={key++} href={part} target="_blank" rel="noreferrer">
          {part}
        </a>,
      )
      continue
    }
    if (!mentionNames) {
      out.push(part)
      continue
    }
    for (const seg of part.split(/(@[A-Za-z][A-Za-z0-9_.-]*)/g)) {
      if (!seg) continue
      if (seg.startsWith('@') && mentionNames.has(seg.slice(1).toLowerCase())) {
        out.push(
          <span key={key++} className="mention">
            {seg}
          </span>,
        )
      } else {
        out.push(seg)
      }
    }
  }
  return out
}

function linkify(text) {
  return renderMessageContent(text, null)
}

// How many emoji a message is, if it is only emoji (1-3), else 0.
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[\u200d\ufe0f\u20e3#*0-9]|\s)+$/u
export function emojiOnlyCount(text) {
  const t = (text ?? '').trim()
  if (!t || t.length > 40 || !EMOJI_ONLY.test(t) || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(t)) return 0
  const n =
    typeof Intl !== 'undefined' && Intl.Segmenter
      ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(t.replace(/\s+/g, ''))].length
      : [...t.replace(/\s+/g, '')].length
  return n >= 1 && n <= 3 ? n : 0
}

const CloseIcon = () => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
    <path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
  </svg>
)
const ReplyArrow = () => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
    <path d="M10 5 4 11l6 6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M4.5 11H13a7 7 0 0 1 7 7v1" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
  </svg>
)

// Search one chat's whole history; tap a result to jump to it.
function ChatSearchSheet({ view, title, profiles, isMessageForView, clearedUpTo, onOpen, onClose }) {
  const [q, setQ] = useState('')
  const filters =
    view.type === 'group'
      ? view.groupId
        ? { p_group: view.groupId }
        : { p_main: true }
      : view.type === 'dm'
        ? { p_with: view.peerId }
        : {}
  const { results, loading, query } = useMessageSearch(q, filters)
  const shown = results.filter((m) => isMessageForView(m, view) && (clearedUpTo == null || m.id > clearedUpTo))
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet tool-sheet search-sheet" role="dialog" aria-label="Search this chat" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grabber" aria-hidden="true" />
        <div className="sheet-head">
          <span>Search {title}</span>
          <button className="sheet-done" onClick={onClose}>Done</button>
        </div>
        <label className="list-search">
          <input type="search" placeholder="Words, names, anything said…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus enterKeyHint="search" />
        </label>
        {q.trim().length >= 2 && !loading && !shown.length && <p className="setting-note muted">Nothing found for “{q.trim()}”.</p>}
        {shown.length > 0 && (
          <ul className="member-list item-list">
            {shown.map((m) => (
              <li key={m.id}>
                <button className="search-hit" onClick={() => onOpen(m)}>
                  <span className="item-meta">
                    <b>{profiles[m.user_id] ?? '…'}</b> · {new Date(m.created_at).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                  </span>
                  <span className="item-text"><Highlighted text={m.content} query={query} /></span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
