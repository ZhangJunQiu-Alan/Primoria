import { Suspense } from "react";
import { AuthForm } from "@/components/auth/auth-form";
import { isPasswordResetEmailConfigured } from "@/lib/email/password-reset";

export const dynamic = "force-dynamic";

export default function SignInPage() {
  return (
    <main className="app-shell auth-shell">
      <section className="workspace auth-workspace">
        <Suspense fallback={<div className="p-8 text-center text-muted">Loading authentication...</div>}>
          <AuthForm mode="sign-in" passwordReset={isPasswordResetEmailConfigured()} />
        </Suspense>
      </section>
    </main>
  );
}
