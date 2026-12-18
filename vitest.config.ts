import path from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '~': path.resolve(import.meta.dirname, 'src'),
      // furin 0.9.0-alpha.17 的 ./server-only 只保留了 bun 条件导出，vitest 跑在
      // node 条件下解析不到；它本身只是个空标记模块，直接指向源码里的空实现。
      '@teyik0/furin/server-only': path.resolve(
        import.meta.dirname,
        'node_modules/@teyik0/furin/src/server-only.ts',
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
