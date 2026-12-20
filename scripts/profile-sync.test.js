// Tests for the profile Doc parsers. Run with: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findTpmType, parseBio, takeLabel } from './profile-sync.js'
import { splitLinks, stripLinks } from '../src/lib/bioLinks.js'

// Lines as Docs exports them: bold labels, a blank line between each.
const DOC = [
  '**Slug:** Al-Hulaton (lowercase, with hyphens between words).',
  '',
  '**Full name:** ',
  '',
  '**Role:** **Co-founder, Understory Collaborative** Fractional CTO · Technical Product Manager',
  '',
  '**TPM type:** The Polymath.',
].join('\n')

test('takeLabel reads a filled label', () => {
  assert.equal(takeLabel('**Role:** Co-founder', 'role').value, 'Co-founder')
})

test('takeLabel leaves an empty label empty, not the next line', () => {
  const { value, markdown } = takeLabel(DOC, 'full name')
  assert.equal(value, '')
  assert.match(markdown, /\*\*Role:\*\*/)
})

test('takeLabel still reads the label after an empty one', () => {
  const afterName = takeLabel(DOC, 'full name').markdown
  assert.equal(
    takeLabel(afterName, 'role').value,
    'Co-founder, Understory Collaborative Fractional CTO · Technical Product Manager',
  )
})

test('takeLabel leaves an empty label empty with no blank line after it', () => {
  const { value } = takeLabel('Full name:\nRole: Co-founder', 'full name')
  assert.equal(value, '')
})

test('findTpmType matches a name, a bare name, or an id', () => {
  assert.equal(findTpmType('The Polymath')?.id, 'polymath')
  assert.equal(findTpmType('polymath')?.id, 'polymath')
})

test('findTpmType ignores ending punctuation', () => {
  assert.equal(findTpmType('The Polymath.')?.id, 'polymath')
  assert.equal(findTpmType(takeLabel(DOC, 'tpm type').value)?.id, 'polymath')
})

test('findTpmType returns null for an unknown type', () => {
  assert.equal(findTpmType('The Wizard'), null)
})

// A bio as Docs exports it: a link to a site page wrapped in Google's redirect, and an
// outside link whose address has underscores.
const BIO = [
  '## Bio',
  '',
  "That's where I met [Al Hulaton](https://www.google.com/url?q=https://understorycollab.com/about/al-hulaton&sa=D), who's now one of my co-founders.",
  '',
  'I wrote about it on [**my blog**](https://example.org/some_post_here).',
].join('\n')

test('parseBio keeps links, as site paths or full addresses', () => {
  assert.deepEqual(parseBio(BIO), [
    "That's where I met [Al Hulaton](/about/al-hulaton), who's now one of my co-founders.",
    'I wrote about it on [my blog](https://example.org/some_post_here).',
  ])
})

test('parseBio drops a link it cannot use and keeps its text', () => {
  assert.deepEqual(parseBio('## Bio\n\nSee [my notes](mailto:me@example.org) here.'), ['See my notes here.'])
})

test('splitLinks turns a paragraph into text and link parts', () => {
  assert.deepEqual(splitLinks('I met [Al](/about/al-hulaton) there.'), [
    { text: 'I met ' },
    { text: 'Al', href: '/about/al-hulaton' },
    { text: ' there.' },
  ])
  assert.deepEqual(splitLinks('No links.'), [{ text: 'No links.' }])
})

test('stripLinks keeps only the link text', () => {
  assert.equal(stripLinks('I met [Al](/about/al-hulaton) there.'), 'I met Al there.')
})
