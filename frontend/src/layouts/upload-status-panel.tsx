import { Ban, CheckCircle, ChevronDown, CircleAlert, CloudUpload, Minus, RotateCcw, TriangleAlert, X } from 'lucide-react'
import type { UploadProgressState } from '@/context/UploadContext'
import { Button } from '@/components/ui/button'
import { ProgressBar, UploadRow } from '@/layouts/upload-status-row'
import { useUploadPanel, type UploadPanelModel } from '@/layouts/upload-status-panel-state'

function statusIcon(status: UploadProgressState['status'], active: boolean) {
  if (status === 'done') return CheckCircle
  if (active) return CloudUpload
  if (status === 'canceled') return Ban
  return CircleAlert
}

function PanelLiveRegion({ announcement }: { announcement: UploadPanelModel['announcement'] }) {
  return <span className="upload-sr-only" role="status" aria-atomic="true">
    <span key={announcement.seq}>{announcement.text}</span>
  </span>
}

function UploadDismissButton({ panel }: { panel: UploadPanelModel }) {
  const { snapshot, elements, actions, handlers } = panel
  if (snapshot.active) {
    return <button ref={elements.headerButtonRef} type="button" disabled={panel.confirm.cancelling} aria-label="Minimize upload status" title="Minimize" onClick={handlers.minimize}><Minus size={17} /></button>
  }
  return <button ref={elements.headerButtonRef} type="button" aria-label="Close upload status" title="Close" onClick={actions.dismissUploadProgress}><X size={17} /></button>
}

function UploadSummary({ panel }: { panel: UploadPanelModel }) {
  const { snapshot, elements, collapsed, setCollapsed } = panel
  const Icon = statusIcon(snapshot.status, snapshot.active)
  return <div className="upload-summary">
    <Icon size={18} aria-hidden="true" />
    <strong>{snapshot.metrics.title}</strong>
    <button type="button" aria-label="Toggle upload details" title={collapsed ? 'Show details' : 'Hide details'}
      aria-expanded={!collapsed} aria-controls={elements.rowsId} onClick={() => setCollapsed(!collapsed)}>
      <ChevronDown size={18} className={collapsed ? 'rotate-180' : ''} aria-hidden="true" />
    </button>
    <UploadDismissButton panel={panel} />
  </div>
}

function UploadPanelMeta({ panel }: { panel: UploadPanelModel }) {
  const { snapshot } = panel
  if (snapshot.active) {
    return <div className="upload-meta">
      <span title={snapshot.metrics.metaText}>{snapshot.metrics.done} of {snapshot.metrics.count} uploaded</span>
      <span>{snapshot.metrics.transferText}</span>
    </div>
  }
  if (snapshot.metrics.metaText === '') return null
  return <div className="upload-meta">{snapshot.metrics.metaText}</div>
}

function UploadPanelHeader({ panel }: { panel: UploadPanelModel }) {
  return <>
    <UploadSummary panel={panel} />
    {panel.snapshot.active && <ProgressBar percent={panel.snapshot.percent} indeterminate={panel.snapshot.metrics.overallIndeterminate} />}
    <UploadPanelMeta panel={panel} />
  </>
}

function UploadRows({ panel }: { panel: UploadPanelModel }) {
  const { snapshot, elements, actions } = panel
  const single = snapshot.metrics.count === 1
  const closeButton = single ? <UploadDismissButton panel={panel} /> : undefined
  return <div className="upload-rows" id={elements.rowsId}>
    {snapshot.metrics.rows.map(row => <UploadRow
      key={row.key}
      file={row.file}
      index={row.position}
      showProgress={single && snapshot.active}
      closeButton={closeButton}
      retryFailedUpload={actions.retryFailedUpload}
      cancelUpload={actions.cancelUpload}
    />)}
  </div>
}

function UploadConfirmDialog({ panel }: { panel: UploadPanelModel }) {
  const { snapshot, elements, confirm, handlers } = panel
  const { cancellableCount } = snapshot.metrics
  return <dialog open className="upload-confirm" role="alertdialog" aria-labelledby={elements.confirmTitleId} aria-describedby={elements.confirmDescriptionId}>
    <strong id={elements.confirmTitleId}>Cancel remaining uploads?</strong>
    <p id={elements.confirmDescriptionId}>
      Completed uploads are kept. {cancellableCount} remaining {cancellableCount === 1 ? 'file' : 'files'} will be canceled.
    </p>
    {confirm.cancelError && <p role="alert">Could not cancel all uploads. Check the remaining files and try again.</p>}
    <div className="upload-confirm-actions">
      <button ref={confirm.keepButtonRef} type="button" disabled={confirm.cancelling} onClick={() => confirm.closeConfirm(true)}>Keep uploading</button>
      <Button type="button" loading={confirm.cancelling} variant="danger" className="upload-confirm-danger" aria-label={`Cancel ${cancellableCount} remaining uploads`}
        onClick={() => void handlers.confirmCancelAll()}>Cancel uploads</Button>
    </div>
  </dialog>
}

function UploadFooter({ panel }: { panel: UploadPanelModel }) {
  const { snapshot, elements, confirm, handlers } = panel
  const { failedCount, cancellableCount } = snapshot.metrics
  return <div className="upload-footer">
    {failedCount > 0 && <button type="button" className="upload-bulk-retry" aria-label={`Retry ${failedCount} failed uploads`} onClick={handlers.retryAllFailed}>
      <RotateCcw size={14} aria-hidden="true" />Retry failed ({failedCount})
    </button>}
    {cancellableCount > 0 && <button ref={elements.cancelAllButtonRef} type="button" className="upload-cancel-all" aria-haspopup="dialog"
      aria-label="Cancel all remaining uploads" onClick={() => confirm.setConfirmOpen(true)}>Cancel all</button>}
  </div>
}

function UploadBulkFooter({ panel }: { panel: UploadPanelModel }) {
  return panel.confirm.confirmOpen ? <UploadConfirmDialog panel={panel} /> : <UploadFooter panel={panel} />
}

function UploadMiniPanel({ panel }: { panel: UploadPanelModel }) {
  const { snapshot, elements, handlers } = panel
  return <aside className="upload-panel upload-mini" aria-label="Upload status">
    <PanelLiveRegion announcement={panel.announcement} />
    <button ref={elements.restoreButtonRef} type="button" aria-label={`Restore upload details, ${snapshot.percent}% uploaded`} title="Restore upload details" onClick={handlers.restore}>
      <CloudUpload size={16} aria-hidden="true" />{snapshot.percent}%<ChevronDown size={15} className="rotate-180" aria-hidden="true" />
    </button>
  </aside>
}

function UploadPanelFrame({ panel }: { panel: UploadPanelModel }) {
  const { snapshot, collapsed } = panel
  const { active, metrics } = snapshot
  const single = metrics.count === 1
  return <aside className="upload-panel" aria-label="Upload status" data-single={single} onKeyDown={panel.confirm.onPanelKeyDown}>
    <PanelLiveRegion announcement={panel.announcement} />
    {!single && <UploadPanelHeader panel={panel} />}
    {(single || !collapsed) && <UploadRows panel={panel} />}
    {active && <div className="upload-warning">
      <TriangleAlert size={15} aria-hidden="true" />
      <span>Keep this tab open until uploads finish.</span>
    </div>}
    {!single && (metrics.failedCount > 0 || metrics.cancellableCount > 0) && <UploadBulkFooter panel={panel} />}
  </aside>
}

export function UploadPanel({ progress }: { progress: UploadProgressState }) {
  const panel = useUploadPanel(progress)
  if (panel.snapshot.active && panel.minimized) return <UploadMiniPanel panel={panel} />
  return <UploadPanelFrame panel={panel} />
}
