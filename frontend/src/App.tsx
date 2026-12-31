import { peopleRoute } from '@people-extension'
import { type ComponentType, lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router'
import { ProtectedRoute } from '@/components/auth/ProtectedRoute'
import { PageLoading } from '@/components/ui/page-loading'
import { ConnectionNoticeProvider } from '@/components/ui/connection-notice'
import { UploadProvider } from '@/context/UploadContext'
import { DriveLayout } from '@/layouts/DriveLayout'
import { ActivityLogPage } from '@/pages/ActivityLogPage'
import { AllFilesPage, FileBrowser } from '@/pages/AllFilesPage'
import { ApiManagementPage } from '@/pages/ApiManagementPage'
import { GoogleAuthPage } from '@/pages/GoogleAuthPage'
import { GoogleConnectedPage } from '@/pages/GoogleConnectedPage'
import { LoginPage } from '@/pages/LoginPage'
import { PublicFilePage } from '@/pages/PublicFilePage'
import { QuotaTrackerPage } from '@/pages/QuotaTrackerPage'
import { RegisterPage } from '@/pages/RegisterPage'
import { SearchResultsPage } from '@/pages/SearchResultsPage'
import { SharedPage } from '@/pages/SharedPage'
import { StarredPage } from '@/pages/StarredPage'
import { TrashPage } from '@/pages/TrashPage'

const SettingsPage = lazy(() =>
  import('@/pages/SettingsPage').then(({ SettingsPage }) => ({ default: SettingsPage })),
)
const GalleryPage = lazy(() =>
  import('@/pages/GalleryPage').then(({ GalleryPage }) => ({ default: GalleryPage })),
)

function renderOptionalRoute(route: { path: string; Component: ComponentType } | undefined) {
  return route === undefined ? null : <Route path={route.path} element={<route.Component />} />
}

function App() {
  return (
    <UploadProvider><ConnectionNoticeProvider>
      <Routes>
        <Route path="login" element={<LoginPage />} />
        <Route path="register" element={<RegisterPage />} />
        <Route path="google-auth" element={<GoogleAuthPage />} />
        <Route path="google-connected" element={<GoogleConnectedPage />} />
        <Route path="public/files/:token" element={<PublicFilePage />} />
        <Route path="public/files/:token/embed" element={<PublicFilePage embed />} />
        <Route element={<ProtectedRoute />}>
          <Route element={<Suspense fallback={<PageLoading />}><DriveLayout /></Suspense>}>
            <Route index element={<Navigate to="/all-files" replace />} />
            <Route path="search" element={<SearchResultsPage />} />
            <Route path="all-files" element={<AllFilesPage />} />
            <Route path="recent" element={<FileBrowser view="recent" />} />
            <Route path="gallery" element={<GalleryPage />} />
            {renderOptionalRoute(peopleRoute)}
            <Route path="quota" element={<QuotaTrackerPage />} />
            <Route path="shared" element={<SharedPage />} />
            <Route path="starred" element={<StarredPage />} />
            <Route path="trash" element={<TrashPage />} />
            <Route path="activity" element={<ActivityLogPage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="api" element={<ApiManagementPage />} />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/all-files" replace />} />
      </Routes>
    </ConnectionNoticeProvider></UploadProvider>
  )
}

export default App
