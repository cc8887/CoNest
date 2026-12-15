import { createHash, randomBytes } from 'node:crypto'

export const portalNonce = () => randomBytes(32).toString('base64url')
export const portalDigest = (value: string) => createHash('sha256').update(value).digest('hex')
