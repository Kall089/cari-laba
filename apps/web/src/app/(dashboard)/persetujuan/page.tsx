"use client";

import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

import { ProposalList } from "@/components/proposals/proposal-list";
import { ProposalReview } from "@/components/proposals/proposal-review";
import { SkeletonRows } from "@/components/ui/primitives";

function PersetujuanPageContent() {
  const proposalId = useSearchParams().get("proposalId");
  // `key` memastikan pilihan dan konfirmasi usulan lama tidak pernah terbawa ke usulan lain.
  return proposalId ? (
    <ProposalReview key={proposalId} proposalId={proposalId} />
  ) : (
    <ProposalList />
  );
}

export default function PersetujuanPage() {
  return (
    <Suspense
      fallback={<SkeletonRows rows={4} label="Memuat halaman Persetujuan..." className="h-28" />}
    >
      <PersetujuanPageContent />
    </Suspense>
  );
}
