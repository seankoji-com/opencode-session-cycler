import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { stripVTControlCharacters } from "node:util"
import { fileURLToPath } from "node:url"

const verifier = fileURLToPath(new URL("../scripts/verify-package.mjs", import.meta.url))
function verify(overrides: Record<string, unknown> = {}, content = "export default {}", tag = "") {
  const dir = mkdtempSync(join(tmpdir(), "package-contract-"))
  try {
    mkdirSync(join(dir, "dist"))
    mkdirSync(join(dir, "src"))
    mkdirSync(join(dir, "lib"))
    writeFileSync(join(dir, "lib/extra.js"), "export default {}")
    writeFileSync(join(dir, "dist/index.js"), content)
    writeFileSync(join(dir, "src/private.ts"), "source must not ship")
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      name: "package-contract-fixture", version: "1.2.3", main: "./dist/index.js", files: ["dist"], ...overrides,
    }))
    const env: NodeJS.ProcessEnv = {
      ...process.env, RELEASE_TAG: tag, npm_config_cache: join(dir, "npm-cache"), NO_COLOR: "1",
    }
    delete env.FORCE_COLOR
    return spawnSync(process.execPath, [verifier], {
      cwd: dir, encoding: "utf8",
      env, timeout: 30_000,
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

type VerifierResult = {
  error?: NodeJS.ErrnoException
  signal: string | null
  status: number | null
  stderr: string | null
}

function checkVerifier(result: VerifierResult, expectedError?: string) {
  const { error, signal, status, stderr } = result
  if (error) throw new Error(`Verifier spawn failed: ${error.code ?? error.message}`)
  if (signal) throw new Error(`Verifier terminated by ${signal}`)
  const expectedStatus = expectedError === undefined ? 0 : 1
  if (status !== expectedStatus) throw new Error(`Expected verifier exit ${expectedStatus}, got ${status}`)
  if (expectedError === undefined) return

  // Match the exception itself, never a source excerpt or a partial path.
  const errors = stripVTControlCharacters(stderr ?? "").split(/\r?\n/).filter((line) => /^[Ee]rror: /.test(line))
  if (errors.length !== 1 || (errors[0] !== `error: ${expectedError}` && errors[0] !== `Error: ${expectedError}`)) {
    throw new Error(`Expected verifier error: ${expectedError}`)
  }
}

describe("verifier result", () => {
  const message = "Package entry is missing or empty: ./dist/missing.js"
  const failure = { status: 1, signal: null, stderr: `error: ${message}\n` }

  test("accepts exact Bun and Node diagnostics with surrounding output", () => {
    checkVerifier(failure, message)
    checkVerifier({ ...failure, stderr: `npm notice\r\nError: ${message}\r\n    at verify\r\n` }, message)
    checkVerifier({ ...failure, stderr: `\x1b[31merror:\x1b[0m ${message}` }, message)
  })

  test("rejects failed launches, signals and unexpected exit codes", () => {
    const blocked = { error: Object.assign(new Error("denied"), { code: "EPERM" }), status: null, signal: null, stderr: null }
    expect(() => checkVerifier(blocked, message)).toThrow("EPERM")
    expect(() => checkVerifier(blocked)).toThrow("EPERM")
    expect(() => checkVerifier({ ...failure, signal: "SIGTERM" }, message)).toThrow("SIGTERM")
    for (const status of [null, 0, 2]) {
      expect(() => checkVerifier({ ...failure, status }, message)).toThrow("Expected verifier exit")
    }
  })

  test("rejects missing, unrelated, ambiguous and partial diagnostics", () => {
    for (const stderr of [
      null, "", "error: npm failed", `  error: ${message}`, `throw new Error("${message}")`,
      `error: ${message}.map`, `error: npm failed\nerror: ${message}`,
    ]) {
      expect(() => checkVerifier({ ...failure, stderr }, message)).toThrow("Expected verifier error")
    }
  })
})

describe("published package contract", () => {
  test("accepts a nonempty packed entry and matching tag", () => {
    checkVerifier(verify({}, undefined, "v1.2.3"))
  })
  test("rejects a declared entry missing from the package", () => {
    checkVerifier(verify({ main: "./dist/missing.js" }), "Package entry is missing or empty: ./dist/missing.js")
  })
  test("rejects files that exclude an exported chunk", () => {
    checkVerifier(verify({ exports: { "./extra": "./lib/extra.js" } }), "Package entry is missing or empty: ./lib/extra.js")
  })
  test("rejects empty entry points", () => {
    checkVerifier(verify({}, ""), "Package entry is missing or empty: ./dist/index.js")
  })
  test("rejects unintended source files", () => {
    checkVerifier(verify({ files: ["dist", "src"] }), "Unexpected packed file: src/private.ts")
  })
  test("rejects missing export targets", () => {
    checkVerifier(verify({ exports: { "./tui": "./dist/missing.js" } }), "Package entry is missing or empty: ./dist/missing.js")
  })
  test("rejects tag and package version mismatches", () => {
    checkVerifier(verify({}, undefined, "v9.9.9"), "Release tag does not match package.json version")
  })
  test("release performs package validation before remote writes", () => {
    const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8")
    const validation = release.indexOf("run: bun run build:verify")
    expect(validation).toBeGreaterThan(0)
    expect(release.indexOf("npm install -g npm@11.5.1")).toBeLessThan(validation)
    expect(release.indexOf("git push --atomic")).toBeGreaterThan(validation)
    expect(release.indexOf("run: npm publish")).toBeGreaterThan(validation)
    expect(release).toContain("RELEASE_TAG:")
    expect(release).not.toContain("npm@latest")
  })
})
