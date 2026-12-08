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
 * computing system, and lets them check again. Shows nothing when all is in place
 * or when the check cannot tell. It warns and never blocks: submit refuses a run
 * that cannot go on its own.
 */
export function RunPrerequisitesNotice({
  enabled,
  needsRunFolder,
  className,
}: RunPrerequisitesNoticeProps) {
  const { problem, checking, recheck } = useRunPrerequisites(enabled, needsRunFolder);
  if (!problem) return null;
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
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-1"
          onClick={recheck}
          disabled={checking}
        >
          {checking ? 'Checking…' : 'Check again'}
        </Button>
      </div>
    </Alert>
  );
}
