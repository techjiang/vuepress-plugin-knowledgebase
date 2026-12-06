import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { App, Page, Plugin } from 'vuepress'
import { cleanMarkdown, hashText, normalizeMeta, parseFrontmatter } from './cleaner'
import { chunkMarkdown, resolveChunkOptions } from './chunker'
import { KB_SCHEMA_VERSION } from './types'
import type {
  Chunk,
  KBManifest,
  KBStats,
  KnowledgeBaseOptions,
  PageChunkGroup,
  PathFilter,
} from './types'

export * from './types'
export { cleanMarkdown, hashText, normalizeMeta, parseFrontmatter } from './cleaner'
export { chunkMarkdown, splitSections, resolveChunkOptions } from './chunker'

/** 默认跳过阈值，可用 minContentLength 覆盖 */
const DEFAULT_MIN_CONTENT_LENGTH = 40
const DEFAULT_OUTPUT_DIR = '.vuepress/dist/kb'
const PLUGIN_NAME = 'vuepress-plugin-knowledgebase'

/** 把 glob 转成正则：支持 *（不跨目录）与 **（跨目录） */
function globToRegExp(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0001/g, '.*')
    .replace(/\?/g, '[^/]')
  return new RegExp(`^${body}$`)
}

/** 判断单个路径是否命中过滤规则；无通配符时按路径前缀匹配 */
function matchPath(target: string, filter: PathFilter | undefined): boolean {
  if (!filter) return false
  if (typeof filter === 'function') return filter(target)
  return filter.some((pattern) => {
    if (!pattern.includes('*') && !pattern.includes('?')) {
      const prefix = pattern.endsWith('/') ? pattern : `${pattern}/`
      return target === pattern || target.startsWith(prefix)
    }
    return globToRegExp(pattern).test(target)
  })
}

/** include / exclude 同时检查路由路径与源文件路径；exclude 优先级更高 */
function isSelected(
  pagePath: string,
  filePath: string | null,
  options: KnowledgeBaseOptions,
): boolean {
  const targets = filePath ? [pagePath, filePath] : [pagePath]
  if (options.include) {
    const included = targets.some((target) => matchPath(target, options.include))
    if (!included) return false
  }
  if (options.exclude) {
    const excluded = targets.some((target) => matchPath(target, options.exclude))
    if (excluded) return false
  }
  return true
}

/** 默认值跟随 VuePress 的 dest 配置；自定义相对路径按项目根目录解析 */
function resolveOutputDir(app: App, configured?: string): string {
  const value = configured ?? DEFAULT_OUTPUT_DIR
  if (path.isAbsolute(value)) return value
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '')
  if (normalized === DEFAULT_OUTPUT_DIR || normalized === 'dist/kb' || normalized === 'kb') {
    return path.join(app.dir.dest(), 'kb')
  }
  const projectRoot = path.dirname(app.dir.source())
  return path.resolve(projectRoot, value)
}

/**
 * 优先使用 VuePress 解析好的 page.markdown；
 * 某些版本/页面没有该字段时回退到读取源文件，两者都会经过同一个清洗器。
 */
function readPageMarkdown(page: Page): { markdown: string; fromFile: boolean } {
  const embedded = (page as Page & { markdown?: unknown }).markdown
  if (typeof embedded === 'string' && embedded.trim()) {
    return { markdown: embedded, fromFile: false }
  }
  if (page.filePath) {
    try {
      return { markdown: readFileSync(page.filePath, 'utf-8'), fromFile: true }
    } catch {
      return { markdown: '', fromFile: false }
    }
  }
  return { markdown: '', fromFile: false }
}

/** 拼上站点 base，得到可直接访问的 URL */
function pageUrl(app: App, pagePath: string): string {
  const base = (app.siteData?.base ?? '/').replace(/\/$/, '')
  const route = pagePath.startsWith('/') ? pagePath : `/${pagePath}`
  return `${base}${route}` || '/'
}

/** 插件版本从 package.json 读取，构建产物位于 dist/ 的下一级 */
function getPluginVersion(): string {
  try {
    const file = fileURLToPath(new URL('../package.json', import.meta.url))
    const pkg = JSON.parse(readFileSync(file, 'utf-8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** 先写临时文件再原子重命名，避免构建中断时留下半个 JSON */
function writeFileAtomic(file: string, content: string): void {
  const temp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temp, content, 'utf-8')
    renameSync(temp, file)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // 清理失败时保留原始错误
    }
    throw error
  }
}

/**
 * KnowledgeBase 插件：在 onGenerated 阶段把全站 Markdown 导出为 RAG 友好的结构化数据。
 * 纯 Node 端文本处理，不请求外部 API，也不依赖向量数据库。
 */
export const knowledgeBase = (options: KnowledgeBaseOptions = {}): Plugin => {
  const chunkOptions = resolveChunkOptions(options)
  const format = options.format === 'jsonl' ? 'jsonl' : 'json'
  const minContentLength = Math.max(
    0,
    Math.floor(options.minContentLength ?? DEFAULT_MIN_CONTENT_LENGTH),
  )

  return {
    name: PLUGIN_NAME,
    onGenerated: (app) => {
      const outputDir = resolveOutputDir(app, options.outputDir)
      const groups: PageChunkGroup[] = []
      const allChunks: Chunk[] = []
      const shortPages: string[] = []
      let skippedPages = 0

      for (const page of app.pages) {
        const pagePath = page.path || '/'
        if (!isSelected(pagePath, page.filePath, options)) continue

        const { markdown, fromFile } = readPageMarkdown(page)
        const cleaned = cleanMarkdown(markdown)
        const displayPath = page.filePath ?? pagePath
        const warnTooShort = (): void => {
          skippedPages += 1
          shortPages.push(displayPath)
          console.warn(`[KnowledgeBase] 内容过短，无法切片，已跳过：${displayPath}`)
        }

        if (cleaned.trim().length < minContentLength) {
          warnTooShort()
          continue
        }

        // VuePress 已解析好 frontmatter；直接读文件时才需要自行解析
        const parsed = fromFile ? parseFrontmatter(markdown).frontmatter : {}
        const frontmatter = {
          ...parsed,
          ...((page.frontmatter ?? {}) as Record<string, unknown>),
        }
        const meta = normalizeMeta(frontmatter, page.title || pagePath, page.filePath ?? undefined)
        const sourceHash = hashText(cleaned)
        const url = pageUrl(app, pagePath)
        const chunks = chunkMarkdown(
          {
            markdown: cleaned,
            path: pagePath,
            url,
            title: meta.title,
            meta,
            sourceHash,
          },
          chunkOptions,
        )

        if (!chunks.length) {
          warnTooShort()
          continue
        }

        groups.push({ path: pagePath, title: meta.title, url, sourceHash, meta, chunks })
        allChunks.push(...chunks)
      }

      const totalLength = allChunks.reduce((sum, chunk) => sum + chunk.content.length, 0)
      const averageLength = allChunks.length
        ? Math.round((totalLength / allChunks.length) * 10) / 10
        : 0
      const stats: KBStats = {
        processedPages: groups.length,
        chunkCount: allChunks.length,
        averageLength,
        skippedPages,
        shortPages,
      }
      const siteBase = app.siteData?.base ?? '/'
      const manifest: KBManifest = {
        schemaVersion: KB_SCHEMA_VERSION,
        generatedAt: new Date().toISOString(),
        version: getPluginVersion(),
        generator: PLUGIN_NAME,
        siteBase,
        pageCount: stats.processedPages,
        totalChunks: stats.chunkCount,
        averageLength: stats.averageLength,
        skippedPages: stats.skippedPages,
        format,
      }

      mkdirSync(outputDir, { recursive: true })
      writeFileAtomic(
        path.join(outputDir, 'manifest.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
      )
      if (format === 'jsonl') {
        const lines = allChunks.map((chunk) => JSON.stringify(chunk))
        writeFileAtomic(
          path.join(outputDir, 'chunks.jsonl'),
          lines.length ? `${lines.join('\n')}\n` : '',
        )
      } else {
        writeFileAtomic(
          path.join(outputDir, 'chunks.json'),
          `${JSON.stringify({ pages: groups }, null, 2)}\n`,
        )
      }

      console.log(`[${PLUGIN_NAME}] 知识库切片导出完成`)
      console.log(`  处理页面数：${stats.processedPages}`)
      console.log(`  生成 chunk 数：${stats.chunkCount}`)
      console.log(`  平均长度：${stats.averageLength} 字符`)
      console.log(`  跳过空页面数：${stats.skippedPages}`)
      console.log(`  输出目录：${outputDir}`)
    },
  }
}

export default knowledgeBase
