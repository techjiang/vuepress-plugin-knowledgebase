import { defineUserConfig } from 'vuepress'
import knowledgeBase from 'vuepress-plugin-knowledgebase'

export default defineUserConfig({
  lang: 'zh-CN',
  title: 'KnowledgeBase 示例站点',
  description: '演示如何在构建期导出 RAG 切片',
  plugins: [
    knowledgeBase({
      // 目标块长度；超长段落按句子边界继续切，不做粗暴字符截断
      chunkSize: 500,
      // 相邻块重叠字符数，不传则自动取 chunkSize 的 15%（75）
      overlap: 75,
      // 仅导出 /guide 下的页面，支持 * 与 ** 通配
      include: ['/guide/**'],
      // exclude 优先级高于 include
      exclude: ['/guide/internal/**'],
      // 默认走 VuePress 的 dest/kb；这里显式写出等价路径
      outputDir: '.vuepress/dist/kb',
      // json：按页面分组；jsonl：每行一个 chunk，适合流式入库
      format: 'json',
      // 单块硬上限
      maxChunkLength: 1200,
      // 清洗后正文短于该字符数的页面跳过，默认 40
      minContentLength: 40,
    }),
  ],
})
