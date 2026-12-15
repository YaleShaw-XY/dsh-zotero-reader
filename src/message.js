// Message composition for questions asked from inside the Zotero reader.
//
// The Zotero side sends structured context (item metadata, page number, the
// selected text, the surrounding page text, screenshots). This module turns it
// into one compact user message.
//
// Size policy: the Zotero session is bound to one item, and the agent has
// zotero_current_context / zotero_get_text, so the message does not have to
// carry the whole page. Default (`meta: 'once'`, `pageText: 'auto'`):
//   * first question of a conversation -> short header + full page text;
//   * later questions                  -> one-line header, page text only when
//     there is no selection (the model already saw the document).

const MAX_SELECTION = 4000
const MAX_PAGE_TEXT = 6000
const MAX_ABSTRACT = 700
const HEADER_TEXT = 26

function clip(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n…（已截断，原文共 ${value.length} 字；完整内容可用 zotero_get_text 读取）`
}

function oneLine(text, limit = HEADER_TEXT) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function creatorsOf(item = {}) {
  const list = Array.isArray(item.creators) ? item.creators : (Array.isArray(item.authors) ? item.authors : [])
  return list.map((entry) => (typeof entry === 'string' ? entry : String(entry?.name ?? entry?.lastName ?? ''))).filter(Boolean)
}

/**
 * One line that is enough to ground the answer: `[Zotero] 《title》(2026) · p.81/194 · 条目 KEY`.
 * Roughly 15-30 characters of real payload, vs. the old 6-line block.
 */
function headerLine({ item = {}, page = null, pageCount = null, pageLabel = '' }) {
  const title = oneLine(item.title, 60) || '未命名文献'
  const year = String(item.year ?? item.date ?? '').trim().slice(0, 4)
  const key = String(item.key ?? item.itemKey ?? '').trim()
  const bits = [`《${title}》`]
  if (year) bits.push(`(${year})`)
  const pages = page
    ? `p.${page}${pageCount ? `/${pageCount}` : ''}${pageLabel && String(pageLabel) !== String(page) ? `（印刷 ${pageLabel}）` : ''}`
    : ''
  if (pages) bits.push(`· ${pages}`)
  if (key) bits.push(`· 条目 ${key}`)
  return `[Zotero] ${bits.join(' ')}`
}

function metaLines(item = {}) {
  const lines = []
  const title = String(item.title ?? '').trim()
  if (title) lines.push(`文献：《${title}》`)
  const creators = creatorsOf(item)
  if (creators.length) lines.push(`作者：${creators.slice(0, 8).join('，')}${creators.length > 8 ? ' 等' : ''}`)
  const year = String(item.year ?? item.date ?? '').trim()
  if (year) lines.push(`年份：${year}`)
  if (item.itemType) lines.push(`类型：${item.itemType}`)
  if (item.doi) lines.push(`DOI：${item.doi}`)
  const venue = String(item.publicationTitle ?? item.publication ?? '').trim()
  if (venue) lines.push(`期刊/会议：${venue}`)
  const keys = []
  if (item.key ?? item.itemKey) keys.push(`条目 ${item.key ?? item.itemKey}`)
  if (item.attachmentKey) keys.push(`PDF 附件 ${item.attachmentKey}`)
  if (keys.length) lines.push(`Zotero：${keys.join(' · ')}`)
  return lines
}

function pageTextPolicy({ pageTextMode, hasSelection, kind }) {
  if (!pageTextMode || pageTextMode === 'off') return false
  if (pageTextMode === 'always') return true
  // auto: send the page when the question is about the page as a whole, or when
  // there is no selection to anchor on. A selection question can pull the page
  // later with zotero_get_text if the model needs more.
  if (kind === 'page') return true
  return !hasSelection
}

/**
 * @param {object} input
 * @param {object} input.item       item metadata (title/authors/year/keys…)
 * @param {object} input.reader     {page, pageCount, selection, quoteBefore, quoteAfter, pageText}
 * @param {string} input.question   the user's question (may be empty)
 * @param {string[]} [input.images] absolute paths of screenshots saved on disk
 * @param {'selection'|'page'|'screenshot'|'chat'} [input.kind]
 * @param {object} [input.options]
 * @param {'once'|'always'|'off'} [input.options.meta]   full bibliographic block: once (default) / always / off
 * @param {boolean} [input.options.firstInSession]       true when this is the first message of the conversation
 * @param {'auto'|'always'|'off'} [input.options.pageText] page text policy, default 'auto'
 * @param {boolean} [input.options.abstract]             include the abstract (default: only with meta='always')
 * @param {number} [input.options.contextChars]          chars kept around the selection, default 160
 */
export function buildQuestionMessage({
  item = {},
  reader = {},
  question = '',
  images = [],
  kind = 'chat',
  options = {},
} = {}) {
  const metaMode = options.meta ?? 'once'
  const firstInSession = options.firstInSession !== false
  const pageTextMode = options.pageText ?? 'auto'
  const contextChars = Number.isFinite(options.contextChars) ? Number(options.contextChars) : 160

  const page = Number(reader.page ?? (reader.pageIndex != null ? Number(reader.pageIndex) + 1 : null)) || null
  const pageCount = Number(reader.pageCount) || null
  const selection = String(reader.selection ?? '').trim()
  const abstract = String(item.abstract ?? '').trim()

  const parts = []
  const head = {
    selection: '（用户从 Zotero 阅读器里选中了这段文字，然后提问）',
    page: '（用户就当前这一页提问）',
    screenshot: '（用户在 Zotero 阅读器里截取了一块区域，然后提问）',
    chat: '（用户在 Zotero 阅读器里直接提问）',
  }[kind] ?? '（来自 Zotero 阅读器）'

  // --- grounding header ------------------------------------------------------
  const wantFullMeta = metaMode === 'always' || (metaMode === 'once' && firstInSession)
  parts.push(head)
  parts.push(headerLine({ item, page, pageCount, pageLabel: reader.pageLabel }))
  parts.push('')

  if (wantFullMeta) {
    const meta = metaLines(item)
    if (meta.length > 1) {
      parts.push('## 文献信息')
      parts.push(...meta.filter((line) => !line.startsWith('文献：') && !line.startsWith('Zotero：')))
      parts.push('')
    }
  }

  if (abstract && (wantFullMeta || options.abstract === true)) {
    parts.push('## 摘要')
    parts.push(clip(abstract, MAX_ABSTRACT))
    parts.push('')
  }

  if (selection) {
    parts.push('## 选中的内容')
    parts.push(clip(selection, MAX_SELECTION))
    parts.push('')
  }

  const before = String(reader.quoteBefore ?? reader.contextBefore ?? '').trim().slice(-contextChars)
  const after = String(reader.quoteAfter ?? reader.contextAfter ?? '').trim().slice(0, contextChars)
  if (selection && (before || after)) {
    parts.push('## 上下文定位')
    parts.push(`${before ? `前文…${before}` : '（无前文）'} ⟦选中开始⟧ … ⟦选中结束⟧ ${after ? `${after}…后文` : '（无后文）'}`)
    parts.push('')
  }
  else if (!selection && (before || after)) {
    parts.push('## 光标附近')
    parts.push([before, after].filter(Boolean).join(' ⟦这里⟧ '))
    parts.push('')
  }

  const pageText = String(reader.pageText ?? reader.text ?? '').trim()
  if (pageText && pageTextPolicy({ pageTextMode, hasSelection: Boolean(selection), kind })) {
    parts.push('## 本页文字（PDF 文本层，节选）')
    parts.push(clip(pageText, MAX_PAGE_TEXT))
    parts.push('')
  }
  else if (pageText) {
    parts.push(`（未附带本页文字；需要时调用 zotero_get_text page=${page ?? '当前'}）`)
    parts.push('')
  }

  if (images.length) {
    parts.push('## 截图')
    parts.push('用户截取的图片已保存到本机，请用 read 工具查看（图片）：')
    for (const image of images) parts.push(`- ${image}`)
    parts.push('')
  }

  parts.push('## 问题')
  const asked = String(question ?? '').trim()
  parts.push(asked || '请解释这部分内容，并结合全文说明它在论文论证中的作用。')

  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** Short label shown in dsh's session list before the engine auto-titles it. */
export function sessionTitleFor(item = {}) {
  const title = String(item.title ?? '').trim()
  return title ? `📄 ${title.slice(0, 120)}` : '📄 Zotero 文献会话'
}
