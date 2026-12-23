import { canDeleteJobFile, type StoredFile } from "@x-printer/shared"
import { and, eq, inArray, isNull, sql } from "drizzle-orm"
import { z } from "zod"
import { apiKeys, db, jobs, uploads } from "@/api/db"
import { HttpError, idSchema } from "@/api/http"
import { uploadFile } from "@/api/print-files"
import { bucket } from "@/api/storage"

const uploadId = z.uuid().toLowerCase()
const reference = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("jobs"), id: idSchema }),
  z.object({ kind: z.literal("uploads"), id: uploadId })
])

async function listPrefix(kind: StoredFile["kind"]) {
  const files: StoredFile[] = []
  const prefix = `${kind}/`
  let startAfter: string | undefined
  do {
    const page = await bucket.list({ prefix, startAfter })
    const objects = new Map<string, { bytes: number; createdAt: string }>()
    for (const { key, size, lastModified } of page.contents ?? []) {
      if (!key.endsWith(".pdf")) continue
      const id = kind === "jobs" ? key : key.slice(prefix.length, -4)
      if (kind === "uploads" && uploadId.safeParse(id).data !== id) continue
      if (size === undefined || !lastModified) throw new HttpError(502, "storage")
      objects.set(id, { bytes: size, createdAt: lastModified })
    }
    if (kind === "jobs") {
      const rows = await db
        .select({
          id: jobs.id,
          key: jobs.objectKey,
          name: jobs.fileName,
          source: jobs.destination,
          pages: jobs.pages,
          state: jobs.state,
          settings: jobs.settings
        })
        .from(jobs)
        .where(and(inArray(jobs.objectKey, [...objects.keys()]), isNull(jobs.fileDeletedAt)))
      for (const { key, name, ...job } of rows)
        files.push({ ...job, kind, name: name ?? `${job.id}.pdf`, ...objects.get(key)! })
    } else {
      const rows = await db
        .select({
          id: uploads.id,
          name: uploads.fileName,
          pages: uploads.pages,
          expiresAt: uploads.expiresAt,
          source: sql<string>`upper(${apiKeys.protocol}) || ' · ' || ${apiKeys.name}`
        })
        .from(uploads)
        .innerJoin(apiKeys, eq(uploads.apiKeyId, apiKeys.id))
        .where(inArray(uploads.id, [...objects.keys()]))
      for (const { name, expiresAt, ...upload } of rows)
        files.push({
          ...upload,
          kind,
          name: name ?? `${upload.id}.pdf`,
          expiresAt: expiresAt.toISOString(),
          ...objects.get(upload.id)!
        })
    }
    startAfter = page.isTruncated ? page.contents?.at(-1)?.key : undefined
  } while (startAfter)
  return files
}

export async function listFiles() {
  const [jobFiles, sourceFiles] = await Promise.all([listPrefix("jobs"), listPrefix("uploads")])
  return [...jobFiles, ...sourceFiles]
}

export async function readFile(params: Record<string, string>, download: boolean) {
  const { kind, id } = reference.parse(params)
  const [record] =
    kind === "jobs"
      ? await db
          .select({ key: jobs.objectKey, name: jobs.fileName })
          .from(jobs)
          .where(and(eq(jobs.id, id), isNull(jobs.fileDeletedAt)))
      : await db
          .select({ key: sql<null>`null`, name: uploads.fileName })
          .from(uploads)
          .where(eq(uploads.id, id))
  if (!record) throw new HttpError(404, "file_missing")
  const file = record.key ? bucket.file(record.key) : uploadFile(id)
  if (!(await file.exists())) throw new HttpError(404, "file_missing")
  const name = encodeURIComponent(record.name ?? `${id}.pdf`).replaceAll("'", "%27")
  return new Response(file.stream(), {
    headers: {
      "Content-Type": "application/pdf",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${id}.pdf"; filename*=UTF-8''${name}`
    }
  })
}

export async function deleteFile(params: Record<string, string>) {
  const { kind, id } = reference.parse(params)
  await db.transaction(async tx => {
    if (kind === "uploads") {
      const [file] = await tx.delete(uploads).where(eq(uploads.id, id)).returning({ id: uploads.id })
      if (!file) throw new HttpError(404, "file_missing")
      await uploadFile(id).delete()
      return
    }
    const [job] = await tx
      .select({ key: jobs.objectKey, state: jobs.state })
      .from(jobs)
      .where(and(eq(jobs.id, id), isNull(jobs.fileDeletedAt)))
      .for("update")
    if (!job) throw new HttpError(404, "file_missing")
    if (!canDeleteJobFile(job.state)) throw new HttpError(409, "file_busy")
    await tx
      .update(jobs)
      .set({ fileDeletedAt: sql`now()`, fileName: null })
      .where(eq(jobs.id, id))
    await bucket.file(job.key).delete()
  })
}
