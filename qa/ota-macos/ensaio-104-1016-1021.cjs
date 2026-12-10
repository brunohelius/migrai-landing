'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const {execFileSync} = require('node:child_process')
const {setTimeout: sleep} = require('node:timers/promises')
const root = process.env.QA_ROOT
const mode = process.env.QA_FEED_MODE
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.QA_RUNNER_ENV, 'github-hosted')
assert.equal(process.env.GITHUB_REPOSITORY, 'brunohelius/migrai-landing')
assert.equal(process.arch, 'arm64')
assert.equal(process.platform, 'darwin')
assert.ok(root && root.startsWith(process.env.RUNNER_TEMP + '/migrai-ota.'))
assert.ok(['production','staged-manifest'].includes(mode))
const {_electron} = require(path.join(root, 'driver/package'))
const appPath = '/Applications/MIGRAI Desktop.app'
const executable = path.join(appPath, 'Contents/MacOS/MIGRAI Desktop')
const old = process.env.QA_INITIAL_VERSION, target = '1.0.21'
assert.equal(old,'1.0.16')
const oldCommit = {'1.0.4':'b0d6bdffbfe2683c5516f9bfeae00ae90f16dcab','1.0.16':'ffa6e5359f796ed92fa61d526e8e11094fb8b119'}[old]
const targetCommit = 'e47ba44fdd44e998d2acf771c23175ffd40219c7'
const zip = 'Migrai-' + target + '-mac-arm64.zip'
const feedRoot = 'https://desktop.apps.migrai.com.br/updates/darwin/arm64/'
const served = new Set()
let server
function pids() {
  return execFileSync('ps', ['-axww','-o','pid=,command='], {encoding:'utf8'})
    .trim().split('\n').map(s => s.trim().match(/^(\d+) (.*)$/))
    .filter(r => r && (r[2] === executable || r[2].startsWith(executable + ' '))).map(r => Number(r[1]))
}
function version() {
  const plist = path.join(appPath,'Contents/Info.plist')
  return fs.existsSync(plist) ? execFileSync('/usr/libexec/PlistBuddy',['-c','Print CFBundleShortVersionString',plist],{encoding:'utf8'}).trim() : null
}
async function windowReady(app) {
  for (let i=0; i<120; i++) {
    for (const page of app.windows())
      if (await page.evaluate(() => Boolean(window.hermesDesktop?.updates?.check && window.hermesDesktop?.quickEntry?.getSettings && document.body?.innerText?.trim())).catch(() => false)) return page
    await sleep(1000)
  }
  throw Error('Janela não inicializou em dois minutos')
}
async function gateway(page, commit) {
  const result = await page.evaluate(async () => {
    const client = window.hermesDesktop
    if ((await client.probeLocalBackend()).bootstrapNeeded) await client.continueBootstrapLocal()
    const conn = await client.getConnection(null,{wake:true})
    const v = await client.api({path:'/api/health'})
    return {ok:v.ok,commit:v.commit,mode:conn.mode,host:new URL(conn.baseUrl).hostname}
  })
  assert.equal(result.ok,true)
  assert.equal(result.commit,commit)
  assert.equal(result.mode,'local')
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(result.host))
}
async function startFeed() {
  const files = new Set(['latest-mac.yml'])
  server = http.createServer((req,res) => {
    const name = new URL(req.url,'http://127.0.0.1').pathname.slice(1)
    if (!files.has(name) || !['GET','HEAD'].includes(req.method)) return res.writeHead(404).end()
    const file = path.join(root,'feed',name), size = fs.statSync(file).size
    const r = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
    if (req.headers.range && !r) return res.writeHead(416).end()
    const start = r ? Number(r[1]) : 0, end = r?.[2] ? Number(r[2]) : size-1
    if (start > end || end >= size) return res.writeHead(416).end()
    const headers = {'content-length': end-start+1,'accept-ranges':'bytes','content-type':name.endsWith('.yml')?'text/yaml':'application/octet-stream'}
    if (r) headers['content-range'] = 'bytes '+start+'-'+end+'/'+size
    res.writeHead(r?206:200,headers)
    if (req.method === 'HEAD') return res.end()
    served.add(name)
    fs.createReadStream(file,{start,end}).on('error',()=>res.destroy()).pipe(res)
  })
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve))
  return 'http://127.0.0.1:' + server.address().port + '/'
}
async function observeLaunch(pid) {
  const inspect = () => execFileSync('/usr/bin/osascript',['-l','JavaScript',path.join(__dirname,'observar-lancamento.js'),String(pid)],{encoding:'utf8',timeout:10000}).trim()
  for (let i=0; i<120 && inspect()==='starting'; i++) await sleep(1000)
  assert.equal(inspect(),'ready','PID substituto não completou o lançamento')
  await sleep(8000)
  assert.equal(inspect(),'ready','Aplicativo .21 encerrou logo após o lançamento')
}
function readAudit() {
  const file = path.join(root,'rotas.jsonl')
  return fs.existsSync(file) ? fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l)) : []
}
function gate(routes, status, prepared) {
  const native = routes.filter(r=>r.type==='native')
  const events = native.map(r=>r.event)
  assert.ok(!events.includes('error') && !routes.some(r=>r.type==='native-failure'), 'O macOS rejeitou a preparação')
  assert.ok(events.filter(e=>e==='checking-for-update').length<=1, 'Mais de uma verificação nativa')
  if(!events.includes('update-downloaded')) return 'waiting'
  assert.deepEqual(events,['checking-for-update','update-available','update-downloaded'])
  assert.ok(routes.some(r=>r.type==='request' && r.file===zip && r.method==='GET'), 'Faltou o GET público do ZIP')
  assert.ok(routes.some(r=>r.type==='redirect' && r.file===zip && [302,307].includes(r.status) && r.exact), 'Redirecionamento público não comprovado')
  if(status==='ready') {
    assert.equal(prepared,target)
    return 'restart'
  }
  if(status==='failed' && native[2].at-native[0].at>=120000) return 'recovery'
  return 'waiting'
}
async function run() {
  const local = mode==='staged-manifest' ? await startFeed() : null
  const env = Object.fromEntries(['HOME','TMPDIR','PATH','USER','LOGNAME','SHELL','LANG','__CF_USER_TEXT_ENCODING'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]))
  const oldApp = await _electron.launch({executablePath:executable,env,timeout:180000})
  const oldPid = oldApp.process().pid
  const info = await oldApp.evaluate(({app,session,autoUpdater}, config) => {
    globalThis.qaNativeEvents = []
    globalThis.qaNativeErrorCodes=[]
    autoUpdater.on('error',(e,...rest)=>{
      const safeDomain=x=>/^(SQRL[A-Za-z]+ErrorDomain|NS[A-Za-z]+ErrorDomain|OSStatus|com\.apple\.[a-z.-]+)$/i.test(String(x)) ? String(x).slice(0,65) : 'indisponivel'
      const classify=x=>{
        const s=String(x??'').toLowerCase()
        if(/cannot be read by the verifier|não pode ser lido pelo verificador/.test(s)) return 'assinatura_nao_lida'
        if(/code object is not signed|not signed at all/.test(s)) return 'assinatura_nao_encontrada'
        if(/did not pass validation|signature.*invalid/.test(s)) return 'assinatura_rejeitada'
        if(/timed out|timeout/.test(s)) return 'prazo_esgotado'
        if(/permission denied|access denied|operation not permitted/.test(s)) return 'acesso_recusado'
        if(/enospc|no space left/.test(s)) return 'espaco_insuficiente'
        if(/integrity|sha512|checksum|hash mismatch/.test(s)) return 'integridade'
        if(/network|socket|econnreset|could not connect/.test(s)) return 'rede'
        return 'sem_classificacao'
      }
      const vals=[e,...rest].slice(0,4)
      const classifications=Array.from(new Set(vals.flatMap(x=>[classify(x?.message),classify(x)]))).filter(x=>x!=='sem_classificacao')
      globalThis.qaNativeErrorCodes.push({at:Date.now(),domain:safeDomain(e?.domain??rest[1]),code:Number.isSafeInteger(e?.code)?e.code:Number.isSafeInteger(rest[0])?rest[0]:null,classification:classifications.length?classifications:['sem_classificacao']})
      record({type:'native-failure',...globalThis.qaNativeErrorCodes.at(-1)})
    })

    for (const e of ['checking-for-update','update-available','update-downloaded','update-not-available','error'])
      autoUpdater.on(e, () => {
        globalThis.qaNativeEvents.push(e)
        record({type:'native', event:e, at:Date.now()})
      })
    const audit = process.getBuiltinModule('fs')
    const record = fields => audit.appendFileSync(config.audit, JSON.stringify(fields)+'\n',{mode:0o600})
    const partition = session.fromPartition('electron-updater',{cache:false})
    partition.webRequest.onBeforeRequest({urls:[config.official+'*']},(req,next) => {
      const u=new URL(req.url), file=(u.origin+u.pathname).slice(config.official.length)
      if(['latest-mac.yml',config.zip,config.zip+'.blockmap'].includes(file)) record({type:'request',file,method:req.method})
      if(config.local && file==='latest-mac.yml') return next({redirectURL:config.local+file})
      next({})
    })
    partition.webRequest.onBeforeRedirect({urls:[config.official+'*']},req=>{
      const u=new URL(req.url), file=(u.origin+u.pathname).slice(config.official.length)
      if(![config.zip,config.zip+'.blockmap'].includes(file)) return
      const dest=new URL(req.redirectURL)
      record({type:'redirect',file,status:req.statusCode,
        exact: dest.origin+dest.pathname==='https://github.com/brunohelius/migrai-landing/releases/download/desktop-v1.0.21/'+file})
    })
    return {version:app.getVersion(),profile:app.getPath('userData'),packaged:app.isPackaged}
  },{local,official:feedRoot,zip,audit:path.join(root,'rotas.jsonl')})
  assert.equal(info.packaged,true)
  assert.equal(info.version,old)
  assert.ok(info.profile.startsWith(process.env.HOME+'/'))
  const page = await windowReady(oldApp)

  await page.evaluate(() => {
    window.qaPrestage = []
    window.hermesDesktop.updates.onStatus(p => {
      if(!p.prestageStatus) return
      window.qaPrestage.push({at: Date.now(), status: p.prestageStatus, version: p.preparedVersion})
    })
  })
  await gateway(page,oldCommit)
  const marker = path.join(info.profile,'migrai-ota-marcador.txt')
  fs.writeFileSync(marker,'estado sintetico\n',{flag:'wx'})
  const pref = {enabled:false,shortcut:'CommandOrControl+Shift+8'}
  const before = await page.evaluate(x=>window.hermesDesktop.quickEntry.setSettings(x),pref)
  assert.equal(before.shortcut,pref.shortcut)
  assert.equal(before.enabled,pref.enabled)
  const offer = await page.evaluate(()=>window.hermesDesktop.updates.check())
  assert.equal(offer.currentVersion,old)
  assert.equal(offer.latestTag,'v'+target)
  assert.equal(offer.updateAvailable,true)
  assert.equal(offer.mechanism,'electron-updater')
  console.log('Oferta verificada',JSON.stringify({old,target,transport:mode,mechanism:offer.mechanism}))
  const deadline=Date.now()+12*60*1000
  let outcome='waiting', nextLog=0, newPid=null
  while (outcome==='waiting' && Date.now()<deadline) {
    const patch=await page.evaluate(()=>window.qaPrestage.at(-1))
    const routes=readAudit()
    const status=patch?.status ?? offer.prestageStatus
    const prepared=patch ? patch.version : offer.preparedVersion
    outcome=gate(routes,status,prepared)
    if (Date.now()>=nextLog || outcome!=='waiting') {
      nextLog=Date.now()+30000
      console.log('Preparação antes de qualquer clique',JSON.stringify({status,prepared,outcome,native:routes.filter(r=>r.type==='native')}))
    }
    if(outcome==='waiting') await sleep(1000)
  }
  assert.notEqual(outcome,'waiting','Sem confirmação nativa e estado final compatíveis no prazo')
  assert.equal(version(),old)
  assert.deepEqual(pids(),[oldPid])
  const recovery=outcome==='recovery'
  if (recovery) {
    const latest=await page.evaluate(()=>window.qaPrestage.at(-1))
    assert.equal(gate(readAudit(),latest?.status ?? offer.prestageStatus,undefined),'recovery')
    console.log('A preparação em segundo plano falhou e o macOS confirmou o pacote após o prazo. Saída normal sem clique.')
    execFileSync('/usr/bin/osascript', ['-e','tell application id "br.com.migrai.desktop" to quit'], {timeout:90000})
  } else {
    await oldApp.evaluate(({Menu,BrowserWindow})=>{
      const flatten=items=>items.flatMap(i=>[i,...(i.submenu?flatten(i.submenu.items):[])])
      const chosen=flatten(Menu.getApplicationMenu().items).find(i=>/^Check for Updates/i.test(i.label))
      if (!chosen) throw Error('Opção de atualização do menu ausente')
      chosen.click(chosen,BrowserWindow.getFocusedWindow())
    })
    const action=page.getByRole('dialog').getByRole('button',{name:/^(Restart to update|Reiniciar para atualizar)$/i})
    await action.waitFor({state:'visible',timeout:30000})
    const latest=await page.evaluate(()=>window.qaPrestage.at(-1))
    assert.equal(gate(readAudit(),latest?.status ?? offer.prestageStatus,latest ? latest.version : offer.preparedVersion),'restart')
    console.log('Acionando a atualização pela interface',await action.innerText())
    await action.click({timeout:15000,noWaitAfter:true})
    const restartDeadline=Date.now()+9*60*1000
    while(Date.now()<restartDeadline) {
      const list=pids()
      const events=readAudit().filter(r=>r.type==='native')
      assert.ok(!events.some(r=>r.event==='error'),'Falha nativa ao instalar')
      if(!list.includes(oldPid) && list.length===1 && version()===target) {newPid=list[0];break}
      await sleep(1000)
    }
  }
  if (recovery) {
    // ShipIt can finish on normal exit. Never launch over an incomplete replacement.
    let settled = false
    for (let i = 0; i < 300; i++) {
      if (!pids().includes(oldPid) && version() === target) {
        settled = true
        break
      }
      await sleep(1000)
    }
    assert.ok(settled, 'A saída normal não concluiu a substituição da versão antiga')
    await sleep(8000)
    console.log('Recuperação após saída normal', JSON.stringify({version: version(), relaunched: pids().length === 1}))
  } else {
    assert.ok(newPid && newPid!==oldPid,'Troca e relançamento nativos não observados no prazo')
    await observeLaunch(newPid)
    console.log('Relançamento espontâneo comprovado',JSON.stringify({oldPid,newPid,version:version(),transport:mode}))
  }
  assert.equal(fs.readFileSync(marker,'utf8'),'estado sintetico\n')
  if(mode==='staged-manifest') assert.ok(served.has('latest-mac.yml') && !served.has(zip))
  const routes=readAudit()
  assert.ok(!routes.some(r=>r.type==='native-failure' || (r.type==='native' && r.event==='error')))
  console.log('Rotas consultadas pelo cliente',JSON.stringify(routes))
  if (pids().length > 0) {
    assert.equal(pids().length, 1)
    execFileSync('/usr/bin/osascript',['-e','tell application id "br.com.migrai.desktop" to quit'],{timeout:90000})
  }
  for(let i=0;i<120 && pids().length;i++) await sleep(1000)
  assert.equal(pids().length,0)
  const result={old,target,transport:mode,recovery,firstAttempt:!recovery,buttonClicked:!recovery}
  fs.writeFileSync(path.join(root,'resultado-1016.json'),JSON.stringify(result),{flag:'wx'})
  console.log('Resultado da troca',JSON.stringify(result))
  const reopened=await _electron.launch({executablePath:executable,env,timeout:180000})
  try {
    const identity=await reopened.evaluate(({app})=>[app.getVersion(),app.getPath('userData')])
    assert.deepEqual(identity,[target,info.profile])
    const next=await windowReady(reopened)
    await gateway(next,targetCommit)
    const after=await next.evaluate(()=>window.hermesDesktop.quickEntry.getSettings())
    assert.equal(after.enabled,pref.enabled)
    assert.equal(after.shortcut,pref.shortcut)
    console.log('Estado do usuário e gateway preservados',JSON.stringify({version:target,commit:targetCommit,syntheticMarker:true,shortcut:true}))
  } finally { await reopened.close() }
}
run().then(()=>process.exit(0)).catch(err=>{
  console.log('Rotas e eventos sanitizados até a falha',JSON.stringify(readAudit()))
  console.error(String(err.message).slice(0,1600))
  process.exit(1)
})

