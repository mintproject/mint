import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { getSupportContact } from '@/lib/config';

interface UploadAccessNoticeProps {
  /** The signed-in user's username, quoted in the request; omitted when unknown. */
  username?: string | null;
  checking: boolean;
  onCheckAgain: () => void;
}

/** The mailto: link that asks for catalog access, with the username filled in. */
export function accessRequestHref(contact: string, username?: string | null): string {
  const who = username ? ` My username is ${username}.` : '';
  const body = `Please add me as an editor of my project's organisation in the DYNAMO data catalog.${who}`;
  return `mailto:${contact}?subject=${encodeURIComponent('DYNAMO catalog access')}&body=${encodeURIComponent(body)}`;
}

/**
 * Shown when the user is in no catalog organisation they can create datasets in.
 * Says what to ask, of whom, and checks again so access given meanwhile is noticed.
 */
export function UploadAccessNotice({ username, checking, onCheckAgain }: UploadAccessNoticeProps) {
  const contact = getSupportContact();
  return (
    <Alert
      variant="warning"
      title="You cannot upload to the catalog yet"
      data-testid="upload-access"
    >
      <p>
        DYNAMO keeps datasets in the TACC data catalog, inside an organisation. Ask {contact} to add
        you as an editor of your project&apos;s organisation.
      </p>
      {username && <p>Your username is {username}.</p>}
      <p className="mt-2 flex flex-wrap items-center gap-3">
        <a className="font-medium underline" href={accessRequestHref(contact, username)}>
          Email {contact}
        </a>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={checking}
          onClick={onCheckAgain}
        >
          {checking ? 'Checking…' : 'Check again'}
        </Button>
      </p>
      <p className="text-xs">We check again when you come back to this page.</p>
    </Alert>
  );
}
