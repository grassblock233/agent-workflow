import { join } from 'node:path';

export type ResourcePaths = {
  root: string;
  hostEntry: string;
  hostSql: string;
  hostWorker: string;
  templates: string;
  web: string;
  pages: string;
  loadingPage: string;
  faultPage: string;
  indexPage: string;
  pagesScript: string;
  pagesStyles: string;
  manifest: string;
  icon: string;
  licenses: string;
};

export function resourcePaths(root: string): ResourcePaths {
  const pages = join(root, 'pages');
  return {
    root,
    hostEntry: join(root, 'host', 'host.mjs'),
    hostSql: join(root, 'host', '001.sql'),
    hostWorker: join(root, 'host', 'worker.mjs'),
    templates: join(root, 'templates'),
    web: join(root, 'web'),
    pages,
    loadingPage: join(pages, 'loading.html'),
    faultPage: join(pages, 'fault.html'),
    indexPage: join(pages, 'index.html'),
    pagesScript: join(pages, 'fault.js'),
    pagesStyles: join(pages, 'pages.css'),
    manifest: join(root, 'manifest.json'),
    icon: join(root, 'icons', '512x512.png'),
    licenses: join(root, 'licenses'),
  };
}

/** 开发时资源位于 .desktop-build/resources，打包后位于 process.resourcesPath。 */
export function resolveResourceRoot(options: {
  packaged: boolean;
  resourcesPath: string;
  appDir: string;
}): string {
  return options.packaged ? options.resourcesPath : join(options.appDir, 'resources');
}
