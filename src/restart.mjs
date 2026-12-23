export async function restartView(web, options, { config, launch, signal }) {
  delete web.configurationExport
  await web.stop()
  signal.throwIfAborted()
  const evidence = await config(options.patchFile, options.env)
  signal.throwIfAborted()
  await launch(options)
  signal.throwIfAborted()
  web.configurationExport = evidence
}
