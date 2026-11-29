import { useState } from 'react';
import { useCurrentUser } from '@rexezuge/web';
import { AppShell, AuthShell } from './components/layout/AppShell';
import { NoticeBar } from './components/layout/NoticeBar';
import { SpaViewRouter } from './components/layout/SpaViewRouter';
import { useNotice } from './hooks/useNotice';
import { useSpaLanguage } from './hooks/useSpaLanguage';
import { resolveSessionStatus } from './lib/session';
import { currentUserClient } from './services/userService';
import type { CurrentUser } from './types';

export default function SpaApp() {
  const { notice, showNotice, dismissNotice } = useNotice();
  const session = useCurrentUser<CurrentUser>(currentUserClient);
  // A profile or language change returns the updated account; it replaces the
  // loaded one rather than re-fetching, so the shell does not flash its spinner.
  const [updatedUser, setUser] = useState<CurrentUser | null>(null);
  const user = updatedUser ?? session.user;
  const sessionStatus = resolveSessionStatus({ hasUser: user !== null, loading: session.loading, error: session.error });
  const { language, languageStatus, languagePending, handleLanguageChange } = useSpaLanguage({
    user,
    showNotice,
    setUser,
  });

  const ownerFromEmail = user ? user.email.split('@', 1)[0] : '';
  const defaultOwner = user?.username?.trim() ? user.username : ownerFromEmail;

  const router = (
    <SpaViewRouter
      user={user}
      setUser={setUser}
      sessionStatus={sessionStatus}
      onRetrySession={session.reload}
      showNotice={showNotice}
      defaultOwner={defaultOwner}
      language={languageStatus === 'error' ? 'unknown' : language}
      onLanguageChange={handleLanguageChange}
      languageDisabled={languagePending || languageStatus !== 'ready'}
    />
  );

  return (
    <div className="min-h-screen bg-[var(--color-surface-base)] text-[var(--color-text-primary)]">
      {user ? <AppShell user={user}>{router}</AppShell> : <AuthShell showSignIn={sessionStatus === 'signedOut'}>{router}</AuthShell>}
      {notice && <NoticeBar notice={notice} onDismiss={dismissNotice} />}
    </div>
  );
}
