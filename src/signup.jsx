
import { useState } from "react";
import { supabase } from "./supabaseClient";
import { useI18n } from "./i18n";
import LanguageToggle from "./LanguageToggle";
import ZenvovaLogo from "./ZenvovaLogo";
import "./signup.css";

function Signup({ onBack }) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);

  async function handleSignup(event) {
    event.preventDefault();
    setMessage("");

    if (password !== confirmPassword) {
      setMessage(t("signupPasswordMismatch"));
      return;
    }

    if (password.length < 8) {
      setMessage("Password must contain at least 8 characters.");
      return;
    }

    try {
      setLoading(true);

      const { error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: window.location.origin,
          data: {
            full_name: name,
          },
        },
      });

      if (error) {
        setMessage(error.message);
      } else {
        setMessage(t("signupSuccessMsg"));
      }
    } catch (error) {
      setMessage("Something went wrong. Please try again.");
      console.error(error);
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <LanguageToggle />
      <div className="signup-container">
        <form className="signup-form" onSubmit={handleSignup}>
          <ZenvovaLogo size={54} />
          <h1>{t("signupTitle")}</h1>
          <p>{t("signupSubtitle")}</p>

          <label htmlFor="name">{t("fullNameLabel")}</label>
          <input
            id="name"
            type="text"
            placeholder={t("fullNamePlaceholder")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />

          <label htmlFor="signup-email">{t("emailLabel")}</label>
          <input
            id="signup-email"
            type="email"
            placeholder={t("emailPlaceholder")}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />

          <label htmlFor="signup-password">{t("passwordLabel")}</label>
          <div className="signup-password-wrapper">
            <input
              id="signup-password"
              type={showPassword ? "text" : "password"}
              placeholder={t("passwordPlaceholder")}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
            >
              {showPassword ? t("hidePasswordBtn") : t("showPasswordBtn")}
            </button>
          </div>

          <label htmlFor="confirm-password">{t("confirmPasswordLabel")}</label>
          <div className="signup-password-wrapper">
            <input
              id="confirm-password"
              type={showConfirmPassword ? "text" : "password"}
              placeholder={t("confirmPasswordPlaceholder")}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
            />
            <button
              type="button"
              onClick={() => setShowConfirmPassword(!showConfirmPassword)}
            >
              {showConfirmPassword ? t("hidePasswordBtn") : t("showPasswordBtn")}
            </button>
          </div>

          <button type="submit" disabled={loading}>
            {loading ? t("creatingAccountBtn") : t("createAccountBtn")}
          </button>

          {message && (
            <p className="signup-message" role="status">
              {message}
            </p>
          )}

          <button type="button" onClick={onBack}>
            {t("signInLink")}
          </button>
        </form>
      </div>
    </>
  );
}

export default Signup;
