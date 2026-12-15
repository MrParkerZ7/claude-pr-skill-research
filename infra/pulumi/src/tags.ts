/** The app's slug: the `project` tag and the first part of every `Name` tag. */
export const PROJECT = 'pr-skill-research'

/**
 * The tags every resource carries, set once on the provider as its default tags: `project` and `Environment` (the
 * stack) are the cost-allocation keys, and `managed-by` says where the resource comes from.
 */
export function commonTags(stack: string): Record<string, string> {
  return { project: PROJECT, Environment: stack, 'managed-by': 'pulumi' }
}

/** A resource's own tags: the piece of the app it belongs to, and `Name` as `<project>-<stack>-<component>[-<detail>]`. */
export function tags(stack: string, component: string, detail?: string): Record<string, string> {
  const name = [PROJECT, stack, component, ...(detail === undefined ? [] : [detail])].join('-')
  return { component, Name: name }
}
