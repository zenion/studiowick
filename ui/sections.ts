import type { Doc } from './context.tsx'

export type DocSection = { folder: string; title: string; index?: Doc; pages: Doc[] }

// Group pages by their actual folder. A team's own index names that section.
export function documentSections(docs: Doc[]): DocSection[] {
  const sections = new Map<string, DocSection>()
  for (const doc of docs) {
    const folder = doc.path.slice(0, doc.path.lastIndexOf('/'))
    let section = sections.get(folder)
    if (!section) {
      const title = folder === 'docs' ? 'Project' : folder.slice(5).replaceAll('/', ' / ').replaceAll('-', ' ')
      section = { folder, title, pages: [] }
      sections.set(folder, section)
    }
    if (doc.path === folder + '/index.md') {
      section.index = doc
      if (folder !== 'docs') section.title = doc.title
    } else section.pages.push(doc)
  }
  return [...sections.values()].sort((a, b) => a.folder.localeCompare(b.folder))
}
