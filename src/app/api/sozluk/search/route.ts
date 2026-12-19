import { NextResponse } from "next/server";
import { MAX_SEARCH_QUERY_LENGTH } from "../../../../modules/sozluk/infrastructure/sozluk-repository.ts";
import { searchSozlukTopics } from "../../../../modules/sozluk/application/sozluk-service.ts";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const query = (searchParams.get("q") ?? "").trim();
  if (query.length < 2) {
    return NextResponse.json({ topics: [] });
  }
  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    return NextResponse.json(
      { error: "Arama sorgusu çok uzun." },
      { status: 400 },
    );
  }
  const topics = await searchSozlukTopics(query);
  return NextResponse.json({ topics });
}
