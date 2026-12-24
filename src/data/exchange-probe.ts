import type { Issue, Snapshot } from './types'

export const probeDate = '2000-01-01'
export const probeSnapshot: Snapshot = {
  collectedAt: '2000-01-01T08:00:00.000Z',
  items: [{
    title: 'SFTP exchange probe',
    description: 'Synthetic data for the exchange test',
    link: 'https://example.invalid/ai-weekly-probe',
    pubDate: '2000-01-01T01:00:00.000Z',
    category: 'probe',
    source: 'probe',
  }],
  errors: [],
}

export const probeIssue: Issue = {
  number: 1,
  startDate: '1999-12-31T16:00:00.000Z',
  endDate: '2000-01-02T15:59:59.999Z',
  dateLabel: 'SFTP exchange probe',
  publishedAt: probeSnapshot.collectedAt,
  stats: { collected: 1, published: 1, sourceCount: 1, translated: false },
  sections: [{
    category: 'probe',
    items: [{
      ...probeSnapshot.items[0]!,
      titleZh: probeSnapshot.items[0]!.title,
      descriptionZh: probeSnapshot.items[0]!.description,
      formattedDate: probeDate,
      alsoReportedBy: [],
    }],
  }],
}
