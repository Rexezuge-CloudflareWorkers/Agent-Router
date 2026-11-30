import { useState } from 'react';
import { useCurrentUser, useNotice, useSpaLanguage } from '@rexezuge/web';
import { LocalizedCurrentUserGate } from '@rexezuge/web/i18n';
import { AppShell, AuthShell } from './components/layout/AppShell';
import { NoticeBar } from './components/layout/NoticeBar';
import { SpaViewRouter } from './components/layout/SpaViewRouter';
import { spaI18n } from './i18n';
import { currentUserClient } from './services/userService';
import type { CurrentUser } from './types';

export default function SpaApp() {
  const { notice, showNotice, dismissNotice } = useNotice();
  const session = useCurrentUser<CurrentUser>(currentUserClient);
  // A profile change returns the updated account; it replaces the loaded one
  // rather than re-fetching, so the shell does not flash its spinner.
  const [updatedUser, setUser] = useState<CurrentUser | null>(null);
  const user = updatedUser ?? session.user;
  // The backend does not store a language preference yet, so a change is local only (`persist` is omitted).
  const { language, changeLanguage, status, pending } = useSpaLanguage({
    supported: spaI18n.supported,
    storageKey: spaI18n.storageKey,
    runtime: spaI18n,
  });

  const handleLanguageChange = (tag: string): void => {
    void changeLanguage(tag).then((ok) => {
      if (!ok) showNotice('error', spaI18n.t('errors.languageSaveFailed', 'Unable To Save Language.'));
    });
  };

  const router = (signedIn: CurrentUser | null) => (
    <SpaViewRouter
      user={signedIn}
      setUser={setUser}
      showNotice={showNotice}
      language={status === 'error' ? 'unknown' : language}
      onLanguageChange={handleLanguageChange}
      languageDisabled={pending || status !== 'ready'}
    />
  );

  return (
    <div className="min-h-screen bg-[var(--color-surface-base)] text-[var(--color-text-primary)]">
      <LocalizedCurrentUserGate
        state={{ ...session, user }}
        // Signed-out visitors get the landing page and the sign-in button (only a 401/403 gets here); any other failure
        // renders the kit's retry screen, never the sign-in prompt.
        renderUnauthorized={() => <AuthShell showSignIn>{router(null)}</AuthShell>}
      >
        {(signedIn) => <AppShell user={signedIn}>{router(signedIn)}</AppShell>}
      </LocalizedCurrentUserGate>
      {notice && <NoticeBar notice={notice} onDismiss={dismissNotice} />}
    </div>
  );
}
