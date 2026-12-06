import { createHash } from 'node:crypto'
import type { ChunkMeta } from './types'

/** 生成短哈希，用于 chunk / 正文的稳定标识 */
export function hashText(text: string, length = 12): string {
  return createHash('sha1').update(text).digest('hex').slice(0, length)
}

/**
 * 从 Markdown 中切出的「语义块」。
 * 代码块与表格作为不可分割的整体（除非超过 maxChunkLength），不会被字符数粗暴截断。
 */
export interface ContentBlock {
  type: 'text' | 'code' | 'table'
  content: string
  /** type === 'code' 时的语言标识 */
  language?: string
}

interface ParsedFrontmatter {
  body: string
  frontmatter: Record<string, unknown>
}

/** 表格分隔行：| --- | :---: | */
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/

/** 解析 frontmatter 中的标量值；无外部 YAML 依赖，仅覆盖常见写法 */
function parseScalar(raw: string): unknown {
  const value = raw.trim()
  if (value.startsWith('[') && value.endsWith(']')) {
    return value.slice(1, -1).split(',').map((item) => parseScalar(item))
  }
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1)
  }
  if (/^true$/i.test(value)) return true
  if (/^false$/i.test(value)) return false
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  return value
}

/**
 * 剥离开头的 YAML frontmatter，并做极简解析。
 * VuePress 会提供 page.frontmatter，这里的解析只作为直接读取源文件时的兜底。
 */
export function parseFrontmatter(markdown: string): ParsedFrontmatter {
  const source = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = source.split('\n')
  if (lines[0]?.trim() !== '---') return { body: source, frontmatter: {} }

  let end = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---' || lines[i].trim() === '...') {
      end = i
      break
    }
  }
  if (end < 0) return { body: source, frontmatter: {} }

  const frontmatter: Record<string, unknown> = {}
  let listKey: string | null = null
  for (let i = 1; i < end; i += 1) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) continue

    const listItem = line.match(/^\s*-\s+(.*)$/)
    if (listItem && listKey) {
      const list = Array.isArray(frontmatter[listKey])
        ? (frontmatter[listKey] as unknown[])
        : []
      list.push(parseScalar(listItem[1]))
      frontmatter[listKey] = list
      continue
    }

    const pair = line.match(/^([\w\u4e00-\u9fa5-]+)\s*:\s*(.*)$/)
    if (!pair) continue
    listKey = null
    const key = pair[1]
    const value = pair[2].trim()
    if (value === '') {
      frontmatter[key] = ''
      listKey = key
    } else {
      frontmatter[key] = parseScalar(value)
    }
  }

  return { body: lines.slice(end + 1).join('\n'), frontmatter }
}

/**
 * 清洗 Markdown：剥离 frontmatter、统一换行、去掉行尾空白、压缩重复空行。
 * 代码块内部保持原样（含空行与缩进），表格行不做任何改写。
 */
export function cleanMarkdown(markdown: string): string {
  const { body } = parseFrontmatter(markdown)
  const lines = body.split('\n')
  const result: string[] = []
  let fence: string | null = null
  let blankRun = 0

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^\s*(`{3,}|~{3,})/)
    if (fenceMatch) {
      if (!fence) {
        fence = fenceMatch[1]
      } else if (
        rawLine.trim().startsWith(fence[0]) &&
        rawLine.trim().length >= fence.length &&
        /^[`~]+\s*$/.test(rawLine.trim())
      ) {
        fence = null
      }
    }

    if (fence) {
      result.push(rawLine)
      blankRun = 0
      continue
    }

    const line = rawLine.replace(/[ \t]+$/, '')
    if (line.trim()) {
      result.push(line)
      blankRun = 0
    } else {
      blankRun += 1
      if (blankRun === 1) result.push('')
    }
  }

  while (result.length && result[0] === '') result.shift()
  while (result.length && result[result.length - 1] === '') result.pop()
  return result.join('\n')
}

/**
 * 把正文切成语义块：段落 / 代码块 / 表格。
 * 调用方应先把 Markdown 按标题拆成若干 section，再对每个 section 调用本函数。
 */
export function splitBlocks(markdown: string): ContentBlock[] {
  const lines = markdown.split('\n')
  const blocks: ContentBlock[] = []
  let paragraph: string[] = []
  let i = 0

  const flushParagraph = (): void => {
    const content = paragraph.join('\n').trim()
    if (content) blocks.push({ type: 'text', content })
    paragraph = []
  }

  while (i < lines.length) {
    const line = lines[i]

    if (!line.trim()) {
      flushParagraph()
      i += 1
      continue
    }

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([\w.+-]*)/)
    if (fenceMatch) {
      flushParagraph()
      const marker = fenceMatch[1]
      const language = fenceMatch[2]
      const codeLines = [line]
      i += 1
      while (i < lines.length) {
        codeLines.push(lines[i])
        const trimmed = lines[i].trim()
        if (
          trimmed.startsWith(marker[0]) &&
          trimmed.length >= marker.length &&
          /^[`~]+\s*$/.test(trimmed)
        ) {
          i += 1
          break
        }
        i += 1
      }
      blocks.push({
        type: 'code',
        content: codeLines.join('\n'),
        ...(language ? { language } : {}),
      })
      continue
    }

    if (line.includes('|') && TABLE_SEPARATOR.test(lines[i + 1] ?? '')) {
      flushParagraph()
      const tableLines: string[] = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        tableLines.push(lines[i])
        i += 1
      }
      blocks.push({ type: 'table', content: tableLines.join('\n').trim() })
      continue
    }

    paragraph.push(line)
    i += 1
  }

  flushParagraph()
  return blocks
}

/** 把 frontmatter 归一化为 chunk 的 meta 字段 */
export function normalizeMeta(
  frontmatter: Record<string, unknown>,
  fallbackTitle: string,
  filePath?: string,
): ChunkMeta {
  const rawTags = frontmatter.tags ?? frontmatter.tag ?? []
  const tags = Array.isArray(rawTags)
    ? rawTags.map((tag) => String(tag))
    : typeof rawTags === 'string'
      ? rawTags.split(/[,，\s]+/).filter(Boolean)
      : []

  const meta: ChunkMeta = {
    ...frontmatter,
    title:
      typeof frontmatter.title === 'string' && frontmatter.title.trim()
        ? frontmatter.title
        : fallbackTitle,
    tags,
  }
  if (frontmatter.date != null) {
    meta.date = frontmatter.date instanceof Date
      ? frontmatter.date.toISOString()
      : String(frontmatter.date)
  }
  if (frontmatter.author != null) meta.author = String(frontmatter.author)
  if (filePath) meta.filePath = filePath
  return meta
}
