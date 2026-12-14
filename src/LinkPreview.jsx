import { useEffect, useState } from 'react'
import { supabase } from './supabase.js'

const cache = new Map()

export function firstPreviewUrl(text) {
  if (typeof text !== 'string') return null
  for (const match of text.matchAll(/https?:\/\/[^\s<]+/g)) {
    const url = match[0].replace(/[),.!?;:'"]+$/, '')
    if (!/\.(png|jpe?g|gif|webp|svg|mp4|mp3|pdf)(?:\?.*)?$/i.test(url)) return url
  }
  return null
}

function loadPreview(url) {
  if (!cache.has(url)) {
    cache.set(url, (async () => {
      const { data } = await supabase.auth.getSession()
      const token = data.session?.access_token
      const res = await fetch(`/api/link-preview?url=${encodeURIComponent(url)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!res.ok) throw new Error('No preview')
      return res.json()
    })())
  }
  return cache.get(url)
}

export default function LinkPreview({ url, onLoad }) {
  const [preview, setPreview] = useState(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    loadPreview(url).then((p) => { if (live) setPreview(p) }).catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [url])
  if (failed) return null
  if (!preview) return <div className="link-preview loading" aria-label="Loading link preview"><span /></div>
  return (
    <a className="link-preview" href={preview.url || url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
      {preview.image && <img src={preview.image} alt="" loading="lazy" referrerPolicy="no-referrer" onLoad={onLoad} onError={(e) => { e.currentTarget.style.display = 'none' }} />}
      <span className="link-preview-body">
        <span className="link-preview-site">{preview.siteName || preview.domain}</span>
        <span className="link-preview-title">{preview.title}</span>
        {preview.description && <span className="link-preview-desc">{preview.description}</span>}
        <span className="link-preview-domain">{preview.domain}</span>
      </span>
    </a>
  )
}
