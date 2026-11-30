import { requireOwner } from "@/lib/admin-auth";
import { AdminNav } from "@/components/admin/AdminNav";
import { ApiCheck } from "@/components/admin/ApiCheck";

export const dynamic = "force-dynamic";

// バイクナビの計画づくりで使う外部サービスに、ブラウザから届くかを確かめる
export default async function AdminCheckPage() {
  await requireOwner();
  return (
    <div>
      <AdminNav />
      <ApiCheck />
    </div>
  );
}
