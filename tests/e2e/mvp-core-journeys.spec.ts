import { expect, test, type Page } from "@playwright/test";

const DEMO_EMAIL = process.env.E2E_DEMO_EMAIL ?? "owner-a@demo.carilaba.local";
const DEMO_PASSWORD = process.env.E2E_DEMO_PASSWORD ?? process.env.DEMO_SEED_PASSWORD ?? "";

/** Panel uji gangguan tertutup sampai dibuka, karena hanya dipakai untuk demo. */
async function setFaultMode(page: Page, mode: "NORMAL" | "FAIL_BEFORE_WRITE") {
  await page.getByRole("heading", { name: "Uji gangguan toko contoh" }).click();
  for (const store of ["Toko Simulator A", "Toko Simulator B"]) {
    const select = page.getByRole("combobox", { name: store, exact: true });
    if ((await select.inputValue()) === mode) continue;
    await select.selectOption(mode);
    const apply = page.getByRole("button", { name: `Terapkan untuk ${store}` });
    await apply.click();
    await expect(apply).toBeDisabled();
    await expect(select).toHaveValue(mode);
  }
}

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
    await expect(page.getByLabel("Email")).toBeVisible();
    await expect(page.getByLabel("Kata sandi", { exact: true })).toBeVisible();

    // Login via accessible form
    await page.getByLabel("Email").fill(DEMO_EMAIL);
    await page.getByLabel("Kata sandi", { exact: true }).fill(DEMO_PASSWORD);
    await page.getByRole("button", { name: /^Masuk$/i }).click();

    await page.waitForURL("**/beranda");
    await expect(
      page.getByRole("heading", { level: 1, name: /^Selamat (pagi|siang|sore|malam)$/ }),
    ).toBeVisible();

    // 2. Hard surface lock: EXACTLY 6 primary nav items & WCAG landmarks
    const mainNav = page.getByRole("navigation", { name: "Navigasi utama" });
    const navLinks = mainNav.getByRole("link");
    await expect(navLinks).toHaveCount(6);
    for (const [index, label] of [
      "Beranda",
      "Agent",
      "Persetujuan",
      "Produk",
      "Toko",
      "Riwayat",
    ].entries()) {
      await expect(navLinks.nth(index)).toContainText(label);
    }
    await expect(mainNav.getByRole("link", { name: "Beranda" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.getByRole("main")).toBeVisible();
    await expect(page.getByText("Toko contoh", { exact: true }).first()).toBeVisible();

    // 3. Beranda: empat metrik ADR-010 tetap terpisah + penjelasan bahwa itu perkiraan
    const impact = page.getByRole("region", { name: "Potensi tambahan untung" });
    for (const metric of ["Potensi awal", "Potensi sekarang", "Disetujui", "Terbukti"]) {
      await expect(impact.getByText(metric, { exact: true })).toBeVisible();
    }
    await expect(impact.getByText(/bukan uang yang sudah diterima/i)).toBeVisible();

    // Grafik per bulan: bulannya bisa dipilih dengan keyboard, tokonya bisa disaring
    const trend = page.getByRole("region", { name: "Omzet dan untung" });
    const month = trend.getByRole("slider", { name: "Pilih bulan di grafik" });
    await expect(trend.getByText(/bukan uang yang sudah diterima/i)).toBeVisible();
    const latest = await month.getAttribute("aria-valuetext");
    await month.focus();
    await page.keyboard.press("Home");
    await expect(month).toHaveAttribute("aria-valuetext", /omzet Rp[\d.]+, untung Rp[\d.]+$/);
    await expect(month).not.toHaveAttribute("aria-valuetext", latest ?? "");
    await trend
      .getByRole("combobox", { name: "Pilih toko untuk grafik" })
      .selectOption({ label: "Toko Simulator A" });
    await expect(month).toBeVisible();

    // Mode gelap tetap dipakai setelah halaman dibuka lagi
    await page.getByRole("button", { name: "Mode gelap" }).click();
    await page.reload();
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    await page.getByRole("button", { name: "Mode terang" }).click();
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);

    // 4. Produk: modal kosong bukan nol, rincian di samping, lalu isi modal
    await mainNav.getByRole("link", { name: "Produk" }).click();
    await page.waitForURL("**/produk");
    await expect(page.getByRole("heading", { level: 1, name: "Produk" })).toBeVisible();
    const productList = page.getByRole("region", { name: "Daftar produk" });
    const groups = productList.getByRole("group", { name: "Kelompok produk" });
    await groups.getByText("Belum ada modal").click();
    await expect(groups.getByRole("radio", { name: /^Belum ada modal/ })).toBeChecked();

    const firstCard = productList.getByRole("listitem").filter({ hasText: "Isi modal" }).first();
    const openDetail = firstCard.getByRole("button").first();
    const dialog = page.getByRole("dialog");
    await openDetail.click();
    await expect(dialog.getByText("Belum diisi", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Tutup rincian produk" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(openDetail).toBeFocused();

    const fillCost = firstCard.getByRole("button", { name: /^Isi modal / });
    await fillCost.click();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(fillCost).toBeFocused();
    await fillCost.click();
    await expect(dialog.getByLabel(/^Harga modal/)).toHaveValue("");
    await dialog.getByLabel(/^Harga modal/).fill("72.000");
    await dialog.getByLabel("Kemasan", { exact: true }).fill("3000");
    await dialog.getByRole("button", { name: "Simpan modal" }).click();
    await expect(page.getByRole("status").first()).toContainText(/tersimpan/i);

    // 5. Toko: label simulator, kemampuan, ambil data, lalu nyalakan uji gangguan
    await mainNav.getByRole("link", { name: "Toko" }).click();
    await page.waitForURL("**/toko");
    await expect(page.getByRole("heading", { level: 1, name: "Toko" })).toBeVisible();
    await expect(page.getByText("Simulator", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("row", { name: /Membaca daftar produk/ })).toBeVisible();
    await expect(
      page.getByRole("row", { name: /Mengubah harga setelah Anda setujui/ }),
    ).toBeVisible();
    await expect(
      page.getByRole("row", { name: /Mengubah stok|Membaca stok|Membaca pesanan/ }),
    ).toHaveCount(0);
    await expect(page.getByText("Belum bisa")).toHaveCount(0);
    await page.getByRole("button", { name: "Ambil data terbaru" }).click();
    await expect(page.getByRole("status").first()).toContainText(/Data terbaru sudah diambil/);
    await setFaultMode(page, "FAIL_BEFORE_WRITE");

    // 6. Agent: tidak ada pilihan mode; pertanyaan bebas berhenti di izin Gemini (fail-closed)
    await mainNav.getByRole("link", { name: "Agent" }).click();
    await page.waitForURL("**/agent");
    await expect(page.getByRole("heading", { level: 1, name: "Agent CariLaba" })).toBeVisible();
    await expect(page.getByRole("button", { name: /tanpa AI|pakai AI/i })).toHaveCount(0);
    const suggestions = page.getByRole("list", { name: "Saran tugas" });
    for (const task of ["Cek untung tipis", "Hitung harga baru", "Isi modal barang"]) {
      await expect(suggestions.getByText(task, { exact: true })).toBeVisible();
    }
    await page.getByLabel("Pertanyaan untuk Agent").fill("Produk mana yang untungnya kecil?");
    await page.getByRole("button", { name: "Kirim" }).click();
    await expect(
      page.getByRole("heading", { name: "Boleh pakai AI Google Gemini?" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Jangan izinkan" }).click();

    await page.getByRole("button", { name: "Siapkan usulan" }).click();
    const openProposalLink = page.getByRole("link", { name: "Tinjau dan putuskan" });
    await expect(openProposalLink).toBeVisible({ timeout: 20_000 });
    await openProposalLink.click();

    // 7. Persetujuan: tidak ada setujui semua; pilihan awal kosong; toko gagal dulu, lalu dicoba lagi
    await page.waitForURL("**/persetujuan**");
    const proposalUrl = page.url();
    await expect(page.getByRole("heading", { level: 1, name: /^Tinjau \d+ harga/ })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Yang tidak berubah" })).toBeVisible();
    await expect(page.getByRole("button", { name: /setujui semua|approve all/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Centang harga dulu" })).toBeDisabled();
    await page.locator('input[type="checkbox"]:not(:disabled)').first().check();
    await page.getByRole("button", { name: "Setujui 1 harga" }).click();
    await expect(page.getByText(/Toko menolak perubahan ini/)).toBeVisible({ timeout: 30_000 });

    await page.goto("/toko");
    await setFaultMode(page, "NORMAL");
    await page.goto(proposalUrl);
    await page.getByRole("button", { name: "Coba lagi" }).click();
    await expect(page.getByText("Sudah dicek ulang").first()).toBeVisible({ timeout: 30_000 });

    // 8. Riwayat: bukti satu harga langsung terbuka di samping daftarnya
    await page.getByRole("link", { name: "Lihat bukti di Riwayat" }).click();
    await page.waitForURL("**/riwayat**");
    await expect(page.getByRole("heading", { level: 1, name: "Riwayat" })).toBeVisible();
    await expect(dialog.getByText("Terbaca di toko")).toBeVisible();
    await dialog.getByRole("button", { name: "Tutup bukti" }).click();
    await expect(dialog).toHaveCount(0);
    await page.getByRole("link", { name: "Tampilkan semua" }).click();
    await expect(
      page.getByRole("region", { name: "Daftar riwayat" }).getByRole("listitem").nth(3),
    ).toBeVisible();

    // 9. Reset dua fase lewat menu akun
    await page.getByRole("button", { name: /^Menu akun / }).click();
    await page.getByRole("button", { name: "Reset toko contoh" }).click();
    const resetDialog = page.getByRole("dialog");
    await resetDialog.getByRole("button", { name: "Reset sekarang" }).click();
    await expect(resetDialog.getByRole("status")).toContainText(/kembali seperti awal/i, {
      timeout: 30_000,
    });
    await resetDialog.getByRole("button", { name: "Selesai" }).click();

    // 10. Ponsel: empat tab utama, sisanya di "Lainnya"; tidak ada geseran ke samping
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(mainNav.getByRole("link")).toHaveCount(4);
    await mainNav.getByRole("button", { name: "Lainnya" }).click();
    const moreMenu = page.getByRole("dialog");
    await expect(moreMenu.getByRole("link", { name: "Toko" })).toBeVisible();
    await expect(moreMenu.getByRole("link", { name: "Riwayat" })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
  });
});
