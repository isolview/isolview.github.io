import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { defineConfig, createContentLoader, type SiteConfig } from 'vitepress'
import { Feed } from 'feed'

const hostname = 'https://isolview.github.io'

export default defineConfig({
  title: 'IsolView',
  description: 'Kernel-level filesystem view and write-layer isolation for Android GKI.',
  cleanUrls: true,
  lastUpdated: true,

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
    [
      'link',
      {
        rel: 'alternate',
        type: 'application/rss+xml',
        title: 'IsolView Engineering RSS',
        href: `${hostname}/rss.xml`
      }
    ],
    ['meta', { property: 'og:site_name', content: 'IsolView' }],
    ['meta', { property: 'og:type', content: 'website' }]
  ],

  locales: {
    root: {
      label: 'English',
      lang: 'en-US',
      themeConfig: {
        nav: [
          { text: 'Architecture', link: '/architecture' },
          { text: 'Baselines & Services', link: '/services' },
          { text: 'Engineering', link: '/engineering/' },
          { text: 'Governance', link: '/governance' }
        ],
        sidebar: {
          '/engineering/': [
            {
              text: 'Engineering Notes',
              items: [
                { text: 'Overview', link: '/engineering/' },
                { text: 'Why Not OverlayFS? (VFS Deep Dive)', link: '/engineering/why-not-overlayfs' },
                { text: 'F2FS Debugging Postmortem', link: '/engineering/f2fs-debugging' }
              ]
            }
          ]
        },
        footer: {
          message: 'Open source for public audit (GPL-2.0-only / AGPL-3.0-only). No external PRs accepted.',
          copyright: 'Copyright © 2026 BaoMaoCat · IsolView'
        }
      }
    },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      link: '/zh/',
      title: 'IsolView',
      description: '基于 Android GKI 的内核级文件系统视图与写层隔离架构。',
      themeConfig: {
        nav: [
          { text: '架构设计', link: '/zh/architecture' },
          { text: '基线与定制服务', link: '/zh/services' },
          { text: '工程实录', link: '/zh/engineering/' },
          { text: '开源治理', link: '/zh/governance' }
        ],
        sidebar: {
          '/zh/engineering/': [
            {
              text: '工程实录',
              items: [
                { text: '目录', link: '/zh/engineering/' },
                { text: '为什么不用 OverlayFS？（架构深挖）', link: '/zh/engineering/why-not-overlayfs' },
                { text: 'F2FS 排障实录', link: '/zh/engineering/f2fs-debugging' }
              ]
            }
          ]
        },
        docFooter: {
          prev: '上一页',
          next: '下一页'
        },
        outline: {
          label: '页面导航'
        },
        lastUpdated: {
          text: '最后更新于'
        },
        footer: {
          message: '源码公开供审计（GPL-2.0-only / AGPL-3.0-only），暂不接收外部 Pull Request。',
          copyright: 'Copyright © 2026 BaoMaoCat · IsolView'
        }
      }
    }
  },

  themeConfig: {
    logo: {
      light: '/logo-light.svg',
      dark: '/logo-dark.svg'
    },
    siteTitle: 'IsolView',
    search: {
      provider: 'local'
    },
    socialLinks: [
      { icon: 'github', link: 'https://github.com/BaoMaoCat/isolview' }
    ]
  },

  buildEnd: async (config: SiteConfig) => {
    const feed = new Feed({
      title: 'IsolView Engineering',
      description: 'Kernel VFS, Android GKI, and isolation engineering writeups from IsolView.',
      id: hostname,
      link: hostname,
      language: 'en',
      copyright: 'Copyright © 2026 BaoMaoCat · IsolView'
    })

    const posts = await createContentLoader('engineering/*.md', {
      excerpt: true,
      render: true
    }).load()

    posts
      .filter((post) => !post.url.endsWith('/engineering/'))
      .sort((a, b) => +new Date(b.frontmatter.date || 0) - +new Date(a.frontmatter.date || 0))
      .forEach(({ url, frontmatter, html }) => {
        feed.addItem({
          title: frontmatter.title || path.basename(url),
          id: `${hostname}${url}`,
          link: `${hostname}${url}`,
          description: frontmatter.description || '',
          content: html,
          date: frontmatter.date ? new Date(frontmatter.date) : new Date()
        })
      })

    writeFileSync(path.join(config.outDir, 'rss.xml'), feed.rss2())
  }
})
