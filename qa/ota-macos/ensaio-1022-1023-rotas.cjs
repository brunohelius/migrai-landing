'use strict'
const assert = require('node:assert/strict')
const proof = text => require('node:crypto').createHash('sha256').update(text).digest('hex')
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
assert.equal(mode,'staged-manifest')
const {_electron} = require(path.join(root, 'driver/package'))
const appPath = '/Applications/MIGRAI Desktop.app'
const executable = path.join(appPath, 'Contents/MacOS/MIGRAI Desktop')
const old = '1.0.22', target = '1.0.23'
const oldCommit = 'd61c608360287372bf8171da17df039a07959fc717f5e90c0e78715f915b3a1d'
const targetCommit = '242bec4d9a9eb9a5a2f1686761aa0366c71d352e6e1abd600881ff3f9f7d0287'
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
      if (await page.evaluate(() => Boolean(window[Object.getOwnPropertyNames(window).find(k=>k.endsWith('Desktop') && window[k]?.updates?.check && window[k]?.quickEntry?.getSettings)]?.updates?.check && window[Object.getOwnPropertyNames(window).find(k=>k.endsWith('Desktop') && window[k]?.updates?.check && window[k]?.quickEntry?.getSettings)]?.quickEntry?.getSettings && document.body?.innerText?.trim())).catch(() => false)) return page
    await sleep(1000)
  }
  throw Error('Janela não inicializou em dois minutos')
}
async function gateway(page, commit) {
  const result = await page.evaluate(async () => {
    const client = window[Object.getOwnPropertyNames(window).find(k=>k.endsWith('Desktop') && window[k]?.updates?.check && window[k]?.quickEntry?.getSettings)]
    if ((await client.probeLocalBackend()).bootstrapNeeded) await client.continueBootstrapLocal()
    const conn = await client.getConnection(null,{wake:true})
    const v = await client.api({path:'/api/health'})
    return {ok:v.ok,commit:v.commit,mode:conn.mode,host:new URL(conn.baseUrl).hostname}
  })
  assert.equal(result.ok,true)
  assert.equal(proof(result.commit),commit)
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
  assert.equal(inspect(),'ready','Aplicativo .23 encerrou logo após o lançamento')
}

async function lockedLogin(page) {
  const gate=page.getByTestId('migrai-login')
  await gate.waitFor({state:'visible',timeout:120000})
  await gate.getByTestId('migrai-sign-in').click({trial:true,timeout:180000})
  assert.equal(await page.locator('[role=alert], output, [data-slot=composer-root], [data-slot=aui_thread-viewport], nav').count(),0)
  const locked=await page.evaluate(async()=>{
    const name=Object.getOwnPropertyNames(window).find(k=>k.endsWith('Desktop') && window[k]?.migraiDesktopAccess?.read)
    const client=window[name]
    if(!client || (await client.migraiDesktopAccess.read()).status!=='locked') return false
    for(const operation of [()=>client.api({method:'GET',path:'/api/sessions'}),()=>client.getConnection()]) {
      const blocked=await operation().then(()=>false,e=>String(e).includes('migrai_login_required'))
      if(!blocked) return false
    }
    return true
  })
  assert.equal(locked,true)
  assert.equal(await gate.isVisible(),true)
  return {loginLocked:true,sessionsBlocked:true,connectionBlocked:true}
}

async function cleanInstall() {
  assert.equal(process.env.QA_TEST_KIND,'clean')
  assert.equal(pids().length,0)
  assert.equal(version(),target)
  const env = Object.fromEntries(['HOME','TMPDIR','PATH','USER','LOGNAME','SHELL','LANG','__CF_USER_TEXT_ENCODING'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]))
  const instance=await _electron.launch({executablePath:executable,env,timeout:180000})
  try {
    const info=await instance.evaluate(({app})=>({version:app.getVersion(),profile:app.getPath('userData')}))
    assert.equal(info.version,target)
    assert.ok(info.profile.startsWith(process.env.HOME+'/'))
    assert.ok(!fs.existsSync(path.join(info.profile,'migrai-ota-marcador.txt')))
    const next=await windowReady(instance)
    const access=await lockedLogin(next)
    console.log('Instalação limpa comprovada',JSON.stringify({version:target,sourceDigest:targetCommit,...access}))
  } finally { await instance.close() }
}

async function run() {
  if(process.env.QA_TEST_KIND==='clean') return cleanInstall()
  assert.equal(process.env.QA_TEST_KIND,'update')
  const local = mode==='staged-manifest' ? await startFeed() : null
  const env = Object.fromEntries(['HOME','TMPDIR','PATH','USER','LOGNAME','SHELL','LANG','__CF_USER_TEXT_ENCODING'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]))
  const oldApp = await _electron.launch({executablePath:executable,env,timeout:180000})
  const oldPid = oldApp.process().pid
  const info = await oldApp.evaluate(({app,session,autoUpdater}, config) => {
    globalThis.qaNativeEvents = []
    for (const e of ['checking-for-update','update-available','update-downloaded','update-not-available','error'])
      autoUpdater.on(e,()=>globalThis.qaNativeEvents.push(e))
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
        exact: dest.origin+dest.pathname==='https://github.com/brunohelius/migrai-landing/releases/download/desktop-v1.0.23/'+file})
    })
    return {version:app.getVersion(),profile:app.getPath('userData'),packaged:app.isPackaged}
  },{local,official:feedRoot,zip,audit:path.join(root,'rotas.jsonl')})
  assert.equal(info.packaged,true)
  assert.equal(info.version,old)
  assert.ok(info.profile.startsWith(process.env.HOME+'/'))
  const page = await windowReady(oldApp)
  await gateway(page,oldCommit)
  const marker = path.join(info.profile,'migrai-ota-marcador.txt')
  fs.writeFileSync(marker,'estado sintetico\n',{flag:'wx'})
  const pref = {enabled:false,shortcut:'CommandOrControl+Shift+8'}
  const before = await page.evaluate(x=>window[Object.getOwnPropertyNames(window).find(k=>k.endsWith('Desktop') && window[k]?.updates?.check && window[k]?.quickEntry?.getSettings)].quickEntry.setSettings(x),pref)
  assert.equal(before.shortcut,pref.shortcut)
  assert.equal(before.enabled,pref.enabled)
  let offer
  for(let n=0; n<3; n++) {
    offer = await page.evaluate(()=>window[Object.getOwnPropertyNames(window).find(k=>k.endsWith('Desktop') && window[k]?.updates?.check && window[k]?.quickEntry?.getSettings)].updates.check({force:true}))
    if (offer.latestTag==='v'+target) break
    await sleep(1200)
  }
  assert.equal(offer.currentVersion,old)
  assert.equal(offer.latestTag,'v'+target)
  assert.equal(offer.updateAvailable,true)
  assert.equal(offer.mechanism,'electron-updater')
  console.log('Oferta verificada',JSON.stringify({old,target,transport:mode,mechanism:offer.mechanism}))
  await oldApp.evaluate(({Menu,BrowserWindow})=>{
    const flatten=items=>items.flatMap(i=>[i,...(i.submenu?flatten(i.submenu.items):[])])
    const chosen=flatten(Menu.getApplicationMenu().items).find(i=>/^Check for Updates/i.test(i.label))
    if (!chosen) throw Error('Opção de atualização do menu ausente')
    chosen.click(chosen,BrowserWindow.getFocusedWindow())
  })
  const dialog=page.getByRole('dialog')
  const action=dialog.getByRole('button',{name:/^(Update now|Restart to update|Atualizar agora|Reiniciar para atualizar)$/i})
  await action.waitFor({state:'visible',timeout:60000})
  assert.equal(await action.count(),1)
  console.log('Acionando a atualização pela interface',await action.innerText())
  await action.click({timeout:15000,noWaitAfter:true})
  const deadline=Date.now()+17*60*1000
  let nextLog=0, newPid=null
  while(Date.now()<deadline) {
    const list=pids(), v=version()
    if(Date.now()>=nextLog) {
      nextLog=Date.now()+30000
      const events=await oldApp.evaluate(()=>globalThis.qaNativeEvents).catch(()=>[])
      console.log('Estado observado',JSON.stringify({version:v,oldRunning:list.includes(oldPid),newRunning:list.some(p=>p!==oldPid),events}))
      const err=await dialog.getByRole('button',{name:/^(Retry|Try again|Tentar novamente)$/i}).isVisible().catch(()=>false)
      if(err) throw Error('A interface informou falha na atualização. Nenhuma repetição foi solicitada.')
    }
    if(v===target && !list.includes(oldPid) && list.length===1) {newPid=list[0];break}
    await sleep(1000)
  }
  assert.ok(newPid && newPid!==oldPid,'Troca e relançamento nativos não observados no prazo')
  await observeLaunch(newPid)
  assert.equal(fs.readFileSync(marker,'utf8'),'estado sintetico\n')
  if(mode==='staged-manifest') assert.ok(served.has('latest-mac.yml') && !served.has(zip))
  const routes=fs.readFileSync(path.join(root,'rotas.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l))
  assert.ok(routes.some(r=>r.type==='request' && r.file===zip && r.method==='GET'),'O cliente não solicitou o ZIP pela rota pública')
  assert.ok(routes.some(r=>r.type==='redirect' && r.file===zip && [302,307].includes(r.status) && r.exact),'Destino público do redirecionamento não observado')
  console.log('Rotas consultadas pelo cliente',JSON.stringify(routes))
  console.log('Relançamento espontâneo comprovado',JSON.stringify({oldPid,newPid,version:version(),transport:mode}))
  // The conclusion above is made before any new process can be started by the test.
  execFileSync('/usr/bin/osascript',['-e','tell application id "br.com.migrai.desktop" to quit'],{timeout:90000})
  for(let i=0;i<120 && pids().length;i++) await sleep(1000)
  assert.equal(pids().length,0)
  const reopened=await _electron.launch({executablePath:executable,env,timeout:180000})
  try {
    const identity=await reopened.evaluate(({app})=>[app.getVersion(),app.getPath('userData')])
    assert.deepEqual(identity,[target,info.profile])
    const next=await windowReady(reopened)
    const access=await lockedLogin(next)
    const after=await next.evaluate(()=>window[Object.getOwnPropertyNames(window).find(k=>k.endsWith('Desktop') && window[k]?.updates?.check && window[k]?.quickEntry?.getSettings)].quickEntry.getSettings())
    assert.equal(after.enabled,pref.enabled)
    assert.equal(after.shortcut,pref.shortcut)
    console.log('Estado do usuário e bloqueio verificados',JSON.stringify({version:target,sourceDigest:targetCommit,syntheticMarker:true,shortcut:true,...access}))
  } finally { await reopened.close() }
}
run().then(()=>process.exit(0)).catch(err=>{console.log('Falha no ensaio nativo',String(err.stack).match(/ensaio-1022-1023-rotas[.]cjs:(\d+)/)?.[1] || 'preparação');process.exit(1)})

