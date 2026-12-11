import { postNotificationLabel, postNotificationsAllowed } from '../../../shared/group-project-notifications';
import { Button } from '../../components/Button';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { SettingsBlock, SettingsSection, settingsError, settingsHelp } from '../settings/SettingsLayout';
import { GroupOperationStatus } from './GroupOperationStatus';

/** Delivery status beside the existing permission. Delivery routes keep a status and a link. */
export function GroupProjectDeliverySection({ groupProjectId, onOpenPermissions }: {
  groupProjectId: string;
  onOpenPermissions?: () => void;
}) {
  const project = useGroupProjectStore((s) => s.projects.find((p) => p.id === groupProjectId));
  if (!project) return null;
  const allowed = postNotificationsAllowed(project);
  const copy = project.network?.role === 'replica';
  const host = project.hostName ?? 'the computer that holds it';

  return (
    <SettingsSection title="Post notifications">
      <SettingsBlock>
        <div className="flex flex-col items-start gap-2">
          <p role="status" aria-label="Post notifications" className="text-sm text-ctp-text">{postNotificationLabel(project)}</p>
          {project.deliveryHold && (
            <p role="alert" data-testid="group-project-delivery-hold" className={settingsError}>
              {project.deliveryHold.reason}
            </p>
          )}
          {project.hostNotice && (
            <p role="status" data-testid="group-project-host-notice" className={settingsHelp}>
              {project.hostNotice}
            </p>
          )}
          <p className={settingsHelp}>
            {copy ? `This is a copy. ${project.hostName ?? 'Another computer'} holds this group project. ${project.network?.state === 'host-removed' ? `${project.hostName ?? 'That computer'} left your network, so changes cannot be sent.` : `Changes wait for ${host} to apply them.`}` : 'This computer holds this group project.'}
            {' '}This is the saved configuration, not confirmation that messages have reached members on other computers.
          </p>
          {allowed ? (
            <p className={settingsHelp}>
              On this computer, members receive a short message when posts reach their subscribed channels or mention them.
              Members with the Lead role (Allow or Ask first) also receive other members' posts in every channel.
              Sleeping members receive a summary when they next connect. Nearby posts are combined; senders don't receive their own posts.
            </p>
          ) : (
            <p className={settingsHelp}>
              {/* A copy's Permissions has no control for this (#5101). */}
              {copy
                ? `${project.hostName ?? 'The computer that holds it'} has new-post notices off; it's changed on ${host}.`
                : 'Turn on “Tell members about new posts” in Permissions to allow post notifications.'}
            </p>
          )}
          {onOpenPermissions && <Button onClick={onOpenPermissions}>Open Permissions</Button>}
          {copy && <GroupOperationStatus groupProjectId={groupProjectId} sections={['details']} label="Changes to this group project" />}
        </div>
      </SettingsBlock>
    </SettingsSection>
  );
}
