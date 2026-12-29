// Shared by the document reader and MCP.
export function headings(source: string) {
  const result = []
  // Skip fenced code and diagrams when collecting Markdown headings.
  let fence = ''
  for (const line of source.matchAll(/^([^\n]*)\n?/gm)) {
    const text = line[1].trimEnd()
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text)
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2]) fence = ''
      continue
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1]
      continue
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?$/.exec(text)
    if (!heading) continue
    result.push({
      level: heading[1].length,
      name: heading[2].trim(),
      start: line.index,
    })
  }
  return result
}

// The first matching heading includes its descendants up to the next peer or ancestor.
export function sectionRange(source: string, section: string) {
  const items = headings(source)
  const name = section.trim().toLowerCase()
  const item = items.find((h) => h.name.toLowerCase() === name)
  if (!item) return null
  const next = items.find((h) => h.start > item.start && h.level <= item.level)
  return { ...item, end: next?.start ?? source.length }
}
