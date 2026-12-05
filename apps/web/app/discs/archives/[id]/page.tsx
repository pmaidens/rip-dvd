import { ArchiveRecordDetails } from "../../../../components/archive-record-details";

export const dynamic = "force-dynamic";

export default async function ArchivePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ArchiveRecordDetails key={id} id={id} kind="original-disc-archives" />;
}
