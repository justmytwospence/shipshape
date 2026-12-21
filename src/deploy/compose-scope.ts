import { dirname, isAbsolute, normalize, resolve } from 'node:path'
import { composeFileOfStack, overrideFor } from '../compose/files.ts'
import { isRootStack, projectName } from '../compose/topology.ts'
import { env } from '../env.ts'
import type { ContainerIdentity } from './probe.ts'

export interface ComposeScope {
  project: string
  cwd: string
  workingDir: string
  files: string[]
  /** The already-validated bytes, not a path Compose can resolve again. */
  input?: string
}

export type BoundComposeScope = ComposeScope & { input: string }

export function composeScope(stack: string, repo = env.repoDir): ComposeScope {
  const root = isRootStack(stack, repo)
  const file = composeFileOfStack(repo, root ? 'root' : stack)
  const override = overrideFor(repo, file)
  return {
    project: projectName(stack, repo),
    cwd: repo,
    workingDir: resolve(repo, dirname(file)),
    files: [file, ...(override ? [override] : [])],
  }
}

export function composeFiles(scope: ComposeScope): string[] {
  return scope.files.map((file) => resolve(scope.cwd, file))
}

export function containerComposeFiles(c: ContainerIdentity): string[] | null {
  // Compose records '-' for stdin. Only our bound input carries the source path
  // alongside that marker; arbitrary stdin or alternate file runs do not match.
  const files = (c.configFiles === '-' ? c.recoveryConfigFiles : c.configFiles)?.split(',')
  return files?.length && files.every(isAbsolute) ? files.map((file) => normalize(file)) : null
}

export function ownsContainer(scope: ComposeScope, service: string, c: ContainerIdentity): boolean {
  // Keep the directory exact; the file order matters too because later files override earlier ones.
  if (c.project !== scope.project || c.service !== service || c.oneOff || c.workingDir !== scope.workingDir)
    return false
  const files = containerComposeFiles(c)
  const expected = composeFiles(scope)
  return files?.length === expected.length && expected.every((file, i) => file === files[i])
}

export function composePrefix(scope: ComposeScope, pinProject: boolean): string[] {
  return [
    'compose',
    '--project-directory',
    scope.workingDir,
    ...(pinProject ? ['-p', scope.project] : []),
    ...(scope.input === undefined
      ? composeFiles(scope).flatMap((file) => ['-f', file])
      : ['--env-file', '/dev/null', '-f', '-']),
  ]
}

export function scopedArgs(args: string[], scope: ComposeScope): string[] {
  let verb = 1
  while (args[verb] === '-f') verb += 2
  const [command, ...rest] = args.slice(verb)
  if (scope.input !== undefined && command !== 'up') throw new Error('a bound recovery only permits Compose up')
  return [
    ...composePrefix(scope, true),
    command!,
    ...(scope.input === undefined ? [] : ['--pull', 'never', '--no-build']),
    ...rest,
  ]
}
