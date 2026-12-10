ObjC.import('AppKit')
function run(argv) {
  const pid = Number(argv[0])
  if (!Number.isSafeInteger(pid) || pid < 2) throw Error('PID')
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid)
  if (!app || app.isNil() || app.terminated) return 'stopped'
  if (ObjC.unwrap(app.bundleIdentifier) !== 'br.com.migrai.desktop' ||
    ObjC.unwrap(app.bundleURL.path) !== '/Applications/MIGRAI Desktop.app') throw Error('Identidade inesperada')
  if (!app.finishedLaunching) return 'starting'
  return 'ready'
}
