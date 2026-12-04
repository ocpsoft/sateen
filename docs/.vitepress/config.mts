/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitepress';

const require = createRequire(import.meta.url);
const vitepressRequire = createRequire(require.resolve('vitepress/package.json'));
const vuePackageDir = path.dirname(vitepressRequire.resolve('vue/package.json'));

const SITE_URL = 'https://sateen.org';
const SITE_TITLE = 'Sateen — Compile-Time Dependency Injection (JSR-365 CDI) for TypeScript';
const SITE_DESCRIPTION =
  'Compile-time, type-safe Contexts & Dependency Injection (JSR-365 / Jakarta CDI) for TypeScript with zero reflect-metadata, zero string tokens, mock-free TestDeployment testing, and 100% tree-shakable output across TypeScript 5, 6, and tsgo.';

const docsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(docsDir, '..');
const assetsDir = path.join(docsDir, 'assets');

const SITE_REWRITES: Record<string, string> = {
  'docs/index.md': 'index.md',
  'docs/README.md': 'docs/index.md',
  'examples/commerce/README.md': 'examples/commerce/index.md',
  'README.md': 'overview.md',
  'COMPARISON.md': 'comparison.md',
  'CLA.md': 'cla.md',
  'CODE_OF_CONDUCT.md': 'code-of-conduct.md',
  'CONTRIBUTING.md': 'contributing.md',
  'SECURITY.md': 'security.md'
};

function toCleanUrl(rewrittenMdPath: string): string {
  if (rewrittenMdPath === 'index.md') {
    return '/';
  }
  if (rewrittenMdPath.endsWith('/index.md')) {
    return `/${rewrittenMdPath.slice(0, -'index.md'.length)}`;
  }
  return `/${rewrittenMdPath.replace(/\.md$/, '')}`;
}

function resolveRewrittenHref(rawHref: string, env: { realPath?: string; relativePath?: string }): string | undefined {
  if (!rawHref || rawHref.startsWith('#') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref) || rawHref.startsWith('//')) {
    return undefined;
  }

  const hashIndex = rawHref.indexOf('#');
  const queryIndex = rawHref.indexOf('?');
  const splitIndex = hashIndex === -1 ? queryIndex : queryIndex === -1 ? hashIndex : Math.min(hashIndex, queryIndex);
  const rawPathname = splitIndex === -1 ? rawHref : rawHref.slice(0, splitIndex);
  const suffix = splitIndex === -1 ? '' : rawHref.slice(splitIndex);

  if (!rawPathname) {
    return undefined;
  }

  const sourceRelPath = env.realPath
    ? path.relative(repoRoot, env.realPath).split(path.sep).join('/')
    : (env.relativePath ?? '');
  const sourceDir = sourceRelPath ? path.posix.dirname(sourceRelPath) : '';
  const resolved = rawPathname.startsWith('/')
    ? rawPathname.slice(1)
    : path.posix.normalize(path.posix.join(sourceDir, rawPathname));

  if (resolved === 'LICENSE' || resolved.endsWith('/LICENSE')) {
    return 'https://github.com/ocpsoft/sateen/blob/main/LICENSE';
  }

  const normalized = resolved.replace(/\.html$/, '').replace(/\.md$/, '');
  const rewritten = SITE_REWRITES[`${normalized}.md`];
  if (rewritten) {
    return `${toCleanUrl(rewritten)}${suffix}`;
  }
  return undefined;
}

function githubHeadingSlugify(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');
}

function copyBrandAssetsPlugin() {
  return {
    name: 'sateen-brand-assets',
    configureServer(server: {
      middlewares: {
        use: (
          fn: (
            req: { url?: string },
            res: { setHeader: (k: string, v: string) => void; end: (b: Buffer) => void },
            next: () => void
          ) => void
        ) => void;
      };
    }) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? '').split('?')[0];
        if (!reqPath.startsWith('/brand/')) {
          next();
          return;
        }
        const fileName = path.basename(reqPath);
        const absPath = path.join(assetsDir, fileName);
        if (!fs.existsSync(absPath)) {
          next();
          return;
        }
        const contentType = fileName.endsWith('.svg')
          ? 'image/svg+xml'
          : fileName.endsWith('.html')
            ? 'text/html; charset=utf-8'
            : 'application/octet-stream';
        res.setHeader('Content-Type', contentType);
        res.end(fs.readFileSync(absPath));
      });
    },
    closeBundle() {
      const targetBrandDir = path.join(docsDir, 'site', 'brand');
      fs.mkdirSync(targetBrandDir, { recursive: true });
      for (const fileName of fs.readdirSync(assetsDir)) {
        if (fileName.endsWith('.svg') || fileName.endsWith('.html')) {
          fs.copyFileSync(path.join(assetsDir, fileName), path.join(targetBrandDir, fileName));
        }
      }
    }
  };
}

export default defineConfig({
  lang: 'en-US',
  title: 'Sateen',
  titleTemplate: ':title | Sateen — TypeScript CDI',
  description: SITE_DESCRIPTION,

  srcDir: '..',
  outDir: './site',
  cacheDir: './.vitepress/cache',
  cleanUrls: true,
  lastUpdated: false,

  rewrites: SITE_REWRITES,

  srcExclude: [
    'AGENTS.md',
    '.agents/**',
    '.github/**',
    '.local-artifacts-backup/**',
    '.pnpm-store/**',
    'docs/site/**',
    'spec-tck/**',
    'packages/*/rules/**',
    'plugins/*/agent/**',
    '**/node_modules/**',
    '**/dist/**',
    '**/coverage/**'
  ],

  ignoreDeadLinks: [/^\/api(\/|$)/, /^\/llms(-full)?\.txt$/, /^\/brand\//, /LICENSE$/],

  sitemap: {
    hostname: SITE_URL
  },

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/brand/sateen-mark.svg' }],
    ['meta', { name: 'theme-color', content: '#0B0D17' }],
    ['meta', { name: 'author', content: 'Lincoln Baxter, III (OCPsoft)' }],
    [
      'meta',
      {
        name: 'keywords',
        content:
          'Sateen, TypeScript DI, Dependency Injection, JSR-365, Jakarta CDI, IoC container, compile-time DI, tree-shakable, zero reflect-metadata, tsgo, TestDeployment, MCP, OCPsoft'
      }
    ],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'Sateen (@sateen/cdi)' }],
    ['meta', { property: 'og:title', content: SITE_TITLE }],
    ['meta', { property: 'og:description', content: SITE_DESCRIPTION }],
    ['meta', { property: 'og:url', content: `${SITE_URL}/` }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:title', content: SITE_TITLE }],
    ['meta', { name: 'twitter:description', content: SITE_DESCRIPTION }],
    [
      'script',
      { type: 'application/ld+json' },
      JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'SoftwareApplication',
        name: 'Sateen (@sateen/cdi)',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Cross-platform',
        url: `${SITE_URL}/`,
        codeRepository: 'https://github.com/ocpsoft/sateen',
        license: 'https://www.apache.org/licenses/LICENSE-2.0',
        description: SITE_DESCRIPTION,
        author: {
          '@type': 'Person',
          name: 'Lincoln Baxter, III',
          url: 'https://ocpsoft.org'
        }
      })
    ]
  ],

  transformPageData(pageData) {
    const cleanPath = pageData.relativePath
      .replace(/index\.md$/, '')
      .replace(/README\.md$/, '')
      .replace(/\.md$/, '');
    const canonicalUrl = `${SITE_URL}/${cleanPath}`.replace(/([^:]\/)\/+/g, '$1');
    const pageTitle =
      pageData.frontmatter.titleTemplate === false
        ? (pageData.frontmatter.title ?? SITE_TITLE)
        : pageData.frontmatter.title
          ? `${pageData.frontmatter.title} | Sateen — TypeScript CDI`
          : SITE_TITLE;
    const pageDescription = pageData.frontmatter.description ?? SITE_DESCRIPTION;

    pageData.frontmatter.head ??= [];
    pageData.frontmatter.head.push(
      ['link', { rel: 'canonical', href: canonicalUrl }],
      ['meta', { property: 'og:url', content: canonicalUrl }],
      ['meta', { property: 'og:title', content: pageTitle }],
      ['meta', { property: 'og:description', content: pageDescription }]
    );
  },

  markdown: {
    theme: {
      light: 'github-light',
      dark: 'tokyo-night'
    },
    anchor: {
      slugify: githubHeadingSlugify
    },
    headers: {
      slugify: githubHeadingSlugify
    },
    toc: {
      slugify: githubHeadingSlugify
    },
    config(md) {
      const defaultTableOpen =
        md.renderer.rules.table_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
      const defaultTableClose =
        md.renderer.rules.table_close ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
      md.renderer.rules.table_open = (tokens, idx, options, env, self) =>
        `<div class="sateen-table-wrap">${defaultTableOpen(tokens, idx, options, env, self)}`;
      md.renderer.rules.table_close = (tokens, idx, options, env, self) =>
        `${defaultTableClose(tokens, idx, options, env, self)}</div>`;

      const defaultLinkOpen =
        md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
      md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
        const token = tokens[idx];
        const href = token?.attrGet('href');
        if (token && href) {
          const rewrittenHref = resolveRewrittenHref(href, (env ?? {}) as { realPath?: string; relativePath?: string });
          if (rewrittenHref) {
            token.attrSet('href', rewrittenHref);
            if (rewrittenHref.startsWith('https://')) {
              token.attrSet('target', '_blank');
              token.attrSet('rel', 'noreferrer');
            }
          }
        }
        return defaultLinkOpen(tokens, idx, options, env, self);
      };
    }
  },

  vite: {
    resolve: {
      alias: [
        { find: /^vue\/server-renderer$/, replacement: path.join(vuePackageDir, 'server-renderer') },
        { find: /^vue$/, replacement: vuePackageDir }
      ]
    },
    plugins: [copyBrandAssetsPlugin()]
  },

  themeConfig: {
    logo: {
      light: '/brand/sateen-logo-light.svg',
      dark: '/brand/sateen-logo-dark.svg',
      alt: 'Sateen'
    },
    siteTitle: false,

    search: {
      provider: 'local'
    },

    nav: [
      { text: 'Guides', link: '/docs/getting-started/quickstart', activeMatch: '^/docs/' },
      { text: 'Plugins', link: '/docs/plugins', activeMatch: '^/(docs/plugins|plugins/)' },
      { text: 'Comparison', link: '/comparison' },
      { text: 'API Reference', link: '/api/', target: '_self' },
      {
        text: 'Resources',
        items: [
          { text: 'Documentation Hub', link: '/docs/' },
          { text: 'Commerce Reference App', link: '/examples/commerce/' },
          { text: 'llms.txt', link: '/llms.txt', target: '_self' },
          { text: 'llms-full.txt', link: '/llms-full.txt', target: '_self' },
          { text: 'Brand Kit', link: '/brand/brand-kit.html', target: '_blank' },
          { text: 'OCPsoft', link: 'https://ocpsoft.org' }
        ]
      }
    ],

    sidebar: [
      {
        text: 'Getting Started',
        collapsed: false,
        items: [
          { text: 'Overview', link: '/docs/' },
          { text: 'Quickstart', link: '/docs/getting-started/quickstart' },
          { text: 'Feature Cookbook', link: '/docs/getting-started/feature-cookbook' },
          { text: 'Programmatic Builder', link: '/docs/getting-started/zero-codegen-builder' },
          { text: 'Migrating to Sateen', link: '/docs/getting-started/migration' },
          { text: 'Commerce Example', link: '/examples/commerce/' }
        ]
      },
      {
        text: 'Core Concepts',
        collapsed: false,
        items: [
          { text: 'Dependency Injection', link: '/docs/core-cdi/injection' },
          { text: 'Scopes & Externals', link: '/docs/core-cdi/scopes-and-externals' },
          { text: 'Qualifiers & Multi-Bindings', link: '/docs/core-cdi/qualifiers-and-multibindings' },
          { text: 'Producers & Disposers', link: '/docs/core-cdi/producers-and-disposers' },
          { text: 'Interceptors & Decorators', link: '/docs/core-cdi/interceptors-and-decorators' },
          { text: 'Lifecycle, Startup & Events', link: '/docs/core-cdi/lifecycle-startup-and-events' },
          { text: 'Generics & Bean Types', link: '/docs/core-cdi/generics-and-bean-types' },
          { text: 'Lazy Loading & Splitting', link: '/docs/core-cdi/lazy-and-code-splitting' },
          { text: 'Dynamic Lookup & Proxies', link: '/docs/core-cdi/programmatic-lookup-and-proxies' }
        ]
      },
      {
        text: 'Testing',
        collapsed: false,
        items: [{ text: 'Testing with TestDeployment', link: '/docs/testing/test-deployment' }]
      },
      {
        text: 'Official Plugins',
        collapsed: false,
        items: [
          { text: 'Plugins Overview', link: '/docs/plugins' },
          { text: 'Angular', link: '/plugins/angular/docs/guide' },
          { text: 'React', link: '/plugins/react/docs/guide' },
          { text: 'HTTP & Edge', link: '/plugins/http/docs/guide' },
          { text: 'Resilience', link: '/plugins/resilience/docs/guide' },
          { text: 'OpenTelemetry', link: '/plugins/otel/docs/guide' },
          { text: 'Web Workers', link: '/plugins/worker/docs/guide' }
        ]
      },
      {
        text: 'Tooling & AI',
        collapsed: false,
        items: [
          { text: 'CLI & Bundlers', link: '/docs/tooling/cli-and-bundlers' },
          { text: 'IDE & Language Server', link: '/docs/tooling/ide-and-lsp' },
          { text: 'AI Agents & MCP', link: '/docs/tooling/ai-and-mcp' }
        ]
      },
      {
        text: 'Architecture & Reference',
        collapsed: true,
        items: [
          { text: 'Incremental Codegen', link: '/docs/architecture/incremental-codegen' },
          { text: 'SPI & Build Extensions', link: '/docs/architecture/spi-and-extensions' },
          { text: 'Modules & Navigation', link: '/docs/architecture/modules-and-navigation' },
          { text: 'Framework Comparison', link: '/comparison' },
          { text: 'API Reference ↗', link: '/api/', target: '_self' }
        ]
      }
    ],

    socialLinks: [{ icon: 'github', link: 'https://github.com/ocpsoft/sateen' }],

    editLink: {
      pattern: 'https://github.com/ocpsoft/sateen/edit/main/:path',
      text: 'Edit this page on GitHub'
    },

    footer: {
      message:
        'An <a href="https://ocpsoft.org" target="_blank" rel="noreferrer">OCPsoft</a> Open-Source Project · Released under the <a href="https://github.com/ocpsoft/sateen/blob/main/LICENSE" target="_blank" rel="noreferrer">Apache-2.0 License</a>.',
      copyright: 'Copyright © 2026 Lincoln Baxter, III'
    }
  }
});
