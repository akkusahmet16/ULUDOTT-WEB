import { notFound } from "next/navigation";
import { getPublicationConsent } from "../../../../modules/games/application/credit-consent-service";
import { CreditConsent } from "../../../../modules/games/ui/credit-consent";
import { SubmissionError } from "../../../../modules/forms/domain/submission-error";
import { buildMetadata } from "../../../../seo/build-metadata.ts";
export const dynamic = "force-dynamic";
export const metadata = buildMetadata({ routeId: "privateConsent" });
export default async function Page({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  let initial;
  try {
    initial = await getPublicationConsent(token);
  } catch (e) {
    if (e instanceof SubmissionError && e.status === 404) {
      notFound();
    }
    throw e;
  }
  return (
    <main>
      <CreditConsent token={token} initial={initial} />
    </main>
  );
}
