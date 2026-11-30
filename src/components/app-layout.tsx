import type { ReactNode } from 'react'

/**
 * 文档外壳：正文 + 页脚（单文件，不再拆 SiteFooter）。
 *
 * 只有这一层负责 `min-h-dvh` 的纵向布局，页面本身不处理视口高度。
 */
export function AppLayout(props: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <main id="main" className="flex-1 pt-16 sm:pt-20">
        {props.children}
      </main>
      <footer className="border-border/60 mt-16 border-t">
        <div className="text-muted-foreground mx-auto flex w-full max-w-6xl flex-col items-center justify-between gap-2 px-4 py-8 text-xs sm:flex-row sm:px-6">
          <p className="flex items-center gap-1.5">
            <span>© 2026 忧忧魔导局</span>
          </p>
        </div>
      </footer>
    </div>
  )
}
