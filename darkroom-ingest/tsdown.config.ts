import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts' },
  outDir: 'dist',
  format: ['esm'],
  // No runtime dependencies: the bundle is the whole app, `node dist/index.mjs`.
  platform: 'node',
  target: 'node22',
  dts: false,
  sourcemap: false,
  minify: true,
  clean: true,
});
