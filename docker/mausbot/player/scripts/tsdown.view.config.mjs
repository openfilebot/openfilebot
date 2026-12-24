/** tsdown config for the player view bundle (see build-view.mjs). */
export default {
  entry: ['./stream-entry.ts'],
  format: ['iife'],
  platform: 'browser',
  target: 'es2020',
  minify: true,
  sourcemap: false,
  clean: false,
  outDir: '../view',
  outputOptions: { name: 'HavenStream' },
}
