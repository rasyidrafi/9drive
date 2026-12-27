import { useLocation } from 'react-router'
import { SettingsDetailHeader, SettingsRefreshScope, SettingsTabs } from './detail'
import { filteredHash, parseSettingsHash } from './navigation'
import { ProcessingWorkerScope } from './processing-workers-scope'
import { ProcessingWorkersDashboard } from './processing-workers-dashboard'
import { MediaWorkers } from './media-settings'
import { CompressionWorkersAdmin } from './compression-workers-admin'

const filters = [
  { id: 'all', label: 'All' },
  { id: 'thumbnails', label: 'Thumbnails' },
  { id: 'compression', label: 'Compression' },
] as const

export function PersonalWorkers() {
  const parsed = parseSettingsHash(useLocation().hash)
  const filter = parsed?.filter === 'thumbnails' || parsed?.filter === 'compression' ? parsed.filter : 'all'
  return <ProcessingWorkerScope.Provider value="me">
    <SettingsRefreshScope scope={`workers-${filter}`}>
      <section className="storage-stack processing-view">
        <SettingsDetailHeader title="Workers" description="Manage your processing workers." />
        <SettingsTabs label="Worker types" value={filter} items={filters} href={id => filteredHash('workers', id)} />
        {filter === 'all' && <ProcessingWorkersDashboard />}
        {filter === 'thumbnails' && <MediaWorkers personal />}
        {filter === 'compression' && <CompressionWorkersAdmin personal />}
      </section>
    </SettingsRefreshScope>
  </ProcessingWorkerScope.Provider>
}
