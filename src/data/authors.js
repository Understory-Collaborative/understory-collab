// Blog authors and their profile pages at /about/<slug>.
//
// A post's `author` frontmatter (from the Doc's "Author:" line, or the Doc owner's
// name as a fallback) is matched against `name`, `slug`, and `aliases`, ignoring
// case, so the byline can link to the right profile. An author with no match still
// gets a plain-text byline.
//
// `draft: true` keeps a profile out of search (noindex) and shows a draft banner,
// the same way draft posts work, until the bio is written.
//
// Profiles come from two places. Most come from Google Drive: each person fills in a copy
// of the profile template Doc, and scripts/profile-sync.js writes them into
// team.generated.js. Any below are typed in by hand.
// When a person publishes a Drive profile with the same slug, it replaces their hand-entered
// one, which can then be deleted from this file.

import { DRIVE_PROFILES } from './team.generated.js'

// Partners who haven't filled in a Drive profile yet. Their bios come from what they said on
// Between the Seams. A Drive profile with the same slug replaces the entry here.
const partner = (slug, name, bio) => ({
  slug,
  name,
  role: 'Co-founder',
  aliases: [],
  elsewhere: [],
  bio,
  draft: false,
})

export const HAND_AUTHORS = [
  partner('al', 'Al', [
    'Al has about 37 years in tech. Half of it was in sales and marketing for technical and consulting firms, and half was hands-on, as a DevOps engineer, data engineer, IT manager, and director.',
    'His recent work includes moving a data warehouse to the cloud and an AI rollout at a large healthcare organization.',
  ]),
  partner('jess', 'Jess', [
    'Jess led an audit team handling HIPAA-protected medical records for law firms, then spent 13 years in education technology owning integrations: single sign-on, rostering, and connections into learning management systems.',
    'She built a rostering integration that connected to more than 100 student information systems in one year, and she helped cut 8 products on 6 platforms down to 4 on 3.',
  ]),
  partner('danielle', 'Danielle', [
    'Danielle is a service designer and design strategist. She looks at the whole structure of a problem or an organization to find where it can improve.',
    'For clients going through change, she maps who does what, when, where, and how.',
  ]),
  partner('louise', 'Louise', []),
]

// Every profile, published before drafts so bylines find the live one. A draft that
// would take a slug already live (someone redoing their page) previews at
// /about/<slug>-preview instead, so the live page stays up while they edit.
function mergeProfiles() {
  const published = DRIVE_PROFILES.filter((profile) => !profile.draft)
  const liveSlugs = new Set(published.map((profile) => profile.slug))
  const hand = HAND_AUTHORS.filter((author) => !liveSlugs.has(author.slug))
  for (const author of hand) if (!author.draft) liveSlugs.add(author.slug)
  const drafts = DRIVE_PROFILES.filter((profile) => profile.draft).map((profile) =>
    liveSlugs.has(profile.slug) ? { ...profile, slug: `${profile.slug}-preview` } : profile,
  )
  return [...published, ...hand, ...drafts]
}

export const AUTHORS = mergeProfiles()

export function findAuthor(name) {
  if (!name) return null
  const key = name.trim().toLowerCase()
  return (
    AUTHORS.find((author) =>
      [author.name, author.slug, ...author.aliases].some(
        (candidate) => candidate.toLowerCase() === key,
      ),
    ) || null
  )
}

export function getAuthorBySlug(slug) {
  return AUTHORS.find((author) => author.slug === slug) || null
}
