import {
  GeminiGatewayError,
  PINNED_GEMINI_MODEL_ID,
  type GeminiModelGenerateRequest,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { GeminiRestModelGateway } from "./gemini-rest-gateway";

const SECRET_KEY = "AIzaSyTestSecretKeyNeverLeak1234567890";

function makeBaseRequest(
  overrides: Partial<GeminiModelGenerateRequest> = {},
): GeminiModelGenerateRequest {
  return {
    modelId: PINNED_GEMINI_MODEL_ID,
    systemInstruction: "Instruksi sistem CariLaba.",
    contents: [{ role: "user", parts: [{ kind: "text", text: "Cek margin produk." }] }],
    tools: [
      {
        name: "get_products",
        description: "Baca produk.",
        parametersJsonSchema: {
          type: "object",
          additionalProperties: false,
          properties: {},
        },
      },
    ],
    maxOutputTokens: 400,
    temperature: 0,
    ...overrides,
  };
}

describe("GeminiRestModelGateway (CORE-08 / T-CORE-08-GW / ADR-009 DG-CORE-08-D)", () => {
  it("sends x-goog-api-key header (never in URL), enforces temperature 0, preserves thoughtSignature, and sums thoughtsTokenCount into billable output", async () => {
    let capturedUrl = "";
    let capturedHeaders: HeadersInit | undefined;
    let capturedBody: Record<string, unknown> = {};

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = init?.headers;
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;

      return new Response(
        JSON.stringify({
          responseId: "resp-123",
          candidates: [
            {
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [
                  { thought: true, text: "thinking...", thoughtSignature: "sig-from-thought" },
                  {
                    functionCall: {
                      id: "fc-1",
                      name: "get_products",
                      args: { search: "Kaos" },
                    },
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 310,
            candidatesTokenCount: 45,
            thoughtsTokenCount: 55,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const gateway = new GeminiRestModelGateway({
      apiKey: SECRET_KEY,
      fetchFn,
    });

    const result = await gateway.generateTurn(makeBaseRequest());

    expect(capturedUrl).toContain(`/v1beta/models/${PINNED_GEMINI_MODEL_ID}:generateContent`);
    expect(capturedUrl).not.toContain(SECRET_KEY);
    expect(capturedUrl).not.toContain("key=");
    expect((capturedHeaders as Record<string, string>)["x-goog-api-key"]).toBe(SECRET_KEY);
    expect((capturedBody.generationConfig as Record<string, unknown>).temperature).toBe(0);
    const serializedTools = capturedBody.tools as Array<{
      functionDeclarations: Array<Record<string, unknown>>;
    }>;
    expect(serializedTools[0]?.functionDeclarations[0]).toMatchObject({
      name: "get_products",
      parametersJsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    });
    expect(serializedTools[0]?.functionDeclarations[0]).not.toHaveProperty("parameters");
    expect(result.parts).toEqual([
      {
        kind: "function_call",
        callId: "fc-1",
        name: "get_products",
        args: { search: "Kaos" },
        thoughtSignature: "sig-from-thought",
      },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 310,
      outputTokens: 45,
      thoughtsTokens: 55,
      totalBillableOutputTokens: 100,
      providerRequestId: "resp-123",
    });
  });

  it("refuses unpinned modelId pre-dispatch with dispatchMayHaveOccurred=false and zero network calls", async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const gateway = new GeminiRestModelGateway({
      apiKey: SECRET_KEY,
      modelId: "gemini-2.5-pro",
      fetchFn,
    });

    await expect(gateway.generateTurn(makeBaseRequest())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GeminiGatewayError &&
        err.code === "MODEL_UNAVAILABLE" &&
        err.dispatchMayHaveOccurred === false,
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("maps HTTP 429 to RATE_LIMITED with Retry-After and dispatchMayHaveOccurred=false", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "quota" } }), {
          status: 429,
          headers: { "retry-after": "42" },
        }),
    ) as unknown as typeof fetch;

    const gateway = new GeminiRestModelGateway({ apiKey: SECRET_KEY, fetchFn });

    await expect(gateway.generateTurn(makeBaseRequest())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GeminiGatewayError &&
        err.code === "RATE_LIMITED" &&
        err.retryAfter === 42 &&
        err.dispatchMayHaveOccurred === false,
    );
  });

  it("marks network timeout / missing usageMetadata as dispatchMayHaveOccurred=true and scrubs API key from errors", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error(`socket hang up for key ${SECRET_KEY}`);
    }) as unknown as typeof fetch;

    const gateway = new GeminiRestModelGateway({ apiKey: SECRET_KEY, fetchFn });

    let caught: unknown;
    try {
      await gateway.generateTurn(makeBaseRequest());
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GeminiGatewayError);
    const gwErr = caught as GeminiGatewayError;
    expect(gwErr.code).toBe("MODEL_UNAVAILABLE");
    expect(gwErr.dispatchMayHaveOccurred).toBe(true);
    expect(gwErr.message).not.toContain(SECRET_KEY);

    const missingUsageFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "halo" }] } }],
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;

    const gw2 = new GeminiRestModelGateway({ apiKey: SECRET_KEY, fetchFn: missingUsageFetch });
    await expect(gw2.generateTurn(makeBaseRequest())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GeminiGatewayError &&
        err.code === "MODEL_UNAVAILABLE" &&
        err.dispatchMayHaveOccurred === true,
    );
  });

  it("opens circuit breaker after 3 provider 5xx failures within 5m and closes after 10m cooldown", async () => {
    let clockMs = Date.parse("2026-12-21T08:00:00.000Z");
    const fetchFn = vi.fn(
      async () => new Response("upstream error", { status: 503 }),
    ) as unknown as typeof fetch;

    const gateway = new GeminiRestModelGateway({
      apiKey: SECRET_KEY,
      fetchFn,
      now: () => new Date(clockMs),
    });

    for (let i = 0; i < 3; i += 1) {
      await expect(gateway.generateTurn(makeBaseRequest())).rejects.toThrow(GeminiGatewayError);
    }

    expect(gateway.isCircuitOpen()).toBe(true);

    // 4th attempt while circuit open fails pre-dispatch (dispatchMayHaveOccurred=false, no 4th fetch!)
    await expect(gateway.generateTurn(makeBaseRequest())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GeminiGatewayError &&
        err.code === "MODEL_UNAVAILABLE" &&
        err.dispatchMayHaveOccurred === false,
    );
    expect(fetchFn).toHaveBeenCalledTimes(3);

    // Advance 10 minutes -> circuit closes
    clockMs += 10 * 60_000;
    expect(gateway.isCircuitOpen()).toBe(false);
  });
});
