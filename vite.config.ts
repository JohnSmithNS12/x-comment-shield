import { defineConfig } from 'vite';
import monkey from 'vite-plugin-monkey';

export default defineConfig({
  plugins: [
    monkey({
      entry: 'src/main.ts',
      userscript: {
        name: 'X Comment Shield - 智能评论净化与事实核查',
        namespace: 'https://github.com/x-comment-shield',
        version: '1.1.0',
        description: '基于 Gemini Decision 1 与多级漏斗的 X(Twitter) 评论毛玻璃屏蔽与联网多模态事实核查工具',
        match: ['https://x.com/*', 'https://twitter.com/*'],
        'run-at': 'document-start',
        grant: ['GM_xmlhttpRequest', 'GM_getValue', 'GM_setValue', 'unsafeWindow'],
        connect: [
          'generativelanguage.googleapis.com',
          'pbs.twimg.com',
          'api.github.com',
          'raw.githubusercontent.com',
          'gist.githubusercontent.com',
          'openrouter.ai',
          'api.typesafe.ai',
          '*',
        ],
      },
      build: {
        fileName: 'x-comment-shield.user.js',
        autoGrant: true,
      },
    }),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    minify: false,
  },
});
