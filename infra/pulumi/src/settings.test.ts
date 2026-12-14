import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BUDGET_USD,
  DEFAULT_INSTANCE_TYPE,
  DEFAULT_PRICE_CLASS,
  archOf,
  isBurstable,
  parseAccountIds,
  parseBudget,
  readSettings,
  type ConfigSource,
} from './settings.ts'

const root = path.resolve('repo-root')
const config = (values: Record<string, string>): ConfigSource => ({ get: (key) => values[key] })
const aws = (values: Record<string, string> = {}): ConfigSource =>
  config({ region: 'ap-southeast-1', allowedAccountIds: '123456789012', ...values })
const minimal = config({ allowedCidrs: '203.0.113.7/32' })

describe('archOf', () => {
  it.each([
    't4g.micro',
    'm7g.large',
    'c6gn.xlarge',
    'm6gd.large',
    'x2gd.medium',
    'im4gn.large',
    'g5g.xlarge',
    'a1.large',
  ])('%s is arm64 (Graviton)', (type) => expect(archOf(type)).toBe('arm64'))

  it.each(['t3.micro', 'm7i.large', 'c7a.large', 'g4dn.xlarge', 'inf2.xlarge', 'm5'])(
    '%s is x86_64',
    (type) => expect(archOf(type)).toBe('x86_64'),
  )
})

describe('isBurstable', () => {
  it('is true for a T family type only', () => {
    expect(isBurstable('t4g.micro')).toBe(true)
    expect(isBurstable('t3a.small')).toBe(true)
    expect(isBurstable('m7g.medium')).toBe(false)
    expect(isBurstable('trn1.2xlarge')).toBe(false)
  })
})

describe('parseAccountIds', () => {
  it('reads one id, a comma-separated list or a JSON list, once each', () => {
    expect(parseAccountIds('123456789012')).toEqual(['123456789012'])
    expect(parseAccountIds('123456789012, 210987654321,123456789012')).toEqual([
      '123456789012',
      '210987654321',
    ])
    expect(parseAccountIds('["012345678901"]')).toEqual(['012345678901'])
    expect(parseAccountIds('[123456789012]')).toEqual(['123456789012'])
  })

  it.each([undefined, '', ' , ', '[]'])('refuses %j: the stack must name its account', (value) => {
    expect(() => parseAccountIds(value)).toThrow(
      'aws:allowedAccountIds is not set: name the account this stack deploys to (pulumi config set aws:allowedAccountIds 123456789012)',
    )
  })

  it.each(['12345678901', '1234567890123', 'acct-123', '1234 5678 9012'])(
    'refuses %j: not a 12-digit id',
    (value) => {
      expect(() => parseAccountIds(value)).toThrow(/is not a 12-digit account id/)
    },
  )

  it('refuses a JSON list that does not parse, or holds something else', () => {
    expect(() => parseAccountIds('["123456789012"')).toThrow(
      'aws:allowedAccountIds starts as a JSON list but is not one',
    )
    expect(() => parseAccountIds('[{"id":1}]')).toThrow('aws:allowedAccountIds must be a list')
  })
})

describe('parseBudget', () => {
  it('is off with no e-mail', () => {
    expect(parseBudget(undefined, undefined)).toBeUndefined()
    expect(parseBudget('  ', undefined)).toBeUndefined()
  })

  it('takes the default limit, or the one named', () => {
    expect(parseBudget(' owner@example.com ', undefined)).toEqual({
      email: 'owner@example.com',
      monthlyUsd: DEFAULT_BUDGET_USD,
    })
    expect(parseBudget('owner@example.com', '12.5')).toEqual({
      email: 'owner@example.com',
      monthlyUsd: 12.5,
    })
  })

  it('refuses a limit with no one to tell', () => {
    expect(() => parseBudget(undefined, '10')).toThrow(
      'budgetUsd is set but budgetEmail is not: the budget needs someone to tell',
    )
  })

  it.each(['owner', 'owner@example', 'a b@example.com'])('refuses the e-mail %j', (email) => {
    expect(() => parseBudget(email, undefined)).toThrow(/is not an e-mail address/)
  })

  it.each(['0', '-5', 'ten', 'Infinity', ''])('refuses the limit %j', (usd) => {
    expect(() => parseBudget('owner@example.com', usd)).toThrow(/is not a positive amount/)
  })
})

describe('readSettings', () => {
  it('takes the defaults, with the builds found from the repository root', () => {
    expect(readSettings(minimal, aws(), 'dev', root)).toEqual({
      stack: 'dev',
      region: 'ap-southeast-1',
      profile: undefined,
      accountIds: ['123456789012'],
      allowedCidrs: [{ text: '203.0.113.7/32', network: 0xcb007107, mask: 0xffffffff }],
      instanceType: DEFAULT_INSTANCE_TYPE,
      arch: 'arm64',
      priceClass: DEFAULT_PRICE_CLASS,
      budget: undefined,
      apiJar: path.join(root, 'api', 'build', 'libs', 'api.jar'),
      webDist: path.join(root, 'web', 'dist'),
    })
  })

  it('takes every setting the stack names', () => {
    const settings = readSettings(
      config({
        allowedCidrs: '0.0.0.0/0',
        instanceType: 'm7i.large',
        priceClass: 'PriceClass_All',
        budgetEmail: 'owner@example.com',
        budgetUsd: '40',
        apiJar: 'out/app.jar',
        webDist: path.resolve('elsewhere'),
      }),
      aws({ region: 'eu-west-1', profile: 'research' }),
      'uat',
      root,
    )
    expect(settings).toMatchObject({
      stack: 'uat',
      region: 'eu-west-1',
      profile: 'research',
      instanceType: 'm7i.large',
      arch: 'x86_64',
      priceClass: 'PriceClass_All',
      budget: { email: 'owner@example.com', monthlyUsd: 40 },
      apiJar: path.join(root, 'out', 'app.jar'),
      webDist: path.resolve('elsewhere'),
    })
  })

  it('reads an empty profile as none', () => {
    expect(readSettings(minimal, aws({ profile: '' }), 'dev', root).profile).toBeUndefined()
  })

  it.each([undefined, ''])('refuses a stack with no region (%j)', (region) => {
    const values: Record<string, string> = { allowedAccountIds: '123456789012' }
    if (region !== undefined) values.region = region
    expect(() => readSettings(minimal, config(values), 'dev', root)).toThrow(
      'aws:region is not set: pulumi config set aws:region ap-southeast-1',
    )
  })

  it('refuses a stack with no account', () => {
    expect(() => readSettings(minimal, config({ region: 'ap-southeast-1' }), 'dev', root)).toThrow(
      /aws:allowedAccountIds is not set/,
    )
  })

  it.each(['t4g', 'T4G.MICRO', 't4g.micro; rm -rf /', ''])(
    'refuses the instance type %j',
    (instanceType) => {
      expect(() =>
        readSettings(config({ allowedCidrs: '0.0.0.0/0', instanceType }), aws(), 'dev', root),
      ).toThrow(/is not an EC2 instance type/)
    },
  )

  it('refuses a price class CloudFront does not have', () => {
    expect(() =>
      readSettings(
        config({ allowedCidrs: '0.0.0.0/0', priceClass: 'PriceClass_50' }),
        aws(),
        'dev',
        root,
      ),
    ).toThrow(
      'priceClass "PriceClass_50" is not one of PriceClass_100, PriceClass_200, PriceClass_All',
    )
  })

  it('refuses a stack with no allowed ranges', () => {
    expect(() => readSettings(config({}), aws(), 'dev', root)).toThrow(/allowedCidrs is not set/)
  })
})
