const FORMAT = 'myllo-backup'
const VERSION = 1
const ITERATIONS = 600_000
const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16
export const MAX_BACKUP_PAYLOAD_BYTES = 10 * 1024 * 1024
const MAX_FILE_BYTES = 14 * 1024 * 1024
const MAX_PASSPHRASE_BYTES = 1024
const AAD = new TextEncoder().encode(`${FORMAT}:v${VERSION}`)

type Envelope = {
  format: typeof FORMAT
  version: typeof VERSION
  kdf: 'PBKDF2-SHA-256'
  iterations: typeof ITERATIONS
  cipher: 'AES-256-GCM'
  salt: string
  iv: string
  ciphertext: string
}

export class BackupFormatError extends Error {
  constructor() {
    super('Il file di backup non è valido o usa una versione non supportata.')
    this.name = 'BackupFormatError'
  }
}

export class BackupAuthenticationError extends Error {
  constructor() {
    super('Non è stato possibile aprire il backup. Controlla la passphrase o verifica il file.')
    this.name = 'BackupAuthenticationError'
  }
}

function subtleCrypto(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) throw new Error('La crittografia del browser non è disponibile.')
  return globalThis.crypto.subtle
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function utf8Size(value: string) {
  return new TextEncoder().encode(value).byteLength
}

function validatePassphrase(passphrase: string) {
  if (typeof passphrase !== 'string' || Array.from(passphrase).length < 10) {
    throw new Error('La passphrase deve contenere almeno 10 caratteri.')
  }
  if (utf8Size(passphrase) > MAX_PASSPHRASE_BYTES) {
    throw new Error('La passphrase è troppo lunga.')
  }
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new BackupFormatError()
  }
  try {
    const binary = atob(value)
    return Uint8Array.from(binary, char => char.charCodeAt(0))
  } catch {
    throw new BackupFormatError()
  }
}

async function deriveKey(passphrase: string, salt: Uint8Array) {
  const subtle = subtleCrypto()
  const material = await subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: arrayBuffer(salt), iterations: ITERATIONS },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

function isEnvelope(value: unknown): value is Envelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const envelope = value as Record<string, unknown>
  const expected = ['format', 'version', 'kdf', 'iterations', 'cipher', 'salt', 'iv', 'ciphertext']
  return Object.keys(envelope).length === expected.length
    && expected.every(key => Object.hasOwn(envelope, key))
    && envelope.format === FORMAT
    && envelope.version === VERSION
    && envelope.kdf === 'PBKDF2-SHA-256'
    && envelope.iterations === ITERATIONS
    && envelope.cipher === 'AES-256-GCM'
    && typeof envelope.salt === 'string'
    && typeof envelope.iv === 'string'
    && typeof envelope.ciphertext === 'string'
}

/**
 * Encrypts a serialized backup payload for saving as a local .myllo backup file.
 * The caller remains responsible for creating and validating the backup payload.
 */
export async function encodeBackup(payload: string, password: string): Promise<Blob> {
  if (typeof payload !== 'string') throw new TypeError('Il contenuto del backup deve essere testo.')
  validatePassphrase(password)
  const plaintext = new TextEncoder().encode(payload)
  if (plaintext.byteLength > MAX_BACKUP_PAYLOAD_BYTES) throw new Error('Il backup supera la dimensione massima consentita.')

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const key = await deriveKey(password, salt)
  const encrypted = await subtleCrypto().encrypt(
    { name: 'AES-GCM', iv: arrayBuffer(iv), additionalData: arrayBuffer(AAD), tagLength: TAG_BYTES * 8 },
    key,
    arrayBuffer(plaintext),
  )
  const envelope: Envelope = {
    format: FORMAT,
    version: VERSION,
    kdf: 'PBKDF2-SHA-256',
    iterations: ITERATIONS,
    cipher: 'AES-256-GCM',
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
  }
  const blob = new Blob([JSON.stringify(envelope)], { type: 'application/vnd.myllo.backup+json' })
  if (blob.size > MAX_FILE_BYTES) throw new Error('Il backup supera la dimensione massima consentita.')
  return blob
}

/**
 * Decrypts a local backup. Authentication and text-decoding errors share the
 * same response so callers don't reveal whether an imported file was modified.
 */
export async function decodeBackup(file: Blob, password: string): Promise<string> {
  if (!(file instanceof Blob) || file.size === 0 || file.size > MAX_FILE_BYTES) throw new BackupFormatError()
  validatePassphrase(password)

  let envelope: unknown
  try {
    envelope = JSON.parse(await file.text())
  } catch {
    throw new BackupFormatError()
  }
  if (!isEnvelope(envelope)) throw new BackupFormatError()

  let salt: Uint8Array
  let iv: Uint8Array
  let ciphertext: Uint8Array
  try {
    salt = base64ToBytes(envelope.salt)
    iv = base64ToBytes(envelope.iv)
    ciphertext = base64ToBytes(envelope.ciphertext)
  } catch {
    throw new BackupFormatError()
  }
  if (salt.byteLength !== SALT_BYTES || iv.byteLength !== IV_BYTES
    || ciphertext.byteLength < TAG_BYTES || ciphertext.byteLength > MAX_BACKUP_PAYLOAD_BYTES + TAG_BYTES) {
    throw new BackupFormatError()
  }

  try {
    const key = await deriveKey(password, salt)
    const plaintext = await subtleCrypto().decrypt(
      { name: 'AES-GCM', iv: arrayBuffer(iv), additionalData: arrayBuffer(AAD), tagLength: TAG_BYTES * 8 },
      key,
      arrayBuffer(ciphertext),
    )
    if (plaintext.byteLength > MAX_BACKUP_PAYLOAD_BYTES) throw new BackupAuthenticationError()
    return new TextDecoder('utf-8', { fatal: true }).decode(plaintext)
  } catch (error) {
    if (error instanceof BackupAuthenticationError) throw error
    throw new BackupAuthenticationError()
  }
}
