import { OperationsDashboard } from "../../../components/operations-dashboard";

export const dynamic = "force-dynamic";
export const metadata = { title: "Archive activity · rip-dvd" };

export default function ArchiveActivityPage() {
  return <OperationsDashboard page="discs" />;
}
