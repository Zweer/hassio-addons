import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
  },
  outDir: 'dist',
  format: ['esm'],
  // Bundle ALL dependencies into the output so the runtime image needs no
  // node_modules and no tsx — just `node dist/index.mjs`. Keeps memory low
  // (no runtime transpilation, minimal resident footprint).
  deps: {
    alwaysBundle: [/.*/],
    // sharp is a native module (prebuilt binary per platform): it cannot be
    // inlined. The Dockerfile installs it next to the bundle (/app/node_modules).
    neverBundle: ['sharp'],
  },
  platform: 'node',
  target: 'node22',
  dts: false,
  sourcemap: false,
  minify: true,
  clean: true,
});
