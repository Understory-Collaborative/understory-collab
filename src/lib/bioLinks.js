// Links inside bio paragraphs. A bio paragraph is plain text that may carry links written
// as markdown, [text](url), with url a full http(s) address or a path on this site. The
// profile sync writes them that way from a person's Doc; the profile page turns them into
// links, and anywhere that needs plain text (meta descriptions, structured data) drops
// the markup and keeps the link text.

const LINK = /\[([^\]]+)\]\(((?:https?:\/\/|\/)[^)\s]*)\)/g

// The paragraph as a list of parts: { text } for plain text, { text, href } for a link.
export function splitLinks(paragraph) {
  const parts = []
  let last = 0
  for (const match of paragraph.matchAll(LINK)) {
    if (match.index > last) parts.push({ text: paragraph.slice(last, match.index) })
    parts.push({ text: match[1], href: match[2] })
    last = match.index + match[0].length
  }
  if (last < paragraph.length) parts.push({ text: paragraph.slice(last) })
  return parts
}

// The paragraph with each link replaced by its text.
export function stripLinks(paragraph) {
  return paragraph.replace(LINK, '$1')
}
