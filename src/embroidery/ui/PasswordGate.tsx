"use client";
import { useState } from "react";
import styles from "./studio.module.css";
import { useStudio } from "./useStudio";

/**
 * Shown once, when the page first opens on a device that isn't logged in yet.
 * After the right password the device stays logged in for a year.
 */
export default function PasswordGate() {
  const s = useStudio();
  const [pw, setPw] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (s.auth === "checking") {
    return (
      <div className={styles.gate} data-agent="password-gate" data-state="checking" aria-busy="true">
        <span className={styles.spinner} />
      </div>
    );
  }

  return (
    <div className={styles.gate} data-agent="password-gate" data-state="locked">
      <form
        className={styles.gateCard}
        aria-label="Password"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!pw) return;
          setBusy(true);
          setErr(null);
          const msg = await s.submitPassword(pw);
          setBusy(false);
          if (msg) setErr(msg);
          else setPw("");
        }}
      >
        <h1 className={styles.gateTitle}>Embroidery Studio</h1>
        <p className={styles.note}>Type the password to start. This device will remember it, so you only do this once.</p>
        {/* hidden username so iOS Keychain saves the password under a stable name */}
        <input type="text" name="username" autoComplete="username" value="embroidery" readOnly tabIndex={-1} aria-hidden="true" className={styles.hiddenInput} />
        <input
          className={styles.search}
          type="password"
          name="password"
          autoComplete="current-password"
          placeholder="Password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          data-agent="password-input"
          autoFocus
          required
        />
        {err && (
          <p className={styles.err} role="alert">
            {err}
          </p>
        )}
        <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy || !pw} data-agent="password-submit">
          {busy ? "Checking" : "Unlock"}
        </button>
      </form>
    </div>
  );
}
