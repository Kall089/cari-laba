"use client";

import { AlertTriangle, Lock, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

import { ApiClientError, apiPost } from "@/lib/ui/api-client";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMsg(null);

    if (!email.trim() || !password) {
      setErrorMsg("Email dan kata sandi wajib diisi.");
      return;
    }

    setSubmitting(true);
    try {
      await apiPost(
        "/api/auth/login",
        {
          email: email.trim(),
          password,
        },
        { requireCsrf: false },
      );
      router.replace("/beranda");
      router.refresh();
    } catch (err) {
      if (err instanceof ApiClientError) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg("Gagal masuk ke CariLaba. Periksa email dan kata sandi Anda.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-surface-canvas px-4 py-10">
      <main className="w-full max-w-md rounded-[18px] border border-border-control/30 bg-surface-card p-6 shadow-sm sm:p-8">
        <div className="flex items-center gap-3">
          <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-action-bg text-base font-black text-on-action">
            CL
          </span>
          <div>
            <h1 className="text-xl font-extrabold tracking-tight text-text-primary">
              Masuk ke CariLaba
            </h1>
            <p className="text-xs text-text-secondary">AI Business Operations Agent untuk UMKM</p>
          </div>
        </div>

        <p className="mt-4 text-sm leading-relaxed text-text-secondary">
          Temukan margin yang bocor, tinjau rekomendasi terukur, dan setujui perubahan harga toko
          dengan kendali penuh di tangan Anda.
        </p>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 space-y-4" noValidate>
          <div>
            <label htmlFor="login-email" className="block text-sm font-semibold text-text-primary">
              Email Pemilik Usaha
            </label>
            <input
              id="login-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="nama@usaha.id"
              aria-invalid={errorMsg ? "true" : "false"}
              className="mt-1.5 block min-h-[44px] w-full rounded-xl border border-border-control bg-surface-card px-3.5 py-2.5 text-sm text-text-primary placeholder:text-text-secondary/70"
            />
          </div>

          <div>
            <label
              htmlFor="login-password"
              className="block text-sm font-semibold text-text-primary"
            >
              Kata Sandi
            </label>
            <input
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={errorMsg ? "true" : "false"}
              className="mt-1.5 block min-h-[44px] w-full rounded-xl border border-border-control bg-surface-card px-3.5 py-2.5 text-sm text-text-primary"
            />
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-xl border border-danger/40 bg-danger/10 p-3 text-sm text-danger"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{errorMsg}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-action-bg px-5 py-3 text-sm font-bold text-on-action hover:brightness-95 disabled:opacity-60"
          >
            <Lock className="h-4 w-4" aria-hidden="true" />
            <span>{submitting ? "Memverifikasi sesi..." : "Masuk"}</span>
          </button>
        </form>

        <div className="mt-6 rounded-xl border border-border-control/25 bg-surface-canvas p-3.5 text-xs text-text-secondary">
          <div className="flex items-center gap-2 font-semibold text-text-primary">
            <ShieldCheck className="h-4 w-4 text-status-ok" aria-hidden="true" />
            <span>Lingkungan Demo Aman (Simulator A &amp; B)</span>
          </div>
          <p className="mt-1 leading-relaxed">
            MVP Inti berjalan terhadap data sintetis dan Toko Simulator. Tidak ada perubahan yang
            dikirim ke marketplace asli, dan setiap perubahan harga selalu menunggu persetujuan
            eksplisit pemilik usaha.
          </p>
        </div>
      </main>
    </div>
  );
}
