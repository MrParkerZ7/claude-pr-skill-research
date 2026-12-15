// The Pulumi program's entry: read the settings, find the builds, declare the stack and export its outputs.
// Everything it calls is tested; this file only wires the real config and paths in (it is left out of coverage).
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as pulumi from '@pulumi/pulumi'
import { apiArtifact, webFiles } from './src/files.ts'
import { readSettings } from './src/settings.ts'
import { createStack } from './src/stack.ts'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const settings = readSettings(
  new pulumi.Config(),
  new pulumi.Config('aws'),
  pulumi.getStack(),
  repoRoot,
)
const outputs = createStack(settings, webFiles(settings.webDist), apiArtifact(settings.apiJar))

export const url = outputs.url
export const distributionId = outputs.distributionId
export const apiInstanceId = outputs.apiInstanceId
export const apiOrigin = outputs.apiOrigin
export const webBucket = outputs.webBucket
export const artifactBucket = outputs.artifactBucket
