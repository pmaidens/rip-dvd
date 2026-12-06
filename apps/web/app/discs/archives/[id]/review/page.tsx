import { ArchiveReviewDetails } from "../../../../../components/archive-review-details";

export const dynamic = "force-dynamic";

export default async function ArchiveReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ArchiveReviewDetails key={id} id={id} />;
}
