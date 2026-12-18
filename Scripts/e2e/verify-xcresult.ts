// Fails an Xcode test run that passed without running the tests it should
// have. xcodebuild exits 0 when a target, class or test plan silently drops
// tests, or when tests skip themselves, so CI reads the result bundle instead.
//
//   bun Scripts/e2e/verify-xcresult.ts --minimum <n> [--bundle <name>]... <path.xcresult>
//
// The minimum counts the whole run, so one target can drop to zero while
// another grows. Name each test bundle with --bundle to require that it ran
// and passed at least one test.
//
// Shared by every iOS app (Scripts/SHARED_IOS_CORE.md).
import { spawnSync } from 'node:child_process'

type Node = {
  name?: string
  nodeType?: string
  result?: string
  children?: Node[]
}

function usage(message: string): never {
  console.error(`${message}\nUsage: bun Scripts/e2e/verify-xcresult.ts --minimum <n> [--bundle <name>]... <path.xcresult>`)
  process.exit(2)
}

function parseArguments(args: string[]) {
  let minimum: number | undefined
  let path: string | undefined
  const bundles: string[] = []
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '--minimum') {
      const value = args[++index]
      if (!value || !/^[1-9][0-9]*$/.test(value)) usage('--minimum needs a whole number above zero')
      minimum = Number(value)
    } else if (argument === '--bundle') {
      const value = args[++index]
      if (!value || value.startsWith('-')) usage('--bundle needs a test bundle name')
      bundles.push(value)
    } else if (!argument.startsWith('-') && path === undefined) {
      path = argument
    } else {
      usage(`Unexpected argument ${argument}`)
    }
  }
  if (minimum === undefined) usage('--minimum is required')
  if (!path) usage('A result bundle path is required')
  return { minimum, path, bundles }
}

function xcresult(path: string, kind: 'summary' | 'tests') {
  const run = spawnSync('xcrun', ['xcresulttool', 'get', 'test-results', kind, '--path', path, '--compact'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024
  })
  if (run.status !== 0) {
    console.error(run.stderr || run.stdout)
    console.error(`::error::Could not read the test results in ${path}`)
    process.exit(1)
  }
  return JSON.parse(run.stdout)
}

const { minimum, path, bundles } = parseArguments(process.argv.slice(2))
const summary = xcresult(path, 'summary') as {
  result: string
  totalTestCount: number
  passedTests: number
  failedTests: number
  skippedTests: number
  expectedFailures: number
}
const tests = xcresult(path, 'tests') as { testNodes: Node[] }

// A test that only passed on a later attempt has Repetition children.
const retried: string[] = []
function walk(node: Node, trail: string[]) {
  const here = node.name ? [...trail, node.name] : trail
  if (node.nodeType === 'Test Case' && node.children?.some((child) => child.nodeType === 'Repetition'))
    retried.push(here.join('/'))
  for (const child of node.children ?? []) walk(child, here)
}
for (const node of tests.testNodes) walk(node, [])

// Passed test cases in each test bundle, by bundle name.
const passedByBundle = new Map<string, number>()
function countBundle(node: Node, bundle?: string) {
  const isBundle = node.nodeType === 'Unit test bundle' || node.nodeType === 'UI test bundle'
  const inside = isBundle ? node.name : bundle
  if (isBundle && inside && !passedByBundle.has(inside)) passedByBundle.set(inside, 0)
  if (inside && node.nodeType === 'Test Case' && node.result === 'Passed')
    passedByBundle.set(inside, (passedByBundle.get(inside) ?? 0) + 1)
  for (const child of node.children ?? []) countBundle(child, inside)
}
for (const node of tests.testNodes) countBundle(node)
const emptyBundles = bundles.filter((bundle) => !passedByBundle.get(bundle))

console.log(
  `${summary.totalTestCount} tests: ${summary.passedTests} passed, ${summary.failedTests} failed, ` +
    `${summary.skippedTests} skipped, ${summary.expectedFailures} expected failures, ` +
    `${retried.length} retried (minimum ${minimum}, result ${summary.result})`
)

const problems = [
  summary.result !== 'Passed' && `the run result is ${summary.result}`,
  summary.failedTests > 0 && `${summary.failedTests} failed`,
  summary.skippedTests > 0 && `${summary.skippedTests} skipped`,
  summary.expectedFailures > 0 && `${summary.expectedFailures} expected failures`,
  retried.length > 0 && `${retried.length} needed a retry: ${retried.join(', ')}`,
  summary.passedTests !== summary.totalTestCount &&
    `${summary.totalTestCount - summary.passedTests} of ${summary.totalTestCount} did not pass`,
  summary.totalTestCount < minimum && `only ${summary.totalTestCount} ran, below the minimum of ${minimum}`,
  emptyBundles.length > 0 &&
    `no passing tests in ${emptyBundles.join(', ')} (bundles that ran: ${[...passedByBundle.keys()].join(', ') || 'none'})`
].filter(Boolean)

if (problems.length) {
  for (const problem of problems) console.error(`::error::Tests: ${problem}`)
  process.exit(1)
}
