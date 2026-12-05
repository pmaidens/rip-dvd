import { DiscInspectionDetails } from "../../../../components/disc-inspection-details";

export const dynamic = "force-dynamic";

export default async function DiscInspectionPage({ params }: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <DiscInspectionDetails key={id} id={id} />;
}
