import { useEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'
import { ApiKeyDialog, type KeyAction } from '@/modules/api-keys/api-key-dialog'
import { ApiKeyList } from '@/modules/api-keys/api-key-list'
import { ApiUploadReference } from '@/modules/api-keys/api-upload-reference'
import { loadApiKeys, type ApiKey } from '@/modules/api-keys/api-keys'
import { usePrivateList } from '@/lib/use-private-list'
import { usePrivatePageScope } from '@/lib/use-private-page-scope'
import './api-management.css'

function ApiManagement() {
  const { items: keys, setItems, loading, error, reload } = usePrivateList(loadApiKeys)
  const [action, setAction] = useState<KeyAction | null>(null)
  const { toast, notify } = useToast()
  const [revoked, setRevoked] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    if (revoked) heading.current?.focus()
  }, [revoked])

  function onCreate(key: ApiKey) {
    if (keys === null) reload()
    else setItems((keys) => keys === null ? null : [key, ...keys])
  }

  function onRevoke(id: string) {
    setItems((keys) => keys?.map((key) => key.id === id ? { ...key, status: 'revoked' } : key) ?? null)
    setAction(null)
    setRevoked(true)
    notify('API key revoked.')
  }

  function confirmRevoke(key: ApiKey) {
    setRevoked(false)
    setAction({ type: 'revoke', key })
  }

  return (
    <>
      <PageHeader title="API keys" description="Allow scripts and external apps to upload files to your drive."
        actions={<Button type="button" disabled={loading} onClick={() => setAction({ type: 'create' })}><Plus aria-hidden="true" />Create API key</Button>} />
      <div className="api-management-grid">
        <ApiKeyList keys={keys} loading={loading} error={error} reload={reload} heading={heading} onRevoke={confirmRevoke} />
        <ApiUploadReference />
      </div>
      {action !== null && <ApiKeyDialog action={action} onClose={() => setAction(null)} onCreate={onCreate} onRevoke={onRevoke} />}
      {toast}
    </>
  )
}

export function ApiManagementPage() {
  const scope = usePrivatePageScope()
  return <ApiManagement key={scope} />
}
