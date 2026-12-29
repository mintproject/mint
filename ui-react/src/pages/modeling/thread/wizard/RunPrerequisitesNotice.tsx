import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useRunPrerequisites } from '@/hooks/useRunPrerequisites';

interface RunPrerequisitesNoticeProps {
  /** Check only when there is something to run. */
  enabled: boolean;
  /** The run includes a flow, which keeps its files in the user's scratch folder. */
  needsRunFolder: boolean;
  className?: string;
}

/**
 * Says, before a run is sent, what the user still needs for it to execute on the
 * computing system, and lets them check again, or set up their scratch folder when
 * the adapter can do that for them. Shows nothing when all is in place
 * or when the check cannot tell. It warns and never blocks: submit refuses a run
 * that cannot go on its own.
 */
export function RunPrerequisitesNotice({
  enabled,
  needsRunFolder,
  className,
}: RunPrerequisitesNoticeProps) {
  const { problem, checking, recheck, setUp, settingUp, setUpError, systemLabel } =
    useRunPrerequisites(enabled, needsRunFolder);
  if (!problem) return null;
  const busy = checking || settingUp;
  return (
    <Alert
      variant="warning"
      title={problem.title}
      className={className}
      data-testid="run-prerequisites"
    >
      <div className="space-y-1">
        {problem.lines.map((line, index) => (
          <p key={index}>{line}</p>
        ))}
        {setUpError && (
          <div role="alert" className="space-y-1 pt-1" data-testid="run-prerequisites-setup-error">
            <p className="font-medium">{setUpError.title}</p>
            {setUpError.lines.map((line, index) => (
              <p key={index}>{line}</p>
            ))}
          </div>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          {problem.canSetUp && (
            <Button type="button" size="sm" onClick={setUp} disabled={busy}>
              {settingUp ? 'Setting up…' : `Set up my ${systemLabel} workspace`}
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" onClick={recheck} disabled={busy}>
            {checking ? 'Checking…' : 'Check again'}
          </Button>
        </div>
      </div>
    </Alert>
  );
}
