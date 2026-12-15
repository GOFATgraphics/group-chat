import { useEffect, useState } from 'react'

// In-app document preview: tapping a file bubble opens the document
// inside the app instead of leaving for an external browser tab.
// - PDF: embedded viewer (the browser's own PDF renderer in an iframe)
// - text-like (txt, md, csv, json, log): fetched and shown as text
// - anything else (Word, Excel, zip...): a clear note plus Download,
//   still inside the app until the user chooses to download
// item: { url, name, type, size }
export default function DocPreview({ item, onClose }) {
  const name = item.name ?? 'file'
  const type = item.type ?? ''
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const isPdf = type === 'application/pdf' || ext === 'pdf'
  const isText =
    type.startsWith('text/') ||
    ['txt', 'md', 'markdown', 'json', 'log'].includes(ext) ||
    type === 'application/json'
  const isSheet =
    ['xlsx', 'xls', 'xlsm', 'ods', 'csv'].includes(ext) ||
    type.includes('spreadsheet') || type === 'application/vnd.ms-excel'
  const isDocx =
    ext === 'docx' ||
    type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  const [text, setText] = useState(null)
  const [sheets, setSheets] = useState(null)
  const [activeSheet, setActiveSheet] = useState(0)
  const [html, setHtml] = useState(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    if (!isText || !item.url) return
    let live = true
    fetch(item.url)
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status))
        return r.text()
      })
      .then((t) => {
        if (live) setText(t.slice(0, 200_000))
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [isText, item.url])

  useEffect(() => {
    if (!isDocx || !item.url) return
    let live = true
    fetch(item.url)
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status))
        return r.arrayBuffer()
      })
      .then(async (buf) => {
        const mammoth = (await import('mammoth')).default
        const result = await mammoth.convertToHtml({ arrayBuffer: buf })
        if (live) setHtml(result.value.replace(/<script[\s\S]*?<\/script>/gi, ''))
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [isDocx, item.url])

  useEffect(() => {
    if (!isSheet || !item.url) return
    let live = true
    fetch(item.url)
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.arrayBuffer() })
      .then(async (buf) => {
        const XLSX = await import('xlsx')
        const wb = XLSX.read(buf, { type: 'array' })
        const parsed = wb.SheetNames.map((sheetName) => ({
          name: sheetName,
          rows: XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '', blankrows: false }).slice(0, 1000),
        }))
        if (live) setSheets(parsed)
      })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [isSheet, item.url])

  const downloadUrl = item.url
    ? `${item.url}${item.url.includes('?') ? '&' : '?'}download=${encodeURIComponent(name)}`
    : undefined

  // Download without leaving the app: fetch the file and save it
  // directly, instead of navigating to it in a browser tab.
  async function download() {
    if (!item.url) return
    try {
      const r = await fetch(item.url)
      if (!r.ok) throw new Error(String(r.status))
      const blob = await r.blob()
      const href = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = href
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(href), 4000)
    } catch {
      window.open(downloadUrl, '_blank', 'noreferrer')
    }
  }

  return (
    <div className="doc-preview" role="dialog" aria-label={`Preview of ${name}`}>
      <div className="doc-preview-bar">
        <button className="doc-preview-close" onClick={onClose} aria-label="Close preview">
          ✕
        </button>
        <span className="doc-preview-name">{name}</span>
        {downloadUrl && (
          <button type="button" className="doc-preview-download" onClick={download}>
            Download
          </button>
        )}
      </div>
      <div className="doc-preview-body">
        {isSheet ? (
          failed ? (
            <p className="doc-preview-note">Could not load this spreadsheet. Use Download above.</p>
          ) : sheets === null ? (
            <p className="doc-preview-note">Loading spreadsheet…</p>
          ) : (
            <div className="sheet-preview">
              {sheets.length > 1 && (
                <div className="sheet-tabs">
                  {sheets.map((sh, i) => (
                    <button key={sh.name} type="button" className={i === activeSheet ? 'active' : ''} onClick={() => setActiveSheet(i)}>{sh.name}</button>
                  ))}
                </div>
              )}
              <div className="sheet-table-wrap">
                <table className="sheet-table">
                  <tbody>
                    {(sheets[activeSheet]?.rows ?? []).map((row, ri) => (
                      <tr key={ri}>{row.map((cell, ci) => ri === 0 ? <th key={ci}>{String(cell)}</th> : <td key={ci}>{String(cell)}</td>)}</tr>
                    ))}
                  </tbody>
                </table>
                {!(sheets[activeSheet]?.rows?.length) && <p className="doc-preview-note">This sheet is empty.</p>}
              </div>
            </div>
          )
        ) : isPdf && item.url ? (
          <iframe className="doc-preview-frame" src={item.url} title={name} />
        ) : isDocx ? (
          failed ? (
            <p className="doc-preview-note">Could not load this document. Use Download above.</p>
          ) : html === null ? (
            <p className="doc-preview-note">Loading…</p>
          ) : (
            <div className="doc-preview-docx" dangerouslySetInnerHTML={{ __html: html }} />
          )
        ) : isText ? (
          failed ? (
            <p className="doc-preview-note">Could not load this document. Use Download above.</p>
          ) : text === null ? (
            <p className="doc-preview-note">Loading…</p>
          ) : (
            <pre className="doc-preview-text">{text}</pre>
          )
        ) : (
          <div className="doc-preview-note">
            <p>This file type cannot be previewed in the app yet.</p>
            <p>Tap Download above to save it.</p>
          </div>
        )}
      </div>
    </div>
  )
}
