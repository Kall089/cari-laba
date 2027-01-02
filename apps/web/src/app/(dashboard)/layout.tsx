import type { ReactNode } from "react";

import { AppShell } from "@/components/ui/app-shell";
import { SessionProvider } from "@/components/ui/session-provider";

export default function DashboardLayout({ children }: { readonly children: ReactNode }) {
  return (
    <SessionProvider>
      <AppShell>{children}</AppShell>
    </SessionProvider>
  );
}
