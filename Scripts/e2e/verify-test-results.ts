// Fails a test run that passed without running the tests it should have.
// `bun test` and Playwright exit 0 when tests skip themselves (an unset
// environment variable, test.skip, test.todo) or when a file stops registering
// tests, so CI reads their JUnit report instead. bun leaves a file that throws
// while loading out of the report entirely: keep the runner's own exit status,
// and let the minimum catch the missing tests.
//
//   bun test --reporter=junit --reporter-outfile=<junit.xml>
//   bun Scripts/e2e/verify-test-results.ts --minimum <n> <junit.xml>
//
// The site's Playwright suite writes Site/test-results/junit.xml for the same
// check. A test that made no assertions passes whatever the code does, so a
// report that counts assertions (bun's does; Playwright's does not) fails on a
// test with none. Shared by every app (Scripts/SHARED_IOS_RELEASE.md).
import { readFile } from 'node:fs/promises'

function usage(message: string): never {
  console.error(`${message}\nUsage: bun Scripts/e2e/verify-test-results.ts --minimum <n> <junit.xml>`)
  process.exit(2)
}

function parseArguments(args: string[]) {
  let minimum: number | undefined
  let path: string | undefined
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '--minimum') {
      const value = args[++index]
      if (!value || !/^[1-9][0-9]*$/.test(value)) usage('--minimum needs a whole number above zero')
      minimum = Number(value)
    } else if (!argument.startsWith('-') && path === undefined) {
      path = argument
    } else {
      usage(`Unexpected argument ${argument}`)
    }
  }
  if (minimum === undefined) usage('--minimum is required')
  if (!path) usage('A JUnit report path is required')
  return { minimum, path }
}

const { minimum, path } = parseArguments(process.argv.slice(2))
let report: string
try {
  report = await readFile(path, 'utf8')
} catch {
  console.error(`::error::No JUnit report at ${path}; did the tests run?`)
  process.exit(1)
}

const root = report.match(/<testsuites\b([^>]*)>/)
if (!root) {
  console.error(`::error::${path} is not a JUnit report`)
  process.exit(1)
}
const attribute = (name: string) => Number(root[1].match(new RegExp(`\\b${name}="(\\d+)"`))?.[1] ?? NaN)
const declared = attribute('tests')
const cases = [...report.matchAll(/<testcase\b[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)]
const skipped = cases.filter((match) => /<skipped\b/.test(match[2] ?? '')).length
const failed = cases.filter((match) => /<(failure|error)\b/.test(match[2] ?? '')).length
const unasserted = cases
  .filter((match) => !/<skipped\b/.test(match[2] ?? '') && /\bassertions="0"/.test(match[0].slice(0, match[0].indexOf('>'))))
  .map((match) => match[0].match(/\bname="([^"]*)"/)?.[1] ?? '(unnamed)')
const passed = cases.length - skipped - failed

console.log(
  `${cases.length} tests: ${passed} passed, ${failed} failed, ${skipped} skipped ` +
    `(minimum ${minimum})`
)

const problems = [
  !Number.isFinite(declared) && 'the report does not declare a test count',
  Number.isFinite(declared) && declared !== cases.length &&
    `the report declares ${declared} tests but lists ${cases.length}`,
  attribute('failures') > 0 && failed === 0 && `the report declares ${attribute('failures')} failures`,
  attribute('errors') > 0 && `the report declares ${attribute('errors')} errors outside tests`,
  failed > 0 && `${failed} failed`,
  unasserted.length > 0 && `${unasserted.length} made no assertions: ${unasserted.join(', ')}`,
  skipped > 0 && `${skipped} skipped or todo`,
  cases.length < minimum && `only ${cases.length} ran, below the minimum of ${minimum}`
].filter(Boolean)

if (problems.length) {
  for (const problem of problems) console.error(`::error::Tests: ${problem}`)
  process.exit(1)
}
