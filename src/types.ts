/**
 * 插件的全部公开类型声明。
 * 这些类型只描述「构建期导出结果」的数据结构，不依赖任何运行时框架。
 */

/** 输出数据结构的版本号，便于下游消费方做兼容处理 */
export const KB_SCHEMA_VERSION = '1.0.0'

/** 页面元数据：frontmatter 常用字段提升到顶层，其余字段原样保留 */
export interface ChunkMeta {
  /** 页面标题（frontmatter.title 优先，其次 VuePress 解析出的标题） */
  title: string
  /** frontmatter.tags，统一归一化为字符串数组 */
  tags: string[]
  /** frontmatter.date，统一归一化为字符串（Date 对象会转成 ISO） */
  date?: string
  /** frontmatter.author */
  author?: string
  /** 源文件绝对路径（VuePress 提供时写入） */
  filePath?: string
  /** 其余 frontmatter 字段，由调用方自行解释 */
  [key: string]: unknown
}

/** 切片类型：text 为普通文本，code 为代码块，table 为表格 */
export type ChunkType = 'text' | 'code' | 'table'

/** 单个可检索切片 */
export interface Chunk {
  /** 稳定唯一 ID：页面路径 + 标题路径 + 序号 + 内容 的短哈希 */
  id: string
  /** 当前切片在本页中的序号，从 0 开始 */
  index: number
  /** 切片类型，代码块固定为 code */
  type: ChunkType
  /** 切片正文（已清洗，保留 Markdown 结构） */
  content: string
  /** 切片正文的字符数，便于下游做长度过滤 */
  charCount: number
  /** 正文独立哈希，便于跨页面去重与增量更新 */
  contentHash: string
  /** h1-h6 标题路径，例如 ['指南', '安装', 'Windows'] */
  headers: string[]
  /** 标题路径的可读拼接形式，例如 "指南 / 安装 / Windows" */
  headingPath: string
  /** 页面路由路径，例如 /guide/install.html */
  path: string
  /** 页面标题 */
  title: string
  /** 拼接站点 base 后的完整访问地址 */
  url: string
  /** 页面级元数据 */
  meta: ChunkMeta
  /** 页面正文哈希，便于判断源文件是否变化 */
  sourceHash?: string
  /** type === 'code' 时的代码语言，例如 ts / js / bash */
  language?: string
}

/** 按页面分组后的 chunk 集合 */
export interface PageChunkGroup {
  path: string
  title: string
  url: string
  /** 清洗后正文的哈希，便于增量更新 */
  sourceHash: string
  meta: ChunkMeta
  chunks: Chunk[]
}

/** manifest 索引文件 */
export interface KBManifest {
  /** 输出结构版本号 */
  schemaVersion: string
  /** 生成时间（ISO 8601） */
  generatedAt: string
  /** 生成该文件的插件版本，取自 package.json */
  version: string
  /** 生成器标识 */
  generator: string
  /** 站点 base */
  siteBase: string
  /** 参与导出的页面数 */
  pageCount: number
  /** chunk 总数 */
  totalChunks: number
  /** chunk 平均字符长度 */
  averageLength: number
  /** 因内容过短而跳过的页面数 */
  skippedPages: number
  /** 输出格式 */
  format: 'json' | 'jsonl'
}

/** 路径过滤规则：glob 字符串数组或自定义判定函数 */
export type PathFilter = string[] | ((path: string) => boolean)

/** 插件配置项 */
export interface KnowledgeBaseOptions {
  /** 单个 chunk 的目标字符长度，默认 500 */
  chunkSize?: number
  /** 相邻 chunk 的重叠字符数，默认 chunkSize 的 15%（即 75） */
  overlap?: number
  /** 仅导出匹配这些路径的页面，支持 * 与 ** 通配 */
  include?: PathFilter
  /** 排除匹配这些路径的页面，优先级高于 include */
  exclude?: PathFilter
  /** 输出目录，默认 .vuepress/dist/kb（即站点 dest 下的 kb 目录） */
  outputDir?: string
  /** 输出格式，默认 json；jsonl 时每行一个 chunk */
  format?: 'json' | 'jsonl'
  /** 单个 chunk 的硬上限，默认 Math.max(chunkSize * 2, 1000) */
  maxChunkLength?: number
  /** 正文少于该字符数的页面会被跳过，默认 40 */
  minContentLength?: number
}

/** 构建结束后打印到终端的统计信息 */
export interface KBStats {
  processedPages: number
  chunkCount: number
  averageLength: number
  skippedPages: number
  /** 内容过短、已跳过的页面（源文件路径或路由路径） */
  shortPages: string[]
}
