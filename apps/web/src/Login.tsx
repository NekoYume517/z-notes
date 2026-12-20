import AuthShell from '../../desktop/src/lib/features/onboarding/AuthShell';
import AuthForm from './AuthForm';
import type { Session } from './lib/auth';

interface Props {
  serverUrl: string;
  onlogin: (session: Session) => void;
}

/** Browser sign-in page: the shared Z-Notes split brand shell + email/password
 * (or registration) form. Desktop users sign in through the same brand shell
 * on the server's /authorize device-authorization page. */
export default function Login({ serverUrl, onlogin }: Props) {
  return (
    <AuthShell>
      <AuthForm serverUrl={serverUrl} onlogin={onlogin} />
    </AuthShell>
  );
}
