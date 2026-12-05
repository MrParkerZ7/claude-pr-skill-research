import { describe, expect, it } from 'vitest'
import { PROJECT, commonTags, tags } from './tags.ts'

describe('commonTags', () => {
  it('carries the cost-allocation keys and the provenance', () => {
    expect(commonTags('dev')).toEqual({
      project: PROJECT,
      Environment: 'dev',
      'managed-by': 'pulumi',
    })
  })
})

describe('tags', () => {
  it('names the component, and the resource as <project>-<stack>-<component>', () => {
    expect(tags('dev', 'api')).toEqual({ component: 'api', Name: 'pr-skill-research-dev-api' })
  })

  it('adds a detail to the name when given', () => {
    expect(tags('uat', 'network', 'public')).toEqual({
      component: 'network',
      Name: 'pr-skill-research-uat-network-public',
    })
  })
})
