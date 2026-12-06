import { splitBlocks, hashText, type ContentBlock } from './cleaner'
import type { Chunk, ChunkMeta, ChunkType, KnowledgeBaseOptions } from './types'

/** 已校验过的切片参数 */
export interface ResolvedChunkOptions {
  chunkSize: number
  overlap: number
  maxChunkLength: number
}

/** 待切片的页面输入 */
export interface ChunkPageInput {
  markdown: string
  path: string
  url: string
  title: string
  meta: ChunkMeta
  /** 页面正文哈希，会透传到每个 chunk */
  sourceHash?: string
}

/** 一个标题层级下的内容；headers 为 h1-h6 标题路径 */
interface Section {
  headers: string[]
  body: string[]
}

/** 规整化配置项，防止 0 / 负数 / 互相矛盾的值进入切片逻辑 */
export function resolveChunkOptions(options: KnowledgeBaseOptions): ResolvedChunkOptions {
  const chunkSize = Math.max(100, Math.floor(options.chunkSize ?? 500))
  const overlap = Math.min(
    Math.floor(chunkSize / 2),
    Math.max(0, Math.floor(options.overlap ?? chunkSize * 0.15)),
  )
  // 硬上限至少要能容纳一个代码围栏 + 一行内容
  const maxChunkLength = Math.max(
    200,
    chunkSize + overlap,
    Math.floor(options.maxChunkLength ?? Math.max(chunkSize * 2, 1000)),
  )
  return { chunkSize, overlap, maxChunkLength }
}

/**
 * 按 h1-h6 标题层级拆分 section。
 * 代码围栏内的 `#` 不会被误判为标题；标题路径随层级升降自动进出栈。
 */
export function splitSections(markdown: string): Section[] {
  const lines = markdown.split('\n')
  const sections: Section[] = []
  const stack: Array<{ level: number; text: string }> = []
  let current: Section = { headers: [], body: [] }
  let fence: string | null = null

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/)
    if (fenceMatch) {
      if (!fence) {
        fence = fenceMatch[1]
      } else if (
        line.trim().startsWith(fence[0]) &&
        line.trim().length >= fence.length &&
        /^[`~]+\s*$/.test(line.trim())
      ) {
        fence = null
      }
      current.body.push(line)
      continue
    }

    const heading = fence ? null : line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (heading) {
      if (current.body.some((item) => item.trim())) sections.push(current)
      const level = heading[1].length
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop()
      stack.push({ level, text: heading[2].trim() })
      current = { headers: stack.map((item) => item.text), body: [] }
      continue
    }

    current.body.push(line)
  }

  if (current.body.some((item) => item.trim())) sections.push(current)
  return sections
}

/** 在句子边界处切分长文本；中文句末标点与英文 ". " 都覆盖 */
function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?；;])|(?<=\.)\s+(?=[A-Z\u4e00-\u9fa5])/)
    .filter((sentence) => sentence.trim().length > 0)
}

/** 把较短的片段打包到不超过 target 的组里 */
function packPieces(pieces: string[], target: number): string[] {
  const result: string[] = []
  let current = ''
  for (const piece of pieces) {
    if (!piece) continue
    if (current && current.length + piece.length > target) {
      result.push(current)
      current = piece
    } else {
      current += piece
    }
  }
  if (current) result.push(current)
  return result
}

/** 超长单句：先按逗号等从句边界，再按空白，最后才按硬上限兜底 */
function splitLongSentence(sentence: string, target: number, max: number): string[] {
  const clauses = sentence.split(/(?<=[，,、：:])/)
  if (clauses.every((clause) => clause.length <= target)) {
    return packPieces(clauses, target)
  }

  const words: string[] = []
  for (const clause of clauses) {
    if (clause.length > target) words.push(...clause.split(/\s+/))
    else words.push(clause)
  }
  if (words.every((word) => word.length <= target)) return packPieces(words, target)

  // 无标点的超长串（例如一整行 token），只能按硬上限兜底切分
  const result: string[] = []
  for (const word of words) {
    if (word.length <= target) {
      result.push(word)
      continue
    }
    for (let i = 0; i < word.length; i += target) {
      result.push(word.slice(i, i + Math.min(target, max)))
    }
  }
  return result
}

/** 普通文本块：以句子为单位装箱，绝不直接按字符数一刀切 */
function splitTextBlock(block: ContentBlock, target: number): ContentBlock[] {
  const pieces: string[] = []
  let current = ''
  for (const sentence of splitSentences(block.content)) {
    if (sentence.length > target) {
      if (current) {
        pieces.push(current)
        current = ''
      }
      pieces.push(...splitLongSentence(sentence, target, target))
      continue
    }
    if (current && current.length + sentence.length > target) {
      pieces.push(current)
      current = sentence
    } else {
      current += sentence
    }
  }
  if (current) pieces.push(current)
  return pieces
    .map((content) => ({ type: 'text' as const, content: content.trim() }))
    .filter((piece) => piece.content.length > 0)
}

/** 超长代码块：按行拆开，每段重新包裹同样的围栏与语言，保持结构完整 */
function splitCodeBlock(block: ContentBlock, max: number): ContentBlock[] {
  const lines = block.content.split('\n')
  // 未闭合的围栏不宜二次包裹，否则会凭空生成新的围栏
  if (lines.length < 2) return [block]
  const opening = lines[0]
  const lastLine = lines[lines.length - 1]
  const isClosingFence =
    /^[`~]+\s*$/.test(lastLine.trim()) && lastLine.trim()[0] === opening.trim()[0]
  const closing = isClosingFence
    ? lastLine
    : opening.trim().startsWith('~')
      ? '~~~'
      : '```'
  const inner = lines.slice(1, lines.length - 1)
  const overhead = opening.length + closing.length + 2
  const room = Math.max(1, max - overhead - 1)
  const result: ContentBlock[] = []
  let current: string[] = []
  let size = overhead

  const flush = (): void => {
    if (!current.length) return
    result.push({
      type: 'code',
      ...(block.language ? { language: block.language } : {}),
      content: [opening, ...current, closing].join('\n'),
    })
    current = []
    size = overhead
  }

  for (const line of inner) {
    if (line.length > room) {
      flush()
      for (let i = 0; i < line.length; i += room) {
        const piece = line.slice(i, i + room)
        current.push(piece)
        size += piece.length + 1
        if (size >= max) flush()
      }
      continue
    }
    if (current.length && size + line.length + 1 > max) flush()
    current.push(line)
    size += line.length + 1
  }
  flush()
  return result
}

/** 超长表格行：保留首尾竖线后按硬上限切片，避免单行撑破限制 */
function splitTableRow(row: string, room: number): string[] {
  if (row.length <= room) return [row]
  const leading = row.startsWith('|') ? '|' : ''
  const trailing = row.endsWith('|') ? '|' : ''
  const core = row.slice(leading.length, row.length - trailing.length)
  const result: string[] = []
  for (let i = 0; i < core.length; i += room) {
    result.push(`${leading}${core.slice(i, i + room)}${trailing}`)
  }
  return result
}

/** 超长表格：按数据行拆开，每段重复表头与分隔行，保持表格可用 */
function splitTableBlock(block: ContentBlock, max: number): ContentBlock[] {
  const lines = block.content.split('\n')
  if (lines.length < 3) return [block]
  const [header, separator, ...rows] = lines
  const fixed = header.length + separator.length + 4
  if (fixed >= max) return [block]
  const room = Math.max(1, max - fixed - 2)
  const result: ContentBlock[] = []
  let current: string[] = []
  let size = fixed

  const flush = (): void => {
    if (!current.length) return
    result.push({ type: 'table', content: [header, separator, ...current].join('\n') })
    current = []
    size = fixed
  }

  for (const row of rows) {
    for (const fragment of splitTableRow(row, room)) {
      if (current.length && size + fragment.length + 1 > max) flush()
      current.push(fragment)
      size += fragment.length + 1
    }
  }
  flush()
  return result
}

/** 只让文本块参与重叠；代码块/表格重叠会拼出残缺围栏或表格 */
function makeOverlap(body: string, overlap: number, blocks: ContentBlock[]): string {
  if (overlap <= 0 || blocks[blocks.length - 1]?.type !== 'text') return ''
  // 只取「本块新增正文」的尾部，避免把上一块的 overlap 再次传递造成级联重复
  const tail = body.slice(-overlap)
  if (!tail.trim()) return ''

  const sentences = tail.split(/(?<=[。！？!?；;\n])/)
  if (sentences.length > 1) {
    const last = sentences[sentences.length - 1].trim()
    if (last) return last
  }
  const space = tail.indexOf(' ')
  if (space >= 0 && tail.slice(space).trim()) return tail.slice(space + 1).trim()
  return tail.trim()
}

/** 生成稳定 ID：相同内容 + 相同位置总是得到同一个 ID */
function makeChunk(
  content: string,
  index: number,
  section: Section,
  input: ChunkPageInput,
  blocks: ContentBlock[],
): Chunk {
  const digest = hashText(
    `${input.path}\u0000${section.headers.join('/')}\u0000${index}\u0000${content}`,
    16,
  )

  const single = blocks.length === 1 ? blocks[0] : undefined
  const type: ChunkType = single?.type ?? 'text'
  const chunk: Chunk = {
    id: digest,
    index,
    type,
    content,
    charCount: content.length,
    contentHash: hashText(content),
    headers: [...section.headers],
    headingPath: section.headers.join(' / '),
    path: input.path,
    title: input.title,
    url: input.url,
    meta: { ...input.meta },
  }
  if (input.sourceHash) chunk.sourceHash = input.sourceHash
  if (type === 'code' && single?.language) chunk.language = single.language
  return chunk
}

/**
 * 主切片入口：先按标题分节，再按语义块装箱，最后按需重叠。
 * 每一块都带上标题路径与页面元数据，可直接送向量数据库。
 */
export function chunkMarkdown(input: ChunkPageInput, options: ResolvedChunkOptions): Chunk[] {
  const chunks: Chunk[] = []
  const target = Math.min(options.chunkSize, options.maxChunkLength - options.overlap)
  let sequence = 0

  for (const section of splitSections(input.markdown)) {
    const blocks = splitBlocks(section.body.join('\n'))
    if (!blocks.length) continue

    const atoms: ContentBlock[] = []
    for (const block of blocks) {
      if (block.type === 'code') {
        atoms.push(...(block.content.length <= options.maxChunkLength
          ? [block]
          : splitCodeBlock(block, options.maxChunkLength)))
      } else if (block.type === 'table') {
        atoms.push(...(block.content.length <= options.maxChunkLength
          ? [block]
          : splitTableBlock(block, options.maxChunkLength)))
      } else {
        atoms.push(...splitTextBlock(block, target))
      }
    }

    let buffer: ContentBlock[] = []
    let size = 0
    let carry = ''

    const flush = (): void => {
      if (!buffer.length) return
      const body = buffer.map((block) => block.content).join('\n\n')
      const content = (carry ? `${carry}\n\n${body}` : body).trim()
      if (content) {
        chunks.push(makeChunk(content, sequence, section, input, buffer))
        sequence += 1
        carry = makeOverlap(body, options.overlap, buffer)
      }
      buffer = []
      size = 0
    }

    for (const atom of atoms) {
      const addition = atom.content.length + (buffer.length ? 2 : 0)
      if (buffer.length && size + addition > target) flush()
      buffer.push(atom)
      size += atom.content.length + (buffer.length > 1 ? 2 : 0)
    }
    flush()
  }

  return chunks
}
