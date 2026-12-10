'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {execFileSync} = require('node:child_process')
const {setTimeout: sleep} = require('node:timers/promises')
const root = process.env.QA_ROOT
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.QA_RUNNER_ENV, 'github-hosted')
assert.equal(process.env.GITHUB_REPOSITORY, 'brunohelius/migrai-landing')
assert.equal(process.arch, 'arm64')
assert.equal(process.platform, 'darwin')
assert.ok(root && root.startsWith(process.env.RUNNER_TEMP + '/migrai-ota.'))
assert.ok(['old','new'].includes(process.argv[2]))
const {_electron} = require(path.join(root, 'driver/package'))
const appPath = '/Applications/MIGRAI Desktop.app'
const executable = path.join(appPath, 'Contents/MacOS/MIGRAI Desktop')
const old = process.env.QA_INITIAL_VERSION, target = '1.0.21'
assert.ok(['1.0.4','1.0.16'].includes(old))
const oldCommit = {'1.0.4':'b0d6bdffbfe2683c5516f9bfeae00ae90f16dcab','1.0.16':'ffa6e5359f796ed92fa61d526e8e11094fb8b119'}[old]
const targetCommit = 'e47ba44fdd44e998d2acf771c23175ffd40219c7'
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

async function run(){
  assert.equal(pids().length,0)
  const creating=process.argv[2]==='old'
  const env=Object.fromEntries(['HOME','TMPDIR','PATH','USER','LOGNAME','SHELL','LANG','__CF_USER_TEXT_ENCODING'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]))
  const instance=await _electron.launch({executablePath:executable,env,timeout:180000})
  try{
    const info=await instance.evaluate(({app})=>[app.isPackaged,app.getVersion(),app.getPath('userData')])
    const [packaged,active,profile]=info
    assert.equal(packaged,true)
    assert.equal(active,creating?old:target)
    assert.ok(profile.startsWith(process.env.HOME+'/'))
    const page=await windowReady(instance)
    await gateway(page,creating?oldCommit:targetCommit)
    const marker=path.join(profile,'recuperacao-qa-sintetica.txt'), state=path.join(root,'perfil.json')
    const pref={enabled:false,shortcut:'CommandOrControl+Shift+8'}
    if(creating){
      const actual=await page.evaluate(x=>window.hermesDesktop.quickEntry.setSettings(x),pref)
      assert.equal(actual.enabled,pref.enabled); assert.equal(actual.shortcut,pref.shortcut)
      fs.writeFileSync(marker,'marcador sintetico\n',{flag:'wx'})
      fs.writeFileSync(state,JSON.stringify({profile,oldPid:instance.process().pid,pref}),{flag:'wx'})
      console.log('Perfil anterior verificado',JSON.stringify({old,commit:oldCommit,shortcut:true,marker:true}))
    }else{
      const before=JSON.parse(fs.readFileSync(state,'utf8'))
      assert.equal(before.profile,profile)
      assert.notEqual(before.oldPid,instance.process().pid)
      assert.equal(fs.readFileSync(marker,'utf8'),'marcador sintetico\n')
      const after=await page.evaluate(()=>window.hermesDesktop.quickEntry.getSettings())
      assert.equal(after.enabled,before.pref.enabled); assert.equal(after.shortcut,before.pref.shortcut)
      console.log('Perfil preservado após substituir pelo DMG',JSON.stringify({old,target,commit:targetCommit,oldPid:before.oldPid,newPid:instance.process().pid,sameProfile:true,shortcut:true,marker:true,gateway:true}))
    }
  }finally{await instance.close()}
  for(let i=0;i<90 && pids().length;i++) await sleep(1000)
  assert.equal(pids().length,0)
}
run().then(()=>process.exit(0)).catch(e=>{console.error(String(e.message).slice(0,600));process.exit(1)})
