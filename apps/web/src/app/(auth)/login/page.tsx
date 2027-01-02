"use client";

import { Eye, EyeOff, Loader2 } from "lucide-react";
import Image from "next/image";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useRef, useState, type FormEvent } from "react";

import { Button, cx, FIELD_CLASS, LABEL_CLASS, Notice } from "@/components/ui/primitives";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { ApiClientError, apiPost } from "@/lib/ui/api-client";

const STAGES = [
  { title: "Analisis", detail: "Untung dihitung" },
  { title: "Usulan", detail: "Harga disiapkan" },
  { title: "Persetujuan", detail: "Anda memutuskan" },
  { title: "Verifikasi", detail: "Toko dibaca ulang" },
] as const;

interface FormError {
  /** Isian yang harus dibetulkan; kosong bila masalahnya bukan pada satu isian. */
  readonly field?: "email" | "password";
  readonly title: string;
  readonly text?: string;
}

/** Kalimat untuk pemilik; pesan asli server hanya dipakai bila kodenya tidak dikenal. */
function toFormError(err: unknown): FormError {
  if (err instanceof ApiClientError) {
    switch (err.code) {
      case "UNAUTHENTICATED":
        return { title: "Email atau kata sandi salah", text: "Periksa lagi, lalu coba masuk." };
      case "RATE_LIMITED":
        return {
          title: "Terlalu banyak percobaan",
          text: "Tunggu 15 menit sebelum mencoba lagi.",
        };
      case "VALIDATION_ERROR":
        return { field: "email", title: "Tulis email lengkap, misalnya nama@usaha.id." };
      default:
        return { title: "Belum bisa masuk", text: err.message };
    }
  }
  return { title: "Belum bisa masuk", text: "Periksa internet Anda, lalu coba lagi." };
}

/** Ditampilkan saat pemilik dikembalikan ke sini karena sesinya habis. */
function SessionNotice() {
  if (useSearchParams().get("sesi") !== "berakhir") return null;
  return (
    <Notice tone="neutral" icon="clock" role="status" className="mt-5" title="Sesi Anda berakhir">
      Masuk lagi. Usulan dan riwayat Anda tetap ada.
    </Notice>
  );
}

/**
 * Maskot tepat di pusat jaringnya. Ukuran ikut `--m` (lebar gambar maskot), letaknya ikut `--x` dan
 * `--y`. Di laptop jaringnya memenuhi panel lalu memudar sebelum menyentuh judul.
 */
function Artwork() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-y-0 right-0 w-36 [--m:112px] [--x:50%] [--y:50%] sm:right-10 sm:w-64 sm:[--m:180px] lg:inset-0 lg:w-auto lg:[--m:min(40dvh,27vw)] lg:[--x:50%] lg:[--y:38%]"
    >
      <span className="web-print absolute top-(--y) left-(--x) w-[calc(var(--m)*4)] -translate-x-1/2 -translate-y-1/2 opacity-45" />
      <div className="absolute inset-x-0 bottom-0 hidden h-[46%] bg-linear-to-t from-action-soft from-55% to-transparent lg:block" />
      <Image
        src="/brand/mascot.svg"
        alt=""
        width={312}
        height={256}
        loading="eager"
        fetchPriority="high"
        className="absolute top-(--y) left-(--x) h-auto w-(--m) max-w-none -translate-x-1/2 -translate-y-1/2"
      />
    </div>
  );
}

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  function showError(next: FormError) {
    setError(next);
    if (next.field === "email") emailRef.current?.focus();
    if (next.field === "password") passwordRef.current?.focus();
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!email.trim()) return showError({ field: "email", title: "Tulis email Anda." });
    if (!password) return showError({ field: "password", title: "Tulis kata sandi Anda." });

    setError(null);
    setSubmitting(true);
    try {
      await apiPost("/api/auth/login", { email: email.trim(), password }, { requireCsrf: false });
      router.replace("/beranda");
      router.refresh();
    } catch (err) {
      showError(toFormError(err));
    } finally {
      setSubmitting(false);
    }
  }

  const fieldError = (field: FormError["field"]) => (error?.field === field ? error : null);

  return (
    <div className="grid min-h-dvh grid-rows-[auto_1fr] bg-surface-card lg:grid-cols-[1.1fr_1fr] lg:grid-rows-1 lg:p-4">
      <aside className="relative flex flex-col overflow-hidden bg-action-soft px-5 pt-5 pb-7 sm:px-10 sm:pt-8 sm:pb-12 lg:rounded-3xl lg:px-12 lg:py-10 xl:px-16 xl:py-12">
        {/* Ruang kosong lembut di belakang nama, supaya garis jaring tidak menabrak tulisannya. */}
        <div className="relative z-10 flex w-fit items-center gap-2.5 before:absolute before:-inset-x-20 before:-inset-y-12 before:-z-10 before:bg-[radial-gradient(closest-side,var(--color-action-soft)_60%,transparent)] max-lg:before:hidden">
          <Image
            src="/brand/mark.svg"
            alt=""
            width={56}
            height={56}
            loading="eager"
            className="-ml-2 h-12 w-12 lg:h-14 lg:w-14"
          />
          <span className="text-xl font-extrabold tracking-[-0.03em] lg:text-2xl">CariLaba</span>
        </div>

        <Artwork />

        <div className="relative z-10 max-lg:mt-6 lg:mt-auto">
          <p className="max-w-[11.5ch] text-[22px] leading-7 font-extrabold tracking-[-0.035em] sm:max-w-[20ch] sm:text-[32px] sm:leading-[38px] lg:max-w-none lg:text-[clamp(26px,2.9vw,44px)] lg:leading-[1.16]">
            Temukan untung yang bocor, <br className="max-lg:hidden" />
            perbaiki dengan izin Anda.
          </p>
          <ol className="mt-8 hidden grid-cols-4 gap-4 lg:grid">
            {STAGES.map((stage) => (
              <li
                key={stage.title}
                className={cx(
                  "border-t-2 pt-3",
                  stage.title === "Persetujuan" ? "border-action-bg" : "border-text-primary/20",
                )}
              >
                <p className="text-[15px] leading-5 font-semibold">{stage.title}</p>
                <p className="mt-0.5 text-[13px] leading-[18px] text-text-secondary">
                  {stage.detail}
                </p>
              </li>
            ))}
          </ol>
          <p className="mt-10 hidden text-[13px] leading-[18px] font-medium text-text-secondary lg:block">
            TECH LEAGUE 2026 · GDGoC IPB University
          </p>
        </div>
      </aside>

      <main className="relative flex items-start justify-center px-4 py-6 sm:items-center sm:py-10">
        <ThemeToggle
          className="absolute top-2 right-2 z-10 inline-flex h-11 w-11 items-center justify-center rounded-control text-text-secondary transition-colors hover:bg-surface-subtle hover:text-text-primary"
          labelClassName="sr-only"
        />
        <div className="w-full max-w-[400px] max-sm:max-w-none">
          <h1 className="text-[26px] leading-8 font-extrabold tracking-[-0.03em] sm:text-[34px] sm:leading-10">
            Masuk ke CariLaba
          </h1>
          <p className="mt-1 text-[15px] leading-[22px] text-text-secondary">
            Tinjau untung dan putuskan harga toko Anda.
          </p>
          <Suspense fallback={null}>
            <SessionNotice />
          </Suspense>

          <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 space-y-5" noValidate>
            <div>
              <label htmlFor="login-email" className={LABEL_CLASS}>
                Email
              </label>
              <input
                ref={emailRef}
                id="login-email"
                name="email"
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="none"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="nama@usaha.id"
                aria-invalid={Boolean(fieldError("email"))}
                aria-describedby={fieldError("email") ? "login-email-error" : undefined}
                className={cx(FIELD_CLASS, "mt-1.5 min-h-12")}
              />
              {fieldError("email") && (
                <p id="login-email-error" role="alert" className="mt-1.5 text-sm text-danger">
                  {fieldError("email")?.title}
                </p>
              )}
            </div>

            <div>
              <label htmlFor="login-password" className={LABEL_CLASS}>
                Kata sandi
              </label>
              <div className="relative mt-1.5">
                <input
                  ref={passwordRef}
                  id="login-password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-invalid={Boolean(fieldError("password"))}
                  aria-describedby={fieldError("password") ? "login-password-error" : undefined}
                  className={cx(FIELD_CLASS, "min-h-12 pr-12")}
                />
                <button
                  type="button"
                  aria-label={showPassword ? "Sembunyikan sandi" : "Tampilkan sandi"}
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute inset-y-0 right-0 inline-flex w-12 items-center justify-center rounded-control text-text-secondary hover:text-text-primary"
                >
                  {showPassword ? (
                    <EyeOff className="h-5 w-5" aria-hidden="true" />
                  ) : (
                    <Eye className="h-5 w-5" aria-hidden="true" />
                  )}
                </button>
              </div>
              {fieldError("password") && (
                <p id="login-password-error" role="alert" className="mt-1.5 text-sm text-danger">
                  {fieldError("password")?.title}
                </p>
              )}
            </div>

            {error && !error.field && (
              <Notice tone="danger" role="alert" title={error.title}>
                {error.text}
              </Notice>
            )}

            <Button
              type="submit"
              variant="primary"
              disabled={submitting}
              className="min-h-13 w-full"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              {submitting ? "Memeriksa akun..." : "Masuk"}
            </Button>
          </form>

          <p className="mt-6 border-t border-hairline pt-4 text-[13px] leading-[18px] text-text-secondary">
            Demo ini memakai data contoh dan toko simulator. Tidak ada toko sungguhan yang diubah.
          </p>
        </div>
      </main>
    </div>
  );
}
