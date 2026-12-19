"use client";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
async function mutate(path: string, body?: unknown) {
  const csrf = await fetch("/api/admin/csrf", { cache: "no-store" });
  if (!csrf.ok) throw new Error("İstek doğrulanamadı");
  const csrfData = await csrf.json().catch(() => null);
  if (!csrfData || typeof csrfData.csrfToken !== "string") {
    throw new Error("İstek doğrulanamadı");
  }
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-csrf-token": csrfData.csrfToken },
    body: body ? JSON.stringify(body) : undefined,
  });
  const isJson = r.headers.get("content-type")?.includes("application/json");
  const data = isJson ? await r.json().catch(() => null) : null;
  if (!r.ok) {
    throw new Error(
      data && typeof data.error === "string"
        ? data.error
        : `İşlem tamamlanamadı (HTTP ${r.status})`,
    );
  }
}
export function LoginForm({
  allowPanelPassword = true,
}: {
  allowPanelPassword?: boolean;
}) {
  const router = useRouter(),
    [mode, setMode] = useState<"mfa" | "panel">(
      allowPanelPassword ? "panel" : "mfa",
    ),
    [error, setError] = useState(""),
    [pending, setPending] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget,
      data = new FormData(form);
    setError("");
    setPending(true);
    try {
      const payload =
        mode === "mfa"
          ? {
              email: data.get("email"),
              password: data.get("password"),
              mfaCode: data.get("mfaCode"),
            }
          : {
              password: data.get("password"),
            };
      await mutate("/api/admin/login", payload);
      form.reset();
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Giriş tamamlanamadı");
    } finally {
      setPending(false);
    }
  }
  return (
    <form onSubmit={submit}>
      {allowPanelPassword && (
        <div role="tablist" aria-label="Giriş yöntemi">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "mfa"}
            disabled={pending}
            onClick={() => {
              setError("");
              setMode("mfa");
            }}
          >
            Yönetici hesabı (MFA)
          </button>{" "}
          <button
            type="button"
            role="tab"
            aria-selected={mode === "panel"}
            disabled={pending}
            onClick={() => {
              setError("");
              setMode("panel");
            }}
          >
            Panel şifresi
          </button>
        </div>
      )}
      <p>
        {mode === "mfa"
          ? "Yönetici e-postanızı, şifrenizi ve doğrulayıcı/kurtarma kodunuzu girin."
          : "Yönetim paneli için özel şifreyi girin."}
      </p>
      {mode === "mfa" && (
        <p>
          <label>
            E-posta{" "}
            <input
              name="email"
              type="email"
              autoComplete="username"
              required
              maxLength={254}
            />
          </label>
        </p>
      )}
      <p>
        <label>
          {mode === "mfa" ? "Şifre" : "Özel şifre"}{" "}
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={1024}
          />
        </label>
      </p>
      {mode === "mfa" && (
        <p>
          <label>
            MFA / Kurtarma kodu{" "}
            <input
              name="mfaCode"
              type="text"
              autoComplete="one-time-code"
              required
              minLength={6}
              maxLength={64}
            />
          </label>
        </p>
      )}
      <p role="alert">{error}</p>
      <button disabled={pending}>
        {pending ? "Doğrulanıyor…" : "Giriş yap"}
      </button>
    </form>
  );
}
export function SessionActions() {
  const router = useRouter(),
    [message, setMessage] = useState(""),
    [pending, setPending] = useState(false);
  async function action(renew: boolean) {
    setPending(true);
    setMessage("");
    try {
      await mutate(renew ? "/api/admin/session/renew" : "/api/admin/logout");
      setMessage(renew ? "Oturum yenilendi." : "");
      router.refresh();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "İşlem tamamlanamadı");
    } finally {
      setPending(false);
    }
  }
  return (
    <div>
      <button disabled={pending} onClick={() => action(true)}>
        Oturumu yenile
      </button>{" "}
      <button disabled={pending} onClick={() => action(false)}>
        Çıkış yap
      </button>
      <p role="status">{message}</p>
    </div>
  );
}
