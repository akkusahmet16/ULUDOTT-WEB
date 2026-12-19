import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { withTransaction, type DbTx } from "../../lib/database/transaction.ts";
import { appendAudit, type Actor } from "../../lib/logging/audit.ts";
import { requirePermission } from "../admin/domain/permissions.ts";
import {
  eventInput,
  announcementInput,
  visible,
  displayStatus,
  type ContentType,
  type ContentRecord,
  type PublicContent,
} from "./domain.ts";
import { find, all, write, table, record } from "./repository.ts";
import { refreshApplicationCards } from "../cards/application/card-revision.ts";
import { enqueueWalletRevoke } from "../../worker/durable-jobs.ts";
const checkRevision = (row: ContentRecord, revision: unknown) => {
  if (
    !z.int().positive().safeParse(revision).success ||
    row.revision !== revision
  )
    throw Error("Sürüm çakışması");
};
const permission = (
  actor: Actor,
  type: ContentType,
  row?: ContentRecord | null,
) =>
  requirePermission(
    actor,
    "publication.write",
    type === "event" ? row?.id : (row?.eventId ?? undefined),
  );
async function media(tx: DbTx, id: string | null, published = false) {
  if (!id) return;
  const a = await tx.execute(
    sql`select * from media_assets where id=${id} for update`,
  );
  if (a[0]?.status !== "ready") throw Error("Afiş hazır değil");
  if (published) {
    const v = await tx.execute(
      sql`select id from media_variants where asset_id=${id} and mime_type='image/webp' and published_at is not null`,
    );
    if (!v.length || !a[0].alt_text) throw Error("Afiş yayımlanmalı");
  }
}
async function eventPoster(tx: DbTx, id: string) {
  const rows = await tx.execute(sql`select id from media_variants where asset_id=${id} and purpose='event-poster-webp' and width=1080 and height=1350`);
  if (!rows.length) throw Error("Etkinlik afişi tam 1080×1350 olmalı");
}
async function liveCta(tx: DbTx, url: string | null, now: Date) {
  if (!url) return true;
  const match = /^\/(etkinlikler|duyurular)\/([a-z0-9-]+)$/.exec(url);
  if (!match) return true;
  const targetType = match[1] === "etkinlikler" ? "event" : "announcement";
  const rows = await tx.execute(
    sql`select * from ${table(targetType)} where slug=${match[2]}`,
  );
  return !!rows[0] && visible(record(rows[0]), now, targetType);
}
export async function save(
  type: ContentType,
  actor: Actor,
  input: unknown,
  id?: string,
  revision?: number,
) {
  const data =
    type === "event" ? eventInput.parse(input) : announcementInput.parse(input);
  if (id) z.uuid().parse(id);
  return withTransaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${type}))`);
    const current = id ? await find(tx, type, id) : null;
    if (id && !current) throw Error("İçerik yok");
    if (current) permission(actor, type, current);
    else
      requirePermission(
        actor,
        "publication.write",
        "eventId" in data ? (data.eventId ?? undefined) : undefined,
      );
    if (type === "announcement" && "eventId" in data)
      requirePermission(actor, "publication.write", data.eventId ?? undefined);
    await media(
      tx,
      data.mediaId,
      !!current && !["draft", "archived"].includes(current.status),
    );
    if (type === "event" && data.mediaId && data.mediaId !== current?.mediaId)
      await eventPoster(tx, data.mediaId);
    if (current) {
      const locked = (await find(tx, type, current.id, true))!;
      checkRevision(locked, revision);
      if (!["draft", "archived"].includes(current.status) && !data.publishAt)
        data.publishAt = current.publishAt;
    }
    const aliases = await tx.execute(
      sql`select content_id from content_redirects where content_type=${type} and old_slug=${data.slug}`,
    );
    if (aliases.length && aliases[0].content_id !== id)
      throw Error("Slug kullanılıyor");
    const used = await tx.execute(
      sql`select id from ${table(type)} where slug=${data.slug}`,
    );
    if (used.length && used[0].id !== id) throw Error("Slug kullanılıyor");
    if (current && current.slug !== data.slug) {
      await tx.execute(
        sql`delete from content_redirects where content_type=${type} and old_slug=${data.slug} and content_id=${id}`,
      );
      await tx.execute(
        sql`insert into content_redirects(content_type,content_id,old_slug) values(${type},${id},${current.slug}) on conflict(content_type,old_slug) do nothing`,
      );
    }
    if (type === "event" && "formId" in data && data.formId) {
      const f = id
        ? await tx.execute(
            sql`select id from forms where id=${data.formId} and event_id=${id}`,
          )
        : await tx.execute(
            sql`select id from forms where id=${data.formId} and event_id is null`,
          );
      if (!f.length) throw Error("Form aynı etkinliğe bağlı olmalı");
    }
    const year =
      type === "event" && "kind" in data && data.kind === "ulujam"
        ? data.year === undefined
          ? current?.year ?? null
          : data.year
        : null;
    if (year !== null) {
      const existing = await tx.execute(
        sql`select event_id from event_years where year=${year}`,
      );
      if (existing[0] && existing[0].event_id !== current?.id)
        throw Error("UluJam yılı başka etkinliğe bağlı");
    }
    const result = await write(tx, type, data, id);
    if (type === "event") {
      if (year === null)
        await tx.execute(
          sql`delete from event_years where event_id=${result.id}`,
        );
      else
        await tx.execute(
          sql`insert into event_years(event_id,year) values(${result.id},${year}) on conflict(event_id) do update set year=excluded.year`,
        );
      result.year = year;
      if (!current && actor.roles.includes("event_manager"))
        await tx.execute(
          sql`insert into admin_event_scopes(admin_id,event_id) values(${actor.adminId},${result.id}) on conflict do nothing`,
        );
    }
    if (type === "event" && current && current.title !== result.title) {
      const affected = await tx.execute(
        sql`select id from applications where event_id=${result.id}::uuid order by id`,
      );
      await refreshApplicationCards(
        tx,
        affected.map((row) => String(row.id)),
      );
    }
    if (type === "event" && "featuredPosition" in data) {
      await tx.execute(
        sql`delete from featured_slots where event_id=${result.id}`,
      );
      if (data.featuredPosition !== null)
        await tx.execute(
          sql`insert into featured_slots(event_id,position) values(${result.id},${data.featuredPosition})`,
        );
      result.featuredPosition = data.featuredPosition;
    }
    await appendAudit(
      tx,
      actor,
      `${type}.saved`,
      { type, id: result.id },
      { revision: result.revision, changedFields: ["title", "slug"] },
    );
    return result;
  });
}
export async function preview(type: ContentType, id: string, actor: Actor) {
  z.uuid().parse(id);
  return withTransaction(async (tx) => {
    const row = await find(tx, type, id);
    if (!row) throw Error("İçerik yok");
    permission(actor, type, row);
    if (type === "event") {
      const slot = await tx.execute(
        sql`select position from featured_slots where event_id=${id}`,
      );
      row.featuredPosition = (slot[0]?.position as number) ?? null;
    }
    return row;
  });
}
export async function list(type: ContentType, actor: Actor) {
  if (!actor.roles.some((r) => ["content_editor", "event_manager"].includes(r)))
    throw Error("Yetki yok");
  return withTransaction(async (tx) =>
    (await all(tx, type)).filter((row) => {
      try {
        permission(actor, type, row);
        return true;
      } catch {
        return false;
      }
    }),
  );
}
export async function transition(
  type: ContentType,
  id: string,
  actor: Actor,
  revision: number,
  status: "publish" | "draft" | "ended" | "cancelled" | "archived",
) {
  z.uuid().parse(id);
  return withTransaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${type}))`);
    const initial = await find(tx, type, id);
    if (!initial) throw Error("İçerik yok");
    permission(actor, type, initial);
    if (status === "publish") await media(tx, initial.mediaId, true);
    const row = (await find(tx, type, id, true))!;
    checkRevision(row, revision);
    if (type === "announcement" && ["ended", "cancelled"].includes(status))
      throw Error("Geçersiz durum");
    let next: string = status,
      publishAt = row.publishAt;
    if (status === "publish") {
      if (type === "event" && !row.startsAt && row.slug === "coffee-talk")
        throw Error("Yayın için tarih gerekli");
      if (
        type === "announcement" &&
        !(await liveCta(tx, row.ctaUrl, row.publishAt ?? new Date()))
      )
        throw Error("CTA hedefi yayında değil");
      if (type === "announcement" && !row.body.trim())
        throw Error("İçerik gerekli");
      publishAt ??= new Date();
      if (
        type === "announcement" &&
        row.unpublishAt &&
        row.unpublishAt <= new Date()
      )
        throw Error("Yayın penceresi bitti");
      next = publishAt > new Date() ? "scheduled" : "published";
    }
    if (status === "draft") publishAt = null;
    const rows = await tx.execute(
      sql`update ${table(type)} set status=${next}, publish_at=${publishAt?.toISOString() ?? null}, unpublish_at=${status === "draft" ? null : (row.unpublishAt?.toISOString() ?? null)},revision=revision+1 where id=${id} returning *`,
    );
    const result = record(rows[0]);
    result.year = row.year;
    await appendAudit(
      tx,
      actor,
      `${type}.status_changed`,
      { type, id },
      {
        revision: result.revision,
        previousRevision: row.revision,
        status: next,
      },
    );
    return result;
  });
}
async function enrich(
  tx: DbTx,
  row: ContentRecord,
  now: Date,
): Promise<PublicContent> {
  if (!(await liveCta(tx, row.ctaUrl, now)))
    row = { ...row, ctaUrl: null, ctaLabel: null };
  let image: PublicContent["image"] = null;
  if (row.posterUrl) {
    image = {
      id: row.posterUrl,
      url: row.posterUrl,
      width: 1080,
      height: 1350,
      altText: row.title,
    };
  } else if (row.mediaId) {
    const v = await tx.execute(
      sql`select v.id,v.width,v.height,a.alt_text from media_variants v join media_assets a on a.id=v.asset_id where a.id=${row.mediaId} and a.status='ready' and v.published_at is not null and v.mime_type='image/webp'`,
    );
    if (v[0])
      image = {
        id: v[0].id as string,
        url: `/media/${v[0].id}`,
        width: v[0].width as number,
        height: v[0].height as number,
        altText: v[0].alt_text as string,
      };
  }
  let applicationUrl: string | null = null;
  if (
    ["general", "ulujam"].includes(row.kind ?? "") &&
    displayStatus(row, now) === "published"
  ) {
    if (row.ctaUrl?.trim()) {
      applicationUrl = row.ctaUrl.trim();
    } else if (row.formId) {
      const [f] = await tx.execute(
        sql`select f.slug from forms f join form_versions v on v.id=f.current_version_id and v.form_id=f.id where f.id=${row.formId} and f.event_id=${row.id} and f.status='published' and v.published_at is not null and f.opens_at<=${now.toISOString()}::timestamptz and (f.closes_at is null or f.closes_at>${now.toISOString()}::timestamptz)`,
      );
      if (f && /^[a-z0-9-]{1,100}$/.test(String(f.slug)))
        applicationUrl = "/basvuru/" + f.slug;
    }
  }
  let categoryName: string | null = null;
  if (row.categoryId) {
    const [c] = await tx.execute(
      sql`select name from event_categories where id=${row.categoryId}`,
    );
    if (c?.name) categoryName = String(c.name);
  }
  return {
    ...row,
    displayStatus: displayStatus(row, now),
    applicationUrl,
    categoryName,
    image,
  };
}
export async function publicBySlug(
  type: ContentType,
  slug: string,
  now = new Date(),
) {
  return withTransaction(async (tx) => {
    const rows = await tx.execute(
      sql`select * from ${table(type)} where slug=${slug}`,
    );
    let row = rows[0] ? record(rows[0]) : null;
    let redirectSlug: string | undefined;
    if (!row) {
      const aliases = await tx.execute(
        sql`select content_id from content_redirects where content_type=${type} and old_slug=${slug}`,
      );
      if (aliases[0]) {
        row = await find(tx, type, aliases[0].content_id as string);
        redirectSlug = row?.slug;
      }
    }
    if (!row || !visible(row, now, type)) return null;
    return { ...(await enrich(tx, row, now)), redirectSlug };
  });
}
export async function publicList(type: ContentType, now = new Date()) {
  return withTransaction(async (tx) => {
    const rows = await tx.execute(
      type === "event"
        ? sql`select * from ${table(type)} where status in ('scheduled','published','ended','cancelled') and publish_at<=${now.toISOString()} order by publish_at desc,id limit 100`
        : sql`select * from ${table(type)} where status in ('scheduled','published','ended','cancelled') and publish_at<=${now.toISOString()} and (unpublish_at is null or unpublish_at>${now.toISOString()}) order by publish_at desc,id limit 100`,
    );
    return Promise.all(rows.map(record).map((row) => enrich(tx, row, now)));
  });
}
export async function featured(now = new Date()) {
  return withTransaction(async (tx) => {
    const rows = await tx.execute(
      sql`select e.*,s.position as featured_position from featured_slots s join events e on e.id=s.event_id order by s.position`,
    );
    return Promise.all(
      rows
        .map(record)
        .filter(
          (x) =>
            visible(x, now, "event") &&
            displayStatus(x, now) !== "ended" &&
            x.status !== "cancelled",
        )
        .map((x) => enrich(tx, x, now)),
    );
  });
}

const DEFAULT_EVENT_CATEGORIES: ReadonlyArray<{ name: string; slug: string }> = [
  { name: "Eğitim", slug: "egitim" },
  { name: "Eğlence", slug: "eglence" },
  { name: "GameJam", slug: "gamejam" },
  { name: "Topluluk Buluşması", slug: "topluluk-bulusmasi" },
  { name: "Yarışma", slug: "yarisma" },
];

export async function editorOptions(actor: Actor) {
  if (!actor.roles.some((r) => ["content_editor", "event_manager"].includes(r)))
    throw Error("Yetki yok");
  return withTransaction(async (tx) => {
    let categories = await tx.execute(
      sql`select id,name from event_categories order by name limit 100`,
    );
    if (!categories.length) {
      for (const cat of DEFAULT_EVENT_CATEGORIES) {
        await tx.execute(
          sql`insert into event_categories (id, name, slug) values (gen_random_uuid(), ${cat.name}, ${cat.slug}) on conflict (slug) do nothing`,
        );
      }
      categories = await tx.execute(
        sql`select id,name from event_categories order by name limit 100`,
      );
    }
    const scoped = actor.roles.includes("content_editor")
      ? sql``
      : sql`where event_id in (${
          actor.eventScopes.length
            ? sql.join(
                actor.eventScopes.map((id) => sql`${id}::uuid`),
                sql`, `,
              )
            : sql`null::uuid`
        })`;
    const rows = await tx.execute(
      sql`select id,title,event_id from forms ${scoped} order by title limit 100`,
    );
    return {
      categories: categories.map((x) => ({
        id: x.id as string,
        name: x.name as string,
      })),
      forms: rows.map((x) => ({
        id: x.id as string,
        title: x.title as string,
        eventId: x.event_id as string | null,
      })),
    };
  });
}

const indexablePublication = z.object({
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  lastModified: z.coerce.date(),
});

// Salt okunur sitemap entegrasyonu: şema/mutasyon değiştirmeden gerçek son
// düzenleme zamanını mevcut audit indeksinden alır; 100 kayıt sınırı yoktur.
export async function listIndexablePublications(
  type: ContentType,
  now = new Date(),
) {
  return withTransaction(async (tx) => {
    const rows = await tx.execute(sql`
      select c.slug, coalesce(
        (select max(a.created_at) from audit_logs a where a.object_type=${type} and a.object_id=c.id),
        c.created_at
      ) as "lastModified"
      from ${table(type)} c
      where c.status in ('scheduled','published','ended','cancelled')
        and c.publish_at<=${now.toISOString()}
        and (c.unpublish_at is null or c.unpublish_at>${now.toISOString()})
      order by c.slug
    `);
    return z.array(indexablePublication).parse(rows);
  });
}

export async function remove(
  type: ContentType,
  id: string,
  actor: Actor,
  expectedRevision?: number,
) {
  return withTransaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${type}))`);
    const current = await find(tx, type, id, true);
    if (!current) throw Error("İçerik bulunamadı");
    permission(actor, type, current);
    if (expectedRevision !== undefined) {
      checkRevision(current, expectedRevision);
    }

    if (type === "event") {
      const subCount = await tx.execute(
        sql`select count(*)::int as count from submissions where event_id=${id}`,
      );
      const count = Number((subCount[0] as { count?: unknown })?.count ?? 0);
      if (count > 0) {
        throw Error("Bu etkinliğe ait kullanıcı başvuruları olduğu için doğrudan silinemez. Durumunu 'Arşiv' yapabilirsiniz.");
      }
      // Clean up child rows in strict FK-safe order (without touching immutable form_versions).
      await tx.execute(sql`delete from event_gallery where event_id=${id}`);
      await tx.execute(sql`delete from admin_event_scopes where event_id=${id}`);
      await tx.execute(sql`delete from featured_slots where event_id=${id}`);
      await tx.execute(sql`delete from event_years where event_id=${id}`);
      await tx.execute(sql`delete from awards where event_id=${id}`);
      await tx.execute(sql`delete from finalists where event_id=${id}`);
      const activePasses = await tx.execute(
        sql`select wp.id, wp.provider, wp.object_id, wp.revision, wp.provider_state from wallet_passes wp join cards c on c.id=wp.card_id join applications a on a.id=c.application_id where a.event_id=${id} and wp.provider='google' and wp.provider_state!='revoked'`,
      );
      for (const pass of activePasses) {
        if (pass.object_id) {
          await enqueueWalletRevoke(
            tx,
            String(pass.id),
            Number(pass.revision) + 1,
            String(pass.object_id),
            true,
          );
        }
      }
      await tx.execute(
        sql`delete from apple_registrations where pass_id in (select wp.id from wallet_passes wp join cards c on c.id=wp.card_id join applications a on a.id=c.application_id where a.event_id=${id})`,
      );
      await tx.execute(
        sql`delete from wallet_passes where card_id in (select c.id from cards c join applications a on a.id=c.application_id where a.event_id=${id})`,
      );
      await tx.execute(
        sql`delete from cards where application_id in (select id from applications where event_id=${id})`,
      );
      await tx.execute(
        sql`delete from game_credits where game_id in (select id from games where event_id=${id}) or application_id in (select id from applications where event_id=${id})`,
      );
      await tx.execute(
        sql`delete from application_skills where application_id in (select id from applications where event_id=${id})`,
      );
      await tx.execute(sql`delete from memberships where event_id=${id}`);
      await tx.execute(
        sql`delete from team_sessions where team_id in (select id from teams where event_id=${id})`,
      );
      await tx.execute(
        sql`delete from team_access where team_id in (select id from teams where event_id=${id})`,
      );
      await tx.execute(
        sql`delete from team_approvals where team_id in (select id from teams where event_id=${id})`,
      );
      await tx.execute(sql`delete from games where event_id=${id}`);
      await tx.execute(sql`delete from teams where event_id=${id}`);
      await tx.execute(sql`delete from applications where event_id=${id}`);
      await tx.execute(sql`update events set form_id=null where id=${id}`);
      await tx.execute(sql`update forms set event_id=null where event_id=${id}`);
      await tx.execute(sql`update announcements set event_id=null where event_id=${id}`);
    }

    await tx.execute(
      sql`delete from content_redirects where content_type=${type} and content_id=${id}`,
    );
    await tx.execute(sql`delete from ${table(type)} where id=${id}`);

    await appendAudit(
      tx,
      actor,
      `${type}.deleted`,
      { type, id },
      { revision: current.revision, changedFields: ["status"] },
    );
    return { success: true, id };
  });
}


