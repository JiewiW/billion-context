import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'

// Git-source installs (`dsh plugin add github:Tyan66666/dsh-proactive-compaction#<ref>`,
// the form the plugin store shows) ship the repo verbatim: pnpm ≥10/11 blocks
// dependency build scripts by default (`allowBuilds`), and for a git-hosted
// package the approval key must contain the exact resolved commit hash
// (pnpm#12367), so the install can only work if the package carries its build
// output and runs NO build scripts. That is why `dist/` is committed (issue
// #92) — this test pins the two halves of that contract so a future edit
// cannot silently re-break git installs.
//
// Freshness (the committed dist actually matching the current source) is
// maintained by the dist-bot (`.github/workflows/dist-bot.yml`: rebuild and
// push fresh artifacts to main after every merge that can change the build
// output) and backstopped by the CI check (`git status --porcelain -- dist`,
// run daily on a schedule and on the bot's own commits — see ci.yml) —
// neither is expressible inside a unit test.

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
	main: string
	types: string
	exports: Record<string, { types?: string; import?: string } | string>
	files: string[]
	dsh: { bundle: { patch: string }; client?: { platform: string; inject: string[] } }
	scripts: Record<string, string>
}

test('the entry points and bundle patch resolve to committed files', () => {
	// The npm tarball ships exactly `files` (+ README/LICENSE/package.json);
	// committing the same paths makes a git clone install-equivalent to the
	// published package. If an entry point gains a path that is neither
	// committed nor built, one of these asserts names it.
	const dot = pkg.exports['.']
	const dotTargets = typeof dot === 'string' ? [dot] : [dot?.types, dot?.import]
	const targets = [pkg.main, pkg.types, ...dotTargets, pkg.dsh.bundle.patch].filter(
		(target): target is string => typeof target === 'string',
	)
	assert.ok(targets.length >= 4, 'package.json must declare main/types/exports and dsh.bundle.patch')
	for (const target of targets) {
		const path = new URL(`../${target}`, import.meta.url)
		assert.ok(existsSync(path), `committed artifact missing: ${target}`)
		assert.ok(statSync(path).size > 0, `committed artifact is empty: ${target}`)
	}
})

test('the web client bundle ships and is declared for the browser', () => {
	// The settings page's dsh-proactive-compaction tab lives in `client.js`, discovered
	// from `dsh.client` through `exports["./client"]`. A git install builds
	// nothing, so both the declaration and the committed file are load-bearing:
	// dropping either makes the tab silently disappear from Settings.
	const clientTarget = pkg.exports['./client']
	assert.equal(typeof clientTarget, 'string', 'exports["./client"] must point at the browser bundle')
	assert.equal(pkg.dsh.client?.platform, 'web', 'dsh.client.platform must be "web"')
	assert.ok(Array.isArray(pkg.dsh.client?.inject), 'dsh.client.inject must list the client services')
	const clientPath = String(clientTarget).replace(/^\.\//u, '')
	assert.ok(pkg.files.includes(clientPath), `files must ship ${clientPath}`)
	const source = readFileSync(new URL(`../${String(clientTarget)}`, import.meta.url), 'utf8')
	// The browser module table only accepts this registration shape, and the id
	// must equal the package name or the host cannot attribute the module.
	assert.match(source, /__ModuleLoader__\.load\(/u, 'client bundle must register through __ModuleLoader__')
	assert.match(source, /id: 'dsh-proactive-compaction'/u, 'client module id must equal the package name')
	assert.match(source, /settings\.section/u, 'client bundle must register the settings tab')
})

test('the committed bundle is the ACP engine (ESM, AcpCompactionEngine exported)', () => {
	const js = readFileSync(new URL(`../${pkg.main}`, import.meta.url), 'utf8')
	const dts = readFileSync(new URL(`../${pkg.types}`, import.meta.url), 'utf8')
	// A stale or wrong-file dist would still "exist"; pinning the exported
	// engine name catches a dist built from a different source tree.
	assert.match(dts, /AcpCompactionEngine/u, `dist types must export AcpCompactionEngine (${pkg.types})`)
	assert.match(js, /AcpCompactionEngine/u, `dist bundle must contain AcpCompactionEngine (${pkg.main})`)
})

test('the package defines zero build/lifecycle scripts', () => {
	// pnpm gates `prepare` on git-hosted packages and preinstall/install/
	// postinstall on ALL dependencies behind `allowBuilds`; adding any of
	// them turns every git-source (and potentially store) install into a
	// hard failure (`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`) that users can
	// only escape with a commit-hash key (pnpm#12367, pnpm#12294). The
	// committed dist makes build steps unnecessary — keep it that way.
	const forbidden = ['prepare', 'preprepare', 'postprepare', 'preinstall', 'install', 'postinstall']
	const present = forbidden.filter((script) => script in pkg.scripts)
	assert.deepEqual(present, [], `no lifecycle build scripts allowed (pnpm 11 blocks them on installs); found: ${present.join(', ')}`)
})
