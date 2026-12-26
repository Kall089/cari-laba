import { expect, test } from "@playwright/test";

const DEMO_EMAIL = process.env.E2E_DEMO_EMAIL ?? "owner-a@demo.carilaba.local";
const DEMO_PASSWORD = process.env.E2E_DEMO_PASSWORD ?? process.env.DEMO_SEED_PASSWORD ?? "";

test.describe("CariLaba MVP Inti — End-to-End & Accessibility Journeys (§13.3)", () => {
  test.skip(
    !DEMO_PASSWORD,
    "Set E2E_DEMO_PASSWORD or DEMO_SEED_PASSWORD to execute live browser E2E suite.",
  );

  test("executes complete authenticated 6-page operational loop with accessibility checks", async ({
    page,
  }) => {
    // 1. Unauthenticated access redirects to /login
    await page.goto("/beranda");
    await page.waitForURL("**/login");

    await expect(page.getByRole("heading", { level: 1, name: /Masuk ke CariLaba/i })).toBeVisible();
    await expect(page.getByLabel("Email Pemilik Usaha")).toBeVisible();
    await expect(page.getByLabel("Kata Sandi")).toBeVisible();

    // Login via accessible form
    await page.getByLabel("Email Pemilik Usaha").fill(DEMO_EMAIL);
    await page.getByLabel("Kata Sandi").fill(DEMO_PASSWORD);
    await page.getByRole("button", { name: /^Masuk$/i }).click();

    await page.waitForURL("**/beranda");
    await expect(page.getByRole("heading", { level: 1, name: "Beranda" })).toBeVisible();

    // 2. Hard surface lock: EXACTLY 6 primary nav items & WCAG landmarks
    const mainNav = page.getByRole("navigation", { name: "Navigasi utama" });
    const navLinks = mainNav.getByRole("link");
    await expect(navLinks).toHaveCount(6);
    await expect(navLinks).toHaveText([
      "Beranda",
      "Agent",
      "Persetujuan",
      "Produk",
      "Toko",
      "Riwayat",
    ]);
    await expect(mainNav.getByRole("link", { name: "Beranda" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.getByRole("main")).toBeVisible();
    await expect(page.getByText(/SIMULATOR DEMO/i)).toBeVisible();

    // 3. Beranda: 4 separated ADR-010 metrics + sensitivity disclaimer + primary CTA
    await expect(page.getByText("Potensi Awal")).toBeVisible();
    await expect(page.getByText("Potensi Aktif")).toBeVisible();
    await expect(page.getByText("Disetujui Pemilik")).toBeVisible();
    await expect(page.getByText("Terbukti (Read-Back)")).toBeVisible();
    await expect(page.getByText("Catatan Simulasi Sensitivitas")).toBeVisible();
    await expect(page.getByRole("link", { name: /Perbaiki produk margin tipis/i })).toBeVisible();

    // 4. Produk: missing cost != 0 + 6-component immutable cost editor
    await mainNav.getByRole("link", { name: "Produk" }).click();
    await page.waitForURL("**/produk");
    await expect(page.getByRole("heading", { level: 1, name: /Produk & Biaya/i })).toBeVisible();

    await page.getByLabel("Kelengkapan Biaya").selectOption("INCOMPLETE");
    await expect(page.getByText(/Null \(bukan Rp0\)/i).first()).toBeVisible();

    await page
      .getByRole("button", { name: /Lengkapi Biaya|Ubah Biaya/i })
      .first()
      .click();
    const costDialog = page.getByRole("dialog");
    await expect(costDialog).toBeVisible();
    await costDialog.getByLabel(/Harga Modal \/ HPP/i).fill("72000");
    await costDialog.getByLabel(/Biaya Kemasan/i).fill("3000");
    await costDialog.getByRole("button", { name: /Simpan Versi Biaya Baru/i }).click();
    await expect(page.getByRole("status")).toContainText(/disimpan sebagai versi/i);

    // 5. Toko: Simulator badge, fee rate, capabilities, sync
    await mainNav.getByRole("link", { name: "Toko" }).click();
    await page.waitForURL("**/toko");
    await expect(
      page.getByRole("heading", { level: 1, name: /Toko & Koneksi Simulator/i }),
    ).toBeVisible();
    await expect(page.getByText("SIMULATOR", { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/Ubah stok \(Visi/i).first()).toBeVisible();
    await page
      .getByRole("button", { name: /Sinkronkan Katalog/i })
      .first()
      .click();
    await expect(page.getByRole("status")).toContainText(/Sinkronisasi .* berhasil/i);

    // 6. Agent: fail-closed AGENT consent gate + FIXED PROPOSE workflow
    await mainNav.getByRole("link", { name: "Agent" }).click();
    await page.waitForURL("**/agent");
    await expect(
      page.getByRole("heading", { level: 1, name: /Agent Operasi CariLaba/i }),
    ).toBeVisible();

    // AGENT without consent must fail-closed with honest FIXED fallback button
    await page.getByRole("button", { name: /Mode AGENT \(Gemini\)/i }).click();
    await page.getByLabel(/Instruksi \/ Pertanyaan Anda/i).fill("Analisis margin produk saya.");
    await page.getByRole("button", { name: /Jalankan \(AGENT\)/i }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.getByRole("button", { name: /Lanjutkan dengan Mode FIXED/i })).toBeVisible();

    // Run FIXED PROPOSE task card
    await page.getByRole("button", { name: /Siapkan usulan perbaikan margin/i }).click();
    const openProposalLink = page.getByRole("link", { name: /Buka di Persetujuan/i });
    await expect(openProposalLink).toBeVisible({ timeout: 20_000 });
    await openProposalLink.click();

    // 7. Persetujuan: no Approve All, atomic revise, explicit subset approve, live worker VERIFIED
    await page.waitForURL("**/persetujuan**");
    await expect(
      page.getByRole("heading", { level: 1, name: /Persetujuan & Status Eksekusi/i }),
    ).toBeVisible();
    await expect(page.getByText(/Yang tidak berubah:/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /Approve All/i })).toHaveCount(0);

    const approveBtnDisabled = page.getByRole("button", { name: /Setujui Pilihan \(0 listing\)/i });
    await expect(approveBtnDisabled).toBeDisabled();

    // Explicit checkbox selection of 1 listing
    const firstCheckbox = page.locator('input[type="checkbox"]:not(:disabled)').first();
    await firstCheckbox.check();
    const approveBtn = page.getByRole("button", { name: /Setujui Pilihan \(1 listing\)/i });
    await expect(approveBtn).toBeEnabled();
    await approveBtn.click();

    // Wait for async worker + read-back verification
    await expect(page.getByText(/Terbukti di toko/i).first()).toBeVisible({ timeout: 30_000 });

    // 8. Riwayat: trace links + evidence
    await page.getByRole("link", { name: /Jejak Audit/i }).click();
    await page.waitForURL("**/riwayat**");
    await expect(
      page.getByRole("heading", { level: 1, name: /Riwayat & Jejak Audit/i }),
    ).toBeVisible();
    await expect(page.getByText(/Epoch #0/i).first()).toBeVisible();

    // 9. Two-Phase Demo Reset via accessible modal
    await page.getByRole("button", { name: /Reset Demo/i }).click();
    const resetDialog = page.getByRole("dialog");
    await expect(resetDialog).toBeVisible();
    await resetDialog.getByRole("button", { name: /Konfirmasi Reset Demo/i }).click();
    await expect(resetDialog.getByRole("status")).toContainText(/berhasil direset/i, {
      timeout: 30_000,
    });
    await resetDialog.getByRole("button", { name: /^Selesai$/i }).click();

    // 10. Mobile responsive viewport check (375x812)
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(mainNav.getByRole("link")).toHaveCount(6);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  });
});
