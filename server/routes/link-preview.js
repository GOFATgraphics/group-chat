import dns from 'node:dns/promises'
import net from 'node:net'
import { auth, HttpError, route } from '../lib.js'

const cache = new Map()
const TTL = 24 * 60 * 60 * 1000
const NEG_TTL = 60 * 60 * 1000
const MAX_BYTES = 512 * 1024

function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224
  }
  const s = ip.toLowerCase()
  return s === '::1' || s === '::' || s.startsWith('fe8') || s.startsWith('fe9') ||
    s.startsWith('fea') || s.startsWith('feb') || s.startsWith('fc') || s.startsWith('fd') ||
    s.startsWith('::ffff:127.') || s.startsWith('::ffff:10.') || s.startsWith('::ffff:192.168.')
}

async function safeUrl(raw) {
  let url
  try { url = new URL(raw) } catch { throw new HttpError(400, 'Invalid URL') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new HttpError(400, 'Only public http(s) links can be previewed')
  }
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new HttpError(400, 'Only public links can be previewed')
  }
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true, verbatim: true })
  if (!addresses.length || addresses.some(({ address }) => privateIp(address))) {
    throw new HttpError(400, 'Only public links can be previewed')
  }
  return url
}

const decode = (s = '') => s
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()

function meta(html, names) {
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const attrs = {}
    for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? '')
    const key = (attrs.property || attrs.name || '').toLowerCase()
    if (names.includes(key) && attrs.content) return attrs.content
  }
  return ''
}

async function fetchPreview(raw) {
  let url = await safeUrl(raw)
  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(6000),
      headers: { 'User-Agent': 'QuantumyLinkPreview/1.0', Accept: 'text/html,application/xhtml+xml' },
    })
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const next = res.headers.get('location')
      if (!next || hop === 3) throw new HttpError(502, 'Link redirected too many times')
      url = await safeUrl(new URL(next, url).href)
      continue
    }
    if (!res.ok) throw new HttpError(502, `Link returned ${res.status}`)
    const type = res.headers.get('content-type') || ''
    if (!/text\/html|application\/xhtml\+xml/i.test(type)) throw new HttpError(422, 'Link is not a web page')
    const reader = res.body.getReader()
    const chunks = []
    let size = 0
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value); size += value.length
    }
    reader.cancel().catch(() => {})
    const html = new TextDecoder().decode(Buffer.concat(chunks).subarray(0, MAX_BYTES))
    const title = meta(html, ['og:title', 'twitter:title']) || decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
    const description = meta(html, ['og:description', 'twitter:description', 'description'])
    const imageRaw = meta(html, ['og:image', 'og:image:url', 'twitter:image'])
    const siteName = meta(html, ['og:site_name']) || url.hostname.replace(/^www\./, '')
    let image = ''
    try { if (imageRaw) image = new URL(imageRaw, url).href } catch {}
    if (!title && !description && !image) throw new HttpError(422, 'No preview found for this link')
    return {
      url: url.href,
      title: (title || siteName).slice(0, 200),
      description: description.slice(0, 300),
      image,
      siteName: siteName.slice(0, 80),
      domain: url.hostname.replace(/^www\./, ''),
    }
  }
}

export default route({
  GET: async (req) => {
    await auth(req)
    const raw = String(req.query.url || '')
    if (!raw || raw.length > 2048) throw new HttpError(400, 'Missing link URL')
    const hit = cache.get(raw)
    if (hit && hit.expires > Date.now()) {
      if (hit.error) throw new HttpError(422, hit.error)
      return hit.data
    }
    try {
      const data = await fetchPreview(raw)
      cache.set(raw, { data, expires: Date.now() + TTL })
      return data
    } catch (err) {
      cache.set(raw, { error: err.message || 'No preview found', expires: Date.now() + NEG_TTL })
      throw err
    }
  },
})
