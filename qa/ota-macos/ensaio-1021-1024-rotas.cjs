'use strict'
const assert = require('node:assert/strict')
const proof = text => require('node:crypto').createHash('sha256').update(text).digest('hex')
const fs = require('node:fs')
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
assert.equal(mode,'production')
const {_electron} = require(path.join(root, 'driver/package'))
const appPath = '/Applications/MIGRAI Desktop.app'
const executable = path.join(appPath, 'Contents/MacOS/MIGRAI Desktop')
const old = '1.0.21', target = '1.0.24'
const oldCommit = 'fb1e153c6be13b79d1d1989615161eaec74e738a31e5fd7317bb373fd7119d58'
const targetCommit = '8240dff64c53c4e612e3f58e89a924e1bb3449a8d472f380a735a1cf5a97efc9'
const zip = 'Migrai-' + target + '-mac-arm64.zip'
const feedRoot = 'https://desktop.apps.migrai.com.br/updates/darwin/arm64/'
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
async function observeLaunch(pid) {
  const inspect = () => execFileSync('/usr/bin/osascript',['-l','JavaScript',path.join(__dirname,'observar-lancamento.js'),String(pid)],{encoding:'utf8',timeout:10000}).trim()
  for (let i=0; i<120 && inspect()==='starting'; i++) await sleep(1000)
  assert.equal(inspect(),'ready','PID substituto não completou o lançamento')
  await sleep(8000)
  assert.equal(inspect(),'ready','Aplicativo .24 encerrou logo após o lançamento')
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
async function run() {
  assert.equal(process.env.QA_TEST_KIND,'update')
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
    partition.webRequest.onSendHeaders({urls:[config.official+'*']},req=>{
      const u=new URL(req.url), file=(u.origin+u.pathname).slice(config.official.length)
      if(['latest-mac.yml',config.zip,config.zip+'.blockmap'].includes(file)) record({type:'request',file,method:req.method})
    })
    partition.webRequest.onBeforeRedirect({urls:[config.official+'*']},req=>{
      const u=new URL(req.url), file=(u.origin+u.pathname).slice(config.official.length)
      if(![config.zip,config.zip+'.blockmap'].includes(file)) return
      const dest=new URL(req.redirectURL)
      record({type:'redirect',file,status:req.statusCode,
        exact: dest.origin+dest.pathname==='https://github.com/brunohelius/migrai-landing/releases/download/desktop-v1.0.24/'+file})
    })
    return {version:app.getVersion(),profile:app.getPath('userData'),packaged:app.isPackaged}
  },{official:feedRoot,zip,audit:path.join(root,'rotas.jsonl')})
  assert.equal(info.packaged,true)
  assert.equal(info.version,old)
  assert.ok(info.profile.startsWith(process.env.HOME+'/'))
  const page = await windowReady(oldApp)
  await gateway(page,oldCommit)
  console.log('Gateway de origem verificado',JSON.stringify({version:old,sourceDigest:oldCommit,local:true}))
  const later=page.getByRole('button',{name:/choose a provider later|escolher um provedor depois/i})
  let dismissed=false
  await later.waitFor({state:'visible',timeout:17500}).catch(e=>{if(e.name!=='TimeoutError') throw e})
  if(await later.isVisible()){
    await later.click({timeout:15000})
    await later.waitFor({state:'hidden',timeout:15000})
    dismissed=true
  }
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
  await action.click({trial:true,timeout:15000})
  const label=(await action.innerText()).trim()
  assert.match(label,/^(Update now|Restart to update|Atualizar agora|Reiniciar para atualizar)$/i)
  console.log('Acionando a atualização pela interface',JSON.stringify({label,dismissed,trial:true}))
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
  const routes=fs.readFileSync(path.join(root,'rotas.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l))
  assert.ok(routes.some(r=>r.type==='request' && r.file==='latest-mac.yml' && r.method==='GET'),'O cliente não solicitou o manifesto de produção')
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
run().then(()=>process.exit(0)).catch(err=>{console.log('Falha no ensaio nativo',String(err.stack).match(/ensaio-1021-1024-rotas[.]cjs:(\d+)/)?.[1] || 'preparação');process.exit(1)})

