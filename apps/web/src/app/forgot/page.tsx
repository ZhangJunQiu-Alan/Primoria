import { ForgotForm } from "@/components/auth/forgot-form";
import { isPasswordResetEmailConfigured } from "@/lib/email/password-reset";

export const dynamic = "force-dynamic";

export default function ForgotPage() {
  return (
    <main className="app-shell auth-shell">
      <section className="workspace auth-workspace">
        <ForgotForm available={isPasswordResetEmailConfigured()} />
      </section>
    </main>
  );
}
