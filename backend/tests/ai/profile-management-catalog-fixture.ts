type CatalogRow = { id: string; task: string; modelId: string; modelRevision: string; spec: Record<string, unknown>; specDigest: string }

export function catalogFixture() {
  let rows: CatalogRow[] = []
  return {
    aiProfile: {
      createMany: async ({ data }: { data: CatalogRow[] }) => {
        rows = data.map(row => ({ ...row, spec: { ...row.spec, label: 'Stored fixture label' } }))
        return { count: rows.length }
      },
      findMany: async () => rows,
    },
  }
}
