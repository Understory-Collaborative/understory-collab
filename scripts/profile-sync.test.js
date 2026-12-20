// Tests for the profile Doc parsers. Run with: npm test
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findTpmType, takeLabel } from './profile-sync.js'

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
