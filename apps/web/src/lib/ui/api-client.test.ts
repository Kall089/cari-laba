import { afterEach, describe, expect, it, vi } from "vitest";

import { apiGet } from "./api-client";

const PLAIN = "Layanan sedang bermasalah. Coba lagi sebentar.";

function respond(status: number, body: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status })),
  );
}

describe("pesan gangguan untuk pemilik", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["balasan datar", { code: "INTERNAL_ERROR", message: "APP_ORIGIN tidak valid." }],
    [
      "balasan bersarang",
      { error: { code: "INTERNAL_ERROR", message: "APP_ORIGIN tidak valid." } },
    ],
  ])("menyembunyikan istilah teknis server pada %s", async (_bentuk, body) => {
    respond(500, JSON.stringify(body));
    await expect(apiGet("/api/me")).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      message: PLAIN,
    });
  });

  it("memakai kalimat yang sama bila balasannya bukan JSON", async () => {
    respond(502, "<html>Bad Gateway</html>");
    await expect(apiGet("/api/me")).rejects.toMatchObject({ message: PLAIN });
  });

  it("meneruskan pesan yang memang ditulis untuk pemilik", async () => {
    respond(409, JSON.stringify({ code: "LISTING_BUSY", message: "Harga ini sedang diproses." }));
    await expect(apiGet("/api/proposals")).rejects.toMatchObject({
      message: "Harga ini sedang diproses.",
    });
  });
});
