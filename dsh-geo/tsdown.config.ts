import { defineConfig } from 'tsdown'
export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: true,
  clean: true,
  // Prevent rolldown-plugin-dts from bundling transitive @deepseek-ai/dsh-*
  // packages (e.g. dsh-typert-protocol, which dsh-llm augments).
  external: [/^@deepseek-ai\/dsh-/],
})
