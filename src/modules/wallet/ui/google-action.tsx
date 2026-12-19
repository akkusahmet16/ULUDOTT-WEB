"use client";
import { useState } from "react";
import { useTranslator } from "../../../i18n/client.tsx";
import { isSafeGoogleWalletUrl } from "../../../lib/ui/sanitize-src.ts";
export function GoogleAction({ cardToken }: { cardToken: string }) {
  const t = useTranslator();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [url, setUrl] = useState<string | null>(null);
  async function prepare() {
    setBusy(true);
    setError("");
    setUrl(null);
    try {
      const csrf = await fetch("/api/forms/csrf", { cache: "no-store" });
      if (!csrf.ok) throw Error();
      const { csrfToken } = await csrf.json();
      const response = await fetch(
        "/api/wallet/google/" + encodeURIComponent(cardToken),
        {
          method: "POST",
          headers: { "x-csrf-token": csrfToken },
          cache: "no-store",
        },
      );
      const data = await response.json();
      if (!response.ok || !isSafeGoogleWalletUrl(data.url)) throw Error();
      setUrl(data.url);
    } catch {
      setError(t("cards.googleCreateError"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <button type="button" disabled={busy} onClick={prepare}>
        {busy
          ? t("cards.googlePreparingButton")
          : t("cards.googleCreateLinkButton")}
      </button>
      {error && <p role="alert">{error}</p>}
      {url && (
        <p>
          <a href={url} rel="noopener noreferrer" target="_blank">
            {t("cards.googleOpenInWalletLink")}
          </a>
        </p>
      )}
    </div>
  );
}
