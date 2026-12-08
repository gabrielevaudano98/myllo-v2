import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { verifyIssuedPdf } from '../server/verifyIssuedPdf.ts'
import { issuedPdfRendererVersion } from '../src/issuedPdfRenderer.ts'

const fixture = {
  reference: 'P-PROVA',
  issuedAt: Date.UTC(2026, 9, 24, 22, 30),
  title: 'Tinteggiatura e finitura a cera',
  client: 'Società di prova',
  style: 'essential',
  rows: [{ description: 'Soggiorno · Pittura lavabile', detail: '25 m²', amount: '€ 450,00' }],
  subtotal: '€ 450,00',
  discount: '€ 20,00',
  total: '€ 430,00',
}
const multipageRows = Array.from({ length: 42 }, (_, index) => ({
  description: `Parete ${index + 1} · Finitura a cera`,
  detail: '12 m² · Colore avorio',
  amount: '€ 180,00',
}))
const snapshots = [
  fixture,
  { ...fixture, reference: 'P-MULTIPAGINA', style: 'band', rows: multipageRows, subtotal: '€ 7.560,00', total: '€ 7.540,00' },
]
const mount = '/__pdf-verification'
const result = Promise.withResolvers()
const html = `<!doctype html><meta charset="utf-8"><title>Myllo PDF</title>
<script type="module">
  const response = await (async () => {
    const { renderIssuedPdf } = await import('/src/issuedPdf.ts')
    return Promise.all(${JSON.stringify(snapshots)}.map(async snapshot => {
      const blob = await renderIssuedPdf(snapshot)
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let binary = ''
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
      }
      return { pdf: btoa(binary), mediaType: blob.type }
    }))
  })().then(pdfs => ({ pdfs }), error => ({ error: String(error) }))
  await fetch('${mount}/result', { method: 'POST', body: JSON.stringify(response) })
</script>`

const profile = await mkdtemp(join(tmpdir(), 'myllo-pdf-chromium-'))
let vite
let chromium
let deadline
try {
  vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { host: '127.0.0.1', hmr: false, watch: null },
    logLevel: 'error',
    plugins: [{
      name: 'myllo-pdf-verification',
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          if (request.method === 'GET' && request.url === mount) {
            response.setHeader('content-type', 'text/html; charset=utf-8')
            response.end(html)
          } else if (request.method === 'POST' && request.url === mount + '/result') {
            try {
              const data = await Array.fromAsync(request)
              result.resolve(JSON.parse(Buffer.concat(data).toString('utf8')))
              response.end()
            } catch (error) {
              result.reject(error)
              response.statusCode = 400
              response.end()
            }
          } else next()
        })
      },
    }],
  })
  await vite.listen(0)
  const { port } = vite.httpServer.address()
  const url = `http://127.0.0.1:${port}${mount}`
  chromium = spawn(process.env.MYLLO_CHROMIUM ?? 'chromium', [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--user-data-dir=${profile}`, url,
  ], { stdio: 'ignore' })
  chromium.once('error', result.reject)
  chromium.once('exit', code => result.reject(new Error(`Chromium exited before emitting PDFs (${code})`)))
  deadline = setTimeout(() => result.reject(new Error('Chromium did not emit PDFs within 30 seconds')), 30_000)

  const browser = await result.promise
  assert.ok(!browser.error, browser.error)
  assert.equal(browser.pdfs.length, snapshots.length)
  for (const [index, snapshot] of snapshots.entries()) {
    const { pdf, mediaType } = browser.pdfs[index]
    const bytes = Buffer.from(pdf, 'base64')
    assert.equal(mediaType, 'application/pdf')
    assert.equal(await verifyIssuedPdf(snapshot, issuedPdfRendererVersion, bytes), true, `Failed replay for ${snapshot.reference}`)
    const pages = Number(bytes.toString('latin1').match(/\/Type \/Pages\b[^>]*\/Count (\d+)/u)?.[1])
    assert.ok(index === 0 ? pages === 1 : pages > 1, `Unexpected page count for ${snapshot.reference}`)
    const altered = Buffer.from(bytes)
    altered[altered.length - 1] ^= 1
    assert.equal(await verifyIssuedPdf(snapshot, issuedPdfRendererVersion, altered), false)
    const digest = createHash('sha256').update(bytes).digest('hex')
    console.log(`${snapshot.reference} · ${pages} pagine · ${bytes.length} byte · SHA-256 ${digest}`)
  }
} finally {
  clearTimeout(deadline)
  if (chromium?.pid && chromium.exitCode === null && chromium.signalCode === null) {
    const close = once(chromium, 'close')
    chromium.kill()
    await close
  }
  await vite?.close()
  await rm(profile, { recursive: true, force: true })
}
