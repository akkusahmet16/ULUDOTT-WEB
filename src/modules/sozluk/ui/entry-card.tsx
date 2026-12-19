"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { useLocale, useTranslator } from "../../../i18n/client.tsx";
import { formatDate } from "../../../i18n/format.ts";
import { SozlukMarkupRenderer } from "./markup-renderer.tsx";
import { sozlukHref } from "./sozluk-links.ts";

export interface SozlukEntryCardItem {
  readonly id: string;
  readonly content: string;
  readonly upvotes: number;
  readonly downvotes: number;
  readonly favoritesCount: number;
  readonly createdAt: string;
  readonly editedAt: string | null;
  readonly author: {
    readonly id: string;
    readonly nick: string;
    readonly rank: string;
  };
  readonly topic?: {
    readonly slug: string;
    readonly title: string;
  };
  readonly viewerVote: -1 | 0 | 1;
  readonly viewerFavorited: boolean;
}

export function SozlukEntryCard({
  item,
  index,
  viewerAuthorId,
  viewerRank,
  isSubdomain,
  onRequireAuth,
}: {
  item: SozlukEntryCardItem;
  index?: number;
  viewerAuthorId?: string;
  viewerRank?: string;
  isSubdomain: boolean;
  onRequireAuth: () => void;
}) {
  const t = useTranslator();
  const locale = useLocale();
  const [upvotes, setUpvotes] = useState(item.upvotes);
  const [downvotes, setDownvotes] = useState(item.downvotes);
  const [vote, setVote] = useState<-1 | 0 | 1>(item.viewerVote);
  const [favorited, setFavorited] = useState(item.viewerFavorited);
  const [favCount, setFavCount] = useState(item.favoritesCount);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.content);
  const [content, setContent] = useState(item.content);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [edited, setEdited] = useState(Boolean(item.editedAt));
  const [reporting, setReporting] = useState(false);
  const [reportReason, setReportReason] = useState("spam");
  const [reportNote, setReportNote] = useState("");
  const [reportSubmitting, setReportSubmitting] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportSent, setReportSent] = useState(false);
  const [deleted, setDeleted] = useState(false);

  const voteSeqRef = useRef(0);
  const confirmedVoteRef = useRef({
    vote: item.viewerVote,
    upvotes: item.upvotes,
    downvotes: item.downvotes,
  });
  const favSeqRef = useRef(0);
  const confirmedFavRef = useRef({
    favorited: item.viewerFavorited,
    favCount: item.favoritesCount,
  });

  if (deleted) return null;

  const isSelfEntry = Boolean(viewerAuthorId && viewerAuthorId === item.author.id);
  const canModify =
    viewerAuthorId === item.author.id ||
    viewerRank === "moderator" ||
    viewerRank === "admin";

  // Oy: sıralı optimistic güncelleme; eski yanıtları yok say, hata olursa onaylı duruma dön.
  async function handleVote(targetValue: 1 | -1) {
    if (!viewerAuthorId) {
      onRequireAuth();
      return;
    }
    if (isSelfEntry) return;
    const seq = ++voteSeqRef.current;
    const nextValue: -1 | 0 | 1 = vote === targetValue ? 0 : targetValue;
    let up = upvotes;
    let down = downvotes;
    if (vote === 1) up -= 1;
    if (vote === -1) down -= 1;
    if (nextValue === 1) up += 1;
    if (nextValue === -1) down += 1;
    setVote(nextValue);
    setUpvotes(Math.max(0, up));
    setDownvotes(Math.max(0, down));

    try {
      const res = await fetch(`/api/sozluk/entries/${item.id}/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: nextValue }),
      });
      if (seq !== voteSeqRef.current) return;
      if (res.status === 404) {
        setDeleted(true);
        return;
      }
      if (!res.ok) throw new Error("vote-failed");
      const data = (await res.json()) as {
        upvotes: number;
        downvotes: number;
        userVote: -1 | 0 | 1;
      };
      if (seq !== voteSeqRef.current) return;
      confirmedVoteRef.current = {
        vote: data.userVote,
        upvotes: data.upvotes,
        downvotes: data.downvotes,
      };
      setUpvotes(data.upvotes);
      setDownvotes(data.downvotes);
      setVote(data.userVote);
    } catch {
      if (seq !== voteSeqRef.current) return;
      setVote(confirmedVoteRef.current.vote);
      setUpvotes(confirmedVoteRef.current.upvotes);
      setDownvotes(confirmedVoteRef.current.downvotes);
    }
  }

  async function handleFavorite() {
    if (!viewerAuthorId) {
      onRequireAuth();
      return;
    }
    const seq = ++favSeqRef.current;
    const nextFavorited = !favorited;
    setFavorited(nextFavorited);
    setFavCount(Math.max(0, favCount + (nextFavorited ? 1 : -1)));
    try {
      const res = await fetch(`/api/sozluk/entries/${item.id}/favorite`, {
        method: "POST",
      });
      if (seq !== favSeqRef.current) return;
      if (res.status === 404) {
        setDeleted(true);
        return;
      }
      if (!res.ok) throw new Error("favorite-failed");
      const data = (await res.json()) as {
        favorited: boolean;
        favoritesCount: number;
      };
      if (seq !== favSeqRef.current) return;
      confirmedFavRef.current = {
        favorited: data.favorited,
        favCount: data.favoritesCount,
      };
      setFavorited(data.favorited);
      setFavCount(data.favoritesCount);
    } catch {
      if (seq !== favSeqRef.current) return;
      setFavorited(confirmedFavRef.current.favorited);
      setFavCount(confirmedFavRef.current.favCount);
    }
  }

  async function handleSaveEdit() {
    if (saving) return;
    setEditError(null);
    setSaving(true);
    try {
      const res = await fetch(`/api/sozluk/entries/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: draft }),
      });
      if (res.status === 404) {
        setDeleted(true);
        return;
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setEditError(data.error ?? t("errors.operationFailed"));
        return;
      }
      setContent(draft);
      setEdited(true);
      setEditing(false);
    } catch {
      setEditError(t("errors.operationFailed"));
    } finally {
      setSaving(false);
    }
  }

  // Silme: onaydan sonra entry anında kaybolur; sunucu reddederse geri gelir.
  async function handleDelete() {
    if (!window.confirm(t("sozluk.deleteConfirm"))) return;
    setDeleted(true);
    try {
      const res = await fetch(`/api/sozluk/entries/${item.id}`, {
        method: "DELETE",
      });
      if (res.ok || res.status === 404) return;
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setDeleted(false);
      window.alert(data.error ?? t("sozluk.deleteError"));
    } catch {
      setDeleted(false);
      window.alert(t("sozluk.deleteError"));
    }
  }

  async function handleReport() {
    if (!viewerAuthorId) {
      onRequireAuth();
      return;
    }
    if (reportSubmitting) return;
    setReportError(null);
    setReportSubmitting(true);
    try {
      const res = await fetch(`/api/sozluk/entries/${item.id}/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reportReason, note: reportNote }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setReportError(data.error ?? t("errors.operationFailed"));
        return;
      }
      setReporting(false);
      setReportSent(true);
    } catch {
      setReportError(t("errors.operationFailed"));
    } finally {
      setReportSubmitting(false);
    }
  }

  const authorHref = sozlukHref(
    `/yazar/${encodeURIComponent(item.author.nick)}`,
    isSubdomain,
  );

  return (
    <li id={`entry-${item.id}`} className="sozluk-entry">
      {item.topic && (
        <h2 className="sozluk-entry-topic">
          <Link href={sozlukHref(`/${item.topic.slug}`, isSubdomain)}>
            {item.topic.title}
          </Link>
        </h2>
      )}

      <div className="sozluk-entry-row">
        {index !== undefined && (
          <span className="sozluk-entry-index" aria-hidden="true">
            {index}
          </span>
        )}
        <div className="sozluk-entry-content">
          {editing ? (
            <div className="sozluk-inline-form">
              {editError && <p className="sozluk-error">{editError}</p>}
              <textarea
                className="sozluk-input sozluk-textarea"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
              <div className="sozluk-form-actions">
                <button
                  type="button"
                  className="sozluk-btn sozluk-btn-primary"
                  onClick={handleSaveEdit}
                  disabled={saving}
                >
                  {saving ? t("sozluk.loadingLabel") : t("sozluk.saveButton")}
                </button>
                <button
                  type="button"
                  className="sozluk-btn"
                  onClick={() => {
                    setEditing(false);
                    setEditError(null);
                    setDraft(content);
                  }}
                >
                  {t("sozluk.cancelButton")}
                </button>
              </div>
            </div>
          ) : (
            <SozlukMarkupRenderer content={content} isSubdomain={isSubdomain} />
          )}
        </div>
      </div>

      <footer className="sozluk-entry-footer">
        <div className="sozluk-entry-feedback">
          <button
            type="button"
            className="sozluk-vote sozluk-vote-up"
            data-active={vote === 1}
            disabled={isSelfEntry}
            onClick={() => handleVote(1)}
            aria-label={t("sozluk.sukelaButton")}
            title={t("sozluk.sukelaButton")}
          >
            <span aria-hidden="true" className="sozluk-vote-icon">{"▲"}</span>
            {upvotes > 0 && <span className="sozluk-vote-count">{upvotes}</span>}
          </button>
          <button
            type="button"
            className="sozluk-vote sozluk-vote-down"
            data-active={vote === -1}
            disabled={isSelfEntry}
            onClick={() => handleVote(-1)}
            aria-label={t("sozluk.copButton")}
            title={t("sozluk.copButton")}
          >
            <span aria-hidden="true" className="sozluk-vote-icon">{"▼"}</span>
            {downvotes > 0 && <span className="sozluk-vote-count">{downvotes}</span>}
          </button>
          <button
            type="button"
            className="sozluk-vote sozluk-vote-fav"
            data-active={favorited}
            onClick={handleFavorite}
            aria-label={t("sozluk.favoriteButton")}
            title={t("sozluk.favoriteButton")}
          >
            <span aria-hidden="true" className="sozluk-vote-icon">{"✦"}</span>
            {favCount > 0 && <span className="sozluk-vote-count">{favCount}</span>}
          </button>

          <span className="sozluk-entry-tools">
            <button
              type="button"
              className="sozluk-tool"
              onClick={() => setReporting((prev) => !prev)}
            >
              {t("sozluk.reportButton")}
            </button>
            {canModify && !editing && (
              <>
                <button type="button" className="sozluk-tool" onClick={() => setEditing(true)}>
                  {t("sozluk.editButton")}
                </button>
                <button
                  type="button"
                  className="sozluk-tool sozluk-tool-danger"
                  onClick={handleDelete}
                >
                  {t("sozluk.deleteButton")}
                </button>
              </>
            )}
          </span>
        </div>

        <div className="sozluk-entry-meta">
          <span className="sozluk-entry-date">
            {formatDate(item.createdAt, locale)}
            {edited && ` · ${t("sozluk.editedLabel")}`}
          </span>
          <Link href={authorHref} className="sozluk-entry-author">
            {item.author.nick}
          </Link>
          <Link href={authorHref} className="sozluk-entry-avatar" aria-hidden="true" tabIndex={-1}>
            {item.author.nick.slice(0, 1)}
          </Link>
        </div>
      </footer>

      {reporting && (
        <div className="sozluk-inline-form">
          {reportError && <p className="sozluk-error">{reportError}</p>}
          <select
            className="sozluk-input"
            value={reportReason}
            onChange={(e) => setReportReason(e.target.value)}
          >
            <option value="spam">{t("sozluk.reportReasonSpam")}</option>
            <option value="harassment">{t("sozluk.reportReasonHarassment")}</option>
            <option value="rule_violation">{t("sozluk.reportReasonRule")}</option>
            <option value="spoiler">{t("sozluk.reportReasonSpoiler")}</option>
            <option value="other">{t("sozluk.reportReasonOther")}</option>
          </select>
          <input
            className="sozluk-input"
            value={reportNote}
            onChange={(e) => setReportNote(e.target.value)}
          />
          <div className="sozluk-form-actions">
            <button
              type="button"
              className="sozluk-btn sozluk-btn-primary"
              onClick={handleReport}
              disabled={reportSubmitting}
            >
              {reportSubmitting ? t("sozluk.loadingLabel") : t("sozluk.reportSubmit")}
            </button>
          </div>
        </div>
      )}

      {reportSent && <p className="sozluk-muted">{t("sozluk.reportSent")}</p>}
    </li>
  );
}
