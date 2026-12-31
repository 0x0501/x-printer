import { canDeleteJobFile, type StoredFile } from "@x-printer/shared"
import { and, eq, inArray, isNull, sql } from "drizzle-orm"
import { z } from "zod"
import { apiKeys, db, jobs, uploads } from "@/api/db"
import { HttpError, idSchema } from "@/api/http"
import { releasePdf } from "@/api/pdf-objects"
import { bucket } from "@/api/storage"

const uploadId = z.uuid().toLowerCase()
const reference = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("jobs"), id: idSchema }),
  z.object({ kind: z.literal("uploads"), id: uploadId })
])

async function listPrefix(kind: StoredFile["kind"]) {
  const files: StoredFile[] = []
  const prefix = `${kind}/`
  // A pass PDF can be shared by several jobs or appear on another storage listing page.
  const passOwner = new Map<string, StoredFile>()
  const uncounted = new Map<string, number>()
  let startAfter: string | undefined
  do {
    const page = await bucket.list({ prefix, startAfter })
    const objects = new Map<string, number>()
    for (const { key, size } of page.contents ?? []) {
      if (!key.endsWith(".pdf")) continue
      if (size === undefined) throw new HttpError(502, "storage")
      objects.set(key, size)
    }
    const keys = [...objects.keys()]
    const counted = new Set<string>()
    function usage(key: string) {
      const bytes = objects.get(key)!
      const storedBytes = counted.has(key) ? 0 : bytes
      counted.add(key)
      return { bytes, storedBytes }
    }
    if (kind === "jobs") {
      const rows = await db
        .select({
          id: jobs.id,
          key: jobs.objectKey,
          front: jobs.frontKey,
          back: jobs.backKey,
          name: jobs.fileName,
          source: jobs.destination,
          pages: jobs.pages,
          createdAt: jobs.createdAt,
          state: jobs.state,
          settings: jobs.settings
        })
        .from(jobs)
        .where(and(inArray(jobs.objectKey, keys), isNull(jobs.fileDeletedAt)))
      for (const { key, front, back, name, createdAt, ...job } of rows) {
        const file: StoredFile = {
          ...job,
          kind,
          name: name ?? `${job.id}.pdf`,
          createdAt: createdAt.toISOString(),
          ...usage(key)
        }
        files.push(file)
        for (const pass of [front, back]) if (pass) passOwner.set(pass, file)
      }
    }
    const sources = await db
      .select({
        id: uploads.id,
        key: uploads.objectKey,
        name: uploads.fileName,
        pages: uploads.pages,
        createdAt: uploads.createdAt,
        expiresAt: uploads.expiresAt,
        source: sql<string>`upper(${apiKeys.protocol}) || ' · ' || ${apiKeys.name}`
      })
      .from(uploads)
      .innerJoin(apiKeys, eq(uploads.apiKeyId, apiKeys.id))
      .where(inArray(uploads.objectKey, keys))
    for (const { key, name, createdAt, expiresAt, ...upload } of sources)
      files.push({
        ...upload,
        kind: "uploads",
        name: name ?? `${upload.id}.pdf`,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        ...usage(key)
      })
    if (kind === "jobs") {
      for (const [key, bytes] of objects) if (!counted.has(key)) uncounted.set(key, bytes)
    }
    startAfter = page.isTruncated ? page.contents?.at(-1)?.key : undefined
  } while (startAfter)
  for (const [key, file] of passOwner) file.storedBytes += uncounted.get(key) ?? 0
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
      : await db.select({ key: uploads.objectKey, name: uploads.fileName }).from(uploads).where(eq(uploads.id, id))
  if (!record) throw new HttpError(404, "file_missing")
  const file = bucket.file(record.key)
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
  const keys = await db.transaction(async tx => {
    if (kind === "uploads") {
      const [file] = await tx.delete(uploads).where(eq(uploads.id, id)).returning({ key: uploads.objectKey })
      if (!file) throw new HttpError(404, "file_missing")
      return [file.key]
    }
    const [job] = await tx
      .select({ key: jobs.objectKey, front: jobs.frontKey, back: jobs.backKey, state: jobs.state })
      .from(jobs)
      .where(and(eq(jobs.id, id), isNull(jobs.fileDeletedAt)))
      .for("update")
    if (!job) throw new HttpError(404, "file_missing")
    if (!canDeleteJobFile(job.state)) throw new HttpError(409, "file_busy")
    await tx
      .update(jobs)
      .set({ fileDeletedAt: sql`now()`, fileName: null })
      .where(eq(jobs.id, id))
    return [job.key, job.front, job.back]
  })
  for (const key of new Set(keys)) if (key) await releasePdf(key)
}
