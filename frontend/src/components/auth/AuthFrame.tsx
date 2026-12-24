import type { ReactNode } from 'react'
import { BrandLogo } from '@/components/drive/BrandLogo'
import { Card } from '@/components/ui/card'

export function AuthFrame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-6 p-5">
      <div className="flex items-center justify-center gap-2 text-2xl font-bold tracking-tight"><BrandLogo />9Drive</div>
      <Card className="p-6 sm:p-8">
        <h1 className="font-display font-medium text-4xl tracking-tight">{title}</h1>
        {children}
      </Card>
    </main>
  )
}
