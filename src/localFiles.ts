import { Capacitor } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'

export type LocalFileResult = 'downloaded' | 'shared' | 'cancelled'

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('Impossibile leggere il file.'))
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Impossibile leggere il file.'))
        return
      }
      resolve(reader.result.slice(reader.result.indexOf(',') + 1))
    }
    reader.readAsDataURL(blob)
  })
}

async function clearOldExports(): Promise<void> {
  try {
    const { files } = await Filesystem.readdir({ path: 'myllo-export', directory: Directory.Cache })
    const expiry = Date.now() - 7 * 24 * 60 * 60 * 1000
    for (const file of files) {
      if (file.type !== 'directory' || !file.mtime || file.mtime >= expiry) continue
      await Filesystem.rmdir({ path: `myllo-export/${file.name}`, directory: Directory.Cache, recursive: true })
        .catch(() => undefined)
    }
  } catch {
    // La cartella non esiste prima della prima esportazione.
  }
}

/** Avvia una destinazione scelta dal titolare per il documento già preparato. */
export async function downloadLocalFile(blob: Blob, filename: string): Promise<LocalFileResult> {
  const safeName = filename.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 180) || 'documento'
  if (!Capacitor.isNativePlatform()) {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = safeName
    document.body.append(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
    return 'downloaded'
  }

  // Ogni esportazione riceve una cartella propria, così due copie possono
  // restare leggibili alle app destinatarie anche se hanno lo stesso nome.
  await clearOldExports()
  const path = `myllo-export/${crypto.randomUUID()}/${safeName}`
  const file = await Filesystem.writeFile({
    path,
    directory: Directory.Cache,
    data: await base64(blob),
    recursive: true,
  })
  try {
    await Share.share({ files: [file.uri], dialogTitle: 'Scegli dove salvare o condividere' })
    return 'shared'
  } catch (error) {
    if (error instanceof Error && error.message === 'Share canceled') {
      await Filesystem.deleteFile({ path, directory: Directory.Cache }).catch(() => undefined)
      return 'cancelled'
    }
    throw error
  }
}
