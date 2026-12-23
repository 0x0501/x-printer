import { S3Client } from "bun"
import { required } from "@/api/db"

export const bucketName = process.env.S3_BUCKET || "x-printer"
export const storageEndpoint = process.env.S3_ENDPOINT || "http://127.0.0.1:9000"
const storage = {
  endpoint: storageEndpoint,
  region: process.env.S3_REGION || "us-east-1",
  accessKeyId: process.env.S3_ACCESS_KEY_ID || "xprinter",
  secretAccessKey: required("S3_SECRET_ACCESS_KEY"),
  bucket: bucketName
}

export const bucket = new S3Client(storage)
export const downloads = new S3Client({ ...storage, endpoint: process.env.S3_PUBLIC_ENDPOINT || storage.endpoint })
export const maxPdf = 30 * 1024 * 1024
export const maxUploadBody = Math.ceil(maxPdf / 3) * 4 + 1024 * 1024

export function storedName(encoded: string | null) {
  try {
    return encoded ? pdfName(decodeURIComponent(encoded)) : null
  } catch {
    return null
  }
}

export function pdfName(name: string) {
  const base = name
    .split(/[/\\]/)
    .at(-1)
    ?.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
    .trim()
  if (!base) return null
  const stem = Array.from(base.replace(/\.pdf$/i, ""))
    .slice(0, 200)
    .join("")
  return `${stem}.pdf`
}
