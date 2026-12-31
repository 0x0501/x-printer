import { eq, inArray, sql } from "drizzle-orm"
import { db, jobs, pdfObjects, uploads } from "@/api/db"
import { failure } from "@/api/http"
import type { Transaction } from "@/api/queue"
import { bucket } from "@/api/storage"

const unreferenced = sql`not exists (
  select 1 from ${uploads} where ${uploads.objectKey} = ${pdfObjects.objectKey}
) and not exists (
  select 1 from ${jobs} where ${pdfObjects.objectKey} in (${jobs.objectKey}, ${jobs.frontKey}, ${jobs.backKey}) and ${jobs.fileDeletedAt} is null
)`

export async function releasePdf(objectKey: string) {
  await db.transaction(async tx => {
    const match = eq(pdfObjects.objectKey, objectKey)
    const [locked] = await tx.select().from(pdfObjects).where(match).for("update")
    if (!locked) return
    const [removed] = await tx
      .delete(pdfObjects)
      .where(sql`${match} and ${unreferenced}`)
      .returning()
    if (removed) await bucket.file(objectKey).delete()
  })
}

export async function purgeUnusedPdfs() {
  const unused = await db.select({ key: pdfObjects.objectKey }).from(pdfObjects).where(unreferenced)
  for (const { key } of unused) await releasePdf(key)
}

export async function storePdfs<Result>(
  content: Map<string, Uint8Array>,
  attach: (tx: Transaction, keys: ReadonlyMap<string, string>) => Promise<Result>
) {
  const hashes = [...content.keys()].sort()
  const candidates = hashes.map(sha256 => ({ sha256, objectKey: `jobs/${crypto.randomUUID()}.pdf` }))
  for (;;) {
    const reserved = await db
      .insert(pdfObjects)
      .values(candidates)
      .onConflictDoNothing({ target: pdfObjects.sha256 })
      .returning()
    try {
      const stored = await db.transaction(async tx => {
        const rows = await tx
          .select()
          .from(pdfObjects)
          .where(inArray(pdfObjects.sha256, hashes))
          .orderBy(pdfObjects.sha256)
          .for("update")
        if (rows.length !== hashes.length) return
        const keys = new Map<string, string>()
        for (const { sha256, objectKey } of rows) {
          const file = bucket.file(objectKey)
          if (!(await file.exists())) await file.write(content.get(sha256!)!, { type: "application/pdf" })
          keys.set(sha256!, objectKey)
        }
        return { result: await attach(tx, keys) }
      })
      if (!stored) continue
      if (stored.result === undefined) {
        for (const row of reserved) await releasePdf(row.objectKey)
      }
      return stored.result
    } catch (error) {
      for (const row of reserved) await releasePdf(row.objectKey).catch(failure)
      throw error
    }
  }
}
