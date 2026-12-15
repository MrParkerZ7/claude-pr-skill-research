import path from 'node:path'
import { parseCidrs, type Cidr } from './viewerAccess.ts'

export const PRICE_CLASSES = ['PriceClass_100', 'PriceClass_200', 'PriceClass_All'] as const
export type PriceClass = (typeof PRICE_CLASSES)[number]

/** A monthly cost budget on the stack's `project` tag, with an e-mail at 80% spent and at 100% forecast. */
export type Budget = { email: string; monthlyUsd: number }

/** Everything the stack is built from, read and checked before any resource is declared. */
export type Settings = {
  stack: string
  region: string
  /** The AWS profile the provider signs in with; none means the default credential chain (`AWS_PROFILE` included). */
  profile: string | undefined
  /** The only AWS accounts the provider may act in: a wrong profile stops the run instead of deploying elsewhere. */
  accountIds: string[]
  allowedCidrs: Cidr[]
  instanceType: string
  arch: 'arm64' | 'x86_64'
  priceClass: PriceClass
  budget: Budget | undefined
  /** The API's boot jar, as `./gradlew :api:bootJar` writes it. */
  apiJar: string
  /** The web app's production build, as `pnpm --dir web run build` writes it. */
  webDist: string
}

/** What the settings are read from: a config namespace (`pulumi.Config` has this shape). */
export type ConfigSource = { get(key: string): string | undefined }

export const DEFAULT_INSTANCE_TYPE = 't4g.micro'
export const DEFAULT_PRICE_CLASS: PriceClass = 'PriceClass_200'
export const DEFAULT_BUDGET_USD = 25

/**
 * The CPU architecture of an EC2 instance type: Graviton families (`t4g`, `m7g`, `c6gn`, `x2gd`, `a1` …) are
 * `arm64`, everything else `x86_64`. It picks the Amazon Linux AMI.
 */
export function archOf(instanceType: string): 'arm64' | 'x86_64' {
  const family = instanceType.split('.')[0] as string
  return /^(a1|[a-z]+\d+g[a-z]*)$/.test(family) ? 'arm64' : 'x86_64'
}

/** A burstable (T family) instance type, which takes a CPU credit setting. */
export function isBurstable(instanceType: string): boolean {
  return /^t\d/.test(instanceType)
}

/** A list setting: a JSON list (what `pulumi config set --path` writes) or a comma-separated one. */
function listOf(key: string, value: string): string[] {
  let items: unknown = value.split(',')
  if (value.trim().startsWith('[')) {
    try {
      items = JSON.parse(value)
    } catch {
      throw new Error(`${key} starts as a JSON list but is not one: ${value}`)
    }
  }
  const list = items as unknown[]
  if (!list.every((item) => typeof item === 'string' || typeof item === 'number')) {
    throw new Error(`${key} must be a list`)
  }
  return list.map((item) => String(item).trim()).filter((item) => item !== '')
}

/**
 * Reads `aws:allowedAccountIds`, which this stack requires: the 12-digit ids of the accounts it may deploy to. The
 * provider refuses any other account, so a profile that points at the wrong one fails before anything is read there.
 */
export function parseAccountIds(value: string | undefined): string[] {
  const ids = value === undefined ? [] : listOf('aws:allowedAccountIds', value)
  if (ids.length === 0) {
    throw new Error(
      'aws:allowedAccountIds is not set: name the account this stack deploys to (pulumi config set aws:allowedAccountIds 123456789012)',
    )
  }
  for (const id of ids) {
    if (!/^\d{12}$/.test(id))
      throw new Error(`aws:allowedAccountIds: "${id}" is not a 12-digit account id`)
  }
  return [...new Set(ids)]
}

/** Reads the optional budget: `budgetEmail` turns it on, `budgetUsd` (default 25) sets the monthly limit. */
export function parseBudget(
  email: string | undefined,
  usd: string | undefined,
): Budget | undefined {
  if (email === undefined || email.trim() === '') {
    if (usd !== undefined)
      throw new Error('budgetUsd is set but budgetEmail is not: the budget needs someone to tell')
    return undefined
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    throw new Error(`budgetEmail "${email}" is not an e-mail address`)
  }
  const monthlyUsd = usd === undefined ? DEFAULT_BUDGET_USD : Number(usd)
  if (!(Number.isFinite(monthlyUsd) && monthlyUsd > 0)) {
    throw new Error(`budgetUsd "${usd}" is not a positive amount`)
  }
  return { email: email.trim(), monthlyUsd }
}

/**
 * Reads the stack's settings from its own namespace (`config`) and the `aws` one (`awsConfig`). `allowedCidrs` and
 * `aws:allowedAccountIds` have no default: the site is reachable only from the ranges the owner names, and deploys only
 * to the account the owner names. The jar and the web build are found from the repository root unless `apiJar` or
 * `webDist` names them.
 */
export function readSettings(
  config: ConfigSource,
  awsConfig: ConfigSource,
  stack: string,
  repoRoot: string,
): Settings {
  const region = awsConfig.get('region')
  if (region === undefined || region === '') {
    throw new Error('aws:region is not set: pulumi config set aws:region ap-southeast-1')
  }
  const instanceType = config.get('instanceType') ?? DEFAULT_INSTANCE_TYPE
  if (!/^[a-z][a-z0-9-]*\.[a-z0-9]+$/.test(instanceType)) {
    throw new Error(`instanceType "${instanceType}" is not an EC2 instance type such as t4g.micro`)
  }
  const priceClass = config.get('priceClass') ?? DEFAULT_PRICE_CLASS
  if (!(PRICE_CLASSES as readonly string[]).includes(priceClass)) {
    throw new Error(`priceClass "${priceClass}" is not one of ${PRICE_CLASSES.join(', ')}`)
  }
  const profile = awsConfig.get('profile')
  return {
    stack,
    region,
    profile: profile === '' ? undefined : profile,
    accountIds: parseAccountIds(awsConfig.get('allowedAccountIds')),
    allowedCidrs: parseCidrs(config.get('allowedCidrs')),
    instanceType,
    arch: archOf(instanceType),
    priceClass: priceClass as PriceClass,
    budget: parseBudget(config.get('budgetEmail'), config.get('budgetUsd')),
    apiJar: path.resolve(repoRoot, config.get('apiJar') ?? 'api/build/libs/api.jar'),
    webDist: path.resolve(repoRoot, config.get('webDist') ?? 'web/dist'),
  }
}
