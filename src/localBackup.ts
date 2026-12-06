import { decodeBackup, encodeBackup, MAX_BACKUP_PAYLOAD_BYTES } from './backup'
import { parseLocalBackup } from './backupPayload'
import { mergeLocalArchive, readLocalArchive } from './drafts'

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 16_384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16_384))
  }
  return btoa(binary)
}

export async function exportLocalBackup(password: string): Promise<Blob> {
  const { drafts, documents, catalog, settings } = await readLocalArchive()
  if (documents.reduce((total, item) => total + item.pdf.size, 0) > MAX_BACKUP_PAYLOAD_BYTES * 3 / 4) {
    throw new Error('backup-size')
  }
  const portable = []
  for (const document of documents) {
    const { pdf, ...metadata } = document
    portable.push({ ...metadata, pdfBase64: base64(new Uint8Array(await pdf.arrayBuffer())) })
  }
  const payload = JSON.stringify({ format: 'myllo-local-backup', version: 3, catalog, settings, exportedAt: Date.now(), drafts, documents: portable })
  await parseLocalBackup(payload)
  return encodeBackup(payload, password)
}

export async function restoreLocalBackup(file: Blob, password: string) {
  const archive = await parseLocalBackup(await decodeBackup(file, password))
  return mergeLocalArchive(archive)
}
