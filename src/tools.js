// Model-side tools. Everything runs against the Zotero side plugin's local HTTP
// endpoints, so these work in any dsh session — not just the sidebar ones.

// dsh-tools requires every tool to declare an `output` contract; the canonical
// value is a plain string, and `render` turns it into the transcript content.
const OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
}
const T = (text) => String(text)
const S = (description) => ({ type: 'string', description })
const N = (description) => ({ type: 'number', description })

function failure(error) {
  const message = String(error?.message ?? error)
  return T(`操作失败：${message}`)
}

function formatContext(data) {
  const item = data?.item ?? {}
  const reader = data?.reader ?? {}
  const lines = []
  if (item.title) lines.push(`《${item.title}》`)
  const meta = []
  if (Array.isArray(item.creators) && item.creators.length) meta.push(item.creators.slice(0, 6).join('，'))
  if (item.year) meta.push(String(item.year))
  if (item.doi) meta.push(`DOI ${item.doi}`)
  if (meta.length) lines.push(meta.join(' · '))
  if (item.key) lines.push(`条目 key: ${item.key}${item.attachmentKey ? `；PDF 附件 key: ${item.attachmentKey}` : ''}`)
  if (data?.open !== false && reader) {
    const page = Number(reader.page) || null
    const pageCount = Number(reader.pageCount) || null
    if (page) lines.push(`当前页：第 ${page} 页${pageCount ? ` / 共 ${pageCount} 页` : ''}`)
    if (reader.selection) lines.push(`当前选区（${String(reader.selection).length} 字）：\n${String(reader.selection).slice(0, 1500)}`)
    else lines.push('当前没有选中的文字。')
  }
  else {
    lines.push('Zotero 阅读器当前没有打开这篇文献。')
  }
  return lines.join('\n')
}

/**
 * @param {object} deps
 * @param {object} deps.zoteroClient
 * @param {object} deps.settings
 * @param {string} deps.version
 */
export function createTools({ zoteroClient, settings, version }) {
  const request = (op, payload, options) => zoteroClient.request(op, payload, options)

  return [
    {
      name: 'zotero_status',
      output: OUTPUT,
      description: '查看 dsh 与 Zotero 的连接状态（Zotero 是否在运行、插件是否装好、端口与版本）。连不上 Zotero 时先调用它诊断。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        try {
          const snapshot = await zoteroClient.snapshot({ force: true })
          return T([
            snapshot.connected ? '✅ 已连接 Zotero' : '❌ 未连接 Zotero',
            snapshot.detail ? `说明：${snapshot.detail}` : '',
            snapshot.port ? `端口：${snapshot.port}` : '',
            snapshot.pluginVersion ? `Zotero 插件版本：${snapshot.pluginVersion}` : '',
            snapshot.zoteroVersion ? `Zotero 版本：${snapshot.zoteroVersion}` : '',
            `dsh-zotero-reader 桥版本：${version}`,
          ].filter(Boolean).join('\n'))
        }
        catch (error) {
          return failure(error)
        }
      },
    },
    {
      name: 'zotero_current_context',
      output: OUTPUT,
      description: '读取用户此刻在 Zotero 里正在读的东西：条目元数据、当前页码/总页数、当前选中的文字，以及 PDF 附件 key。当用户说「这段」「这个公式」「这页」「图 3」却没有明确给出内容，或你怀疑用户刚换了选中内容时，调用它。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        try {
          const data = await request('context', {})
          return T(formatContext(data))
        }
        catch (error) {
          return failure(error)
        }
      },
    },
    {
      name: 'zotero_get_text',
      output: OUTPUT,
      description: '读取 Zotero 条目的 PDF 全文或指定页文字。用于「结合全文」回答：先取目录/摘要所在页，再按页读。返回纯文本（PDF 文本层；公式若是矢量轮廓可能缺失，可用用户截图补充）。',
      parameters: {
        type: 'object',
        properties: {
          itemKey: S('Zotero 条目的 key（8 位字符）。省略则用当前阅读器里的文献。'),
          attachmentKey: S('PDF 附件的 key。省略则自动用该条目的最佳 PDF。'),
          page: N('只读某一页（1 开始）。省略则返回全文（受 maxChars 限制）。'),
          offset: N('从全文第几个字符开始（0 开始），用于分段读长文。'),
          maxChars: N('最多返回多少字符，默认 12000，上限 40000。'),
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        try {
          const data = await request('text', {
            itemKey: args.itemKey,
            attachmentKey: args.attachmentKey,
            page: Number.isFinite(Number(args.page)) ? Number(args.page) : undefined,
            offset: Number.isFinite(Number(args.offset)) ? Number(args.offset) : undefined,
            maxChars: Number.isFinite(Number(args.maxChars)) ? Number(args.maxChars) : undefined,
          }, { timeoutMs: 60000 })
          const header = [
            data.attachmentKey ? `PDF 附件 ${data.attachmentKey}` : '',
            data.item?.title ? `《${data.item.title}》` : '',
            data.totalPages ? `共 ${data.totalPages} 页` : '',
            data.page ? `第 ${data.page} 页` : '',
            `返回 ${data.chars ?? 0} 字${data.offset ? `（从 ${data.offset} 开始）` : ''}${data.truncated ? '，已截断' : ''}`,
          ].filter(Boolean).join(' · ')
          const note = data.note ? `\n\n（说明：${data.note}）` : ''
          return T(`${header}${note}\n\n${data.text ?? ''}`)
        }
        catch (error) {
          return failure(error)
        }
      },
    },
    {
      name: 'zotero_open_reader',
      output: OUTPUT,
      description: '在 Zotero 里打开某个条目（连同它的 PDF 阅读器）。跳转页码时传 page。',
      parameters: {
        type: 'object',
        properties: {
          itemKey: S('要打开的条目 key。省略则打开当前条目。'),
          page: N('打开后跳到的页码（1 开始）。'),
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        try {
          const data = await request('open', {
            itemKey: args.itemKey,
            page: Number.isFinite(Number(args.page)) ? Number(args.page) : undefined,
          })
          return T(`已在 Zotero 中打开 PDF 附件 ${data.attachmentKey ?? ''}${data.page ? `，跳到第 ${data.page} 页` : ''}。`)
        }
        catch (error) {
          return failure(error)
        }
      },
    },
    {
      name: 'zotero_list_notes',
      output: OUTPUT,
      description: '列出某个 Zotero 条目的所有笔记（含子笔记），返回笔记 key、标题、修改时间和字数。写笔记前先用它看看已有笔记，避免重复创建。',
      parameters: {
        type: 'object',
        properties: {
          itemKey: S('条目 key。省略则用当前阅读器里的文献。'),
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        try {
          const data = await request('notes.list', { itemKey: args.itemKey })
          const notes = Array.isArray(data.notes) ? data.notes : []
          if (notes.length === 0) return T(`《${data.itemTitle || '该条目'}》还没有笔记。可以用 zotero_write_note 新建一条。`)
          const lines = [`《${data.itemTitle || '该条目'}》共 ${notes.length} 条笔记：`]
          for (const note of notes) {
            const when = note.dateModified ? new Date(note.dateModified).toLocaleString() : ''
            lines.push(`- ${note.key} · ${note.title || '（无标题笔记）'} · ${note.chars ?? 0} 字${when ? ` · ${when}` : ''}${note.child ? ' · 子笔记' : ''}`)
          }
          return T(lines.join('\n'))
        }
        catch (error) {
          return failure(error)
        }
      },
    },
    {
      name: 'zotero_read_note',
      output: OUTPUT,
      description: '读取一条 Zotero 笔记的内容（纯文本，公式以 $$…$$ / $…$ 保留）。',
      parameters: {
        type: 'object',
        properties: {
          noteKey: S('笔记的 key（来自 zotero_list_notes）。'),
          itemKey: S('条目 key；当笔记是条目下第一条笔记时可省略 noteKey。'),
        },
        additionalProperties: false,
      },
      async execute(args = {}) {
        try {
          const data = await request('notes.read', { noteKey: args.noteKey, itemKey: args.itemKey })
          return T(`笔记 ${data.key ?? ''}${data.title ? ` · ${data.title}` : ''}（${data.chars ?? 0} 字）\n\n${data.text ?? ''}`)
        }
        catch (error) {
          return failure(error)
        }
      },
    },
    {
      name: 'zotero_delete_note',
      output: OUTPUT,
      description: '删除一条 Zotero 笔记（从条目下移除并进回收站）。用户明确要求删除某条笔记时才调用；删除前先 zotero_list_notes 确认 key。',
      parameters: {
        type: 'object',
        properties: {
          noteKey: S('要删除的笔记 key（来自 zotero_list_notes）。'),
        },
        required: ['noteKey'],
        additionalProperties: false,
      },
      async execute(args = {}) {
        try {
          if (!settings.writeEnabled()) return T('笔记写入已在 dsh-zotero-reader 设置中关闭（writeEnabled = false）。')
          const data = await request('notes.delete', { noteKey: args.noteKey })
          return T(`已删除笔记 ${data.deleted?.key ?? args.noteKey}${data.deleted?.title ? ` · ${data.deleted.title}` : ''}。`)
        }
        catch (error) {
          return failure(error)
        }
      },
    },
    {
      name: 'zotero_write_note',
      output: OUTPUT,
      description: '在 Zotero 条目下新建或修改笔记。内容用 markdown 写，公式用 $$…$$（独立公式）或 $…$（行内公式），Zotero 里会原样显示、不会乱码。mode=replace 覆盖整篇；mode=append 追加到末尾；不传 noteKey 就新建一条笔记。',
      parameters: {
        type: 'object',
        properties: {
          itemKey: S('条目 key。省略则用当前阅读器里的文献。'),
          noteKey: S('要修改的笔记 key（来自 zotero_list_notes）。省略则新建笔记。'),
          markdown: S('笔记的完整 markdown 内容。标题用 # / ##，列表用 -，公式用 $$…$$ / $…$，引用用 >，插图用 ![说明](图片路径)，路径可以是本机绝对路径、zotero:附件KEY 或 https 链接；图片会被内联进笔记。'),
          mode: { type: 'string', enum: ['replace', 'append'], description: '修改已有笔记时：replace 覆盖，append 追加。默认 replace。' },
          title: S('可选：笔记标题（写进笔记第一行 # 标题）。'),
        },
        required: ['markdown'],
        additionalProperties: false,
      },
      async execute(args = {}) {
        try {
          if (!settings.writeEnabled()) return T('笔记写入已在 dsh-zotero-reader 设置中关闭（writeEnabled = false）。')
          const markdown = String(args.markdown ?? '')
          if (!markdown.trim()) return T('markdown 内容为空，未写入。')
          const data = await request('notes.write', {
            itemKey: args.itemKey,
            noteKey: args.noteKey,
            markdown,
            mode: args.mode === 'append' ? 'append' : 'replace',
            title: args.title,
          }, { timeoutMs: 30000 })
          const note = data.note ?? {}
          return T(`${data.created ? '已新建' : '已更新'}笔记 ${note.key ?? ''}${note.title ? ` · ${note.title}` : ''}（${note.chars ?? markdown.length} 字）在《${data.parentTitle || '该条目'}》下。公式已按 $$…$$ 原样保留。`)
        }
        catch (error) {
          return failure(error)
        }
      },
    },
    {
      name: 'zotero_insert_annotation',
      output: OUTPUT,
      description: '把一段 markdown 内容（比如你刚给出的回答）插入为 PDF 页面上的富文本批注卡片：markdown 会被渲染，公式 $…$ / $$…$$ 由 KaTeX 排版，用户点页面上的便签图标即可看到。需要用户装了 rich-annotations 插件；内容会存进 Zotero 原生批注的 comment 字段，可随 Zotero 同步。',
      parameters: {
        type: 'object',
        properties: {
          itemKey: S('条目 key。省略则用当前阅读器里的文献。'),
          markdown: S('要插入的 markdown 正文（含标题、列表、公式）。'),
          title: S('可选：批注标题，显示在卡片顶部。'),
        },
        required: ['markdown'],
        additionalProperties: false,
      },
      async execute(args = {}) {
        try {
          const markdown = String(args.markdown ?? '')
          if (!markdown.trim()) return T('markdown 内容为空，未插入批注。')
          const ping = await request('ping', {}, { timeoutMs: 15000 }).catch((error) => ({ error }))
          const api = Array.isArray(ping?.api) ? ping.api : []
          if (!ping || ping.error) {
            return T('没有连上 Zotero，无法插入批注。先确认 Zotero 正在运行、本地 HTTP 服务已开启。')
          }
          const data = await zoteroClient.request('create', {
            itemKey: args.itemKey,
            markdown,
            title: args.title,
            model: 'DeepSeek Harness',
          }, { timeoutMs: 30000, prefix: '/rich-annotations' }).catch((error) => ({ error }))
          if (data?.error) {
            return T(`插入批注失败：${data.error.message || String(data.error)}。若提示 404，说明没有安装 rich-annotations 插件（当前 Zotero 侧 API：${api.join(', ')}）。`)
          }
          return T(`已插入富文本批注 ${data.annotationKey ?? ''}（第 ${data.page ?? '?'} 页，${data.chars ?? markdown.length} 字）。在 PDF 页面上点那个黄色便签图标就能看到渲染后的内容。`)
        }
        catch (error) {
          return failure(error)
        }
      },
    },
  ]
}
