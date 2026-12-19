import "server-only";
import { createHash } from "node:crypto";
import { eq, and, sql, inArray, gt } from "drizzle-orm";
import { z } from "zod";
import { events } from "../../../db/schema/content.ts";
import type { DbTx } from "../../../lib/database/transaction.ts";
import { withTransaction } from "../../../lib/database/transaction.ts";
import {
  forms,
  submissions,
  submissionAnswers,
  submissionFiles,
  submissionStatusHistory,
  consents,
} from "../../../db/schema/forms.ts";
import { idempotencyRecords } from "../../../db/schema/operations.ts";
import { randomToken, tokenHash } from "../../../lib/auth/crypto.ts";
import { settingsSchema } from "../domain/form-settings.ts";
import { boundedJson } from "../domain/form-version.ts";
import { emailIdentity } from "../domain/email-identity.ts";
import { SubmissionError } from "../domain/submission-error.ts";
import { readFormVersion } from "../infrastructure/form-repository.ts";
import {
  canonicalJson,
  encryptReplay,
  decryptReplay,
} from "../infrastructure/submission-repository.ts";
import { validateSubmission } from "./form-validator.ts";
import { validateFormFile } from "./file-policy.ts";
import { applicationEnabled } from "../../site-settings/application/application-gate.ts";
import { putPrivate, removePrivate } from "../../media/infrastructure/object-store.ts";

export const receiptSchema = z.strictObject({
  id: z.uuid(),
  receiptToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  status: z.enum(["received", "waitlisted"]),
  message: z.string().max(2000),
});
export type Receipt = z.infer<typeof receiptSchema>;

const plainAnswersSchema = z.record(z.string(), z.unknown());

type PreparedUpload = {
  id: string;
  fieldKey: string;
  objectKey: string;
  fileName: string;
  mimeType: string;
  bytes: Buffer;
  sha256: string;
};

async function prepareValidatedUploads(
  files: Map<string, File>,
): Promise<PreparedUpload[]> {
  if (files.size > 3) {
    throw new SubmissionError(400, "Dosya alanları geçersiz");
  }
  const prepared: PreparedUpload[] = [];
  for (const [fieldKey, file] of files) {
    const validated = await validateFormFile(file);
    const sha256 = createHash("sha256").update(validated.bytes).digest("hex");
    prepared.push({
      id: validated.id,
      fieldKey,
      objectKey: `form-uploads/${validated.id}`,
      fileName: validated.fileName,
      mimeType: validated.mimeType,
      bytes: validated.bytes,
      sha256,
    });
  }
  prepared.sort((a, b) => a.fieldKey.localeCompare(b.fieldKey));
  return prepared;
}

export async function buildSubmissionRequestHash(
  answers: Record<string, unknown>,
  versionId: string | undefined,
  uploads: Array<{
    fieldKey: string;
    fileName: string;
    mimeType: string;
    byteSize: number;
    sha256: string;
  }>,
): Promise<string> {
  const manifest = [...uploads]
    .sort((a, b) => a.fieldKey.localeCompare(b.fieldKey))
    .map((u) => ({
      fieldKey: u.fieldKey,
      fileName: u.fileName,
      mimeType: u.mimeType,
      byteSize: u.byteSize,
      sha256: u.sha256,
    }));
  if (manifest.length === 0) {
    // Preserve backward-compatible hash format for pre-deploy file-free retries.
    return tokenHash(canonicalJson({ answers, versionId }));
  }
  return tokenHash(canonicalJson({ answers, versionId, files: manifest }));
}

export async function submitForm(
  slug: string,
  input: unknown,
  key: string,
  context: { versionId?: string; files?: Map<string, File> },
): Promise<Receipt> {
  const files = context.files ?? new Map<string, File>();
  // Validate, hash, and upload files OUTSIDE the DB FOR UPDATE transaction lock.
  const preparedUploads = files.size > 0 ? await prepareValidatedUploads(files) : [];
  const uploadedKeys: string[] = [];
  let persistedFiles = false;
  const replayState = { replayed: false };
  try {
    for (const upload of preparedUploads) {
      await putPrivate(upload.objectKey, upload.bytes, upload.mimeType);
      uploadedKeys.push(upload.objectKey);
    }
    const result = await withTransaction(async (tx) => {
      const outcome = await submitFormInTransaction(tx, slug, input, key, {
        ...context,
        preparedUploads,
        replayState,
      });
      return outcome;
    });
    if (replayState.replayed && uploadedKeys.length > 0) {
      await Promise.allSettled(uploadedKeys.map(removePrivate));
    } else {
      persistedFiles = true;
    }
    return result;
  } catch (error) {
    if (!persistedFiles && uploadedKeys.length > 0) {
      await Promise.allSettled(uploadedKeys.map(removePrivate));
    }
    throw error;
  }
}

export async function submitFormInTransaction(
  tx: DbTx,
  slug: string,
  input: unknown,
  key: string,
  context: {
    versionId?: string;
    ulujam?: boolean;
    files?: Map<string, File>;
    uploadedKeys?: string[];
    preparedUploads?: PreparedUpload[];
    replayState?: { replayed: boolean };
  },
): Promise<Receipt> {
  z.string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(100)
    .parse(slug);
  z.string()
    .regex(/^[A-Za-z0-9_-]{16,200}$/)
    .parse(key);
  boundedJson(input);
  const plainInput = plainAnswersSchema.safeParse(input);
  if (!plainInput.success) {
    throw new SubmissionError(400, "Geçersiz yanıt formatı");
  }
  const versionId = context.versionId
    ? z.uuid().parse(context.versionId)
    : undefined;

  const uploads =
    context.preparedUploads ??
    (context.files && context.files.size > 0
      ? await prepareValidatedUploads(context.files)
      : []);

  const requestHash = await buildSubmissionRequestHash(
    plainInput.data,
    versionId,
    uploads.map((u) => ({
      fieldKey: u.fieldKey,
      fileName: u.fileName,
      mimeType: u.mimeType,
      byteSize: u.bytes.length,
      sha256: u.sha256,
    })),
  );

  const [f] = await tx
    .select()
    .from(forms)
    .where(eq(forms.slug, slug))
    .for("update");
  if (!f) throw new SubmissionError(404, "Form bulunamadı");
  let eventRecord: { kind: string; status: string; startsAt: Date | null; endsAt: Date | null } | undefined;
  if (f.eventId) {
    const [e] = await tx
      .select({
        kind: events.kind,
        status: events.status,
        startsAt: events.startsAt,
        endsAt: events.endsAt,
      })
      .from(events)
      .where(eq(events.id, f.eventId));
    eventRecord = e;
    if (e?.kind === "ulujam" && !context.ulujam)
      throw new SubmissionError(
        409,
        "UluJam için özel başvuru akışını kullanın",
      );
  }
  const [{ now }] = await tx.execute(sql`select clock_timestamp() as now`);
  const currentTime = new Date(now as string),
    scope = "form:" + f.id,
    keyHash = tokenHash(key),
    where = and(
      eq(idempotencyRecords.scope, scope),
      eq(idempotencyRecords.keyHash, keyHash),
    );
  const [prior] = await tx.select().from(idempotencyRecords).where(where);
  if (prior && prior.expiresAt > currentTime) {
    if (prior.requestHash !== requestHash)
      throw new SubmissionError(
        409,
        "Bu istek anahtarı farklı bir yanıt için kullanıldı. Yeni gönderim başlatın.",
      );
    if (!prior.responseEncrypted || !prior.resourceId)
      throw new SubmissionError(409, "Gönderim durumu doğrulanamadı");
    const [exists] = await tx
      .select({ id: submissions.id })
      .from(submissions)
      .where(
        and(
          eq(submissions.id, prior.resourceId),
          gt(submissions.expiresAt, currentTime),
        ),
      );
    if (!exists) throw new SubmissionError(410, "Başvuru artık saklanmıyor");
    if (context.replayState) context.replayState.replayed = true;
    return receiptSchema.parse(decryptReplay(prior.responseEncrypted, scope));
  }
  if (prior) await tx.delete(idempotencyRecords).where(where);
  const activeVersionId = f.currentVersionId;
  if (
    f.status !== "published" ||
    !(await applicationEnabled(tx, f.id)) ||
    !activeVersionId ||
    (eventRecord?.kind === "ulujam" &&
      (!["published", "scheduled"].includes(eventRecord.status) ||
        (eventRecord.status === "published" && !eventRecord.startsAt) ||
        (!!eventRecord.endsAt && eventRecord.endsAt <= currentTime))) ||
    (f.opensAt && f.opensAt > currentTime) ||
    (f.closesAt && f.closesAt <= currentTime)
  )
    throw new SubmissionError(409, "Form şu anda başvuru almıyor");
  if (versionId && versionId !== activeVersionId)
    throw new SubmissionError(
      409,
      "Form güncellendi. Sayfayı yenileyip yanıtları tekrar kontrol edin.",
    );
  const version = await readFormVersion(tx, activeVersionId);
  if (!version.publishedAt)
    throw new SubmissionError(409, "Form şu anda başvuru almıyor");
  const fileFields = new Set(
    version.definition.fields
      .filter((field) => field.type === "file")
      .map((field) => field.id),
  );
  const uploadMap = new Map(uploads.map((u) => [u.fieldKey, u]));
  if (
    uploadMap.size > 3 ||
    [...uploadMap.keys()].some((id) => !fileFields.has(id))
  )
    throw new SubmissionError(400, "Dosya alanları geçersiz");
  const supplied = { ...plainInput.data };
  for (const id of fileFields) {
    if (supplied[id] !== undefined && !uploadMap.has(id))
      throw new SubmissionError(400, "Dosya yeniden seçilmeli");
    if (uploadMap.has(id)) supplied[id] = uploadMap.get(id)!.fileName;
  }
  const settings = settingsSchema.parse(f.settings),
    answers = validateSubmission(version, supplied),
    identity = emailIdentity(version.definition),
    email = identity ? String(answers[identity.id]).trim().toLowerCase() : null;
  if (settings.duplicatePolicy === "reject") {
    if (!email)
      throw new SubmissionError(409, "Form ayarları başvuru için uygun değil");
    const [existing] = await tx
      .select({ id: submissions.id })
      .from(submissions)
      .where(
        and(
          eq(submissions.formId, f.id),
          eq(submissions.email, email),
          gt(submissions.expiresAt, currentTime),
        ),
      )
      .limit(1);
    if (existing)
      throw new SubmissionError(
        409,
        "Bu form için daha önce başvuru yapıldı. Önceki makbuzunuzu kullanın.",
      );
  }
  const [{ n }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(submissions)
    .where(
      and(
        eq(submissions.formId, f.id),
        inArray(submissions.status, ["received", "pending", "approved"]),
        gt(submissions.expiresAt, currentTime),
      ),
    );
  const full = f.capacity !== null && n >= f.capacity;
  if (full && !settings.waitlist)
    throw new SubmissionError(409, "Formun kontenjanı doldu");
  const status = full ? ("waitlisted" as const) : ("received" as const),
    receiptToken = randomToken();
  const [s] = await tx
    .insert(submissions)
    .values({
      formId: f.id,
      versionId: version.id,
      eventId: f.eventId,
      email,
      status,
      snapshot: { formTitle: f.title, thankYou: settings.thankYou },
      receiptTokenHash: tokenHash(receiptToken),
      expiresAt: new Date(
        currentTime.getTime() + settings.retentionDays * 86400000,
      ),
    })
    .returning({ id: submissions.id });
  const rows = Object.entries(answers).map(([fieldKey, value]) => ({
    submissionId: s.id,
    versionId: version.id,
    fieldKey,
    value,
  }));
  if (rows.length) await tx.insert(submissionAnswers).values(rows);
  for (const upload of uploads) {
    if (!context.preparedUploads) {
      context.uploadedKeys?.push(upload.objectKey);
      await putPrivate(upload.objectKey, upload.bytes, upload.mimeType);
    }
    await tx.insert(submissionFiles).values({
      id: upload.id,
      submissionId: s.id,
      fieldKey: upload.fieldKey,
      objectKey: upload.objectKey,
      fileName: upload.fileName,
      mimeType: upload.mimeType,
      byteSize: upload.bytes.length,
    });
  }
  await tx
    .insert(submissionStatusHistory)
    .values({ submissionId: s.id, status });
  const granted = version.definition.fields
    .filter((field) => field.type === "consent" && answers[field.id] === true)
    .map((field) => ({
      submissionId: s.id,
      purpose: field.purpose!,
      textVersion: field.consentVersion!,
      grantedAt: currentTime,
    }));
  if (granted.length) await tx.insert(consents).values(granted);
  const receipt: Receipt = {
    id: s.id,
    receiptToken,
    status,
    message: full
      ? "Kontenjan dolu. Başvurunuz bekleme listesine alındı."
      : settings.thankYou,
  };
  await tx.insert(idempotencyRecords).values({
    scope,
    keyHash,
    requestHash,
    resourceId: s.id,
    responseEncrypted: encryptReplay(receipt, scope),
    expiresAt: new Date(currentTime.getTime() + 86400000),
  });
  return receipt;
}
