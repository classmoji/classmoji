import { useEffect, useState } from 'react';
import {
  IconBrandGithub,
  IconBrandGitlab,
  IconCloudCheck,
  IconCloudOff,
  IconRefresh,
  IconSparkles,
} from '@tabler/icons-react';

import {
  SYNC_STATUS_LABEL,
  SYNC_STATUS_TOOLTIP,
  initialsOf,
  peerLabel,
  savedToGitHubAnnouncement,
  savedToGitHubStatus,
  type CollabPeer,
  type SaveHost,
  type LiveCheckpoint,
  type SyncStatus,
} from '~/utils/collab.ts';
import { useDisplayedSyncStatus } from '~/hooks/useDisplayedSyncStatus.ts';
import { Tooltip } from '~/components/ui/Tooltip.tsx';

import SaveVersionPopover from './SaveVersionPopover.tsx';

/** Avatars shown before the rest collapse into "+N". */
const MAX_AVATARS = 4;
/** The floating indicator of an embed has less room. */
const MAX_AVATARS_COMPACT = 3;

export interface LiveHeaderControlsProps {
  peers: CollabPeer[];
  syncStatus: SyncStatus;
  /** The last checkpoint covering this page (null before anything is known). */
  checkpoint?: LiveCheckpoint | null;
  /** The page has changed since that checkpoint. */
  editsSince?: boolean;
  /**
   * Save a version, with an optional note (the checkpoint's message). Null
   * while the editor cannot ask for one (refused, not synced).
   */
  onSaveVersion: ((message?: string) => void) | null;
  savingVersion: boolean;
  /** The floating indicator of an embedded editor: smaller, same contents. */
  compact?: boolean;
  /** Where checkpoints save: the git host, or null in a git-less classroom. */
  saveHost?: SaveHost;
}

const statusStyle: Record<SyncStatus, string> = {
  synced: 'text-green-600 dark:text-green-400',
  syncing: 'text-gray-500 dark:text-gray-400',
  offline: 'text-amber-600 dark:text-amber-400',
};

function StatusIcon({ status }: { status: SyncStatus }) {
  if (status === 'synced') return <IconCloudCheck size={16} aria-hidden />;
  if (status === 'offline') return <IconCloudOff size={16} aria-hidden />;
  return <IconRefresh size={16} className="motion-safe:animate-spin" aria-hidden />;
}

/**
 * The cloud icon + "Synced"/"Syncing…"/"Offline" label, on its own: besides
 * living here as part of the full control, the embedded editor's floating
 * toolbar (route.tsx) renders this exact piece next to "Save version" and
 * the comments button, so the two surfaces can never drift on what "Synced"
 * looks like or means. One size everywhere: the floating toolbar's "Save
 * version"/"Saved" button renders at the same size regardless of its own
 * text-size class (a `font: inherit` reset on `button` beats it), so a
 * smaller "compact" size here would only read as mismatched next to it.
 */
export function SyncStatusIndicator({ status }: { status: SyncStatus }) {
  // Debounced for display only: a keystroke's round trip never flashes it.
  const shownStatus = useDisplayedSyncStatus(status);
  return (
    <Tooltip label={SYNC_STATUS_TOOLTIP[shownStatus]} align="end">
      <span
        role="status"
        aria-live="polite"
        className={`flex cursor-default items-center gap-1 px-1 py-0.5 text-sm ${statusStyle[shownStatus]}`}
        data-testid="live-sync-status"
        data-status={shownStatus}
      >
        <StatusIcon status={shownStatus} />
        {SYNC_STATUS_LABEL[shownStatus]}
      </span>
    </Tooltip>
  );
}

/** Re-render every `ms` so a relative time stays true. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(timer);
  }, [ms]);
  return now;
}

/** One person (or agent) on the page. */
export function PeerAvatar({
  peer,
  ring = true,
  size = 'sm',
}: {
  peer: CollabPeer;
  /** False on the embedded floating toolbar: just the color fill, no separating ring. */
  ring?: boolean;
  /** 'md' on the embedded floating toolbar, which has room for a bigger avatar. */
  size?: 'sm' | 'md';
}) {
  const label = peerLabel(peer);
  const dims = size === 'md' ? 'h-7 w-7 text-xs' : 'h-6 w-6 text-[10px]';
  return (
    <span
      role="img"
      title={label}
      aria-label={label}
      data-agent={peer.agent ? 'true' : undefined}
      className={`relative inline-flex items-center justify-center rounded-full font-semibold text-white ${dims} ${ring ? 'ring-2 ring-white dark:ring-[#191919]' : ''}`}
      style={{ backgroundColor: peer.color }}
    >
      <span aria-hidden>{initialsOf(peer.name)}</span>
      {peer.agent && (
        <span
          aria-hidden
          className="absolute -bottom-1 -right-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-violet-600 text-white ring-2 ring-white dark:bg-violet-500 dark:ring-[#191919]"
        >
          <IconSparkles size={9} stroke={2.5} />
        </span>
      )}
    </span>
  );
}

/**
 * The live editor's header controls: who is on the page, whether this
 * browser's edits have reached the server, whether the page is saved (to
 * its git host, if it has one), and "Save version".
 */
const LiveHeaderControls = ({
  peers,
  syncStatus,
  checkpoint = null,
  editsSince = false,
  onSaveVersion,
  savingVersion,
  compact = false,
  saveHost = 'Github',
}: LiveHeaderControlsProps) => {
  const max = compact ? MAX_AVATARS_COMPACT : MAX_AVATARS;
  const shown = peers.slice(0, max);
  const hidden = peers.slice(max);
  const now = useNow(30_000);
  const saved = savedToGitHubStatus(checkpoint, now, editsSince, saveHost);
  // Announced on its own, without the relative time: the visible line
  // re-renders on the clock, and a screen reader must not hear every tick.
  const savedAnnouncement = savedToGitHubAnnouncement(saved, saveHost);
  const SavedIcon =
    saveHost === 'Github'
      ? IconBrandGithub
      : saveHost === 'Gitlab'
        ? IconBrandGitlab
        : IconCloudCheck;

  return (
    <div
      className={`flex items-center ${compact ? 'gap-2 text-xs' : 'gap-3 text-sm'}`}
      data-testid="live-header-controls"
    >
      {shown.length > 0 && (
        <div className="flex -space-x-1.5" data-testid="live-peers">
          {shown.map(peer => (
            <PeerAvatar key={peer.key} peer={peer} />
          ))}
          {hidden.length > 0 && (
            <span
              role="img"
              aria-label={hidden.map(peerLabel).join(', ')}
              title={hidden.map(peerLabel).join(', ')}
              className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-gray-200 px-1 text-[10px] font-semibold text-gray-700 ring-2 ring-white dark:bg-neutral-700 dark:text-gray-200 dark:ring-[#191919]"
            >
              +{hidden.length}
            </span>
          )}
        </div>
      )}

      <SyncStatusIndicator status={syncStatus} />

      <span role="status" aria-live="polite" className="sr-only">
        {savedAnnouncement}
      </span>
      {saved && (
        <Tooltip label={saved.title} align="end">
          <span
            data-testid="live-saved-status"
            data-tone={saved.tone}
            data-edits-since={saved.editsSince ? 'true' : undefined}
            className={`flex cursor-default items-center gap-1 ${
              saved.tone === 'saved'
                ? 'text-gray-500 dark:text-gray-400'
                : 'text-amber-600 dark:text-amber-400'
            } ${compact ? 'hidden sm:flex' : ''}`}
          >
            <SavedIcon size={compact ? 12 : 14} aria-hidden />
            {saved.label}
          </span>
        </Tooltip>
      )}

      {onSaveVersion && (
        <SaveVersionPopover
          onSave={message => onSaveVersion(message || undefined)}
          saving={savingVersion}
          compact={compact}
          saveHost={saveHost}
        />
      )}
    </div>
  );
};

export default LiveHeaderControls;
