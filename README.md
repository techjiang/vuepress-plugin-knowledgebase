# plugin-knowledgebase

VuePress 2 插件：在 `onGenerated` 钩子中遍历全站页面，把 Markdown 按 **h1–h6 标题层级** 切成适合 RAG 检索的结构化 JSON / JSONL。

- **语义切片**：段落以句子边界装箱，绝不按固定字符数粗暴切分。
- **结构保全**：代码块与表格保持结构；代码块标记 `type: "code"` 并记录语言。
- **RAG 就绪**：每个 chunk 都带 `id / content / headers / headingPath / path / url / meta / contentHash`，可直接用于检索与向量化。
- **纯 Node 端**：不请求外部 API，不引入向量数据库依赖。
- **标准化输出**：`manifest.json` 带 `schemaVersion`，方便下游做兼容处理；`jsonl` 适合流式入库。

## 安装

```bash
# 推荐：符合 VuePress 命名习惯的包名
npm install -D vuepress-plugin-knowledgebase

# 也可使用作用域包名（导出完全一致）
npm install -D @cosc/plugin-knowledgebase
```

> 说明：未作用域的 `plugin-knowledgebase` 被 npm 以「与已有包名过于相似」为由拒绝发布，`knowledgebase` 也已被其他维护者占用；因此实际可安装的是上面两个名称。

## 在 `.vuepress/config.ts` 中使用

```ts
import { defineUserConfig } from 'vuepress'
import knowledgeBase from 'vuepress-plugin-knowledgebase'

export default defineUserConfig({
  plugins: [
    knowledgeBase({
      chunkSize: 500,                 // 默认 500
      overlap: 75,                    // 默认 chunkSize 的 15%
      include: ['/guide/**'],         // 可选，按路径过滤
      exclude: ['/internal/**'],      // 可选，优先级高于 include
      outputDir: '.vuepress/dist/kb', // 默认即 VuePress dest 下的 kb
      format: 'json',                 // 'json' | 'jsonl'
      maxChunkLength: 1200,           // 单块硬上限
      minContentLength: 40,           // 短于该字符数的页面跳过
    }),
  ],
})
```

完整示例见 `example/.vuepress/config.ts`。

### 配置项

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `chunkSize` | `500` | 单块目标字符长度；超长段落会继续按句子边界切分 |
| `overlap` | `chunkSize * 0.15` | 相邻块的字符重叠量，优先从句子边界取值；只取新增正文，不会级联重复；代码/表格不参与 |
| `include` | 无 | 仅导出匹配的路径，支持 `*` / `**` glob 或 `(path) => boolean` |
| `exclude` | 无 | 排除匹配的路径，优先级高于 `include` |
| `outputDir` | `.vuepress/dist/kb` | 默认路径跟随 VuePress 的 `dest`；自定义相对路径按项目根目录解析 |
| `format` | `'json'` | `json` 输出 `chunks.json`（按页面分组）；`jsonl` 输出 `chunks.jsonl`（每行一块） |
| `maxChunkLength` | `Math.max(chunkSize * 2, 1000)` | 单块硬上限；超长代码块按行拆开并重新包裹围栏，超长表格按行拆开并重复表头 |
| `minContentLength` | `40` | 清洗后正文短于该字符数的页面会被跳过并输出中文提示 |

## 输出结构

```text
.vuepress/dist/kb/
├── manifest.json   # schemaVersion、版本、时间、页面数、chunk 数、平均长度、格式、siteBase
└── chunks.json     # format='json'：{ "pages": [ { path, title, url, sourceHash, meta, chunks } ] }
    └── chunks.jsonl  # format='jsonl'：每行一个 chunk
```

单个 chunk 示例：

```json
{
  "id": "9f2c1a7b4e8d3c60d2f5a1b3",
  "index": 0,
  "type": "code",
  "content": "```ts\nexport const add = (a: number, b: number) => a + b\n```",
  "charCount": 62,
  "contentHash": "7a1b9c2d4e6f",
  "headers": ["指南", "快速开始", "示例"],
  "headingPath": "指南 / 快速开始 / 示例",
  "path": "/guide/start.html",
  "title": "快速开始",
  "url": "/guide/start.html",
  "sourceHash": "c3d4e5f6a7b8",
  "meta": { "title": "快速开始", "tags": ["入门"], "date": "2026-01-01", "author": "科技酱" },
  "language": "ts"
}
```

构建结束后终端会打印处理页面数、chunk 数、平均长度与跳过空页面数；内容过短的页面会输出中文提示与文件路径。

## 把 JSON 导入向量数据库

插件只负责产出文本切片，`嵌入(embedding)` 与入库由你自己的流程完成。下面以 Qdrant 为例（Node 18+ 内置 `fetch`，无需额外 SDK），`embed()` 请替换为你实际使用的嵌入模型调用：

```js
// scripts/import-kb.mjs
import { readFileSync } from 'node:fs'

const { pages } = JSON.parse(readFileSync('.vuepress/dist/kb/chunks.json', 'utf-8'))
const chunks = pages.flatMap((page) => page.chunks)

// 替换为你的嵌入服务：embed(text) => Promise<number[]>
async function embed(text) {
  throw new Error('请接入你自己的嵌入模型，例如本地模型或自建服务')
}

const QDRANT_URL = 'http://127.0.0.1:6333'
const COLLECTION = 'knowledge-base'
const seen = new Set()

for (const chunk of chunks) {
  // contentHash 可用于跨页面去重与增量更新
  if (seen.has(chunk.contentHash)) continue
  seen.add(chunk.contentHash)

  // 把标题路径拼进向量化文本，检索命中率通常更好
  const embeddingText = `${chunk.headingPath}\n${chunk.content}`
  const vector = await embed(embeddingText)
  await fetch(`${QDRANT_URL}/collections/${COLLECTION}/points?wait=true`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      points: [{
        // Qdrant 数字 ID 集合：chunk.id 是 16 位十六进制，截取 12 位保证落在安全整数范围
        // 若集合使用 UUID 类型，请改为把 chunk.id 展开成 8-4-4-4-12 的确定性 UUID
        id: parseInt(chunk.id.slice(0, 12), 16),
        vector,
        payload: {
          content: chunk.content,
          type: chunk.type,
          language: chunk.language ?? null,
          headers: chunk.headers,
          headingPath: chunk.headingPath,
          path: chunk.path,
          url: chunk.url,
          title: chunk.title,
          contentHash: chunk.contentHash,
          sourceHash: chunk.sourceHash ?? null,
          meta: chunk.meta,
        },
      }],
    }),
  }).then((res) => {
    if (!res.ok) throw new Error(`写入失败：${res.status} ${chunk.id}`)
  })
}
```

若使用 `format: 'jsonl'`，按行读取即可流式入库：

```js
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'

const rl = createInterface({ input: createReadStream('.vuepress/dist/kb/chunks.jsonl') })
for await (const line of rl) {
  const chunk = JSON.parse(line)
  // 同样调用 embed(chunk) 后 upsert
}
```

## VuePress Marketplace 分类

本项目符合 [VuePress Marketplace 贡献指南](https://marketplace.vuejs.press/zh/reference/contributing.html) 要求的 MIT 许可与 VuePress 2 兼容性。推荐归类到 **新功能（feature）→ AI Assistant / AI 助手**，也可同时提交到 **面向开发者（developer）→ 面向插件的工具**。

可直接用于 `config/plugins/feature.json` 的条目：

```json
{
  "name": "vuepress-plugin-knowledgebase",
  "icon": "database",
  "tag": "latest",
  "desc": {
    "/": "Build-time Markdown chunker that exports structured JSON/JSONL for RAG knowledge bases",
    "/zh/": "构建期 Markdown 切片插件，导出面向 RAG 知识库的结构化 JSON / JSONL"
  },
  "source": "techjiang/vuepress-plugin-knowledgebase",
  "url": {
    "/": "github.com/techjiang/vuepress-plugin-knowledgebase",
    "/zh/": "github.com/techjiang/vuepress-plugin-knowledgebase"
  }
}
```

## 开发

```bash
npm install
npm run typecheck
npm test        # 构建 + Node 内置测试框架运行断言
npm run build   # tsup 输出到 dist/，同时生成 index.d.ts
```

## 作者

**科技酱**

同一个世界，同一个互联网！

- 技术文档：<https://docs.asoe.cn>
- GitHub：<https://github.com/techjiang/>
- 哔哩哔哩：<https://space.bilibili.com/1768832152>
- 邮箱：<official@tech.asoe.cn>
- 玲珑：<https://forums.asoe.cn/>
- QQ群：291974598 / 474819022 / 631167288
