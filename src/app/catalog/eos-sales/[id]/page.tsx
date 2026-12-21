import { EosSetList } from "@/components/eos-sales/eos-set-list";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <EosSetList id={id} />;
}
