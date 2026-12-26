import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build as esbuild } from 'esbuild';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
const clientSrc = resolve(rootDir, 'packages/client/src');
const appearanceEntry = resolve(rootDir, 'apps/web/src/appearance.ts');

async function buildAppearanceScript(): Promise<string> {
  const result = await esbuild({
    entryPoints: [appearanceEntry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write: false,
    minify: true,
    alias: { '@': clientSrc },
    logLevel: 'silent',
  });
  const output = result.outputFiles[0];
  if (!output) throw Error('外观启动脚本未生成产物');
  return output.text;
}

/**
 * 在样式与模块执行前注入外置外观脚本：Web 与桌面共用同一份解析规则，
 * 以经典脚本加载，避免子模块导入顺序与首屏主题闪烁，也不需要放宽 CSP。
 */
function appearanceScript(): Plugin {
  let code = '';
  return {
    name: 'weave-appearance-script',
    async buildStart() {
      code = await buildAppearanceScript();
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'appearance.js', source: code });
    },
    transformIndexHtml() {
      return [{ tag: 'script', attrs: { src: '/appearance.js' }, injectTo: 'head-prepend' }];
    },
    configureServer(server) {
      server.middlewares.use('/appearance.js', (_request, response) => {
        buildAppearanceScript()
          .then((source) => {
            response.setHeader('content-type', 'text/javascript; charset=utf-8');
            response.end(source);
          })
          .catch((error: unknown) => {
            response.statusCode = 500;
            response.end(`console.error(${JSON.stringify(String(error))})`);
          });
      });
    },
  };
}

export default defineConfig({
  root: 'apps/web',
  plugins: [react(), tailwindcss(), appearanceScript()],
  resolve: {
    alias: {
      '@': clientSrc,
    },
  },
  server: { host: '127.0.0.1' },
  build: {
    outDir: '../../dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: {
          flow: ['@xyflow/react'],
          markdown: ['react-markdown', 'remark-gfm'],
        },
      },
    },
  },
});
