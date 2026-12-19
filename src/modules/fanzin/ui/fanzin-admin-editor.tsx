"use client";
import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import { formRequest } from "../../forms/ui/admin-fetch";
import { SiteAssetPicker } from "../../media/ui/site-asset-picker";
import { adminTrDictionary } from "../../../i18n/dictionaries/admin-tr";
import type { FanzinIssueInput } from "../application/fanzin-admin-service";
import styles from "./fanzin-admin.module.css";
import editorStyles from "../../site-settings/ui/admin-editors.module.css";

export function FanzinAdminEditor({ issueId }: { issueId?: string }) {
  const router = useRouter();
  const isNew = !issueId || issueId === "yeni";

  const [form, setForm] = useState<FanzinIssueInput>({
    id: isNew
      ? typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : "fanzin-" + Date.now()
      : issueId,
    issueNumber: 1,
    title: "",
    slug: "",
    subtitle: "",
    season: "Bahar",
    year: 2026,
    description: "",
    pageCount: 0,
    pdfUrl: "",
    pdfFileSize: "",
    coverImageUrl: "",
    status: "draft",
  });

  const [activeTab, setActiveTab] = useState<"basic" | "pdf">("basic");
  const [loading, setLoading] = useState(!isNew);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current) {
        clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (isNew) {
      async function fetchNextNumber() {
        try {
          const res = await fetch("/api/admin/fanzin");
          if (res.ok) {
            const list = await res.json();
            if (Array.isArray(list) && list.length > 0) {
              const maxNo = Math.max(
                ...list.map((i: { issueNumber?: number }) => i.issueNumber || 0),
                0,
              );
              setForm((prev) => ({ ...prev, issueNumber: maxNo + 1 }));
            }
          }
        } catch {
          // ignore
        }
      }
      fetchNextNumber();
    } else if (issueId) {
      let active = true;
      async function load() {
        try {
          const res = await fetch(`/api/admin/fanzin/${issueId}`);
          if (!active) return;
          if (res.ok) {
            const json = await res.json();
            if (json.issue) {
              setForm({
                id: json.issue.id,
                issueNumber: json.issue.issueNumber,
                title: json.issue.title,
                slug: json.issue.slug,
                subtitle: json.issue.subtitle ?? "",
                season: json.issue.season,
                year: json.issue.year,
                description: json.issue.description,
                pageCount: json.issue.pageCount,
                pdfUrl: json.issue.pdfUrl,
                pdfFileSize: json.issue.pdfFileSize ?? "",
                coverImageUrl: json.issue.coverImageUrl ?? "",
                status: json.issue.status,
              });
              setLoadFailed(false);
            } else {
              setLoadFailed(true);
              setMessage("Hata: Fanzin sayısı bulunamadı.");
            }
          } else {
            setLoadFailed(true);
            setMessage("Hata: Fanzin sayısı yüklenemedi.");
          }
        } catch (err) {
          console.error("Failed to load issue:", err);
          if (active) {
            setLoadFailed(true);
            setMessage("Hata: Fanzin sayısı yüklenemedi.");
          }
        } finally {
          if (active) {
            setLoading(false);
          }
        }
      }
      load();
      return () => {
        active = false;
      };
    }
  }, [isNew, issueId]);

  async function handleSave(
    e?: React.FormEvent,
    overrideStatus?: "draft" | "published" | "upcoming",
  ) {
    if (e) e.preventDefault();
    setSaving(true);
    setMessage("");

    const targetStatus = overrideStatus ?? form.status;
    const cleanTitle = form.title.trim();

    if (!cleanTitle) {
      setMessage("Hata: Lütfen fanzin sayısı için bir başlık girin.");
      setSaving(false);
      return;
    }

    const cleanSlug =
      form.slug.trim() ||
      cleanTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)+/g, "");

    const payload: FanzinIssueInput = {
      ...form,
      title: cleanTitle,
      slug: cleanSlug,
      status: targetStatus,
    };

    try {
      await formRequest("/api/admin/fanzin", payload);
      setForm(payload);
      setMessage(
        targetStatus === "published"
          ? "Fanzin sayısı başarıyla yayımlandı ve okuyuculara açıldı."
          : targetStatus === "upcoming"
            ? "Fanzin sayısı 'Yakında' durumu ile kaydedildi."
            : "Fanzin taslağı başarıyla kaydedildi. Sitede gizli kalacaktır.",
      );
      if (isNew) {
        if (redirectTimerRef.current) {
          clearTimeout(redirectTimerRef.current);
        }
        redirectTimerRef.current = setTimeout(() => {
          router.push("/admin/fanzin");
        }, 1200);
      }
    } catch (err: unknown) {
      setMessage("Hata: " + ((err instanceof Error ? err.message : "Hata") || "Kaydedilemedi."));
    } finally {
      setSaving(false);
    }
  }

  function handleTitleChange(title: string) {
    const slug = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)+/g, "");
    setForm({ ...form, title, slug: form.slug ? form.slug : slug });
  }

  if (loading) return <div className={styles.loading}>Sayı yükleniyor...</div>;

  if (loadFailed) {
    return (
      <div className={styles.container}>
        <header className={styles.header}>
          <div>
            <span className={styles.eyebrow}>
              <Link href="/admin/fanzin" style={{ color: "inherit", textDecoration: "none" }}>
                ← FANZİN LİSTESİNE DÖN
              </Link>
            </span>
            <h1 className={styles.title}>
              {adminTrDictionary.fanzin.loadErrorTitle}
            </h1>
          </div>
        </header>
        <div className={editorStyles.alertError}>
          {message || adminTrDictionary.fanzin.loadErrorFallback}
        </div>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <div>
          <span className={styles.eyebrow}>
            <Link href="/admin/fanzin" style={{ color: "inherit", textDecoration: "none" }}>
              ← FANZİN LİSTESİNE DÖN
            </Link>
          </span>
          <h1 className={styles.title}>
            {isNew ? "YENİ FANZİN SAYISI" : `SAYI #${String(form.issueNumber).padStart(2, "0")} DÜZENLE`}
          </h1>
          <p className={styles.subtitle}>
            Fanzin künye bilgilerini, PDF dijital baskı dosyasını ve yayın durumunu ayarlayın.
          </p>
        </div>
        <div className={editorStyles.tabs}>
          <button
            type="button"
            className={`${editorStyles.tabBtn} ${activeTab === "basic" ? editorStyles.tabActive : ""}`}
            onClick={() => setActiveTab("basic")}
          >
            01 Temel Bilgiler & Künye
          </button>
          <button
            type="button"
            className={`${editorStyles.tabBtn} ${activeTab === "pdf" ? editorStyles.tabActive : ""}`}
            onClick={() => setActiveTab("pdf")}
          >
            02 PDF & Dijital Varlık
          </button>
        </div>
      </header>

      {message && (
        <div className={message.startsWith("Hata") ? editorStyles.alertError : editorStyles.alertSuccess}>
          {message}
        </div>
      )}

      <form
        noValidate
        onSubmit={(e) => void handleSave(e)}
        className={editorStyles.formGrid}
      >
        {activeTab === "basic" && (
          <div className={editorStyles.panelBox}>
            <div className={editorStyles.panelHeader}>
              <span className={editorStyles.panelNumber}>01</span>
              <h3>SAYI BİLGİLERİ & YAYIN DURUMU</h3>
            </div>

            <div className={editorStyles.fieldRow}>
              <div className={editorStyles.fieldGroup} style={{ maxWidth: "140px" }}>
                <label className={editorStyles.label}>Sayı Numarası</label>
                <input
                  type="number"
                  className={editorStyles.input}
                  value={form.issueNumber}
                  onChange={(e) => setForm({ ...form, issueNumber: parseInt(e.target.value, 10) || 1 })}
                  required
                  min={1}
                />
              </div>
              <div className={editorStyles.fieldGroup}>
                <label className={editorStyles.label}>Sayı Başlığı (Tema)</label>
                <input
                  type="text"
                  className={editorStyles.input}
                  value={form.title}
                  onChange={(e) => handleTitleChange(e.target.value)}
                  placeholder="Örn: Vice & Pixels"
                  required
                />
              </div>
              <div className={editorStyles.fieldGroup}>
                <label className={editorStyles.label}>URL Slug</label>
                <input
                  type="text"
                  className={editorStyles.input}
                  value={form.slug}
                  onChange={(e) => setForm({ ...form, slug: e.target.value })}
                  placeholder="sayi-01"
                  required
                />
              </div>
            </div>

            <div className={editorStyles.fieldRow}>
              <div className={editorStyles.fieldGroup}>
                <label className={editorStyles.label}>Alt Başlık (Opsiyonel)</label>
                <input
                  type="text"
                  className={editorStyles.input}
                  value={form.subtitle || ""}
                  onChange={(e) => setForm({ ...form, subtitle: e.target.value })}
                  placeholder="Retro-fütüristik neon dünyalar ve piksel sanatı"
                />
              </div>
              <div className={editorStyles.fieldGroup} style={{ maxWidth: "160px" }}>
                <label className={editorStyles.label}>Dönem / Sezon</label>
                <input
                  type="text"
                  className={editorStyles.input}
                  value={form.season}
                  onChange={(e) => setForm({ ...form, season: e.target.value })}
                  placeholder="Bahar, Güz, Kış..."
                  required
                />
              </div>
              <div className={editorStyles.fieldGroup} style={{ maxWidth: "120px" }}>
                <label className={editorStyles.label}>Yıl</label>
                <input
                  type="number"
                  className={editorStyles.input}
                  value={form.year}
                  onChange={(e) => setForm({ ...form, year: parseInt(e.target.value, 10) || 2026 })}
                  required
                />
              </div>
            </div>

            <div className={editorStyles.fieldGroup}>
              <label className={editorStyles.label}>Editörden & Tanıtım Özeti</label>
              <textarea
                className={editorStyles.textarea}
                rows={4}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="Bu sayıda topluluğumuzun ürettiği oyunlar, konsept çizimler ve söyleşiler yer alıyor..."
                required
              />
            </div>

            <div className={editorStyles.fieldGroup}>
              <label className={editorStyles.label}>Yayın Durumu</label>
              <div className={editorStyles.radioGroup} style={{ flexDirection: "row", gap: "24px" }}>
                <label className={editorStyles.radioOption}>
                  <input
                    type="radio"
                    name="status"
                    checked={form.status === "draft"}
                    onChange={() => setForm({ ...form, status: "draft" })}
                  />
                  <span>Taslak (Gizli)</span>
                </label>
                <label className={editorStyles.radioOption}>
                  <input
                    type="radio"
                    name="status"
                    checked={form.status === "published"}
                    onChange={() => setForm({ ...form, status: "published" })}
                  />
                  <span style={{ color: "var(--lime)", fontWeight: "700" }}>Yayında (Canlı)</span>
                </label>
                <label className={editorStyles.radioOption}>
                  <input
                    type="radio"
                    name="status"
                    checked={form.status === "upcoming"}
                    onChange={() => setForm({ ...form, status: "upcoming" })}
                  />
                  <span style={{ color: "var(--coral)" }}>Yakında</span>
                </label>
              </div>
            </div>
          </div>
        )}

        {activeTab === "pdf" && (
          <div className={editorStyles.panelBox}>
            <div className={editorStyles.panelHeader}>
              <span className={editorStyles.panelNumber}>02</span>
              <h3>PDF DİJİTAL BASKI & KAPAK GÖRSELİ</h3>
            </div>

            <div style={{ margin: "12px 0" }}>
              <SiteAssetPicker
                scope="fanzin"
                kind="document"
                label="Fanzin PDF Dosyası (Cihazdan Yükle veya Kütüphaneden Seç)"
                value={form.pdfUrl}
                onChange={(path) => setForm({ ...form, pdfUrl: path })}
              />
            </div>

            <div className={editorStyles.fieldRow}>
              <div className={editorStyles.fieldGroup} style={{ maxWidth: "180px" }}>
                <label className={editorStyles.label}>Tahmini Dosya Boyutu</label>
                <input
                  type="text"
                  className={editorStyles.input}
                  value={form.pdfFileSize || ""}
                  onChange={(e) => setForm({ ...form, pdfFileSize: e.target.value })}
                  placeholder="Örn: 18.4 MB"
                />
              </div>
              <div className={editorStyles.fieldGroup} style={{ maxWidth: "140px" }}>
                <label className={editorStyles.label}>Sayfa Sayısı</label>
                <input
                  type="number"
                  className={editorStyles.input}
                  value={form.pageCount}
                  onChange={(e) => setForm({ ...form, pageCount: parseInt(e.target.value, 10) || 0 })}
                  min={0}
                />
              </div>
            </div>

            <div style={{ margin: "12px 0" }}>
              <SiteAssetPicker
                scope="fanzin"
                kind="image"
                label="Kapak Görseli (Cihazdan Yükle veya Kütüphaneden Seç)"
                value={form.coverImageUrl || ""}
                onChange={(path) => setForm({ ...form, coverImageUrl: path })}
              />
            </div>

            {/* Kapak Önizleme */}
            <div style={{ marginTop: "12px", background: "var(--color-0005)", padding: "16px", borderRadius: "4px", display: "flex", alignItems: "center", gap: "20px" }}>
              <div style={{ width: "90px", height: "125px", borderRadius: "3px", overflow: "hidden", border: "1px solid var(--color-ffffff20)", background: "var(--ink)" }}>
                <Image
                  src={form.coverImageUrl || "/community/02-ulujam/ulujam-vlog-kapak.webp"}
                  alt=""
                  width={90}
                  height={125}
                  style={{ objectFit: "cover" }}
                  unoptimized
                />
              </div>
              <div>
                <strong style={{ color: "var(--cream)" }}>DİJİTAL BASKI ÖNİZLEMESİ</strong>
                <p style={{ fontSize: "13px", color: "var(--admin-muted)", margin: "4px 0" }}>
                  PDF: <code>{form.pdfUrl}</code> ({form.pdfFileSize || "Boyut belirtilmedi"})
                </p>
                <p style={{ fontSize: "12px", color: "var(--purple)" }}>
                  Bu sayı kaydedildiğinde <code>/fanzin</code> rotasındaki Flipbook okuyucusu ile entegre çalışır.
                </p>
              </div>
            </div>
          </div>
        )}

        <div
          className={editorStyles.formFooter}
          style={{
            display: "flex",
            gap: "14px",
            justifyContent: "flex-end",
            alignItems: "center",
          }}
        >
          {form.status === "published" ? (
            <>
              <button
                type="button"
                disabled={saving}
                className={editorStyles.secondaryBtn}
                onClick={() => void handleSave(undefined, "draft")}
                style={{ minWidth: "160px" }}
              >
                {saving ? "KAYDEDİLİYOR..." : "YAYINDAN KALDIR (TASLAK)"}
              </button>
              <button
                type="button"
                disabled={saving}
                className={editorStyles.primaryBtn}
                onClick={() => void handleSave(undefined, "published")}
                style={{ minWidth: "180px" }}
              >
                {saving ? "KAYDEDİLİYOR..." : "GÜNCELLE & KAYDET"}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={saving}
                className={editorStyles.secondaryBtn}
                onClick={() => void handleSave(undefined, form.status === "upcoming" ? "upcoming" : "draft")}
                style={{ minWidth: "160px" }}
              >
                {saving
                  ? "KAYDEDİLİYOR..."
                  : form.status === "upcoming"
                    ? "YAKINDA OLARAK KAYDET"
                    : "TASLAĞI KAYDET"}
              </button>
              <button
                type="button"
                disabled={saving}
                className={editorStyles.primaryBtn}
                onClick={() => void handleSave(undefined, "published")}
                style={{ minWidth: "180px" }}
              >
                {saving ? "YAYIMLANIYOR..." : "YAYIMLA & SİTEDE AÇ"}
              </button>
            </>
          )}
        </div>
      </form>
    </div>
  );
}
