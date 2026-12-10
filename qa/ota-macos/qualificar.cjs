'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const http = require('node:http')
const path = require('node:path')
const { execFileSync, spawn } = require('node:child_process')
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
assert.ok(['1.0.4', '1.0.16'].includes(initialVersion))
const finalVersion = '1.0.19'
const archive = 'Migrai-' + finalVersion + '-mac-arm64.zip'
const files = ['latest-mac.yml', archive]
const served = new Set()

// Both arms serve the complete archive and its isolated manifest.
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

// Read-only observation of the additional verifier context. Squirrel deletes
// its temporary bundle before delivering its error back to Electron.
let filesystemTrace
function startFilesystemTrace(pid) {
  assert.ok(Number.isInteger(pid) && pid > 1)
  const child = spawn('/usr/bin/sudo', ['-n', '/usr/bin/fs_usage', '-w', '-f', 'filesys', '-t', '1180', String(pid), 'ShipIt'],
    { stdio: ['ignore', 'pipe', 'pipe'] })
  let pending = ''
  let available = true
  let cacheOperations = 0
  const failuresBeforeCleanup = new Set()
  const readsOfSignature = []
  const cacheRemovals = []
  let cleanupStarted = false
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop().slice(-1000)
    for (const line of lines) {
      const pathMatch = line.match(/br\.com\.migrai\.desktop\.ShipIt\/(update\.[a-zA-Z0-9]+\/.*?)\s+\d+\.\d+/)
      if (!pathMatch) continue
      ++cacheOperations
      const columns = line.trim().split(/\s+/)
      const [at, operation] = columns
      const actor = columns.at(-1)?.match(/^(?:MIGRAI Desktop|Desktop|ShipIt)\.(\d+)$/)?.[1] || null
      const resource = pathMatch[1].split('/').slice(1).join('/')
      const error = line.match(/\[\s*(\d+)\s*\]|Err#(\d+)\b|\b(EACCES|ENOENT|EPERM|EIO|EMFILE|ENOTDIR|ENOSPC)\b/)
      const errno = error?.[1] || error?.[2] || error?.[3] || null
      if ((operation === 'unlink' || operation === 'rmdir') && resource.startsWith('MIGRAI Desktop.app')) {
        cleanupStarted = true
        if (errno === null && cacheRemovals.length < 24) cacheRemovals.push({at,actor,operation,resource:resource.slice(0,140)})
      }
      if (!cleanupStarted && errno && failuresBeforeCleanup.size < 30) {
        failuresBeforeCleanup.add(JSON.stringify({ operation, errno, resource: resource.slice(0, 140) }))
      }
      if (!cleanupStarted && readsOfSignature.length < 50 && /\/Contents\/(?:Info\.plist|MacOS\/MIGRAI Desktop|_CodeSignature\/CodeResources)$/.test(resource)) {
        readsOfSignature.push({ at, operation, errno, resource })
      }
    }
  })
  child.stderr.on('data', () => { available = false })
  child.on('error', () => { available = false })
  return {
    report() {
      console.log('Operações de arquivo do atualizador', JSON.stringify({available, cacheOperations, cleanupStarted,
        failuresBeforeCleanup: [...failuresBeforeCleanup].map(line => JSON.parse(line)), readsOfSignature, cacheRemovals}))
    },
    stop() { if (child.exitCode === null) child.kill('SIGTERM') }
  }
}

// Poll only the installed product's temporary bundle. There is no write to
// the cache, no extra update check and no change to the verifier flags.
const signaturePaths = [
  ['Contents/Info.plist', 6870, 'b35c2b6076272eb9c004546ee39445efeb87adf5df41f09c315dd8a5545fb520'],
  ['Contents/MacOS/MIGRAI Desktop', 53392, '7b8a8521992fbacc32f15d3e96b141e79054369d0ee940914ef7baadfae8a192'],
  ['Contents/_CodeSignature/CodeResources', 42377416, null]
]
let cacheObservation
function observeUpdateCache() {
  const directory = path.join(process.env.HOME, 'Library/Caches/br.com.migrai.desktop.ShipIt')
  const candidates = new Map()
  const timer = setInterval(() => {
    if (!fs.existsSync(directory)) return
    for (const entry of fs.readdirSync(directory,{withFileTypes:true})) {
      if (!entry.isDirectory() || !/^update\.[a-zA-Z0-9]+$/.test(entry.name)) continue
      const stage = path.join(directory,entry.name,'MIGRAI Desktop.app')
      const files = signaturePaths.map(([relative, expectedSize, expectedHash]) => {
        const file = path.join(stage,relative)
        try {
          const actual = fs.lstatSync(file)
          if (!actual.isFile()) return {file:relative, regular:false}
          const expectedBytes = actual.size === expectedSize
          return {file:relative, regular:true, bytes:actual.size, expectedBytes,
            mode:(actual.mode & 0o777).toString(8), ownsFile:actual.uid === process.getuid(),
            sameBytes:expectedBytes && expectedHash ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') === expectedHash : null}
        } catch (error) {
          return {file:relative, errno:error.code}
        }
      })
      const snapshot = JSON.stringify(files)
      const history = candidates.get(entry.name) ?? []
      if (history.at(-1)?.snapshot !== snapshot) {
        history.push({at:Date.now(), snapshot})
        if (history.length > 15) history.splice(1,1)
        candidates.set(entry.name,history)
      }
    }
  },100)
  return {
    report() { console.log('Arquivos de assinatura observados antes da limpeza', JSON.stringify([...candidates.values()].map(
      history => history.map(({at,snapshot}) => ({at,files:JSON.parse(snapshot)}))))) },
    stop() { clearInterval(timer) }
  }
}

function readShipItLog() {
  const home = process.env.HOME
  const directory = path.join(home, 'Library/Caches/br.com.migrai.desktop.ShipIt')
  const records = []
  for (const file of ['ShipIt_stdout.log', 'ShipIt_stderr.log']) {
    const full = path.join(directory,file)
    if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) continue
    const logfile = fs.readFileSync(full, 'utf8').slice(-256 * 1024)
    for (const line of logfile.split('\n')) {
      if (!/install|signature|quarantine|error|fail|permission|copy|move|rename|denied|attempt|launch/i.test(line)) continue
      const sanitized = line.replaceAll(home, '<runner>')
        .replace(/https?:\/\/[^\s]+/g, '<url>')
        .replace(/\b(?:Authorization|token|password|secret)\b[^,]*/ig, '<redacted>')
      records.push({file,text:sanitized.slice(0,1400)})
    }
  }
  return records
}

function runningAppPids() {
  const rows = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' })
  return rows.trim().split('\n').map(row => row.trim().match(/^(\d+) (.*)$/))
    .filter(row => row && (row[2] === executable || row[2].startsWith(executable + ' ')))
    .map(row => Number(row[1]))
}

const initialCommits = {
  '1.0.4':'b0d6bdffbfe2683c5516f9bfeae00ae90f16dcab',
  '1.0.16':'ffa6e5359f796ed92fa61d526e8e11094fb8b119'
}
const finalCommit = '64fdf4661fd9df1c37e89094eb1ba838082a3381'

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

// In the disposable runner only, simulate a corrupt offer following an upgrade.
// No bytes can be handed to Squirrel. Check the installed client reads the cache,
// actually fetches the next archive, rejects it, and still uses the same profile.
async function rejectDamagedSuccessor(reopened, page) {
  const version = '1.0.20'
  const candidate = 'Migrai-' + version + '-mac-arm64.zip'
  const corrupted = Buffer.alloc(16 * 1024, 0x61)
  const expected = require('node:crypto').createHash('sha512').update('expected').digest('base64')
  const yaml = Buffer.from(['version: ' + version, 'files:', '  - url: ' + candidate,
    '    sha512: ' + expected, '    size: ' + corrupted.length, "releaseDate: '2026-12-10T01:00:00.000Z'", ''].join('\n'))
  const observed = new Set()
  const remote = http.createServer((req, res) => {
    const name = new URL(req.url, 'http://127.0.0.1').pathname.slice(1)
    const body = name === 'latest-mac.yml' ? yaml : name === candidate ? corrupted : null
    if (!body || !['GET','HEAD'].includes(req.method)) return res.writeHead(404).end()
    if (req.method === 'GET') observed.add(name)
    res.writeHead(200, {'content-length':body.length,
      'content-type': name === candidate ? 'application/octet-stream' : 'text/yaml'})
    res.end(req.method === 'GET' ? body : undefined)
  })
  await new Promise(resolve => remote.listen(0,'127.0.0.1',resolve))
  try {
    const base = 'http://127.0.0.1:' + remote.address().port + '/'
    await reopened.evaluate(({session}, config) => {
      const updates = session.fromPartition('electron-updater', {cache:false})
      updates.webRequest.onBeforeRequest({urls:[config.official + '*']}, (req, done) => {
        const url = new URL(req.url)
        const name = (url.origin + url.pathname).slice(config.official.length)
        if (!['latest-mac.yml',config.candidate, config.candidate+'.blockmap'].includes(name)) return done({cancel:true})
        done({redirectURL:config.base + name})
      })
    }, {official,base,candidate})
    // A startup check can already be in flight before the test installs its redirect.
    let offer
    for (let attempt=0; attempt<8; attempt++) {
      offer = await page.evaluate(() => window.hermesDesktop.updates.check({force:true}))
      if (observed.has('latest-mac.yml') && offer.latestTag === 'v'+version) break
      await new Promise(resolve => setTimeout(resolve, 1250))
    }
    assert.ok(observed.has('latest-mac.yml'), 'No GET for the isolated offer')
    assert.equal(offer.currentVersion, finalVersion)
    assert.equal(offer.latestTag, 'v'+version)
    assert.equal(offer.updateAvailable, true)
    const outcome = await page.evaluate(() => window.hermesDesktop.updates.apply())
    assert.equal(outcome.ok, false)
    assert.ok(!outcome.handedOff)
    assert.ok(observed.has('latest-mac.yml') && observed.has(candidate), 'No GET for the successor archive')
    assert.match(outcome.message || outcome.error || '', /checksum mismatch|sha512|integrity|digest mismatch/i)
    assert.equal(await reopened.evaluate(({app})=>app.getVersion()),finalVersion)
    console.log('Arquivo de teste recebido e rejeitado por integridade', JSON.stringify({
      actual:finalVersion, synthetic:version, archiveReceived:true, stillRunning:true
    }))
  } finally {
    remote.closeAllConnections()
    remote.close()
  }
}

async function confirmProfile(env, originalProfile, desired) {
  // ShipIt can start the new process before macOS has registered its Apple Events endpoint.
  const pids = runningAppPids()
  assert.equal(pids.length,1,'Processo principal ambíguo após instalação')
  const pid = pids[0]
  const launch = () => execFileSync('/usr/bin/osascript',
    ['-l', 'JavaScript', path.join(__dirname,'lancamento.js'), String(pid)], {encoding:'utf8',timeout:10000}).trim()
  for (let i=0; i<120 && launch()==='starting'; i++) await delay(1000)
  assert.equal(launch(),'ready','O novo processo não ficou pronto')
  console.log('Aplicativo iniciado pelo macOS', JSON.stringify({pid,version:finalVersion}))
  await delay(8000)
  assert.equal(launch(),'ready','Aplicativo encerrou prematuramente')
  execFileSync('/usr/bin/osascript', ['-e', 'tell application id "br.com.migrai.desktop" to quit'], {timeout:90000})
  for (let i = 0; i < 120 && runningAppPids().length; i++) await delay(1000)
  assert.equal(runningAppPids().length, 0, 'O aplicativo relançado não encerrou pelo macOS')
  console.log('Encerramento normal confirmado')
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
    await rejectDamagedSuccessor(reopened, page)
    await checkGateway(page, finalCommit, policy)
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
  const info = await app.evaluate(({ app, session, autoUpdater }, cfg) => {
    globalThis.qaNativeEvents = []
    for (const event of ['checking-for-update','update-available','update-not-available','update-downloaded']) {
      autoUpdater.on(event, () => { globalThis.qaNativeEvents.push({ event, at:Date.now() }) })
    }
    autoUpdater.on('error', (error) => {
      const safeCode = value => typeof value === 'number' || (typeof value === 'string' && /^[A-Z_a-z0-9.-]{1,50}$/.test(value)) ? value : null
      globalThis.qaNativeEvents.push({ event:'error', at:Date.now(), domain:safeCode(error.domain), code:safeCode(error.code) })
    })
    const expected = cfg.files.map(name => cfg.official + name)
    const updates = session.fromPartition('electron-updater', { cache: false })
    updates.webRequest.onBeforeRequest({ urls: [cfg.official + '*'] }, (request, done) => {
      const url = new URL(request.url)
      const index = expected.indexOf(url.origin + url.pathname)
      if (index < 0) return done({ cancel: true })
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
  let offer
  for (let i=0;i<8;i++) {
    offer = await page.evaluate(() => window.hermesDesktop.updates.check({ force: true }))
    if (served.has('latest-mac.yml') && offer.latestTag==='v'+finalVersion) break
    await delay(1250)
  }
  assert.equal(offer.latestTag,'v'+finalVersion)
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
  let handedOffAt = null
  let attempts = 0
  function clickUpdate() {
    attempts++
    console.log('Tentativa pelo aplicativo', attempts)
    void page.evaluate(() => window.hermesDesktop.updates.apply()).then(result => {
    if (result?.handedOff) {
      handedOffAt = Date.now()
      cacheObservation.report()
      void app.evaluate(() => globalThis.qaNativeEvents).then(checks => {
        console.log('Chamadas nativas antes da troca', JSON.stringify(checks))
      }).catch(() => {})
    }
    console.log('Handoff', JSON.stringify({at:Date.now(),ok:result?.ok, handedOff:result?.handedOff,
      mechanism:result?.mechanism, message:result?.message?.slice(0,200)}))
    if (result?.ok === false) applyError = new Error('Atualização recusada: ' + (result.message || result.error))
  }).catch(error => {
    if (!/closed|destroyed|navigation|navigat/i.test(error.message)) applyError = error
  })
  }
  filesystemTrace = startFilesystemTrace(oldPid)
  cacheObservation = observeUpdateCache()
  // Wait for the real background preparation to finish. A clock expiring
  // in the app is not a signal that the native check finished.
  const beforeApplyDeadline = Date.now() + 8 * 60 * 1000
  let nativeBeforeApply
  while (Date.now() < beforeApplyDeadline) {
    const events = await app.evaluate(() => globalThis.qaNativeEvents)
    const checks = events.filter(({event}) => event === 'checking-for-update')
    const finished = events.filter(({event}) => ['update-downloaded','error','update-not-available'].includes(event))
    if (checks.length > 0 && finished.length === checks.length && finished.at(-1).at >= checks.at(-1).at) {
      const result = finished.at(-1)
      assert.notEqual(result.event,'update-not-available','O verificador anterior não chegou ao pacote desta oferta')
      nativeBeforeApply = { events, awaited:result.event, nativeDurationMs:result.at-checks.at(-1).at, resumedAt:Date.now() }
      break
    }
    await delay(250)
  }
  if (!nativeBeforeApply) {
    console.log('Eventos sem desfecho do verificador anterior', JSON.stringify(await app.evaluate(() => globalThis.qaNativeEvents)))
    throw new Error('O verificador anterior não emitiu desfecho. A atualização manual não foi pedida.')
  }
  console.log('Verificação anterior encerrada antes da instalação', JSON.stringify(nativeBeforeApply))
  clickUpdate()
  const deadline = Date.now() + 19 * 60 * 1000
  let nextReport = Date.now()
  while (Date.now() < deadline) {
    if (applyError) {
      console.log('Eventos do verificador do sistema', JSON.stringify(await app.evaluate(() => globalThis.qaNativeEvents)))
      filesystemTrace.report()
      cacheObservation.report()
      throw applyError
    }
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
      if (handedOffAt && version === initialVersion) {
        const logs = readShipItLog()
        if (logs.some(({text}) => /Too many attempts to install/i.test(text))) {
          console.log('Rollback confirmado',JSON.stringify({handedOffAt,observedAt:Date.now(),version,oldPid,newPids:pids}))
          for (const record of logs.slice(0,90)) console.log('ShipIt diagnóstico',JSON.stringify(record))
          filesystemTrace.report()
          cacheObservation.report()
          const failure = new Error('O ShipIt esgotou as tentativas e relançou a versão anterior.')
          failure.exitStatus = 42
          throw failure
        }
      }
      if (version === finalVersion) {
        assert.equal(fs.readFileSync(marker,'utf8'), 'persistir entre versões\n')
        await confirmProfile(env, info.profile, desired)
        console.log('Resultado nativo', JSON.stringify({ oldPid, newPids:pids, version, attempts, preserved:true, settingsReopened:true,
          files:[...served], relaunch:'observado sem lançamento pelo teste' }))
        return
      }
    }
    await delay(1000)
  }
  throw new Error('Sem troca e relançamento comprovados. Arquivos lidos: ' + [...served].join(', '))
}
function finish(code) {
  filesystemTrace?.stop()
  cacheObservation?.stop()
  process.exit(code)
}
run().then(() => finish(0)).catch(error => {
  console.error(error.message)
  console.error(String(error.stack).split('\n').filter(line => line.includes('qualificar.cjs:')).join('\n'))
  finish(error.exitStatus === 42 ? 42 : 1)
})
