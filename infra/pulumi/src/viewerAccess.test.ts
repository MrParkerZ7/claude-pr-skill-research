import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  FUNCTION_MAX_BYTES,
  parseCidr,
  parseCidrs,
  viewerAccessCode,
  type Cidr,
} from './viewerAccess.ts'

type Outcome = { statusCode?: number; statusDescription?: string } | { uri: string }

/** Runs the generated CloudFront Function, as CloudFront would, for one viewer address. */
function run(cidrs: Cidr[], ip: string): Outcome {
  const context = vm.createContext({})
  vm.runInContext(viewerAccessCode(cidrs), context)
  const handler = context.handler as (event: unknown) => Outcome
  return handler({ viewer: { ip }, request: { uri: '/index.html' } })
}

const allowed = (cidrs: Cidr[], ip: string): boolean => 'uri' in run(cidrs, ip)

describe('parseCidr', () => {
  it('reads a range into its network and mask', () => {
    expect(parseCidr('10.0.0.0/8')).toEqual({
      text: '10.0.0.0/8',
      network: 0x0a000000,
      mask: 0xff000000,
    })
    expect(parseCidr(' 203.0.113.7/32 ')).toEqual({
      text: '203.0.113.7/32',
      network: 0xcb007107,
      mask: 0xffffffff,
    })
    expect(parseCidr('0.0.0.0/0')).toEqual({ text: '0.0.0.0/0', network: 0, mask: 0 })
    expect(parseCidr('255.255.255.255/32').network).toBe(0xffffffff)
  })

  it.each([
    '203.0.113.7',
    '203.0.113/24',
    '203.0.113.256/32',
    '203.0.113.07/32',
    '2001:db8::/32',
    '203.0.113.7/33',
    '203.0.113.7/-1',
    'a.b.c.d/8',
    '',
  ])('refuses %j', (text) => {
    expect(() => parseCidr(text)).toThrow(/is not an IPv4 range/)
  })

  it('refuses a range with host bits set and names the one it probably meant', () => {
    expect(() => parseCidr('203.0.113.7/24')).toThrow(
      'allowedCidrs: "203.0.113.7/24" has host bits set; did you mean 203.0.113.0/24?',
    )
  })
})

describe('parseCidrs', () => {
  it.each([undefined, '', '   '])('refuses %j: the setting has no default', (value) => {
    expect(() => parseCidrs(value)).toThrow(/allowedCidrs is not set/)
  })

  it('reads a comma-separated list, skipping empty items', () => {
    expect(parseCidrs('203.0.113.7/32, 198.51.100.0/24,').map((cidr) => cidr.text)).toEqual([
      '203.0.113.7/32',
      '198.51.100.0/24',
    ])
  })

  it('reads a JSON list, as pulumi config set --path writes it', () => {
    expect(parseCidrs('["203.0.113.7/32"]').map((cidr) => cidr.text)).toEqual(['203.0.113.7/32'])
  })

  it('keeps one of each range', () => {
    expect(parseCidrs('203.0.113.7/32,203.0.113.7/32, 203.0.113.7/32')).toHaveLength(1)
  })

  it.each(['[{"a":1}]', '[1]', '["203.0.113.7/32", null]'])(
    'refuses %j: not a list of ranges',
    (value) => {
      expect(() => parseCidrs(value)).toThrow('allowedCidrs must be a list of IPv4 ranges')
    },
  )

  it('refuses a JSON list that does not parse', () => {
    expect(() => parseCidrs('["203.0.113.7/32"')).toThrow(
      'allowedCidrs starts as a JSON list but is not one: ["203.0.113.7/32"',
    )
  })

  it('reads a value that is not a list as one range, and refuses it as such', () => {
    expect(() => parseCidrs('{"a":1}')).toThrow('allowedCidrs: "{"a":1}" is not an IPv4 range')
  })

  it.each([',', '[]', '[" "]'])('refuses %j: no range named', (value) => {
    expect(() => parseCidrs(value)).toThrow('allowedCidrs names no range')
  })
})

describe('viewerAccessCode', () => {
  const office = parseCidrs('203.0.113.7/32,198.51.100.0/24')

  it('names the ranges in a comment', () => {
    expect(viewerAccessCode(office)).toContain('// 203.0.113.7/32 198.51.100.0/24\n')
  })

  it('lets in a viewer inside a range, edges included', () => {
    expect(allowed(office, '203.0.113.7')).toBe(true)
    expect(allowed(office, '198.51.100.0')).toBe(true)
    expect(allowed(office, '198.51.100.255')).toBe(true)
  })

  it('answers 403 to a viewer outside every range', () => {
    expect(run(office, '203.0.113.8')).toEqual({ statusCode: 403, statusDescription: 'Forbidden' })
    expect(allowed(office, '198.51.101.0')).toBe(false)
    expect(allowed(office, '198.51.99.255')).toBe(false)
  })

  it('compares the high addresses unsigned', () => {
    const high = parseCidrs('240.0.0.0/4')
    expect(allowed(high, '255.255.255.255')).toBe(true)
    expect(allowed(high, '239.255.255.255')).toBe(false)
  })

  it('lets everyone in with 0.0.0.0/0', () => {
    const everyone = parseCidrs('0.0.0.0/0')
    expect(allowed(everyone, '0.0.0.0')).toBe(true)
    expect(allowed(everyone, '255.255.255.255')).toBe(true)
  })

  it.each([
    '2001:db8::1',
    '203.0.113',
    '203.0.113.7.1',
    '203.0.113.256',
    '203.0.113.x',
    '203.0.113.',
  ])('refuses an address it cannot read: %j', (ip) => {
    expect(allowed(parseCidrs('0.0.0.0/0'), ip)).toBe(false)
  })
})

describe("viewerAccessCode's size", () => {
  const ranges = (count: number): Cidr[] =>
    parseCidrs(
      Array.from({ length: count }, (_, i) => `10.${Math.floor(i / 256)}.${i % 256}.0/24`).join(
        ',',
      ),
    )

  it('takes as many ranges as fit in a CloudFront Function', () => {
    const code = viewerAccessCode(ranges(150))
    expect(Buffer.byteLength(code)).toBeLessThanOrEqual(FUNCTION_MAX_BYTES)
  })

  it('refuses more ranges than fit', () => {
    expect(() => viewerAccessCode(ranges(400))).toThrow(
      'allowedCidrs: 400 ranges make a CloudFront Function over its 10240-byte limit; name fewer, wider ranges',
    )
  })
})
