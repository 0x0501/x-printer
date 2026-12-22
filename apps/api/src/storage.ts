import { S3Client } from "bun"
import { required } from "@/api/db"

const storage = {
  endpoint: required("S3_ENDPOINT"),
  region: process.env.S3_REGION || "us-east-1",
  accessKeyId: required("S3_ACCESS_KEY_ID"),
  secretAccessKey: required("S3_SECRET_ACCESS_KEY"),
  bucket: required("S3_BUCKET")
}

export const bucket = new S3Client(storage)
export const downloads = new S3Client({ ...storage, endpoint: process.env.S3_PUBLIC_ENDPOINT || storage.endpoint })
export const maxPdf = 30 * 1024 * 1024
