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
const archive = 'Migrai-1.0.16-mac-arm64.zip'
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

async function run() {
  await new Promise(resolve => feed.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + feed.address().port + '/'
  const env = Object.fromEntries(['HOME','TMPDIR','PATH','USER','LOGNAME','SHELL','LANG',
    '__CF_USER_TEXT_ENCODING'].filter(key => process.env[key])
    .map(key => [key, process.env[key]]))
  const app = await _electron.launch({ executablePath: executable, env, timeout: 180000 })
  const oldPid = app.process().pid
  const info = await app.evaluate(({ app, session, autoUpdater }, cfg) => {
    const events = []
    globalThis.migraiNativeUpdateObservations = events
    const began = Date.now()
    for (const name of ['checking-for-update','update-available','update-not-available','update-downloaded','error']) {
      autoUpdater.on(name, err => {
        events.push({ name, elapsed: Date.now() - began,
          ...(name === 'error' ? { reason: String(err?.message ?? err).slice(0,240) } : {}) })
      })
    }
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
  assert.equal(info.version, '1.0.4')
  const marker = path.join(info.profile, 'migrai-ota-test.txt')
  fs.mkdirSync(info.profile, { recursive: true })
  fs.writeFileSync(marker, 'persistir entre versões\n', { flag: 'wx' })
  let page
  for (let attempt = 0; attempt < 120 && !page; attempt++) {
    for (const window of app.windows()) {
      const available = await window.evaluate(() => Boolean(window.hermesDesktop?.updates?.check)).catch(() => false)
      if (available) { page = window; break }
    }
    if (!page) await delay(1000)
  }
  assert.ok(page, 'Janela do cliente com o comando de atualização')
  const offer = await page.evaluate(() => window.hermesDesktop.updates.check({ force: true }))
  console.log('oferta', JSON.stringify({ version: offer.currentVersion, available: offer.updateAvailable,
    latest: offer.latestTag, mechanism: offer.mechanism, channel: offer.channel }))
  assert.equal(offer.currentVersion, '1.0.4')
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
  let timedOut = false
  let quitAfterVerified = false
  let swappedAt = null
  let openedFromFinder = false
  const apply = () => page.evaluate(() => window.hermesDesktop.updates.apply()).then(result => {
    console.log('Handoff', JSON.stringify({ok:result?.ok, handedOff:result?.handedOff,
      mechanism:result?.mechanism, message:result?.message?.slice(0,200)}))
    if (result?.ok === false) {
      if (result.message === 'macOS update verification timed out.') timedOut = true
      else applyError = new Error('Atualização recusada: ' + (result.message || result.error))
    }
  }).catch(error => {
    if (!/closed|destroyed|navigation|navigat/i.test(error.message)) applyError = error
  })
  void apply()
  const deadline = Date.now() + 10 * 60 * 1000
  let nextReport = Date.now()
  while (Date.now() < deadline) {
    if (applyError) throw applyError
    const pids = runningAppPids()
    if (Date.now() >= nextReport) {
      nextReport = Date.now() + 30000
      const version = fs.existsSync(path.join(bundle,'Contents/Info.plist')) ? execFileSync('/usr/libexec/PlistBuddy',
        ['-c','Print CFBundleShortVersionString',path.join(bundle,'Contents/Info.plist')],{encoding:'utf8'}).trim() : null
      const native = await app.evaluate(() => globalThis.migraiNativeUpdateObservations).catch(() => [])
      console.log('Instalação em disco',JSON.stringify({version,pids,oldPid,served:[...served],native}))
      if (timedOut && !quitAfterVerified && native.some(ev => ev.name === 'update-downloaded')) {
        quitAfterVerified = true
        console.log('Verificação nativa concluída após o timeout. Usando Sair pelo macOS.')
        execFileSync('/usr/bin/osascript', ['-e', 'tell application id "br.com.migrai.desktop" to quit'], { timeout: 20000 })
      }
      if (quitAfterVerified && version === '1.0.16' && pids.length === 0) {
        if (swappedAt === null) swappedAt = Date.now()
        if (!openedFromFinder && Date.now() - swappedAt >= 30000) {
          openedFromFinder = true
          console.log('Troca nativa comprovada com o aplicativo fechado. Reabrindo via LaunchServices.')
          execFileSync('/usr/bin/open', [bundle], { timeout: 10000 })
        }
      }
    }
    if (!pids.includes(oldPid) && pids.length && served.has(archive)) {
      const version = execFileSync('/usr/libexec/PlistBuddy', ['-c','Print CFBundleShortVersionString',
        path.join(bundle, 'Contents/Info.plist')], {encoding:'utf8'}).trim()
      if (version === '1.0.16') {
        assert.equal(fs.readFileSync(marker,'utf8'), 'persistir entre versões\n')
        console.log('Resultado nativo', JSON.stringify({ oldPid, newPids:pids, version, preserved:true,
          files:[...served], relaunch:openedFromFinder ? 'reabertura manual após substituição' : 'automático',
          requiredManualQuit:quitAfterVerified, recoveredAfterTimeout:timedOut }))
        return
      }
    }
    await delay(1000)
  }
  throw new Error('Sem troca e relançamento comprovados. Arquivos lidos: ' + [...served].join(', '))
}
run().then(() => process.exit(0)).catch(error => {console.error(error.message);process.exit(1)})
