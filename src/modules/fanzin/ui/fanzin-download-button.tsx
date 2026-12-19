"use client";

import type { ReactNode } from "react";
import { trackSiteEvent } from "../../../lib/analytics/tracker.ts";

interface FanzinDownloadButtonProps {
  readonly href: string;
  readonly download?: string;
  readonly className?: string;
  readonly issueId?: string;
  readonly issueNumber?: number;
  readonly title?: string;
  readonly children: ReactNode;
}

function isSafeDownloadHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/u.test(trimmed)) return false;
  if (trimmed.startsWith("/")) {
    return !trimmed.startsWith("//");
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function buildDownloadUrl(href: string): string {
  const trimmed = href.trim();
  if (!isSafeDownloadHref(trimmed)) return "#";
  const hashIndex = trimmed.indexOf("#");
  const base = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const fragment = hashIndex >= 0 ? trimmed.slice(hashIndex) : "";
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}download=1&tracked=1${fragment}`;
}

export function FanzinDownloadButton({
  href,
  download,
  className,
  issueId,
  issueNumber,
  title,
  children,
}: FanzinDownloadButtonProps) {
  const downloadUrl = buildDownloadUrl(href);

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (downloadUrl === "#") {
      e.preventDefault();
      return;
    }
    trackSiteEvent(
      "download",
      `Fanzin İndir: #${issueNumber ?? 1} - ${title || "Fanzin Sayısı"}`,
      {
        issueId,
        issueNumber,
        title,
        downloadUrl,
      },
    );
  };

  return (
    <a
      href={downloadUrl}
      download={download}
      className={className}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}
