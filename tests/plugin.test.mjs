import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const root = path.resolve(import.meta.dirname, '..')
const {
  KB_SCHEMA_VERSION,
  chunkMarkdown,
  cleanMarkdown,
  knowledgeBase,
  resolveChunkOptions,
  splitSections,
} = await import(pathToFileURL(path.join(root, 'dist/index.js')).href)

const meta = { title: '测试页', tags: [], filePath: '/tmp/test.md' }

test('cleanMarkdown 剥离 frontmatter、压缩空行但保留代码块内部空行', () => {
  const source = '\uFEFF---\ntitle: 测试\n---\n\n\n# 标题   \n\n\n正文  \n\n```js\nconst a = 1\n\n\n```\n'
  const cleaned = cleanMarkdown(source)
  assert.ok(!cleaned.includes('title: 测试'))
  assert.ok(cleaned.includes('# 标题'))
  assert.ok(cleaned.includes('const a = 1\n\n\n'))
  assert.ok(!cleaned.includes('正文  \n'))
})

test('splitSections 按标题层级生成路径，且不把围栏内的 # 当标题', () => {
  const sections = splitSections('# A\ntext\n## B\ntext2\n```md\n# fake\n```\n### C\ntext3\n')
  assert.deepEqual(
    sections.map((section) => section.headers),
    [['A'], ['A', 'B'], ['A', 'B', 'C']],
  )
  assert.ok(sections[1].body.join('\n').includes('# fake'))
})

test('chunkMarkdown 保留句子边界并避免 overlap 级联重复', () => {
  const sentences = Array.from(
    { length: 24 },
    (_, index) => `第${index}段是独一无二的标记S${String(index).padStart(2, '0')}，用于检查重叠是否级联扩散。`,
  )
  const options = resolveChunkOptions({ chunkSize: 200, overlap: 30, maxChunkLength: 300 })
  const chunks = chunkMarkdown(
    {
      markdown: `# 长文\n${sentences.join('')}`,
      path: '/long.html',
      url: '/long.html',
      title: '长文',
      meta,
      sourceHash: 'abc123',
    },
    options,
  )
  assert.ok(chunks.length >= 3)
  assert.ok(chunks[0].content.includes('S00'))
  assert.ok(!chunks[2].content.includes('S00'), '首段标记不应级联到第三块')
  assert.deepEqual(
    chunks.map((chunk) => chunk.index),
    chunks.map((_, index) => index),
  )
  assert.ok(chunks.every((chunk) => chunk.charCount === chunk.content.length))
  assert.ok(chunks.every((chunk) => chunk.contentHash.length === 12))
  assert.ok(chunks.every((chunk) => chunk.headingPath === '长文'))
  assert.ok(chunks.every((chunk) => chunk.sourceHash === 'abc123'))
  assert.ok(chunks.every((chunk) => chunk.content.length <= 300))
})

test('代码块与表格在硬上限内保持结构，未闭合围栏不丢内容', () => {
  const options = resolveChunkOptions({ chunkSize: 200, overlap: 0, maxChunkLength: 300 })
  const markdown = [
    '# 示例',
    '```ts',
    ...Array.from({ length: 40 }, (_, index) => `const value${index} = ${index}`),
    '```',
    '',
    '| A | B |',
    '| --- | --- |',
    ...Array.from({ length: 30 }, (_, index) => `| item-${index} | ${'x'.repeat(40)} |`),
  ].join('\n')
  const chunks = chunkMarkdown(
    { markdown, path: '/example.html', url: '/example.html', title: '示例', meta },
    options,
  )
  assert.ok(chunks.every((chunk) => chunk.content.length <= 300))
  assert.ok(chunks.some((chunk) => chunk.type === 'code' && chunk.language === 'ts'))
  const tables = chunks.filter((chunk) => chunk.type === 'table')
  assert.ok(tables.length >= 2)
  assert.ok(tables.every((chunk) => chunk.content.includes('| --- | --- |')))

  const unclosed = chunkMarkdown(
    {
      markdown: '# 未闭合\n```js\nconst a = 1',
      path: '/unclosed.html',
      url: '/unclosed.html',
      title: '未闭合',
      meta,
    },
    options,
  )
  assert.equal(unclosed.length, 1)
  assert.ok(unclosed[0].content.startsWith('```js'))
})

test('onGenerated 导出 manifest、分组 JSON、JSONL 并应用过滤与短页跳过', async () => {
  const temp = mkdtempSync(path.join(root, '.test-tmp-'))
  try {
    const outJson = path.join(temp, 'json')
    const outJsonl = path.join(temp, 'jsonl')
    const long = Array.from({ length: 20 }, (_, index) => `内容${index}，句子边界示例。`).join('')
    const page = (route, markdown) => ({
      path: route,
      title: route,
      filePath: path.join(root, `${route}.md`),
      frontmatter: { tags: ['测试'], date: '2026-01-01', author: '科技酱' },
      markdown,
    })
    const app = {
      pages: [
        page('/guide/a.html', `# 指南\n${long}`),
        page('/guide/short.html', '# 短\n一句话。'),
        page('/internal/secret.html', `# 内部\n${long}`),
      ],
      siteData: { base: '/docs/' },
      dir: { source: () => path.join(root, '.vuepress'), dest: () => path.join(temp, 'dest') },
    }

    await knowledgeBase({
      chunkSize: 200,
      include: ['/guide/**'],
      exclude: ['/internal/**'],
      outputDir: outJson,
      format: 'json',
    }).onGenerated(app)

    const manifest = JSON.parse(readFileSync(path.join(outJson, 'manifest.json'), 'utf8'))
    const data = JSON.parse(readFileSync(path.join(outJson, 'chunks.json'), 'utf8'))
    assert.equal(manifest.schemaVersion, KB_SCHEMA_VERSION)
    assert.equal(manifest.generator, 'vuepress-plugin-knowledgebase')
    assert.equal(manifest.siteBase, '/docs/')
    assert.equal(manifest.pageCount, 1)
    assert.equal(manifest.skippedPages, 1)
    assert.equal(data.pages.length, 1)
    assert.equal(data.pages[0].url, '/docs/guide/a.html')
    assert.ok(data.pages[0].sourceHash.length === 12)
    assert.ok(data.pages[0].chunks.every((chunk) => chunk.meta.author === '科技酱'))

    await knowledgeBase({
      chunkSize: 200,
      minContentLength: 0,
      outputDir: outJsonl,
      format: 'jsonl',
    }).onGenerated(app)
    const manifest2 = JSON.parse(readFileSync(path.join(outJsonl, 'manifest.json'), 'utf8'))
    const lines = readFileSync(path.join(outJsonl, 'chunks.jsonl'), 'utf8').trim().split('\n')
    assert.equal(lines.length, manifest2.totalChunks)
    assert.ok(JSON.parse(lines[0]).id)
    // 第二次不设过滤且 minContentLength=0，因此短页与内部页都会被导出
    assert.equal(manifest2.pageCount, 3)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
