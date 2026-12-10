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
assert.ok(['1.0.4','1.0.16'].includes(old))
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

  if (old === '1.0.4') {
    const localChoice=page.getByRole('button',{name:/^(Continue locally|Continuar localmente)$/i})
    await localChoice.waitFor({state:'visible',timeout:20000})
    console.log('Percorrendo a primeira abertura',await localChoice.innerText())
    await localChoice.click()
    await localChoice.waitFor({state:'hidden',timeout:20000})
    const endWelcome=Date.now()+30000
    let skipUsed=0
    while(Date.now()<endWelcome){
      const maybeSkip=page.getByRole('button',{name:/^(Continue without setup|Continuar sem configurar|Skip setup|Pular configuração)$/i})
      if(skipUsed<2 && await maybeSkip.count()===1 && await maybeSkip.isVisible().catch(()=>false)){
        console.log('Opção de primeiro acesso',await maybeSkip.innerText())
        await maybeSkip.click({timeout:7000});skipUsed++; await sleep(750)
      }
      if(await page.evaluate(()=>Boolean(document.querySelector('nav,aside,[role="navigation"],a[href*="settings"]'))).catch(()=>false)) break
      await sleep(300)
    }

  }
  await gateway(page,oldCommit)
  const marker = path.join(info.profile,'migrai-ota-marcador.txt')
  fs.writeFileSync(marker,'estado sintetico\n',{flag:'wx'})
  const pref = {enabled:false,shortcut:'CommandOrControl+Shift+8'}
  const before = await page.evaluate(x=>window.hermesDesktop.quickEntry.setSettings(x),pref)
  assert.equal(before.shortcut,pref.shortcut)
  assert.equal(before.enabled,pref.enabled)
  let offer
  for(let n=0; n<3; n++) {
    offer = await page.evaluate(()=>window.hermesDesktop.updates.check({force:true}))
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
  const actionText=/^(Update now|Restart to update|Atualizar agora|Reiniciar para atualizar)$/i
  const checkText=/^(Check now|Check for updates|Verificar agora|Conferir agora|Verificar atualizações|Buscar atualizações|Procurar atualizações)$/i
  async function snapshot(tag) {
    const rows=[]
    for(const win of oldApp.windows()){
      try{rows.push(await win.evaluate(() => ({
        route:location.hash.split('?')[0].slice(0,70),
        headings:[...document.querySelectorAll('h1,h2,[role="dialog"] h3')].filter(el=>el.getClientRects().length).map(el=>el.textContent.trim().slice(0,70)).slice(0,8),
        buttons:[...document.querySelectorAll('button')].filter(el=>el.getClientRects().length).map(el=>(el.innerText||el.getAttribute('aria-label')||'').trim().slice(0,70)).filter(Boolean).slice(0,30)
      })))}catch{}
    }
    console.log('Controles visíveis do perfil de teste',tag,JSON.stringify(rows))
  }
  async function choose(scope,ms){
    const end=Date.now()+ms
    while(Date.now()<end){
      for(const win of oldApp.windows()){
        const loc=scope(win).getByRole('button',{name:actionText})
        if(await loc.count().catch(()=>0)===1 && await loc.isVisible().catch(()=>false)) return loc
      }
      await sleep(300)
    }
    return null
  }
  let action=await choose(win=>win.getByRole('dialog'),9000)
  let buttonRoute='Menu do macOS'
  if(!action){
    await snapshot('menu')
    const pages=oldApp.windows()
    let targetPage=null
    for(const win of pages){
      const main=await win.evaluate(()=>Boolean(document.querySelector('nav,aside,[role="navigation"],a[href*="settings"]'))).catch(()=>false)
      if(main){targetPage=win;break}
    }
    targetPage=targetPage||page
    await targetPage.keyboard.press('Escape').catch(()=>{})
    await targetPage.evaluate(()=>{window.location.hash='/settings?tab=about&page=updates&setting=about.updates'})
    const row=targetPage.locator('[id="setting-field-about.updates"]')
    if(await row.waitFor({state:'visible',timeout:30000}).then(()=>true).catch(()=>false)){
      const check=row.getByRole('button',{name:checkText})
      if(await check.count()===1 && await check.isVisible()) {
        console.log('Consulta iniciada em Configurações > Sobre',await check.innerText())
        await check.click({timeout:9000})
      }
      action=await choose(win=>win.locator('[id="setting-field-about.updates"]'),20000)
    }
    buttonRoute='Configurações > Sobre > Atualizações'
  }
  fs.writeFileSync(path.join(root,'acao-interface-104.json'),JSON.stringify({buttonObserved:Boolean(action),route:action?buttonRoute:null}),{flag:'wx'})
  const dialog=page.getByRole('dialog')
  if(action){
    console.log('Caminho do botão',buttonRoute)
    console.log('Acionando a atualização pela interface',await action.innerText())
    await action.click({timeout:15000,noWaitAfter:true})
  }else{
    await snapshot('sobre')
    throw Error('O botão de instalação não apareceu depois de continuar localmente. Nenhum IPC de instalação acionado.')
  }
  const deadline=Date.now()+17*60*1000
  let nextLog=0, newPid=null, firstFailedAt=0
  let recovery = false
  while(Date.now()<deadline) {
    const list=pids(), v=version()
    if(Date.now()>=nextLog) {
      nextLog=Date.now()+30000
      const events=await oldApp.evaluate(()=>globalThis.qaNativeEvents).catch(()=>[])
      console.log('Estado observado',JSON.stringify({version:v,oldRunning:list.includes(oldPid),newRunning:list.some(p=>p!==oldPid),events}))
      const err=await dialog.getByRole('button',{name:/^(Retry|Try again|Tentar novamente)$/i}).isVisible().catch(()=>false)
      if(err) {
        const entries=await oldApp.evaluate(()=>globalThis.qaNativeErrorCodes).catch(()=>[])
        const t=await dialog.innerText().catch(()=>'')
        const fingerprint={native:entries,ui:{timeout:/timed out|timeout|tempo esgotado/i.test(t),signature:/code signature|assinatura|validat/i.test(t),unreadable:/cannot be read by the verifier|not signed at all/i.test(t),storage:/no space left|disco cheio/i.test(t)},oldStillRunning:pids().includes(oldPid),installed:version()}
        console.log('Diagnóstico sanitizado da falha',JSON.stringify(fingerprint))
        if(!firstFailedAt) firstFailedAt=Date.now()
        if (Date.now() - firstFailedAt >= 90000 && version() === old && pids().includes(oldPid)) {
          assert.ok(fingerprint.ui.timeout && events.includes('update-downloaded'))
          assert.ok(!events.includes('error') && entries.length === 0)
          console.log('Tempo esgotado com o download aceito pelo macOS. Encerrando pelo menu do sistema.')
          recovery = true
          execFileSync('/usr/bin/osascript', ['-e','tell application id "br.com.migrai.desktop" to quit'], {timeout:90000})
          break
        }
      }
    }
    if(v===target && !list.includes(oldPid) && list.length===1) {newPid=list[0];break}
    await sleep(1000)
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
  const routes=fs.readFileSync(path.join(root,'rotas.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l))
  assert.ok(routes.some(r=>r.type==='request' && r.file===zip && r.method==='GET'),'O cliente não solicitou o ZIP pela rota pública')
  assert.ok(routes.some(r=>r.type==='redirect' && r.file===zip && [302,307].includes(r.status) && r.exact),'Destino público do redirecionamento não observado')
  console.log('Rotas consultadas pelo cliente',JSON.stringify(routes))
  if (pids().length > 0) {
    assert.equal(pids().length, 1)
    execFileSync('/usr/bin/osascript',['-e','tell application id "br.com.migrai.desktop" to quit'],{timeout:90000})
  }
  for(let i=0;i<120 && pids().length;i++) await sleep(1000)
  assert.equal(pids().length,0)
  console.log('Resultado da troca', JSON.stringify({recovery,firstAttempt:!firstFailedAt}))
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
run().then(()=>process.exit(0)).catch(err=>{console.error(String(err.message).slice(0,1600));process.exit(1)})

