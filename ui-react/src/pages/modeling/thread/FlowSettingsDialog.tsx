/**
 * Asks the user to accept what a flow's author chose before the run starts.
 *
 * A flow can carry values and links its author set. They run with the user's
 * account, so the run is not submitted until the user has read them and ticked
 * the box.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type {
  FlowSettings,
  FlowStep,
  OwnerCredential,
  RequiredSecret,
  SendsDataTo,
} from '@/lib/ensemble-manager';
import { describeFlowDefault, describeFlowLink } from '@/lib/flow-errors';

/** What the user must see or settle before a flow run is submitted. */
export interface FlowRunGate {
  /** The author's settings, when there are any to accept. */
  settings?: FlowSettings;
  /** The flow's steps, to name the step a setting belongs to. */
  steps?: FlowStep[];
  /** Graph only: edits another user recorded that this run fetches with the runner's token. */
  edits?: Array<{ node: string; output: number | string; recorded_by?: string }>;
  /** Outside services the run sends data to; ticked on every run. */
  sendsDataTo?: SendsDataTo[];
  /** Saved credentials the flow needs; set only when the plan is not ready. */
  requiredSecrets?: RequiredSecret[];
  /** Credentials the piece owners provide, with whether each is there. The run waits on any that is not. */
  ownerCredentials?: OwnerCredential[];
}

interface FlowSettingsDialogProps {
  gate: FlowRunGate | null;
  /** Replaces the heading when there are settings to accept (a graph names the node). */
  title?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function FlowSettingsDialog({
  gate,
  title: titleOverride,
  onConfirm,
  onCancel,
}: FlowSettingsDialogProps) {
  const [acceptedSettings, setAcceptedSettings] = useState(false);
  const [acceptedOutside, setAcceptedOutside] = useState(false);
  useEffect(() => {
    setAcceptedSettings(false);
    setAcceptedOutside(false);
  }, [gate]);

  const defaults = Object.entries(gate?.settings?.defaults ?? {});
  const links = gate?.settings?.links ?? [];
  const foreignEdits = gate?.edits ?? [];
  const hasSettings = defaults.length > 0 || links.length > 0 || foreignEdits.length > 0;
  const outside = gate?.sendsDataTo ?? [];
  const secrets = gate?.requiredSecrets ?? [];
  const owner = gate?.ownerCredentials ?? [];
  const ownerMissing = owner.filter((item) => !item.provided);
  const blocked = gate?.requiredSecrets !== undefined || ownerMissing.length > 0;

  const title = blocked
    ? secrets.length > 0
      ? 'Saved credentials needed'
      : 'A credential is not provided yet'
    : hasSettings
      ? (titleOverride ?? "Settings chosen by the flow's author")
      : 'Before this run';
  const canRun = (!hasSettings || acceptedSettings) && (outside.length === 0 || acceptedOutside);

  return (
    <Dialog open={gate !== null} onOpenChange={(open) => !open && onCancel()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {hasSettings && !blocked && (
            <DialogDescription>
              These were chosen by the flow&apos;s author and will be used with your account.
            </DialogDescription>
          )}
        </DialogHeader>
        {owner.length > 0 && (
          <div className="space-y-1 text-sm" data-testid="flow-owner-credentials">
            <p>
              {ownerMissing.length > 0
                ? 'A step of this flow uses a credential the piece owner provides, and the piece owner has not provided it yet. You do not need to save anything; ask the owner of the piece.'
                : 'A step of this flow uses a credential the piece owner provides. It is provided.'}
            </p>
            <ul className="space-y-1">
              {owner.map((item, index) => (
                <li key={index}>
                  {item.piece ? <span className="font-medium">{item.piece}</span> : 'A piece'}
                  {item.steps.length > 0 ? ` (step ${item.steps.join(', ')})` : ''}:{' '}
                  {item.provided
                    ? 'provided by the piece owner'
                    : 'the piece owner has not provided this yet'}
                </li>
              ))}
            </ul>
          </div>
        )}
        {gate?.requiredSecrets !== undefined && (
          <div className="space-y-2 text-sm" data-testid="flow-required-secrets">
            <p>This flow needs these saved credentials:</p>
            <ul className="space-y-1">
              {secrets.map((secret) => (
                <li key={secret.name}>
                  <span className="font-medium">{secret.label || secret.name}</span> ({secret.name}
                  {secret.fields?.length ? `: ${secret.fields.join(', ')}` : ''}
                  {secret.optional?.length
                    ? `${secret.fields?.length ? '; ' : ': '}optional ${secret.optional.join(', ')}`
                    : ''}
                  ) {secret.stored ? 'is stored' : 'is not stored yet'}
                </li>
              ))}
            </ul>
            <Link to="/account/credentials" className="text-blue-700 underline" onClick={onCancel}>
              Open saved credentials
            </Link>
          </div>
        )}
        {!blocked && hasSettings && (
          <>
            {defaults.length > 0 && (
              <ul className="space-y-1 text-sm" data-testid="flow-settings-defaults">
                {defaults.map(([name, value]) => (
                  <li key={name}>{describeFlowDefault(name, value)}</li>
                ))}
              </ul>
            )}
            {foreignEdits.length > 0 && (
              <ul className="space-y-1 text-sm" data-testid="flow-settings-edits">
                {foreignEdits.map((edit, index) => (
                  <li key={index}>
                    {`Reads an edited copy of output ${typeof edit.output === 'number' ? edit.output + 1 : edit.output} of node ${edit.node}${edit.recorded_by ? `, recorded by ${edit.recorded_by}` : ''}; it is fetched with your account.`}
                  </li>
                ))}
              </ul>
            )}
            {links.length > 0 && (
              <ul className="space-y-1 text-sm" data-testid="flow-settings-links">
                {links.map((link, index) => (
                  <li key={index}>{describeFlowLink(link, gate?.steps)}</li>
                ))}
              </ul>
            )}
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={acceptedSettings}
                onChange={(e) => setAcceptedSettings(e.target.checked)}
              />
              I accept these settings
            </label>
          </>
        )}
        {!blocked && outside.length > 0 && (
          <>
            <div className="text-sm" data-testid="flow-sends-data-to">
              <p>This run sends data outside DYNAMO:</p>
              <ul className="mt-1 space-y-1">
                {outside.map((item, index) => (
                  <li key={index}>
                    <span className="font-medium">{item.service}</span>
                    {item.what ? `: ${item.what}` : ''}
                  </li>
                ))}
              </ul>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={acceptedOutside}
                onChange={(e) => setAcceptedOutside(e.target.checked)}
              />
              I agree to send this data outside DYNAMO
            </label>
          </>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            {blocked ? 'Close' : 'Cancel'}
          </Button>
          {!blocked && (
            <Button disabled={!canRun} onClick={onConfirm}>
              Accept and run
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
