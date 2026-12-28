import type { ReactNode } from 'react'

type SettingsSectionHeaderProps = {
  id?: string
  title: string
  tabIndex?: -1
  children?: ReactNode
  wrap?: boolean
}

export function SettingsSectionHeader({ id, title, tabIndex, children, wrap = false }: SettingsSectionHeaderProps) {
  return (
    <div className={`settings-section-header flex min-w-0 items-center justify-between gap-3 ${wrap ? 'min-h-[34px] flex-wrap' : 'h-[34px]'}`}>
      <SettingsSectionTitle id={id} tabIndex={tabIndex}>{title}</SettingsSectionTitle>
      {children}
    </div>
  )
}

export function SettingsSectionTitle({ id, tabIndex, children }: { id?: string; tabIndex?: -1; children: ReactNode }) {
  return <h4 id={id} tabIndex={tabIndex} className="text-[15px] leading-5 font-semibold">{children}</h4>
}
