
import { useEffect, useRef, useState } from "react";
import { supabase } from "./supabaseClient";
import { Button } from "./Workspace";
import Signup from "./signup";
import Dashboard from "./Dashboard";
import ShopkeeperDashboard from "./ShopkeeperDashboard";
import LanguageToggle from "./LanguageToggle";
import PortalSelection from "./PortalSelection";
import ZenvovaLogo from "./ZenvovaLogo";
import "./App.css";
import { useI18n } from "./i18n";

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000").replace(/\/$/, "");
const AUTHORIZED_SHOPKEEPER_EMAIL = "smartxeroxshop1@gmail.com";

function PortalGuard({ userId, email, role, onLogout, children }) {
  const { t, lang } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState("checking");

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = setTimeout(() => {
      active = false;
      controller.abort();
      setStatus("failed");
    }, 15000);

    async function verify() {
      if (!role || !userId || !email) return false;
      const { data, error } = await supabase.auth.getSession();
      const session = data?.session;
      if (error || !session?.access_token || session.user.id !== userId || !active) return false;
      const response = await fetch(`${API_BASE_URL}/${role}/verify`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) return false;
      const result = await response.json();
      const roleAllowed = role === "student"
        ? ["student", "admin", "test_admin"].includes(result.role)
        : result.role === "shopkeeper";
      return result.authorized === true && roleAllowed &&
        result.email?.trim().toLowerCase() === email;
    }

    verify().catch(() => false).then((allowed) => {
      clearTimeout(timeout);
      if (active) setStatus(allowed ? "verified" : "failed");
    });
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [attempt, userId, email, role]);

  if (status === "verified") return children;
  return (
    <main className="login-page">
      {status === "checking" ? <p role="status">{t("checkingAccount")}</p> : (
        <section className="verification-error">
          <p role="alert">{lang === "ta" ? "கணக்கைச் சரிபார்க்க முடியவில்லை." : "We couldn’t verify access to this portal."}</p>
          <Button onClick={() => {
            setStatus("checking");
            setAttempt((value) => value + 1);
          }}>{lang === "ta" ? "மீண்டும் முயற்சி" : "Retry"}</Button>
          <Button onClick={onLogout}>{lang === "ta" ? "வெளியேறு" : "Sign out"}</Button>
        </section>
      )}
    </main>
  );
}

function App() {
  const { t } = useI18n();
  const [selectedPortal, setSelectedPortal] = useState(null);
  const selectedPortalRef = useRef(null);
  const rejectingUnauthorizedRef = useRef(false);
  const postResetPortalRef = useRef(null);
  const recoveryActiveRef = useRef(false);
  const [showSignup, setShowSignup] = useState(false);
  const [loggedInUser, setLoggedInUser] = useState(null);

  useEffect(() => {
    selectedPortalRef.current = selectedPortal;
  }, [selectedPortal]);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [message, setMessage] = useState("");
  const [checkingSession, setCheckingSession] = useState(true);
  const [loading, setLoading] = useState(false);

  // Password reset states
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [recoveryEmail, setRecoveryEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [resetLoading, setResetLoading] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  // Check existing session and password recovery callback
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(
      window.location.hash.substring(1)
    );

    const isRecoveryLink =
      hashParams.get("type") === "recovery" ||
      params.get("type") === "recovery";
    const requestedRecoveryPortal =
      params.get("portal") === "shopkeeper" ? "shopkeeper" : null;
    if (isRecoveryLink) {
      recoveryActiveRef.current = true;
    }

    async function checkSession() {
      const errorDescription = params.get("error_description");

      if (errorDescription) {
        setMessage(errorDescription);
        setCheckingSession(false);
        return;
      }

      if (isRecoveryLink) {
        setShowResetPassword(true);
        if (requestedRecoveryPortal) {
          setSelectedPortal(requestedRecoveryPortal);
        }
      }

      const { data, error } = await supabase.auth.getSession();

      if (error) {
        setMessage(error.message);
      } else if (data.session) {
        const userEmail = (data.session.user.email || "").trim().toLowerCase();
        const isShopkeeperUser =
          data.session.user?.app_metadata?.role === "shopkeeper" &&
          userEmail === AUTHORIZED_SHOPKEEPER_EMAIL;
        if (isRecoveryLink) {
          setRecoveryEmail(data.session.user.email || "");
          setShowResetPassword(true);
          setSelectedPortal(
            requestedRecoveryPortal || (isShopkeeperUser ? "shopkeeper" : "student")
          );
        } else {
          setLoggedInUser(data.session.user);
          setSelectedPortal(isShopkeeperUser ? "shopkeeper" : "student");
        }
      }

      if (window.location.hash.includes("error")) {
        setMessage(
          "Email verification failed. Please request a new link."
        );
      }

      window.history.replaceState({}, document.title, "/");
      setCheckingSession(false);
    }

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY" && session?.user) {
        recoveryActiveRef.current = true;
        const userEmail = (session.user.email || "").trim().toLowerCase();
        const isShopkeeperRecovery =
          requestedRecoveryPortal === "shopkeeper" ||
          session.user?.app_metadata?.role === "shopkeeper" ||
          userEmail === AUTHORIZED_SHOPKEEPER_EMAIL;
        setRecoveryEmail(session.user.email || "");
        setShowResetPassword(true);
        setLoggedInUser(null);
        setSelectedPortal(isShopkeeperRecovery ? "shopkeeper" : "student");
        setMessage("");
      }

      if (event === "SIGNED_IN" && session?.user && !recoveryActiveRef.current) {
        const userEmail = (session.user.email || "").trim().toLowerCase();
        const isShopkeeper =
          session.user?.app_metadata?.role === "shopkeeper" &&
          userEmail === AUTHORIZED_SHOPKEEPER_EMAIL;
        const isAnyShopkeeper = isShopkeeper || userEmail === AUTHORIZED_SHOPKEEPER_EMAIL || session.user?.app_metadata?.role === "shopkeeper";
        if (selectedPortalRef.current === "shopkeeper" && !isShopkeeper) {
          return;
        }
        if (selectedPortalRef.current === "student" && isAnyShopkeeper) {
          return;
        }
        setLoggedInUser(session.user);
        setSelectedPortal(isShopkeeper ? "shopkeeper" : "student");
      }

        if (event === "SIGNED_OUT") {
        setLoggedInUser(null);
        setShowSignup(false);
        if (postResetPortalRef.current) {
          const target = postResetPortalRef.current;
          postResetPortalRef.current = null;
          setSelectedPortal(target);
        } else if (rejectingUnauthorizedRef.current) {
          const rejectTarget = rejectingUnauthorizedRef.current;
          rejectingUnauthorizedRef.current = false;
          setSelectedPortal(rejectTarget === "student" ? "student" : "shopkeeper");
        } else {
          setSelectedPortal(null);
        }
      }
    });

    checkSession();

    return () => subscription.unsubscribe();
  }, []);

  // Student / Store Dashboard login (strictly rejects shopkeeper account; never redirects to Shopkeeper Dashboard)
  async function handleStudentLogin(event) {
    event.preventDefault();
    setMessage("");

    const trimmedEmail = email.trim();
    if (trimmedEmail.toLowerCase() === AUTHORIZED_SHOPKEEPER_EMAIL) {
      setPassword("");
      setMessage(t("shopkeeperCannotUseStudentPortal"));
      return;
    }

    try {
      setLoading(true);

      const { data, error } = await supabase.auth.signInWithPassword({
        email: trimmedEmail,
        password,
      });

      if (error) {
        setMessage(error.message);
        return;
      }

      const signedInUser = data?.user;
      const signedInEmail = (signedInUser?.email || "").trim().toLowerCase();
      const isShopkeeper =
        signedInUser?.app_metadata?.role === "shopkeeper" ||
        signedInEmail === AUTHORIZED_SHOPKEEPER_EMAIL;

      if (isShopkeeper) {
        rejectingUnauthorizedRef.current = "student";
        await supabase.auth.signOut();
        setLoggedInUser(null);
        setPassword("");
        setSelectedPortal("student");
        setMessage(t("shopkeeperCannotUseStudentPortal"));
        return;
      }

      setLoggedInUser(signedInUser);
      setSelectedPortal("student");
    } catch (error) {
      setMessage("Something went wrong. Please try again.");
      console.error(error);
    } finally {
      setLoading(false);
    }
  }

  // Shopkeeper Dashboard login (only accessible when Shopkeeper Dashboard was explicitly selected)
  async function handleShopkeeperLogin(event) {
    event.preventDefault();
    setMessage("");

    const trimmedEmail = email.trim();
    if (trimmedEmail.toLowerCase() !== AUTHORIZED_SHOPKEEPER_EMAIL) {
      setPassword("");
      setMessage(t("unauthorizedShopkeeper"));
      return;
    }

    try {
      setLoading(true);

      const { data, error } = await supabase.auth.signInWithPassword({
        email: trimmedEmail,
        password,
      });

      if (error) {
        setMessage(error.message);
        return;
      }

      const signedInUser = data?.user;
      const signedInEmail = (signedInUser?.email || "").trim().toLowerCase();
      const isShopkeeper =
        signedInUser?.app_metadata?.role === "shopkeeper" &&
        signedInEmail === AUTHORIZED_SHOPKEEPER_EMAIL;

      if (!isShopkeeper) {
        rejectingUnauthorizedRef.current = "shopkeeper";
        await supabase.auth.signOut();
        setLoggedInUser(null);
        setPassword("");
        setSelectedPortal("shopkeeper");
        setMessage(t("unauthorizedShopkeeper"));
        return;
      }

      setLoggedInUser(signedInUser);
      setSelectedPortal("shopkeeper");
    } catch (error) {
      setMessage("Something went wrong. Please try again.");
      console.error(error);
    } finally {
      setLoading(false);
    }
  }

  // Send password recovery email
  async function handleForgotPassword() {
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setMessage(t("enterEmailFirst"));
      return;
    }

    if (
      selectedPortal === "shopkeeper" &&
      trimmedEmail.toLowerCase() !== AUTHORIZED_SHOPKEEPER_EMAIL
    ) {
      setMessage(t("shopkeeperRecoveryRestricted"));
      return;
    }

    try {
      setLoading(true);
      setMessage("");

      const redirectTo =
        selectedPortal === "shopkeeper"
          ? `${window.location.origin}/?portal=shopkeeper`
          : window.location.origin;

      const { error } = await supabase.auth.resetPasswordForEmail(
        trimmedEmail,
        { redirectTo }
      );

      if (error) {
        setMessage(error.message);
      } else {
        setMessage(t("recoveryEmailSent"));
      }
    } catch (error) {
      setMessage(t("recoveryEmailFailed"));
      console.error(error);
    } finally {
      setLoading(false);
    }
  }

  // Update password
  async function handleResetPassword(event) {
    event.preventDefault();
    setMessage("");

    if (newPassword.length < 8) {
      setMessage(t("passwordTooShort"));
      return;
    }

    if (newPassword !== confirmNewPassword) {
      setMessage(t("signupPasswordMismatch"));
      return;
    }

    try {
      setResetLoading(true);

      const { error } = await supabase.auth.updateUser({
        password: newPassword,
      });

      if (error) {
        setMessage(error.message);
        return;
      }

      const isShopkeeperRecovery =
        recoveryEmail.trim().toLowerCase() === AUTHORIZED_SHOPKEEPER_EMAIL ||
        selectedPortal === "shopkeeper";
      const nextPortal = isShopkeeperRecovery ? "shopkeeper" : "student";
      postResetPortalRef.current = nextPortal;
      recoveryActiveRef.current = false;

      // Sign out only after password update completes
      await supabase.auth.signOut();

      setNewPassword("");
      setConfirmNewPassword("");
      setPassword("");
      setShowResetPassword(false);
      setShowSignup(false);
      setSelectedPortal(nextPortal);

      setMessage(t("passwordResetSuccess"));
    } catch (error) {
      setMessage(t("passwordResetFailed"));
      console.error(error);
    } finally {
      setResetLoading(false);
    }
  }

  // Loading screen
  if (checkingSession) {
    return (
      <>
        <LanguageToggle />
        <main className="login-page">
          <p>{t("checkingAccount")}</p>
        </main>
      </>
    );
  }

  // Reset password screen
  if (showResetPassword) {
    return (
      <>
        <LanguageToggle />
        <main className="login-page">
          <div className="glow glow-one"></div>
          <div className="glow glow-two"></div>

          <section className="login-container">
            <div className="brand-section">
              <div className="brand-logo">
                <ZenvovaLogo size={38} />
              </div>

              <div className="brand-content">
                <span className="welcome-tag">{t("recoveryTag")}</span>

                <h1>
                  {t("recoveryTitle1")}
                  <span> {t("recoveryTitle2")}</span>
                </h1>

                <p>{t("recoveryDesc")}</p>
              </div>

              <div className="brand-footer">{t("portalFooter")}</div>
            </div>

            <div className="form-section">
              <button
                type="button"
                className="text-button"
                onClick={async () => {
                  await supabase.auth.signOut();
                  setShowResetPassword(false);
                  setMessage("");
                  setSelectedPortal("student");
                }}
              >
                {t("backToLogin")}
              </button>

              <div className="form-heading">
                <span className="form-tag">{t("recoveryFormTag")}</span>
                <h2>{t("resetPasswordTitle")}</h2>
                <p>{t("resetPasswordSubtitle")}</p>
              </div>

              <form onSubmit={handleResetPassword}>
                <div className="input-group">
                  <label htmlFor="recoveryEmail">
                    {t("registeredEmailLabel")}
                  </label>

                  <input
                    id="recoveryEmail"
                    type="email"
                    value={recoveryEmail}
                    readOnly
                  />
                </div>

                <div className="input-group">
                  <label htmlFor="newPassword">
                    {t("newPasswordLabel")}
                  </label>

                  <div className="password-wrapper">
                    <input
                      id="newPassword"
                      type={showNewPassword ? "text" : "password"}
                      placeholder={t("newPasswordPlaceholder")}
                      value={newPassword}
                      onChange={(event) =>
                        setNewPassword(event.target.value)
                      }
                      minLength={8}
                      required
                    />

                    <button
                      type="button"
                      className="show-password"
                      onClick={() =>
                        setShowNewPassword(!showNewPassword)
                      }
                    >
                      {showNewPassword ? t("hidePasswordBtn") : t("showPasswordBtn")}
                    </button>
                  </div>
                </div>

                <div className="input-group">
                  <label htmlFor="confirmNewPassword">
                    {t("confirmNewPasswordLabel")}
                  </label>

                  <div className="password-wrapper">
                    <input
                      id="confirmNewPassword"
                      type={
                        showConfirmPassword ? "text" : "password"
                      }
                      placeholder={t("confirmNewPasswordPlaceholder")}
                      value={confirmNewPassword}
                      onChange={(event) =>
                        setConfirmNewPassword(event.target.value)
                      }
                      minLength={8}
                      required
                    />

                    <button
                      type="button"
                      className="show-password"
                      onClick={() =>
                        setShowConfirmPassword(!showConfirmPassword)
                      }
                    >
                      {showConfirmPassword ? t("hidePasswordBtn") : t("showPasswordBtn")}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  className="login-button"
                  disabled={resetLoading}
                >
                  {resetLoading
                    ? t("updatingPasswordBtn")
                    : t("confirmNewPasswordBtn")}
                  {!resetLoading && <span> →</span>}
                </button>

                {message && (
                  <p className="feedback-message" role="status">
                    {message}
                  </p>
                )}
              </form>

              <div className="security-note">
                <span>🔒</span>
                {t("secureStudentAccess")}
              </div>
            </div>
          </section>
        </main>
      </>
    );
  }

  // Role-based dashboard
  if (loggedInUser) {
    const email = (loggedInUser.email || "").trim().toLowerCase();
    const shopRole = loggedInUser.app_metadata?.role === "shopkeeper";
    const shopEmail = email === AUTHORIZED_SHOPKEEPER_EMAIL;
    const role = shopRole !== shopEmail ? null : shopRole ? "shopkeeper" : "student";
    const handleLogout = async () => {
      const { error } = await supabase.auth.signOut();
      if (error) {
        setMessage(error.message);
      } else {
        setLoggedInUser(null);
        setSelectedPortal(null);
        setShowSignup(false);
        setEmail("");
        setPassword("");
        setMessage("");
      }
    };

    return (
      <PortalGuard key={JSON.stringify([loggedInUser.id, email, role])}
        userId={loggedInUser.id} email={email} role={role} onLogout={handleLogout}>
        {shopRole
          ? <ShopkeeperDashboard user={loggedInUser} onLogout={handleLogout} />
          : <Dashboard user={loggedInUser} onLogout={handleLogout} />}
      </PortalGuard>
    );
  }

  // Portal selection
  if (!selectedPortal) {
    return (
      <PortalSelection
        onSelectStudent={() => {
          setSelectedPortal("student");
          setMessage("");
        }}
        onSelectShopkeeper={() => {
          setSelectedPortal("shopkeeper");
          setShowSignup(false);
          setMessage("");
        }}
      />
    );
  }

  // Signup page (students only; never available for shopkeeper portal)
  if (showSignup && selectedPortal !== "shopkeeper") {
    return (
      <Signup
        onBack={() => {
          setShowSignup(false);
          setMessage("");
        }}
      />
    );
  }

  // Login page
  return (
    <>
      <LanguageToggle />
      <main className="login-page">
        <div className="glow glow-one"></div>
        <div className="glow glow-two"></div>

        <section className="login-container">
          <div className="brand-section">
            <div className="brand-logo">
              <ZenvovaLogo size={38} />
            </div>

            <div className="brand-content">
              <span className="welcome-tag">{t("loginTag")}</span>

              <h1>
                {t("loginHeadline1")}
                <span> {t("loginHeadline2")}</span>
              </h1>

              <p>{t("loginBrandDesc")}</p>
            </div>

            <div className="brand-footer">{t("portalFooter")}</div>
          </div>

          <div className="form-section">
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setSelectedPortal(null);
                setMessage("");
              }}
            >
              {t("backToPortals")}
            </button>

            <div className="form-heading">
              <span className="form-tag">
                {selectedPortal === "shopkeeper" ? t("shopkeeperPortalTitle") : t("studentPortalTitle")}
              </span>
              <h2>{t("welcomeBack")}</h2>
              <p>{t("signInSubtitle")}</p>
            </div>

            <form onSubmit={selectedPortal === "shopkeeper" ? handleShopkeeperLogin : handleStudentLogin}>
              <div className="input-group">
                <label htmlFor="email">{t("emailLabel")}</label>

                <input
                  id="email"
                  type="email"
                  placeholder={t("emailPlaceholder")}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  required
                />
              </div>

              <div className="input-group">
                <div className="password-label">
                  <label htmlFor="password">{t("passwordLabel")}</label>

                  <button
                    type="button"
                    className="text-button"
                    onClick={handleForgotPassword}
                    disabled={loading}
                  >
                    {t("forgotPasswordBtn")}
                  </button>
                </div>

                <div className="password-wrapper">
                  <input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    placeholder={t("passwordPlaceholder")}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    required
                  />

                  <button
                    type="button"
                    className="show-password"
                    onClick={() => setShowPassword(!showPassword)}
                  >
                    {showPassword ? t("hidePasswordBtn") : t("showPasswordBtn")}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                className="login-button"
                disabled={loading}
              >
                {loading ? t("signingInBtn") : t("signInBtn")}
                {!loading && <span> →</span>}
              </button>

              {message && (
                <p className="feedback-message" role="status">
                  {message}
                </p>
              )}
            </form>

            {selectedPortal !== "shopkeeper" && (
              <div className="signup-section">
                <p>
                  {t("noAccountYet")}

                  <button
                    type="button"
                    className="signup-button"
                    onClick={() => {
                      setMessage("");
                      setShowSignup(true);
                    }}
                  >
                    {t("createAccountLink")}
                  </button>
                </p>
              </div>
            )}

            <div className="security-note">
              <span>🔒</span>
              {selectedPortal === "shopkeeper"
                ? t("secureShopkeeperAccess")
                : t("secureStudentAccess")}
            </div>
          </div>
        </section>
      </main>
    </>
  );
}

export default App;
