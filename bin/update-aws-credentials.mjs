import { execFile } from 'child_process'
import { readFile, writeFile, cp } from 'fs/promises'
import { homedir } from 'os'
import { Interface } from 'readline'
import { createInterface } from 'readline/promises'
import { promisify } from 'util'

const vmHost = 'remotelinux1'

try {
  await main()
} catch (error) {
  console.error(error.message)
}

async function main() {
  const credentialsPath = `${homedir()}/.aws/credentials`
  // Created before any stdout output so raw mode is active before the paste
  // arrives; otherwise the terminal echoes the paste before we can hide it.
  const readline = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
  const fileContents = await readFile(credentialsPath, 'utf8')

  const originalFileLines = fileContents.split('\n')
  const profiles = originalFileLines
    .map((line, index) =>
      line.startsWith('[') && line.endsWith(']') && validCredentialsBlock(index, originalFileLines)
        ? { name: line.slice(1, -1), credentialsStart: index + 1 }
        : { name: '', credentialsStart: -1 }
    )
    .filter((x) => x.name)

  console.log(
    `Paste the following text here: [arn:aws:sts::...]\naws_access_key_id=...\naws_secret_access_key=...\naws_session_token=...\n\nDon't worry if you copy a bit too much from the top or bottom\n`
  )

  const stdinLines = await readFourLines(readline)

  console.log()

  const mapping = findMapping(stdinLines)
  const newProfileContents = parseProfileContents(mapping, stdinLines)
  const profile = profiles.find(({ name }) => name === mapping.project)

  if (!profile) throw new Error(`Profile ${mapping.project} not found`)

  const newFileLines = [...originalFileLines]
  newProfileContents.forEach((line, index) => (newFileLines[profile.credentialsStart + index] = line))

  await cp(credentialsPath, `${credentialsPath}.bak`)
  await writeFile(credentialsPath, newFileLines.join('\n'))
  console.log(`Updated ${credentialsPath}, backed up to ${credentialsPath}.bak`)

  await updateVmCredentials(mapping.project, newProfileContents)
}

/**
 * @param {string} profileName
 * @param {string[]} credentialLines
 */
async function updateVmCredentials(profileName, credentialLines) {
  const vmFileContents = await runOnVm('cat ~/.aws/credentials 2>/dev/null || true', '')
  const newVmFileLines = upsertProfile(vmFileContents.split('\n'), profileName, credentialLines)
  await runOnVm(
    'umask 077 && mkdir -p ~/.aws && cat > ~/.aws/credentials.tmp && mv ~/.aws/credentials.tmp ~/.aws/credentials',
    newVmFileLines.join('\n')
  )
  console.log(`Updated ${profileName} in ${vmHost}:~/.aws/credentials`)
}

/**
 * Secrets go through stdin, never the command line, so they don't show up in process listings.
 * @param {string} command
 * @param {string} input
 */
async function runOnVm(command, input) {
  const execution = promisify(execFile)('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', vmHost, command])
  execution.child.stdin.end(input)
  const { stdout } = await execution
  return stdout
}

/**
 * @param {string[]} fileLines
 * @param {string} profileName
 * @param {string[]} credentialLines
 */
function upsertProfile(fileLines, profileName, credentialLines) {
  const start = fileLines.indexOf(`[${profileName}]`)
  if (start === -1) return appendProfile(fileLines, profileName, credentialLines)

  const end = profileEnd(fileLines, start)
  const otherProfileLines = fileLines.slice(start + 1, end).filter((line) => !isCredentialLine(line))
  return [...fileLines.slice(0, start + 1), ...credentialLines, ...otherProfileLines, ...fileLines.slice(end)]
}

/**
 * @param {string[]} fileLines
 * @param {string} profileName
 * @param {string[]} credentialLines
 */
function appendProfile(fileLines, profileName, credentialLines) {
  const existingLines = fileLines.slice(0, fileLines.findLastIndex((line) => line.trim() !== '') + 1)
  const separator = existingLines.length ? [''] : []
  return [...existingLines, ...separator, `[${profileName}]`, ...credentialLines, '']
}

/**
 * @param {string[]} fileLines
 * @param {number} start
 */
function profileEnd(fileLines, start) {
  const nextProfile = fileLines.findIndex((line, index) => index > start && line.startsWith('['))
  return nextProfile === -1 ? fileLines.length : nextProfile
}

/**
 * @param {string} line
 */
function isCredentialLine(line) {
  return requiredStarts().some((requiredStart) => line.startsWith(requiredStart))
}

/**
 * @param {number} profileIndex
 * @param {string[]} fileLines
 */
function validCredentialsBlock(profileIndex, fileLines) {
  return requiredStarts().every((requiredStart, index) =>
    fileLines[profileIndex + 1 + index]?.startsWith(requiredStart)
  )
}

/**
 * @param {{ needle: string; project: string; }} mapping
 * @param {string[]} stdinLines
 */
function parseProfileContents(mapping, stdinLines) {
  const index = findProfileIndex(stdinLines, mapping)
  const values = stdinLines.slice(index + 1, index + 4)

  if (!requiredStarts().every((requiredStart, index) => values[index]?.startsWith(requiredStart))) {
    const expected = JSON.stringify(requiredStarts())
    const actual = JSON.stringify(values)
    throw new Error(`Unexpected format, credentials must start with ${expected}, but was ${actual}`)
  }

  return values
}

function requiredStarts() {
  return ['aws_access_key_id=', 'aws_secret_access_key=', 'aws_session_token=']
}

function findProfileIndex(stdinLines, mapping) {
  return stdinLines.findIndex((line) => line.includes(mapping.needle))
}

/**
 * @param {string[]} stdinLines
 */
function findMapping(stdinLines) {
  const mapping = mappings().find(({ needle }) => stdinLines.some((line) => line.includes(needle)))
  if (!mapping) {
    console.log('No mapping found in mappings', mappings())
    process.exit(1)
  }
  return mapping
}

function mappings() {
  return [
    { needle: 'sts::174252647481', project: 'trackops-dev' },
    { needle: 'sts::111790680327', project: 'trackops-prod' },
    { needle: 'sts::6050', project: 'portal' },
  ]
}

/**
 * @param {Interface} readline
 * @returns {Promise<string[]>}
 */
function readFourLines(readline) {
  readline.output = createMutedOutput(process.stdout)
  return new Promise((resolve) => {
    const lines = []
    readline.on('line', (line) => {
      lines.push(line)
      if (lines.length === 4) waitForRemainingInputAndResolve(resolve, readline, lines)
    })
  })
}

/**
 * Wraps stdout so readline's own echo of typed/pasted characters is
 * swallowed, only forwarding newlines so the cursor still advances. This
 * keeps credentials off the screen while pasting.
 * @param {NodeJS.WriteStream} output
 */
function createMutedOutput(output) {
  return new Proxy(output, {
    get(target, property) {
      if (property !== 'write') return bindIfFunction(Reflect.get(target, property), target)
      return (chunk) => (isNewline(chunk) ? target.write('\n') : true)
    },
  })
}

function isNewline(chunk) {
  const text = typeof chunk === 'string' ? chunk : chunk.toString()
  return text.includes('\n') || text.includes('\r')
}

function bindIfFunction(value, target) {
  return typeof value === 'function' ? value.bind(target) : value
}

/**
 * @param {{ (value: string[]): void; }} resolve
 * @param {Interface} readline
 * @param {string[]} lines
 */
function waitForRemainingInputAndResolve(resolve, readline, lines) {
  setTimeout(() => {
    readline.close()
    resolve(lines)
  }, 100)
}
