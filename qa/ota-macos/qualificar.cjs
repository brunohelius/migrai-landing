'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')

const root = process.env.QA_ROOT
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.GITHUB_REPOSITORY, 'brunohelius/migrai-landing')
assert.ok(root.startsWith(process.env.RUNNER_TEMP + '/migrai-ota.'))
const { _electron } = require(path.join(root, 'driver/package'))
const bundle = '/Applications/MIGRAI Desktop.app'
const executable = path.join(bundle, 'Contents/MacOS/MIGRAI Desktop')
const official = 'https://desktop.apps.migrai.com.br/updates/darwin/arm64/'
const initialVersion = process.env.QA_INITIAL_VERSION
assert.ok(['1.0.4', '1.0.16', '1.0.17'].includes(initialVersion))
const finalVersion = '1.0.18'
const archive = 'Migrai-' + finalVersion + '-mac-arm64.zip'
const files = ['latest-mac.yml', archive, archive + '.blockmap']
const served = new Set()

// Only the three sealed release files are reachable in this disposable test.
const feed = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname.slice(1)
  if (!files.includes(name) || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404).end()
    return
  }
  const source = path.join(root, 'feed', name)
  const size = fs.statSync(source).size
  const match = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
  const start = match ? Number(match[1]) : 0
  const end = match && match[2] ? Number(match[2]) : size - 1
  if (start > end || end >= size) {
    res.writeHead(416).end()
    return
  }
  const headers = { 'content-length': end - start + 1, 'accept-ranges': 'bytes',
    'content-type': name.endsWith('.yml') ? 'text/yaml' : 'application/octet-stream' }
  if (match) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + size
  res.writeHead(match ? 206 : 200, headers)
  if (req.method === 'HEAD') return res.end()
  served.add(name)
  fs.createReadStream(source, { start, end }).pipe(res)
})

function runningAppPids() {
  const rows = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' })
  return rows.trim().split('\n').map(row => row.trim().match(/^(\d+) (.*)$/))
    .filter(row => row && (row[2] === executable || row[2].startsWith(executable + ' ')))
    .map(row => Number(row[1]))
}

const initialCommits = {
  '1.0.4':'b0d6bdffbfe2683c5516f9bfeae00ae90f16dcab',
  '1.0.16':'ffa6e5359f796ed92fa61d526e8e11094fb8b119',
  '1.0.17':'33f274278e631237c97b9f5e3098997cedf0f771'
}
const finalCommit = 'a65a0164658fcab0a0c50b496abf12f7e0100442'

async function checkGateway(page, expectedCommit, policyDirectory) {
  const health = await page.evaluate(async () => {
    const desktop = window.hermesDesktop
    if ((await desktop.probeLocalBackend()).bootstrapNeeded) await desktop.continueBootstrapLocal()
    const connection = await desktop.getConnection(null, { wake:true })
    const status = await desktop.api({ path:'/api/health' })
    const origin = new URL(connection.baseUrl)
    if (connection.mode !== 'local' || !['127.0.0.1','localhost','[::1]'].includes(origin.hostname)) {
      throw new Error('Esperado gateway de QA local')
    }
    return { ok:status.ok, commit:status.commit, port:origin.port }
  })
  assert.equal(health.ok, true)
  assert.equal(health.commit, expectedCommit)
  assert.match(health.port, /^[0-9]+$/)
  const pids = execFileSync('/usr/sbin/lsof',
    ['-nP','-a','-t','-iTCP:' + health.port,'-sTCP:LISTEN'],{ encoding:'utf8' })
    .trim().split(/\s+/)
  assert.ok(pids.length && pids.every(pid => /^[0-9]+$/.test(pid)))
  if (policyDirectory === null) {
    console.log('Gateway do cliente anterior à Conta MIGRAI confirmado', JSON.stringify({ commit:health.commit, pids }))
    return
  }
  for (const pid of pids) execFileSync('python3', [path.join(__dirname,'comprovar-politica.py'),pid,policyDirectory])
  for (const file of ['.env','config.yaml']) {
    const stat = fs.lstatSync(path.join(policyDirectory, file))
    assert.ok(stat.isFile())
    assert.equal(stat.mode & 0o777, 0o444)
  }
  console.log('Gateway local confirmado', JSON.stringify({ commit:health.commit, pids, politicaSomenteLeitura:true }))
}

async function readyWindow(app) {
  for (let attempt = 0; attempt < 120; attempt++) {
    for (const window of app.windows()) {
      const ready = await window.evaluate(() => Boolean(window.hermesDesktop?.updates?.check &&
        window.hermesDesktop?.quickEntry?.getSettings && document.body?.innerText?.trim())).catch(() => false)
      if (ready) return window
    }
    await delay(1000)
  }
  throw new Error('A janela de preferências do Desktop não iniciou')
}

async function confirmProfile(env, originalProfile, desired) {
  // The new process has already launched on its own. Ask it to quit through
  // macOS, then open the actual signed bundle and read its persisted settings.
  execFileSync('/usr/bin/osascript', ['-e', 'tell application id "br.com.migrai.desktop" to quit'])
  for (let i = 0; i < 60 && runningAppPids().length; i++) await delay(1000)
  assert.equal(runningAppPids().length, 0)
  const reopened = await _electron.launch({executablePath: executable, env, timeout: 180000})
  try {
    const identity = await reopened.evaluate(({app}) => [app.getVersion(), app.getPath('userData')])
    assert.deepEqual(identity, [finalVersion, originalProfile])
    const page = await readyWindow(reopened)
    const rootPolicy = path.join(originalProfile,'migrai-portal-policy')
    // Starting the normal connection may materialize the policy for the first time.
    await page.evaluate(() => window.hermesDesktop.getConnection(null, { wake:true }).then(() => true))
    const versions = fs.readdirSync(rootPolicy).filter(name => /^[a-f0-9]{64}$/.test(name))
    assert.equal(versions.length, 1)
    const policy = path.join(rootPolicy,versions[0])
    assert.equal(fs.lstatSync(policy).mode & 0o777, 0o700)
    await checkGateway(page, finalCommit, policy)
    const current = await page.evaluate(() => window.hermesDesktop.quickEntry.getSettings())
    assert.equal(current.enabled, desired.enabled)
    assert.equal(current.shortcut, desired.shortcut)
  } finally {
    await reopened.close()
  }
}

async function run() {
  await new Promise(resolve => feed.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + feed.address().port + '/'
  const env = Object.fromEntries(['HOME','TMPDIR','PATH','USER','LOGNAME','SHELL','LANG',
    '__CF_USER_TEXT_ENCODING'].filter(key => process.env[key])
    .map(key => [key, process.env[key]]))
  const app = await _electron.launch({ executablePath: executable, env, timeout: 180000 })
  const oldPid = app.process().pid
  const info = await app.evaluate(({ app, session }, cfg) => {
    const expected = cfg.files.map(name => cfg.official + name)
    const updates = session.fromPartition('electron-updater', { cache: false })
    updates.webRequest.onBeforeRequest({ urls: [cfg.official + '*'] }, (request, done) => {
      const url = new URL(request.url)
      const index = expected.indexOf(url.origin + url.pathname)
      if (index < 0) return done({})
      done({ redirectURL: cfg.base + cfg.files[index] })
    })
    return { version: app.getVersion(), profile: app.getPath('userData'), packaged: app.isPackaged }
  }, { files, official, base })
  assert.equal(info.packaged, true)
  assert.equal(info.version, initialVersion)
  const marker = path.join(info.profile, 'migrai-ota-test.txt')
  fs.mkdirSync(info.profile, { recursive: true })
  fs.writeFileSync(marker, 'persistir entre versões\n', { flag: 'wx' })
  const page = await readyWindow(app)
  await checkGateway(page, initialCommits[initialVersion], initialVersion === '1.0.4' ? null : path.join(bundle,'Contents/Resources/migrai-portal'))
  const desired = { enabled: false, shortcut: 'CommandOrControl+Shift+8' }
  const saved = await page.evaluate(patch => window.hermesDesktop.quickEntry.setSettings(patch), desired)
  assert.equal(saved.enabled, desired.enabled)
  assert.equal(saved.shortcut, desired.shortcut)
  const offer = await page.evaluate(() => window.hermesDesktop.updates.check({ force: true }))
  console.log('oferta', JSON.stringify({ version: offer.currentVersion, available: offer.updateAvailable,
    latest: offer.latestTag, mechanism: offer.mechanism, channel: offer.channel }))
  assert.equal(offer.currentVersion, initialVersion)
  assert.equal(offer.updateAvailable, true)
  assert.ok(served.has('latest-mac.yml'))
  assert.equal(offer.mechanism, 'electron-updater')
  // Uses the production command backing the Update button. Native ShipIt owns the relaunch.
  const stages = new Set()
  await page.exposeFunction('migraiRecordUpdateProgress', stage => {
    if (typeof stage === 'string' && !stages.has(stage)) { stages.add(stage); console.log('Etapa:',stage) }
  })
  await page.evaluate(() => window.hermesDesktop.updates.onProgress?.(ev => window.migraiRecordUpdateProgress(ev.stage)))
  let applyError
  void page.evaluate(() => window.hermesDesktop.updates.apply()).then(result => {
    console.log('Handoff', JSON.stringify({ok:result?.ok, handedOff:result?.handedOff,
      mechanism:result?.mechanism, message:result?.message?.slice(0,200)}))
    if (result?.ok === false) applyError = new Error('Atualização recusada: ' + (result.message || result.error))
  }).catch(error => {
    if (!/closed|destroyed|navigation|navigat/i.test(error.message)) applyError = error
  })
  const deadline = Date.now() + 17 * 60 * 1000
  let nextReport = Date.now()
  while (Date.now() < deadline) {
    if (applyError) throw applyError
    const pids = runningAppPids()
    if (Date.now() >= nextReport) {
      nextReport = Date.now() + 30000
      const version = fs.existsSync(path.join(bundle,'Contents/Info.plist')) ? execFileSync('/usr/libexec/PlistBuddy',
        ['-c','Print CFBundleShortVersionString',path.join(bundle,'Contents/Info.plist')],{encoding:'utf8'}).trim() : null
      console.log('Instalação em disco',JSON.stringify({version,pids,oldPid,served:[...served]}))
    }
    if (!pids.includes(oldPid) && pids.length && served.has(archive)) {
      const version = execFileSync('/usr/libexec/PlistBuddy', ['-c','Print CFBundleShortVersionString',
        path.join(bundle, 'Contents/Info.plist')], {encoding:'utf8'}).trim()
      if (version === finalVersion) {
        assert.equal(fs.readFileSync(marker,'utf8'), 'persistir entre versões\n')
        await confirmProfile(env, info.profile, desired)
        console.log('Resultado nativo', JSON.stringify({ oldPid, newPids:pids, version, preserved:true, settingsReopened:true,
          files:[...served], relaunch:'observado sem lançamento pelo teste' }))
        return
      }
    }
    await delay(1000)
  }
  throw new Error('Sem troca e relançamento comprovados. Arquivos lidos: ' + [...served].join(', '))
}
run().then(() => process.exit(0)).catch(error => {console.error(error.message);process.exit(1)})
