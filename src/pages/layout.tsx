import type { ErrorProps, NotFoundProps } from '@teyik0/furin'
import { HeadContent, Scripts, defineRootRoute } from '@teyik0/furin'
import { Link } from '@teyik0/furin/link'
import { AlertTriangle, Compass, RotateCcw } from 'lucide-react'
import { AppLayout } from '~/components/app-layout'
import { Button, buttonVariants } from '~/components/ui/button'
import { hostThemeInitScript } from '~/lib/theme'
// 普通 CSS 导入：furin 会把 app.css 编进客户端资产图（外部样式表 <link>），
// 主题与 Tailwind 工具类因此和 HTML 一起到达，不需要内联样式那一套。
import '~/styles/app.css'
// @xyflow/react 的样式在 @layer xyflow 里，必须排在 app.css 之后：图层顺序按首次
// 声明的顺序定，舞台自己的覆盖规则（app.css 末尾那一块）则完全不进层。
import '@xyflow/react/dist/style.css'

// I have nothing but my burger and I want nothing more

/**
 * 最近作用域的错误边界：页面 / loader / head 抛错时渲染。
 *
 * furin 的 ErrorProps 只给出安全的公开信息（message / digest / status），完整堆栈
 * 留在服务端日志；这里只显示 message，未知错误给中文兜底。`reset()` 会清掉边界并
 * 重跑当前路由的 loader（SSR 期间是 no-op）。
 */
function PageError({ error, reset }: ErrorProps) {
  return (
    <main className="mx-auto flex min-h-[70vh] w-full max-w-xl flex-col items-center justify-center gap-5 px-6 text-center">
      <span className="bg-destructive/10 text-destructive flex size-14 items-center justify-center rounded-2xl">
        <AlertTriangle className="size-7" aria-hidden="true" />
      </span>
      <div className="space-y-2">
        <title>页面加载失败</title>
        <h1 className="text-xl font-semibold">页面加载失败</h1>
        <p className="text-muted-foreground text-sm">
          {error.message || '发生未知错误，请稍后重试。'}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="outline" onClick={reset}>
          <RotateCcw aria-hidden="true" />
          重试
        </Button>
        <Link to="/" className={buttonVariants({ variant: 'ghost' })}>
          返回首页
        </Link>
      </div>
    </main>
  )
}

/**
 * 404 边界：未匹配的 URL 或 loader 里的 notFound() 都落到这里。
 */
function PageNotFound(_props: NotFoundProps) {
  return (
    <main className="mx-auto flex min-h-[70vh] w-full max-w-xl flex-col items-center justify-center gap-5 px-6 text-center">
      <span className="bg-muted text-muted-foreground flex size-14 items-center justify-center rounded-2xl">
        <Compass className="size-7" aria-hidden="true" />
      </span>
      <div className="space-y-2">
        <title>找不到这个页面</title>
        <h1 className="text-xl font-semibold">找不到这个页面</h1>
        <p className="text-muted-foreground text-sm">
          链接可能已过期，或者对应的余额账户已从账户列表中移除。
        </p>
      </div>
      <Link to="/" className={buttonVariants()}>
        返回余额面板
      </Link>
    </main>
  )
}

/**
 * 文档外壳。
 *
 * - `mode: "ssg"`：根布局没有 loader，静态外壳；页面（index）用 ISR 才能拿到
 *   `cache-control: public, max-age=0, must-revalidate, s-maxage=60` +
 *   `cdn-cache-control: public, max-age=60, stale-while-revalidate=60` 的缓存头。
 * - `hostThemeInitScript` 必须在任何渲染之前跑：new-api 在 iframe load 之后才下发
 *   主题消息，首屏要先按 ?theme= / 系统偏好把 .dark 打上，否则会闪一下白底。
 * - `<HeadContent />` 在前、静态兜底 meta 在后：页面 head() 声明的 <title>（首页
 *   带账户数）是文档里的第一个 title，浏览器以它为准；404/500 这类没有 head() 的
 *   页面退回静态 title。React 不合并重复的文档元数据，顺序是我们唯一的杠杆。
 */
export const route = defineRootRoute()
  .config({ mode: 'ssg' })
  .error(PageError)
  .notFound(PageNotFound)
  .layout(({ children }) => (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: hostThemeInitScript }} />
        <HeadContent />
        <meta
          name="description"
          content="集中查看 AI 订阅账户的余额与额度窗口，全部由服务器渲染。"
        />
        <meta name="color-scheme" content="light dark" />
        <meta
          name="theme-color"
          content="#ffffff"
          media="(prefers-color-scheme: light)"
        />
        <meta
          name="theme-color"
          content="#1c1c1c"
          media="(prefers-color-scheme: dark)"
        />
        <link rel="icon" type="image/svg+xml" href="/public/favicon.svg" />
      </head>
      <body>
        <AppLayout>{children}</AppLayout>
        <Scripts />
      </body>
    </html>
  ))