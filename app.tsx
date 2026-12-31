import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { HugeiconsIcon } from '@hugeicons/react';
import { topicIcon } from './lib/topic-icon';
import {
  definePluginApp,
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_Icon as BbIcon,
  experimental_useProviders,
  experimental_useActiveComposer,
  experimental_useSidebarNavigation,
  experimental_useSidebarThreads,
  experimental_useThreadRequests,
  experimental_useSidebarThreadSplit,
  experimental_ProviderIcon as ProviderIcon,
  experimental_ThreadActionsMenu as ThreadActionsMenu,
  experimental_THREAD_ACTION_GROUPS,
  experimental_showErrorToast,
  useBbContext,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  useSdk,
  useSidebarThreadDraftIds,
  useSettings,
  experimental_ProviderModelPicker as Picker,
  type ExperimentalProviderModelPickerValue as Model,
} from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalSidebarFooterDisclosureProps,
  PluginComposerApi,
  PluginSidebarThread,
  PluginNavPanelProps,
  PluginThreadListProps,
  PluginProvidersState,
} from "@get-bb/plugin-sdk/app";
import type { Folder, SidebarView, rpcContract } from "./server";
import { Icon } from "@/components/ui/icon";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { cn } from "@/lib/utils";
import { folderPins, foldersWithProjects, pinsFirst, projectMatches, projectPlacement, sortedPins } from "@/lib/folder-pins";
import { availableStatuses, editedDraftId, threadOrders, folderCounts, matchesStatus, groupSwarm, sideChatsBySource, state } from "@/lib/status";

const COLLAPSED_KEY = "bb-plugin-simple-sidebar-folders:collapsed";
const PINNED_GROUP = "view:pinned";
const UNFILED_GROUP = "view:unfiled";
const PROJECT_DRAG_KIND = "application/x-bb-nested-project";
const THREAD_DRAG_KIND = "application/x-bb-nested-thread";
const NEW_FOLDER_CHOICE = "new-folder";
const FOLDER_COMPOSER_PATH = "new-thread";

interface CreateFolderRequest {
  threadId: string;
  parentId: string;
  choices: readonly { id: string; label: string }[];
}

const folderPickerEvents = new EventTarget();
const FOLDER_DRAG_KIND = 'application/x-nested-status-folder';

function folderBranch(id: string, tree: readonly { folder: Folder }[]) {
  const ids = new Set([id]);
  for (const { folder } of tree) {
    if (folder.parentId !== null && ids.has(folder.parentId)) ids.add(folder.id);
  }
  return ids;
}

type DropSide = "before" | "after";
type Position = { anchorId: string; side: DropSide };

function folderZone(event: DragEvent<HTMLElement>) {
  const { top, height } = event.currentTarget.getBoundingClientRect();
  const y = (event.clientY - top) / height;
  return y < 0.3 ? 'before' : y > 0.7 ? 'after' : 'inside';
}

function dropSide(event: DragEvent<HTMLElement>): DropSide {
  const { top, height } = event.currentTarget.getBoundingClientRect();
  return event.clientY < top + height / 2 ? "before" : "after";
}

function leftDropTarget(event: DragEvent<HTMLElement>): boolean {
  return !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget));
}

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

// ---------------------------------------------------------------------------
// Data

function useFolders(rpc: Rpc) {
  const [folders, setFolders] = useState<Folder[]>([]);
  const refetch = useCallback(() => {
    rpc.call("folders_list").then(
      (result) => setFolders(result.folders),
      (error) => console.warn("[simple-sidebar-folders] list failed", error),
    );
  }, [rpc]);
  useEffect(refetch, [refetch]);
  useRealtime("folders-changed", refetch);
  // Realtime signals are not replayed, so re-read after a reconnect.
  const connection = useRealtimeConnectionState();
  const wasConnected = useRef(false);
  useEffect(() => {
    if (connection !== "connected") return;
    if (wasConnected.current) refetch();
    wasConnected.current = true;
  }, [connection, refetch]);
  return folders;
}

/**
 * Folded folder ids, per client. localStorage rather than plugin storage: a
 * work laptop folds Personal while a home machine folds Work, and the value
 * must be readable synchronously on first paint.
 */
function useCollapsed(): {
  collapsed: ReadonlySet<string>;
  toggle: (id: string) => void;
  expand: (id: string) => void;
  setFolded: (ids: readonly string[], folded: boolean) => void;
} {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => {
    try {
      const raw: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_KEY) ?? "[]");
      return new Set(Array.isArray(raw) ? raw.filter((id) => typeof id === "string") : []);
    } catch {
      return new Set();
    }
  });
  const update = useCallback((change: (next: Set<string>) => void) => {
    setCollapsed((current) => {
      const next = new Set(current);
      change(next);
      if (next.size === current.size && [...next].every((id) => current.has(id))) return current;
      try {
        window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // A private window can refuse storage; folding still works this session.
      }
      return next;
    });
  }, []);
  const toggle = useCallback(
    (id: string) => update((next) => void (next.delete(id) || next.add(id))),
    [update],
  );
  const expand = useCallback((id: string) => update((next) => void next.delete(id)), [update]);
  const setFolded = useCallback(
    (ids: readonly string[], folded: boolean) => update((next) => {
      for (const id of ids) {
        if (folded) next.add(id);
        else next.delete(id);
      }
    }),
    [update],
  );
  return { collapsed, toggle, expand, setFolded };
}

function folderTree(folders: readonly Folder[], collapsed: ReadonlySet<string>) {
  const byParent = new Map<string | null, Folder[]>();
  for (const folder of folders) {
    const siblings = byParent.get(folder.parentId) ?? [];
    siblings.push(folder);
    byParent.set(folder.parentId, siblings);
  }
  const result: { folder: Folder; depth: number; visible: boolean }[] = [];
  function visit(parentId: string | null, depth: number, visible: boolean) {
    for (const folder of byParent.get(parentId) ?? []) {
      result.push({ folder, depth, visible });
      visit(folder.id, depth + 1, visible && !collapsed.has(folder.id));
    }
  }
  visit(null, 0, true);
  return result;
}

function useFolderActionData() {
  const rpc = useRpc<typeof rpcContract>();
  const folders = useFolders(rpc);
  return useMemo(() => {
    const paths = new Map<string, string>();
    const threadFolders = new Map<string, string>();
    const choices = folderTree(folders, new Set()).map(({ folder }) => {
      const parentPath = folder.parentId === null ? undefined : paths.get(folder.parentId);
      const label = parentPath ? `${parentPath} / ${folder.name}` : folder.name;
      paths.set(folder.id, label);
      for (const id of folder.threadIds) threadFolders.set(id, folder.id);
      return { id: folder.id, label };
    });
    return { rpc, folders, paths, threadFolders, choices };
  }, [folders, rpc]);
}

function FolderComposerPage({ subPath }: PluginNavPanelProps) {
  const { rpc, folders, paths } = useFolderActionData();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const folder = folders.find(({ id }) => id === subPath);
  if (!folder) {
    return <p className="p-4 text-sm text-subtle-foreground">Select a folder from the sidebar to start a thread.</p>;
  }

  return (
    <section className="h-full overflow-auto p-4 md:p-6">
      <div className="mx-auto w-full max-w-3xl space-y-3">
        <div className="flex items-center gap-2 text-sm text-subtle-foreground">
          <Icon name="Folder" className="size-4 shrink-0" aria-hidden="true" />
          <span>{paths.get(folder.id)}</span>
        </div>
        <NewThreadComposer
          key={folder.id}
          draftKey={`nested-sidebar-folders:new-thread:${folder.id}`}
          defaultProjectId={folder.projectIds.length === 1 ? folder.projectIds[0] : undefined}
          focusRequest={1}
          layout="document"
          onSubmit={async (request) => {
            const thread = await sdk.threads.spawn(request);
            trackDraft(folder.id, false);
            try {
              const { ok } = await rpc.call("thread_assign", { threadId: thread.id, folderId: folder.id });
              if (!ok) throw new Error("The folder no longer exists.");
            } catch (error) {
              report(new Error(`The thread started, but could not be filed in ${folder.name}.`, { cause: error }));
            }
            navigate.toThread(thread.id);
          }}
        />
      </div>
    </section>
  );
}

function FolderPickerOverlay() {
  const [request, setRequest] = useState<CreateFolderRequest | null>(null);
  useEffect(() => {
    const open = (event: Event) => setRequest((event as CustomEvent<CreateFolderRequest>).detail);
    folderPickerEvents.addEventListener(NEW_FOLDER_CHOICE, open);
    return () => folderPickerEvents.removeEventListener(NEW_FOLDER_CHOICE, open);
  }, []);

  return request && <CreateFolderDialog request={request} dismiss={() => setRequest(null)} />;
}

function CreateFolderDialog({ request, dismiss }: { request: CreateFolderRequest; dismiss: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const scope = usePortalScopeProps();
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState(request.parentId);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    dialog.current?.showModal();
    nameInput.current?.focus();
  }, []);

  return createPortal(
    <div {...scope} className="contents">
      <dialog ref={dialog} aria-label="New folder"
        className="fixed inset-0 m-auto w-11/12 max-w-sm rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-lg backdrop:bg-black/40"
        onKeyDownCapture={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          if (!saving) dismiss();
        }}
        onCancel={(event) => {
          event.preventDefault();
          if (!saving) dismiss();
        }}>
        <form className="space-y-3" onSubmit={async (event) => {
          event.preventDefault();
          if (saving || !name.trim()) return;
          setSaving(true);
          setMessage("");
          try {
            await rpc.call("folder_create", { name: name.trim(), parentId: parentId || null, threadId: request.threadId });
            dismiss();
          } catch (error) {
            setMessage(error instanceof Error ? error.message : "Could not create the folder.");
            setSaving(false);
          }
        }}>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Icon name="FolderPlus" className="size-4" aria-hidden="true" />
            New folder
          </h2>
          <label className="block text-xs">
            Folder name
            <input ref={nameInput} value={name} onChange={(event) => setName(event.target.value)}
              required maxLength={80} disabled={saving}
              className="mt-1 block w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm" />
          </label>
          <label className="block text-xs">
            Parent folder
            <select value={parentId} onChange={(event) => setParentId(event.target.value)} disabled={saving}
              className="mt-1 block w-full truncate rounded-md border border-border bg-background px-2 py-1.5 text-sm">
              <option value="">Top level</option>
              {request.choices.map((folder) => <option key={folder.id} value={folder.id}>{folder.label}</option>)}
            </select>
          </label>
          {message && <p role="alert" className="text-xs text-destructive">{message}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" disabled={saving} onClick={dismiss}
              className="rounded-md px-3 py-1.5 text-xs hover:bg-state-hover">Cancel</button>
            <button type="submit" disabled={saving || !name.trim()}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50">
              {saving ? "Creating…" : "Create and move"}
            </button>
          </div>
        </form>
      </dialog>
    </div>,
    document.body,
  );
}

function useRevealActiveProject(folders: readonly Folder[], expand: (id: string) => void) {
  const { projectId, threadId } = useBbContext();
  const revealed = useRef<string | null>(null);
  useEffect(() => {
    const key = threadId ?? projectId;
    if (key === null || key === revealed.current || folders.length === 0) return;
    revealed.current = key;
    const owner = folders.find((folder) => threadId !== null && folder.threadIds.includes(threadId))
      ?? folders.find((folder) => projectId !== null && folder.projectIds.includes(projectId));
    for (let folder = owner; folder; folder = folders.find((candidate) => candidate.id === folder?.parentId)) {
      expand(folder.id);
    }
  }, [projectId, threadId, folders, expand]);
}

interface MenuState {
  folderId: string;
  anchor: DOMRect;
}

function FolderHeader({
  folder,
  hasDraft,
  collapsed,
  counts,
  editing,
  onDragStart,
  onToggle,
  onNewThread,
  onOpenMenu,
  onArchive,
  onDistribute,
  onRename,
  onCancelRename,
}: {
  folder: Folder;
  hasDraft: boolean;
  collapsed: boolean;
  counts: { running: number; attention: number; total: number };
  editing: boolean;
  onDragStart: (event: DragEvent<HTMLButtonElement>) => void;
  onToggle: () => void;
  onNewThread: () => void;
  onOpenMenu: (anchor: DOMRect) => void;
  onArchive: () => void;
  onDistribute?: () => void;
  onRename: (name: string) => void;
  onCancelRename: () => void;
}) {
  const actionClass = "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-subtle-foreground opacity-0 outline-none hover:bg-state-hover hover:text-muted-foreground focus-visible:opacity-100 group-hover/folder:opacity-100 pointer-coarse:opacity-100";
  const folderIcons = useSettings().values?.folderIcons;
  const label = (
    <>
      <Icon
        name="ChevronRight"
        aria-hidden="true"
        className={cn("size-3 shrink-0 transition-transform duration-150", !collapsed && "rotate-90")}
      />
      {folderIcons === true && <TopicIcon name={folder.name} folder />}
      {editing ? (
        <NameInput initial={folder.name} onSubmit={onRename} onCancel={onCancelRename} />
      ) : (
        <span className="min-w-0 truncate">{folder.name}</span>
      )}
      {collapsed ? (
        <span className="ml-auto shrink-0 normal-case tracking-normal text-subtle-foreground tabular-nums">
          {counts.total}
        </span>
      ) : null}
      {collapsed && counts.running > 0 ? (
        <span className="shrink-0 tabular-nums" style={{ color: '#398af5' }} title="Running, including subfolders" aria-label={`Running: ${counts.running}`}>{counts.running}</span>
      ) : null}
      {collapsed && counts.attention > 0 ? (
        <span className="shrink-0 tabular-nums" style={{ color: '#e59a15' }} title="Needs attention, including subfolders" aria-label={`Needs attention: ${counts.attention}`}>! {counts.attention}</span>
      ) : null}
    </>
  );
  return (
    <div className="group/folder flex h-7 items-center rounded-md pl-1 text-xs font-semibold uppercase tracking-wider text-foreground select-none hover:bg-state-hover">
      {editing ? (
        <div className="flex min-w-0 flex-1 items-center gap-1">{label}</div>
      ) : (
        <button
          type="button"
          draggable
          title="Drop above or below to reorder, or in the center to nest"
          onDragStart={onDragStart}
          aria-expanded={!collapsed}
          onClick={onToggle}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1 text-left uppercase outline-none"
        >
          {label}
        </button>
      )}
      <button type="button" className={cn(actionClass, hasDraft && 'opacity-100 text-primary')} onClick={onNewThread}
        title={hasDraft ? 'Resume draft' : 'Start a thread in this folder'}
        aria-label={`${hasDraft ? 'Resume draft' : 'Start a thread'} in “${folder.name}”`}>
        {hasDraft ? <Pencil /> : <Icon name="Plus" className="size-3.5" aria-hidden="true" />}
      </button>
      <button
        type="button"
        aria-label={`${folder.name} folder options`}
        onClick={(event) => onOpenMenu(event.currentTarget.getBoundingClientRect())}
        className={actionClass}
      >
        <Icon name="MoreHorizontal" className="size-3.5" aria-hidden="true" />
      </button>
      <button type="button" className={actionClass} onClick={onArchive}
        title="Archive threads in this folder" aria-label={`Archive threads in “${folder.name}”`}>
        <Icon name="Archive" className="size-3.5" aria-hidden="true" />
      </button>
      {folder.parentId === null && (
        <button type="button" className={actionClass} disabled={!onDistribute} onClick={onDistribute}
          title="Organize into folders (all projects)" aria-label="Organize into folders (all projects)">
          <Icon name="FolderGit" className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/**
 * The one-line name field, shared by renaming a folder and naming a new one.
 * Enter keeps it, Escape drops it, and clicking away keeps whatever was typed
 * — the same bargain bb's own inline rename makes.
 */
function NameInput({
  initial,
  placeholder,
  onSubmit,
  onCancel,
}: {
  initial: string;
  placeholder?: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (submit: boolean) => {
    if (done.current) return;
    done.current = true;
    const name = value.trim();
    if (submit && name !== "" && name !== initial) onSubmit(name);
    else onCancel();
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") finish(true);
    if (event.key === "Escape") finish(false);
  };
  return (
    <input
      autoFocus
      value={value}
      maxLength={80}
      placeholder={placeholder}
      aria-label="Folder name"
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={onKeyDown}
      onBlur={() => finish(true)}
      onFocus={(event) => event.currentTarget.select()}
      onPointerDown={(event) => event.stopPropagation()}
      className="h-5 min-w-0 flex-1 rounded-sm bg-background px-1 text-xs font-normal normal-case tracking-normal text-foreground outline-none ring-1 ring-ring placeholder:text-subtle-foreground"
    />
  );
}

/**
 * The always-present way to add a folder, at the end of the list.
 *
 * It creates nothing until a name is confirmed: the old flow made a folder
 * called "New folder" first and asked for its name second, which left junk
 * behind whenever the naming was abandoned.
 */
function NewFolderRow({ onCreate }: { onCreate: (name: string) => void }) {
  const [naming, setNaming] = useState(false);
  if (naming) {
    return (
      <div className="flex h-7 items-center gap-1 rounded-md pl-1 pr-2 text-[11px] font-semibold uppercase tracking-wider text-foreground">
        <Icon name="FolderPlus" className="size-3 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <NameInput
          initial=""
          placeholder="Folder name"
          onSubmit={(name) => {
            setNaming(false);
            onCreate(name);
          }}
          onCancel={() => setNaming(false)}
        />
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={() => setNaming(true)}
      className="flex h-7 w-full cursor-pointer items-center gap-1 rounded-md pl-1 text-[11px] font-medium uppercase tracking-wider text-subtle-foreground outline-none hover:bg-state-hover hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
    >
      <Icon name="FolderPlus" className="size-3 shrink-0" aria-hidden="true" />
      New folder
    </button>
  );
}

function MenuItem({
  children,
  onSelect,
  destructive = false,
  disabled = false,
}: {
  children: ReactNode;
  onSelect: () => void;
  destructive?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        "flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-state-hover focus-visible:bg-state-hover disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent",
        destructive && "text-destructive",
      )}
    >
      {children}
    </button>
  );
}

function FolderMenu({
  menu,
  folders,
  onClose,
  onRename,
  onMove,
  onDelete,
  onNewFolder,
  onNewThread,
  onReparent,
  threadChoices,
  onFileThread,
  projectChoices,
  onFileProject,
  collapsed,
  onSetFolded,
}: {
  menu: MenuState;
  folders: readonly Folder[];
  onClose: () => void;
  onRename: () => void;
  onMove: (direction: "up" | "down") => void;
  onDelete: () => void;
  onNewFolder: () => void;
  onNewThread: () => void;
  onReparent: (parentId: string | null) => void;
  threadChoices: readonly { id: string; displayTitle: string }[];
  onFileThread: (threadId: string) => void;
  projectChoices: readonly { id: string; name: string }[];
  onFileProject: (projectId: string) => void;
  collapsed: ReadonlySet<string>;
  onSetFolded: (ids: readonly string[], folded: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const scope = usePortalScopeProps();
  const folder = folders.find((candidate) => candidate.id === menu.folderId);
  const siblings = folders.filter((candidate) => candidate.parentId === folder?.parentId);
  const index = folder ? siblings.indexOf(folder) : -1;
  const descendants = folderBranch(menu.folderId, folderTree(folders, new Set()));

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  // Keep the menu on screen: below the button, flipped up if it would overflow.
  const [position, setPosition] = useState({ left: menu.anchor.left, top: menu.anchor.bottom + 4 });
  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const { width, height } = element.getBoundingClientRect();
    const left = Math.max(8, Math.min(menu.anchor.left, window.innerWidth - width - 8));
    const below = menu.anchor.bottom + 4;
    const top = below + height > window.innerHeight - 8 ? Math.max(8, menu.anchor.top - height - 4) : below;
    setPosition({ left, top });
  }, [menu.anchor]);

  if (folder === undefined) return null;
  const branchIds = [...descendants];
  const select = (action: () => void) => () => {
    onClose();
    action();
  };

  return createPortal(
    <div {...scope} className="contents">
      <div
        ref={ref}
        role="menu"
        style={{ left: position.left, top: position.top }}
        className="fixed z-50 w-48 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
      >
        <MenuItem onSelect={select(onNewThread)}>New thread here</MenuItem>
        <MenuItem disabled={branchIds.every((id) => collapsed.has(id))}
          onSelect={select(() => onSetFolded(branchIds, true))}>
          Collapse all
        </MenuItem>
        <MenuItem disabled={branchIds.every((id) => !collapsed.has(id))}
          onSelect={select(() => onSetFolded(branchIds, false))}>
          Expand all
        </MenuItem>
        <MenuItem onSelect={select(onNewFolder)}>New subfolder</MenuItem>
        <label className="block px-2 py-1 text-xs">
          File thread
          <select className="mt-1 w-full rounded border border-border bg-background"
            value="" onChange={(event) => select(() => onFileThread(event.target.value))()}>
            <option value="" disabled>Choose thread…</option>
            {threadChoices.map((thread) => (
              <option key={thread.id} value={thread.id}>{thread.displayTitle}</option>
            ))}
          </select>
        </label>
        <label className="block px-2 py-1 text-xs">
          File project
          <select className="mt-1 w-full rounded border border-border bg-background"
            value="" onChange={(event) => select(() => onFileProject(event.target.value))()}>
            <option value="" disabled>Choose project…</option>
            {projectChoices.map((project) => (
              <option key={project.id} value={project.id}>{project.name}</option>
            ))}
          </select>
        </label>
        <label className="block px-2 py-1 text-xs">
          Move to folder
          <select className="mt-1 w-full rounded border border-border bg-background"
            value={folder.parentId ?? ""} onChange={(event) => select(() => onReparent(event.target.value || null))()}>
            <option value="">Top level</option>
            {folderTree(folders, new Set()).filter(({ folder: target }) => !descendants.has(target.id)).map(({ folder: target, depth }) => (
              <option key={target.id} value={target.id}>{"· ".repeat(depth)}{target.name}</option>
            ))}
          </select>
        </label>
        <MenuItem onSelect={select(onRename)}>Rename</MenuItem>
        <MenuItem disabled={index === 0} onSelect={select(() => onMove("up"))}>
          Move up
        </MenuItem>
        <MenuItem disabled={index === siblings.length - 1} onSelect={select(() => onMove("down"))}>
          Move down
        </MenuItem>
        <MenuItem destructive onSelect={select(onDelete)}>
          Delete folder
        </MenuItem>
      </div>
    </div>,
    document.body,
  );
}

function report(error: unknown) {
  experimental_showErrorToast({ error, fallbackMessage: "Could not update the sidebar." });
}

function ViewPicker({ dismiss }: ExperimentalSidebarFooterDisclosureProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  const select = (view: SidebarView) => {
    setBusy(true);
    rpc.call("view_set", { view }).then(dismiss, report).finally(() => setBusy(false));
  };

  return (
    <div aria-label="Sidebar views" className="min-w-36 p-1">
      <MenuItem disabled={busy} onSelect={() => select("folders")}>Thread Organizer</MenuItem>
      <MenuItem disabled={busy} onSelect={() => select("recent")}>Recent Activity</MenuItem>
      <MenuItem disabled={busy} onSelect={() => select("projects")}>Projects</MenuItem>
      <MenuItem disabled={busy} onSelect={() => select("sections")}>Sections</MenuItem>
    </div>
  );
}

function StatusBadge({ thread }: { thread: PluginSidebarThread }) {
  const { label, color } = state(thread);
  if (label === "Idle") return null;
  return (
    <span className="flex shrink-0 items-center gap-1 rounded px-1 text-[10px] font-medium text-foreground"
      style={{ backgroundColor: `${color}22` }} title={thread.indicatorLabel ?? label}>
      <span className="size-1.5 rounded-full" style={{ backgroundColor: color }} />{label}
    </span>
  );
}

function Pencil() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinejoin="round" aria-hidden="true">
    <path d="M2 14l1-4 9-9 3 3-9 9-4 1ZM10 3l3 3M3 10l3 3" />
  </svg>;
}

function TopicIcon({ name, folder }: { name: string; folder?: boolean }) {
  const style = useSettings().values?.iconStyle;
  const [outline, ColorIcon, emoji] = topicIcon(name, folder);
  if (style === 'Emoji') return <span aria-hidden="true" className="pointer-events-none shrink-0 text-sm leading-none">{emoji}</span>;
  if (style === 'Color') return <ColorIcon aria-hidden="true" size={16} className="pointer-events-none shrink-0" />;
  return <HugeiconsIcon icon={outline} aria-hidden="true" size={15} strokeWidth={1.7}
    className="pointer-events-none shrink-0 text-subtle-foreground" />;
}

function startThreadDrag(event: DragEvent<HTMLElement>, id: string) {
  event.dataTransfer.setData(THREAD_DRAG_KIND, id);
  event.dataTransfer.setData('text/plain', `@thread:${id}`);
  event.dataTransfer.effectAllowed = 'copyMove';
}

function PinIcon() {
  return <span role="img" aria-label="Pinned" title="Pinned" className="inline-flex shrink-0 text-primary">
    <Icon name="Pin" className="size-3.5" aria-hidden="true" />
  </span>;
}

// BB owns the text, mentions and uploads. Keep only return destinations in this window.
const pendingDrafts = new Set<string>();
const visibleDrafts = new Set<string>();
const draftEvents = new EventTarget();

// Sent-message editors are not part of BB's sidebar drafts or useComposers().
// Observe focus separately so typing doesn't re-render the entire thread list.
let activeComposer: PluginComposerApi | null = null;
const edits = new Map<string, { key: string; original: string; changed: boolean }>();
function EditDraftObserver({ activeThreadId }: { activeThreadId: string | null }) {
  const composer = experimental_useActiveComposer?.();
  useLayoutEffect(() => {
    activeComposer = composer ?? null;
    return () => { activeComposer = null; };
  }, [composer]);
  const edit = composer?.scope.kind === 'thread' && composer.key?.startsWith('sent-message:') ? composer : null;
  const text = edit?.text;
  const previous = useRef(edit);
  useEffect(() => {
    if (edit && edit.scope.kind === 'thread') {
      previous.current = edit;
      const id = edit.scope.threadId;
      const prior = edits.get(id);
      const original = prior?.key === edit.key ? prior.original : edit.text;
      const changed = editedDraftId(edit, original) !== null;
      if (prior?.key !== edit.key || prior.changed !== changed) {
        edits.set(id, { key: edit.key, original, changed });
        if (Boolean(prior?.changed) !== changed) draftEvents.dispatchEvent(new Event('change'));
      }
      return;
    }
    // A route switch can detach the editor without discarding the edit.
    const last = previous.current;
    if (!activeThreadId || !edits.has(activeThreadId)) return;
    const frame = requestAnimationFrame(() => {
      if (last?.key === edits.get(activeThreadId)?.key && last && !last.isEmpty) return;
      if (edits.delete(activeThreadId)) draftEvents.dispatchEvent(new Event('change'));
    });
    return () => cancelAnimationFrame(frame);
  }, [activeThreadId, edit, text]);
  return null;
}

function trackDraft(folderId: string, present: boolean) {
  if (present) {
    if (!visibleDrafts.has(folderId)) pendingDrafts.add(folderId);
    return;
  }
  pendingDrafts.delete(folderId);
  if (visibleDrafts.delete(folderId)) draftEvents.dispatchEvent(new Event('change'));
}

// Keep a live BB handle, not a copy of unsent text, when a side panel closes.
const threadDrafts = new Map<string, PluginComposerApi>();
function ThreadDraftObserver() {
  const composer = useComposer();
  const empty = composer.isEmpty;
  useEffect(() => {
    if (composer.scope.kind !== 'thread') return;
    const id = composer.scope.threadId;
    if (empty) threadDrafts.delete(id);
    else threadDrafts.set(id, composer);
  }, [composer, empty]);
  return null;
}

function NewDraftObserver() {
  const composer = useComposer();
  const { experimental_pluginPanel: panel } = useBbContext();
  // Capture the destination on mount, before navigation changes the route.
  const [folderId] = useState(() => !panel ? '' : panel.pluginId === 'nested-status' && panel.path === FOLDER_COMPOSER_PATH ? panel.subPath : null);
  const empty = composer.isEmpty;
  const wasFilled = useRef(false);
  useEffect(() => {
    // On return BB can mount an empty editor before restoring the draft.
    if (folderId !== null && (!empty || wasFilled.current)) trackDraft(folderId, !empty);
    wasFilled.current = !empty;
  }, [empty, folderId]);
  useEffect(() => {
    if (folderId !== null) return composer.onSubmitted?.(() => trackDraft(folderId, false));
  }, [composer, folderId]);
  return null;
}

// BB has no badge slot for its own New thread action. Keep the host button and its shortcuts.
function NewThreadPencil() {
  const item = experimental_useSidebarNavigation().items.find(i => i.action.kind === 'new-thread');
  const navigate = useBbNavigate();
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  useEffect(() => {
    const locate = () => {
      const list = document.querySelector<HTMLButtonElement>('[data-sidebar-navigation-item="__bb__/new-thread"] button');
      if (list || !item || !document.querySelector('[data-testid="app-nav-rail"]')) {
        setButton(list);
        return;
      }
      const rail = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-keyshortcuts], button.w-auto.flex-1'))
        .find(b => b.querySelector('span.truncate')?.textContent === item.label);
      setButton(rail ?? null);
    };
    locate();
    const observer = new MutationObserver(() => {
      if (!button?.isConnected) locate();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [item?.label, button]);
  if (!button) return <button type="button" title="Resume new thread draft" aria-label="Resume new thread draft"
    className="inline-flex shrink-0 size-6 items-center justify-center text-primary"
    onClick={() => navigate.toCompose({ focusPrompt: true })}><Pencil /></button>;
  return createPortal(<span role="img" title="Unsent draft" aria-label="Unsent draft"
    style={{ display: 'inline-flex', alignSelf: 'center', flexShrink: 0, marginInlineEnd: 5, color: 'var(--primary, #60a5fa)' }}><Pencil /></span>, button);
}

function NewDraftRows({ drafts, onNavigate }: { drafts: StatusFilters['newDrafts']; onNavigate: () => void }) {
  const navigate = useBbNavigate();
  return drafts.map(folder => <button key={folder?.id ?? ''} type="button"
    className="flex w-full items-center gap-1.5 rounded px-1 py-1 text-xs hover:bg-state-hover"
    onClick={() => {
      if (folder) navigate.toPluginPanel(FOLDER_COMPOSER_PATH, { subPath: folder.id });
      else navigate.toCompose({ focusPrompt: true });
      onNavigate();
    }}>
    <span className="text-primary"><Pencil /></span>
    <span className="truncate">New thread draft{folder && ` · ${folder.name}`}</span>
  </button>);
}

function DraftIcon() {
  return <span role="img" aria-label="Unsent draft" title="Unsent draft" className="inline-flex shrink-0 text-primary">
    <Pencil />
  </span>;
}

// Hidden branches and search hits can be absent from BB's sidebar drag registry.
function startThreadMention(down: React.PointerEvent<HTMLElement>, threadId: string, label: string) {
  if (!down.isPrimary || down.button !== 0 || down.pointerType === 'touch') return;
  const doc = down.currentTarget.ownerDocument;
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const source = down.currentTarget;
  const cursor = doc.createElement('style');
  cursor.textContent = 'body, body * { cursor: grabbing !important; }';
  let highlight: Animation | undefined;
  let editor: HTMLElement | null = null;
  const cancel = () => {
    controller.abort();
    cursor.remove();
    highlight?.cancel();
  };
  const track = (event: PointerEvent) => {
    if (event.pointerId !== down.pointerId) return;
    const { clientX: x, clientY: y } = event;
    if (!source.isConnected) return cancel();
    if (!cursor.isConnected && event.type === 'pointermove') {
      if (Math.hypot(x - down.clientX, y - down.clientY) < 5) return;
      doc.head.append(cursor);
    }
    const box = doc.elementFromPoint(x, y)?.closest('[data-app-composer] [data-promptbox]');
    const next = box?.querySelector<HTMLElement>('[contenteditable="true"]') ?? null;
    if (event.type === 'pointermove') {
      if (next === editor) return;
      editor = next;
      highlight?.cancel();
      if (editor) highlight = box?.animate([{ outline: '2px solid var(--primary)' }], { fill: 'forwards' });
      return;
    }
    const dragging = cursor.isConnected;
    cancel();
    if (!dragging || !next) return;
    next.focus({ preventScroll: true });
    const point = doc.caretPositionFromPoint?.(x, y);
    if (point && next.contains(point.offsetNode)) doc.getSelection()?.collapse(point.offsetNode, point.offset);
    else {
      const range = doc.caretRangeFromPoint?.(x, y);
      if (range && next.contains(range.startContainer)) doc.getSelection()?.collapse(range.startContainer, range.startOffset);
    }
    // BB switches the active handle on focus, including for sent-message editors.
    requestAnimationFrame(() => {
      if (doc.activeElement !== next || !next.isContentEditable) return;
      try {
        if (!activeComposer?.insert) throw new Error('This editor cannot insert thread mentions.');
        const caret = doc.getSelection();
        const following = caret?.anchorNode?.nodeType === Node.TEXT_NODE ? caret.anchorNode.textContent?.[caret.anchorOffset] : '';
        activeComposer.insert([{ kind: 'thread', threadId, label,
          from: 0, to: `@thread:${threadId}`.length }, following && /\s/.test(following) ? '' : ' ']);
      } catch (error) { report(error); }
    });
  };
  window.addEventListener('pointermove', track, options);
  window.addEventListener('pointerup', track, options);
  window.addEventListener('pointercancel', cancel, options);
  window.addEventListener('blur', cancel, { signal: controller.signal });
  window.addEventListener('keydown', event => { if (event.key === 'Escape') cancel(); }, options);
}

function ThreadRow({
  thread, providersById, activeThreadId, sideChats, swarms, drafts, shortcut, onNavigate, drag, nestedSwarm = false,
}: {
  thread: PluginSidebarThread;
  providersById: ReadonlyMap<string, PluginProvidersState["providers"][number]>;
  activeThreadId: string | null;
  sideChats?: ReadonlyMap<string, PluginSidebarThread[]>;
  swarms?: ReadonlyMap<string, PluginSidebarThread[]>;
  nestedSwarm?: boolean;
  drafts: ReadonlySet<string>;
  shortcut: boolean;
  onNavigate: () => void;
  drag?: { start: (event: React.PointerEvent<HTMLElement>, id: string) => void; side?: DropSide };
}) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const { splitProps } = experimental_useSidebarThreadSplit(thread.id);
  const sideMention = !splitProps.onPointerDown && thread.originPluginId === 'side-chat' && thread.isHidden;
  const nativeDrag = !drag && !splitProps.onPointerDown && !sideMention;
  const icon = useSettings().values?.chatIcon;
  const hoverSide = drag?.side;
  const [expanded, setExpanded] = useState(false);
  const swarm = swarms?.get(thread.id);
  const label = nestedSwarm ? thread.displayTitle.replace(/^Swarm\s*·\s*(?=\S)/, '') : thread.displayTitle;
  const activeMember = swarm?.find(t => t.id === activeThreadId)?.id;
  useEffect(() => { if (activeMember) setExpanded(true); }, [activeMember]);
  const provider = providersById.get(thread.providerId);
  const active = activeThreadId === thread.id;
  return (<>
    <div
      className={cn("group/thread relative flex min-w-0 items-center gap-0.5 rounded-md px-1 hover:bg-state-hover",
        active && "bg-state-hover", "cursor-grab select-none",
        hoverSide && "after:pointer-events-none after:absolute after:inset-x-0 after:h-0.5 after:bg-primary",
        hoverSide === "before" ? "after:top-0" : "after:bottom-0")}
      data-thread-row={thread.id}
      draggable={nativeDrag}
      onPointerDown={event => {
        if ((event.target as Element).closest('button')) return;
        if (sideMention) return startThreadMention(event, thread.id, thread.displayTitle);
        drag?.start(event, thread.id);
        splitProps.onPointerDown?.(event);
      }}
      onDragStart={event => nativeDrag ? startThreadDrag(event, thread.id) : event.preventDefault()}
    >
      {icon === 'Generated' ? <TopicIcon name={thread.displayTitle} /> : icon !== 'Hidden' && (
        <ProviderIcon providerKind="agent" provider={provider ?? { id: thread.providerId }}
          className="pointer-events-none size-3.5 shrink-0" aria-label={provider?.displayName ?? thread.providerId} />
      )}
      {thread.isPinned && (
        <button type="button" title="Unpin" aria-label={`Unpin: ${thread.displayTitle}`}
          className="inline-flex shrink-0 cursor-pointer rounded p-0.5 text-primary hover:bg-state-hover"
          onClick={() => sdk.threads.unpin({ threadId: thread.id }).catch(error =>
            experimental_showErrorToast({ error, fallbackMessage: "Could not unpin the thread." }))}>
          <Icon name="Pin" className="size-3.5" aria-hidden="true" />
        </button>
      )}
      <a
        href={thread.href}
        draggable={false}
        title={label}
        aria-current={active ? "page" : undefined}
        data-sidebar-thread-shortcut-target={shortcut ? "" : undefined}
        data-sidebar-thread-id={shortcut ? thread.id : undefined}
        className="min-w-0 flex-1 truncate px-1 py-1 text-xs text-foreground aria-[current=page]:font-semibold"
        onClick={(event) => {
          if (event.button !== 0 || event.altKey || event.shiftKey) return;
          event.preventDefault();
          navigate.toThread(thread.id, { split: event.metaKey || event.ctrlKey });
          onNavigate();
        }}
      >
        {label}
      </a>
      {swarm && <button type="button" aria-expanded={expanded} aria-label={`Swarm: ${thread.displayTitle} (${swarm.length})`}
        title={expanded ? 'Hide swarm chats' : 'Show swarm chats'} onClick={() => setExpanded(!expanded)}
        className={cn('inline-flex shrink-0 cursor-pointer items-center rounded px-1 text-xs hover:bg-state-hover',
          swarm.some(t => state(t).running) ? 'text-blue-500' : 'text-subtle-foreground')}>
        <Icon name="ChevronRight" className={cn('size-3', expanded && 'rotate-90')} aria-hidden="true" />
        Swarm {swarm.length}
      </button>}
      <StatusBadge thread={thread} />
      {!active && drafts.has(thread.id) && (
        <span className="pointer-events-none absolute right-1.5 flex group-hover/thread:hidden group-focus-within/thread:hidden pointer-coarse:right-7">
          <DraftIcon />
        </span>
      )}
      {!thread.isArchived && (
        <button type="button" title="Archive" aria-label={`Archive: ${thread.displayTitle}`}
          className={cn("shrink-0 rounded p-0.5 text-subtle-foreground hover:bg-state-hover",
            !active && "invisible group-hover/thread:visible group-focus-within/thread:visible")}
          onClick={() => sdk.threads.archive({ threadId: thread.id }).catch(error =>
            experimental_showErrorToast({ error, fallbackMessage: "Could not archive the thread." }))}>
          <Icon name="Archive" className="size-3.5" aria-hidden="true" />
        </button>
      )}
      <ThreadActionsMenu
        thread={thread}
        inline={thread.originPluginId === 'side-chat' && thread.isHidden && !thread.isArchived ? [{
          key: 'side-title', group: experimental_THREAD_ACTION_GROUPS.organize,
          action: { label: 'Regenerate side chat title', icon: 'SideChat', async run() {
            try {
              const threadId = thread.id;
              const composer = threadDrafts.get(threadId);
              let draft: string | undefined;
              if (composer?.scope.kind === 'thread' && composer.scope.threadId === threadId && !composer.isEmpty) {
                const history = await sdk.threads.conversationOutline({ threadId, role: 'user' });
                if (!history.items.length) draft = composer.text.trim().slice(0, 1200);
              }
              await rpc.call('sideTitle', { threadId, regenerate: true, ...(draft ? { draft } : {}) });
            } catch (error) { report(error); }
          } },
        }] : undefined}
        trigger={(props) => (
          <button {...props} type="button" aria-label={`Actions for ${thread.displayTitle}`}
            className={cn(props.className, "shrink-0 rounded p-0.5 text-subtle-foreground",
              !active && "opacity-0 group-hover/thread:opacity-100 group-focus-within/thread:opacity-100 pointer-coarse:opacity-100")}>
            <Icon name="MoreHorizontal" className="size-3.5" aria-hidden="true" />
          </button>
        )}
      />
    </div>
    {(expanded && swarm ? swarm.concat(sideChats?.get(thread.id) ?? []) : sideChats?.get(thread.id))?.map((child, i, siblings) => (
      <div key={child.id} className="relative ml-2 pl-3">
        <span aria-hidden="true" className={cn('pointer-events-none absolute left-0 top-0 border-l border-dashed border-subtle-foreground/60',
          i === siblings.length - 1 ? 'h-3' : 'bottom-0')} />
        <span aria-hidden="true" className="pointer-events-none absolute left-0 top-3 w-3 border-t border-dashed border-subtle-foreground/60" />
        <ThreadRow thread={child} providersById={providersById} activeThreadId={activeThreadId}
          nestedSwarm={child.originPluginId === 'swarm'}
          sideChats={sideChats} swarms={swarms} drafts={drafts} shortcut={false} onNavigate={onNavigate} />
      </div>
    ))}
  </>);
}

function ThreadGroup({
  title, folded, onToggle, children,
}: {
  title: string;
  folded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <button
        type="button"
        className="flex h-7 w-full items-center gap-1 rounded-md px-1 text-left text-xs font-semibold hover:bg-state-hover"
        aria-expanded={!folded}
        onClick={onToggle}
      >
        <Icon name="ChevronRight" className={cn("size-3", !folded && "rotate-90")} aria-hidden="true" />
        {title}
      </button>
      {!folded && <div className="pl-3">{children}</div>}
    </section>
  );
}

interface StatusFilters {
  drafts: ReadonlySet<string>;
  sideDrafts: PluginSidebarThread[];
  newDrafts: (Folder | null)[];
  value: string;
  onChange: (value: string) => void;
  hidden: string[];
  setHidden: (labels: string[]) => void;
}

function useStatusFilter(folders: Folder[], activeThreadId: string | null, sideChats: ReadonlyMap<string, PluginSidebarThread[]> | undefined): StatusFilters {
  const [pending, setPending] = useState(() => [...visibleDrafts]);
  useEffect(() => {
    const refresh = () => setPending([...visibleDrafts]);
    draftEvents.addEventListener('change', refresh);
    refresh();
    return () => draftEvents.removeEventListener('change', refresh);
  }, []);
  useEffect(() => {
    if (!activeThreadId || !pendingDrafts.size) return;
    for (const id of pendingDrafts) visibleDrafts.add(id);
    pendingDrafts.clear();
    draftEvents.dispatchEvent(new Event('change'));
  }, [activeThreadId]);
  const newDrafts: (Folder | null)[] = [];
  for (const id of pending) {
    const folder = id ? folders.find(f => f.id === id) : null;
    if (folder !== undefined) newDrafts.push(folder);
  }
  const [value, onChange] = useState("");
  const [hidden, setHidden] = useState<string[]>([]);
  const sidebarDrafts = useSidebarThreadDraftIds();
  // BB omits hidden forks from the default subscription. The host accepts
  // explicit thread/project pairs; the pinned SDK only types the no-arg form.
  const sides = useMemo(() => sideChats ? [...sideChats.values()].flat() : [], [sideChats]);
  const sideIds = (useSidebarThreadDraftIds as (threads: PluginSidebarThread[]) => ReadonlySet<string>)(sides);
  const drafts = new Set(sidebarDrafts);
  for (const id of sideIds) drafts.add(id);
  for (const [id, edit] of edits) if (edit.changed) drafts.add(id);
  const sideDrafts = sides.filter(chat => drafts.has(chat.id));
  return { value, onChange, hidden, setHidden, drafts, newDrafts, sideDrafts };
}

function StatusFilter({ threads, activeThreadId, value, onChange, hidden, setHidden, drafts, newDrafts, sideDrafts }:
  StatusFilters & { threads: readonly PluginSidebarThread[]; activeThreadId: string | null }) {
  const { options, value: status } = availableStatuses(threads, value);
  const hasDrafts = newDrafts.length > 0 || sideDrafts.some(t => t.id !== activeThreadId) ||
    (drafts.size > 0 && threads.some(t => t.id !== activeThreadId && !t.isHidden && drafts.has(t.id)));
  const valid = value === 'Drafts' && hasDrafts ? value : status;
  useEffect(() => {
    if (valid !== value) onChange(valid);
  }, [valid, value, onChange]);
  if (!options.length && !hasDrafts) return null;
  const chip = "inline-flex items-center gap-1 rounded-full border border-border px-2 py-1 text-xs hover:bg-state-hover aria-pressed:border-primary aria-pressed:bg-primary/15";
  return (
    <div role="group" aria-label="Thread statuses" className="flex flex-wrap gap-1 pb-1">
      <button type="button" className={chip} aria-pressed={!value && !hidden.length}
        onClick={() => { onChange(""); setHidden([]); }}>All</button>
      {hasDrafts && <button type="button" className={cn(chip, 'text-primary')} title="Drafts" aria-label="Drafts"
        aria-pressed={value === 'Drafts'} onClick={() => onChange(value === 'Drafts' ? '' : 'Drafts')}>
        <Pencil />
      </button>}
      {options.map(({ label, color }) => {
        const selected = value === label;
        const muted = hidden.includes(label);
        const action = `${muted ? "Show" : "Hide"} threads: ${label}`;
        return (
          <div key={label} className="group/status relative inline-flex">
            <button type="button" className={cn(chip, "pr-6", muted && "line-through opacity-60")} aria-pressed={selected}
              onClick={() => {
                if (muted) setHidden(hidden.filter(item => item !== label));
                onChange(selected ? "" : label);
              }}>
              <span aria-hidden="true" className="size-2 rounded-full" style={{ backgroundColor: color }} />
              {label}
            </button>
            <button type="button" title={action} aria-label={action}
              className={cn("absolute inset-y-0 right-0 flex w-6 items-center justify-center rounded-full hover:bg-state-hover",
                !muted && "opacity-0 group-hover/status:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100")}
              onClick={() => {
                if (muted) return setHidden(hidden.filter(item => item !== label));
                if (selected) onChange("");
                setHidden([...hidden, label]);
              }}>
              <Icon name={muted ? "Eye" : "EyeOff"} className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

interface SearchHit {
  id: string;
  projectId: string;
  title: string;
  isPinned: boolean;
  message?: { text: string; sourceSeq: number | null };
}

function ThreadSearch({ folders, onNavigate, toolbar, filters, children, drafts, activeThreadId }: {
  filters: ReactNode;
  activeThreadId: string | null;
  drafts: ReadonlySet<string>;
  folders: Folder[]; onNavigate: () => void; toolbar: ReactNode; children: ReactNode;
}) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const generated = useSettings().values?.chatIcon === 'Generated';
  const [text, setText] = useState("");
  const query = text.trim();
  const [groups, setGroups] = useState<{ label: string; hits: SearchHit[]; more: boolean }[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setGroups(null);
    setFailed(false);
    if (!query) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const response = await sdk.threads.search({ query, signal });
        if (signal.aborted) return;
        setGroups((["active", "archived"] as const).map(key => {
          const { results, total } = response[key];
          const hits = results.filter(({ thread }) => thread.visibility !== "hidden").map(({ thread, matches }) => ({
            id: thread.id, projectId: thread.projectId, title: thread.title ?? thread.titleFallback ?? thread.id,
            isPinned: thread.pinnedAt != null,
            message: matches.find(match => match.sourceKind.endsWith("_message")),
          }));
          return { label: key === "active" ? "Active" : "Archived", hits, more: total > results.length };
        }));
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, sdk]);

  const paths = new Map<string, string>();
  const owners = new Map<string, string>();
  if (groups) {
    for (const { folder } of folderTree(folders, new Set())) {
      const parent = folder.parentId && paths.get(folder.parentId);
      paths.set(folder.id, parent ? `${parent} / ${folder.name}` : folder.name);
      for (const id of folder.threadIds) owners.set(id, folder.id);
    }
  }
  const place = groups && projectPlacement(folders);
  return <>
    <div className="sticky top-0 z-10 flow-root bg-sidebar">
      <div className="my-1 flex items-center rounded-md border border-border bg-background p-0.5 focus-within:ring-1 focus-within:ring-primary">
        <input type="search" value={text} placeholder="Search threads" aria-label="Search active and archived threads"
          className="min-w-0 flex-1 bg-transparent px-1.5 py-1 text-xs outline-none"
          onChange={event => setText(event.target.value)} onKeyDown={event => {
            if (event.key === "Escape") { event.stopPropagation(); setText(""); }
          }} />
        <div className="flex shrink-0 items-center border-l border-border pl-0.5">{toolbar}</div>
      </div>
      {!query && filters}
    </div>
    {!query ? children : failed ? <p role="alert">Search failed.</p>
      : !groups ? <p role="status">Searching…</p>
      : !groups.some(group => group.hits.length) ? <p role="status">No results found</p>
      : groups.map(({ label, hits, more }) => hits.length > 0 && (
        <section key={label} aria-label={label} className="text-xs">
          <h3 className="px-1 py-1 font-semibold">{label} · {hits.length}{more && "+"}</h3>
          {hits.map(hit => {
            const owner = owners.get(hit.id) ?? place?.(hit.projectId, hit.title)?.id;
            return <button key={hit.id} type="button" className="block w-full cursor-grab select-none rounded-md p-1 text-left hover:bg-state-hover"
              onPointerDown={event => startThreadMention(event, hit.id, hit.title)}
              onClick={() => {
                navigate.toThread(hit.id, { messageSeq: hit.message?.sourceSeq ?? undefined });
                setText("");
                onNavigate();
              }}>
              <span className="flex items-center gap-1 font-medium">
                {generated && <TopicIcon name={hit.title} />}
                {hit.isPinned && <PinIcon />}
                {hit.id !== activeThreadId && drafts.has(hit.id) && <DraftIcon />}
                <span className="truncate">{hit.title}</span>
              </span>
              {hit.message && <span className="line-clamp-2 break-words">{hit.message.text}</span>}
              <span className="block truncate text-subtle-foreground">{owner ? paths.get(owner) : "Unfiled"}</span>
            </button>;
          })}
          {more && <p className="text-subtle-foreground">Refine your search to narrow the results.</p>}
        </section>
      ))}
  </>;
}

function useThreadDrag(
  activeById: Map<string, PluginSidebarThread>,
  folderRows?: Map<string, PluginSidebarThread[]>,
  placeInFolder?: (id: string, folderId: string, position?: Position & { order: string[] }) => void,
) {
  const sdk = useSdk();
  const [hover, setHover] = useState<{ id: string; zone: DropSide | 'inside'; folderId?: string } | null>(null);
  const cancelPointer = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelPointer.current?.(), []);

  const placePin = (threadId: string, anchorId: string, side: DropSide) => {
    const otherPins = sortedPins([...activeById.values()]).filter(thread => thread.id !== threadId);
    const anchorIndex = otherPins.findIndex(thread => thread.id === anchorId);
    if (anchorIndex === -1) return;
    const index = anchorIndex + (side === 'after' ? 1 : 0);
    sdk.threads.reorderPinned({
      threadId,
      previousThreadId: otherPins[index - 1]?.id ?? null,
      nextThreadId: otherPins[index]?.id ?? null,
    }).catch(report);
  };
  // A native drag cancels pointer tracking, including BB's split/composer gesture.
  const startPointer = (down: React.PointerEvent<HTMLElement>, id: string) => {
    if (!down.isPrimary || down.button !== 0 || down.pointerType === 'touch') return;
    const root = down.currentTarget.closest<HTMLElement>('[data-folder-list]')!;
    const source = activeById.get(id)!;
    const scope = root.getRootNode();
    const surface = scope instanceof ShadowRoot ? scope : root.ownerDocument;
    cancelPointer.current?.();
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    let moving = false;
    const clear = () => setHover(null);
    const cancel = () => {
      controller.abort();
      cancelPointer.current = null;
      clear();
    };
    cancelPointer.current = cancel;
    const track = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return;
      const finish = event.type === 'pointerup';
      const { clientX: x, clientY: y } = event;
      if (!moving && Math.hypot(x - down.clientX, y - down.clientY) < 5) {
        if (finish) cancel();
        return;
      }
      moving = true;
      const target = surface.elementFromPoint(x, y)?.closest<HTMLElement>('[data-thread-row],[data-folder-heading]');
      if (finish) {
        cancel();
        // Suppress only the click synthesized by this release, not the next press.
        const block = (click: MouseEvent) => {
          click.preventDefault();
          click.stopPropagation();
        };
        root.addEventListener('click', block, true);
        setTimeout(() => root.removeEventListener('click', block, true), 0);
      }
      if (!target || !root.contains(target)) return clear();
      const heading = target.dataset.folderHeading;
      if (heading && placeInFolder) {
        if (finish) return placeInFolder(id, heading);
        setHover(prev => prev?.id === heading ? prev : { id: heading, zone: 'inside' as const });
        return;
      }
      const anchor = activeById.get(target.dataset.threadRow!);
      const folderId = target.closest<HTMLElement>('[data-folder-id]')?.dataset.folderId;
      const rows = folderId && folderRows?.get(folderId);
      if (!anchor || anchor.id === id || anchor.isPinned !== source.isPinned || (!anchor.isPinned && !rows)) return clear();
      const rect = target.getBoundingClientRect();
      const side = y < rect.top + rect.height / 2 ? 'before' : 'after';
      if (!finish) {
        setHover(prev => prev?.id === anchor.id && prev.zone === side && prev.folderId === folderId
          ? prev : { id: anchor.id, zone: side, folderId });
      } else if (anchor.isPinned) placePin(id, anchor.id, side);
      else if (folderId && rows) placeInFolder?.(id, folderId, {
        anchorId: anchor.id, side, order: rows.filter(t => !t.isPinned).map(t => t.id),
      });
    };
    window.addEventListener('pointermove', track, options);
    window.addEventListener('pointerup', track, options);
    window.addEventListener('pointercancel', cancel, options);
    window.addEventListener('blur', cancel, { signal: controller.signal });
    window.addEventListener('keydown', event => { if (event.key === 'Escape') cancel(); }, options);
  };
  return { hover, setHover, startPointer };
}

function SidebarFolders({ activeThreadId, onNavigate }: PluginThreadListProps) {
  const rpc = useRpc<typeof rpcContract>();
  const savedFolders = useFolders(rpc);
  const { collapsed, toggle, expand, setFolded } = useCollapsed();
  const navigate = useBbNavigate();
  const { threads, projects, status } = experimental_useSidebarThreads();
  const { providers } = experimental_useProviders();
  const providersById = new Map(providers.map((provider) => [provider.id, provider]));
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [namingParent, setNamingParent] = useState<string | null>(null);
  const { order, toolbar, chooseSort, sideChats, sides } = useThreadToolbar('folders', 'active', threads);
  const [draggedFolder, setDraggedFolder] = useState<Folder | null>(null);
  const { requestArchive } = experimental_useThreadRequests();
  const archiveDialog = useRef<HTMLDialogElement>(null);
  const [archiveTarget, setArchiveTarget] = useState<{ name: string; ids: string[] } | null>(null);

  const visible = threads.filter((thread) => !thread.isArchived && !thread.isHidden);
  const filters = useStatusFilter(savedFolders, activeThreadId, sideChats);
  const statusFilter = filters.value;
  const filtering = !!statusFilter || filters.hidden.length > 0;
  const showDrafts = statusFilter === 'Drafts';
  const hideEmpty = useSettings().values?.hideEmptyFolders === true;
  const matches = (t: PluginSidebarThread) => matchesStatus(t, statusFilter, activeThreadId, filters.hidden, filters.drafts);
  const { roots: activeThreads, children, ancestors } = groupSwarm(visible, sides, matches, order);
  const matching = filtering ? activeThreads.filter(t => matches(t) || ancestors.has(t.id)) : activeThreads;
  const byId = new Map(matching.map((thread) => [thread.id, thread]));
  const activeById = filtering ? new Map(activeThreads.map(t => [t.id, t])) : byId;
  const byProject = new Map(projects.map((project) => [project.id, project]));
  const filedIds = new Set(savedFolders.flatMap((folder) => folder.threadIds));
  const folders = foldersWithProjects(savedFolders, activeThreads, filedIds);
  useRevealActiveProject(folders, expand);
  const filedProjects = new Set(savedFolders.flatMap((folder) => folder.projectIds));
  const pinned = sortedPins(matching);
  const unfiled = matching.filter((thread) => !thread.isPinned && !filedIds.has(thread.id)
    && !(thread.projectId && filedProjects.has(thread.projectId)));
  const pinsByFolder = folderPins(folders, matching);
  const tree = folderTree(folders, collapsed);
  const draggedBranch = draggedFolder && folderBranch(draggedFolder.id, tree);
  const counts = folderCounts(tree, byId);

  const [distributing, setDistributing] = useState(false);
  const [distribution, setDistribution] = useState("");
  const distribute = async () => {
    setDistributing(true);
    setDistribution("");
    try {
      const latest = await rpc.call("folders_list");
      const matches = projectMatches(latest.folders, projects);
      for (const match of matches) {
        const { ok } = await rpc.call("project_assign", match);
        if (!ok) throw new Error("This folder no longer exists.");
        expand(match.folderId);
      }
      const updated = matches.length ? (await rpc.call("folders_list")).folders : latest.folders;
      const manual = new Set(updated.flatMap(folder => folder.threadIds));
      const placed = foldersWithProjects(updated, activeThreads, manual);
      let count = 0;
      for (const folder of placed) {
        for (const id of folder.threadIds) if (!manual.has(id)) count++;
      }
      setDistribution(`Automatically filed threads: ${count}`);
    } catch (error) {
      report(error);
    } finally {
      setDistributing(false);
    }
  };
  const newThreadIn = (folderId: string) => {
    navigate.toPluginPanel(FOLDER_COMPOSER_PATH, { subPath: folderId });
    onNavigate();
  };
  const createFolder = (name: string, parentId: string | null = null) => {
    rpc.call("folder_create", { name, parentId }).catch(report);
  };
  const assignProject = (projectId: string, folderId: string | null, position?: Position) => {
    if (!byProject.has(projectId)) return;
    rpc.call("project_assign", position ? { projectId, folderId, position } : { projectId, folderId }).then(({ ok }) => {
      if (!ok) throw new Error('The project destination changed. Try again.');
      if (folderId !== null) expand(folderId);
    }).catch(report);
  };
  const closeMenu = useCallback(() => setMenu(null), []);

  const reparent = (id: string, parentId: string | null, position?: Position) => {
    rpc.call('folder_reparent', position ? { id, parentId, position } : { id, parentId }).then(({ ok }) => {
      if (!ok) throw new Error('Cannot move the folder there. Choose another destination.');
      if (parentId !== null) expand(parentId);
    }).catch(report);
  };
  const endDrag = () => {
    setDraggedFolder(null);
    setHover(null);
  };
  const placeInFolder = (threadId: string, folderId: string, position?: Position & { order: string[] }) => {
    endDrag();
    rpc.call("thread_assign", position ? { threadId, folderId, position } : { threadId, folderId }).then(({ ok }) => {
      if (!ok) throw new Error("The drop target moved or was removed. Try again.");
      if (position) chooseSort('Manual');
      expand(folderId);
    }).catch(report);
  };
  const folderRows = new Map<string, PluginSidebarThread[]>();
  const { hover, setHover, startPointer } = useThreadDrag(activeById, folderRows, placeInFolder);
  const row = (thread: PluginSidebarThread, shortcut: boolean, folderId?: string) => {
    const side = hover?.id === thread.id && hover.zone !== 'inside' && hover.folderId === folderId ? hover.zone : undefined;
    return (
      <ThreadRow key={thread.id} thread={thread} providersById={providersById} sideChats={showDrafts ? undefined : sideChats}
        swarms={children}
        activeThreadId={activeThreadId} drafts={filters.drafts} shortcut={shortcut} onNavigate={onNavigate}
        drag={{ start: startPointer, side }} />
    );
  };

  return (
    <div data-folder-list="" className="min-w-0 space-y-2 px-2 pb-3" aria-label="Thread Organizer" onDragEnd={endDrag}>
      <EditDraftObserver activeThreadId={activeThreadId} />
      <ThreadSearch activeThreadId={activeThreadId} drafts={filters.drafts} folders={savedFolders} onNavigate={onNavigate}
        filters={<StatusFilter threads={visible} activeThreadId={activeThreadId} {...filters} />} toolbar={<>
        {filters.newDrafts.includes(null) && <NewThreadPencil />}{toolbar}
      </>}>
      {status === "ready" && filtering && !matching.length && !showDrafts && (
        <p role="status" className="px-1 text-xs text-subtle-foreground">No threads match the selected statuses.</p>
      )}
      {status === "error" && <p role="status" className="px-1 text-xs">Could not load threads.</p>}
      {showDrafts && <NewDraftRows drafts={filters.newDrafts} onNavigate={onNavigate} />}
      {showDrafts && filters.sideDrafts.sort(order).map(thread => (
        <ThreadRow key={thread.id} thread={thread} providersById={providersById}
          activeThreadId={activeThreadId} drafts={filters.drafts} shortcut={false} onNavigate={onNavigate} />
      ))}
      {pinned.length > 0 && (
        <ThreadGroup title="Pinned" folded={collapsed.has(PINNED_GROUP)} onToggle={() => toggle(PINNED_GROUP)}>
          {pinned.map((thread) => row(thread, true))}
        </ThreadGroup>
      )}
      {tree.filter(({ visible, folder }) => {
        const count = counts.get(folder.id)!;
        return visible && (count.total > 0 || (!filtering && (!hideEmpty || count.awaitingFirstThread)));
      }).map(({ folder, depth }) => {
        const isCollapsed = collapsed.has(folder.id);
        const zone = hover?.id === folder.id ? hover.zone : null;
        const pinIds = pinsByFolder.get(folder.id) ?? [];
        const rowIds = [...pinIds, ...folder.threadIds.filter(id => !activeById.get(id)?.isPinned)];
        const rows = isCollapsed ? [] : rowIds.map(id => activeById.get(id)).filter(t => t !== undefined);
        if (order === threadOrders.Manual && folder.manualOrder) {
          const rank = new Map(folder.manualOrder.map((id, i) => [id, i]));
          rows.sort(pinsFirst((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size)));
        } else rows.sort(pinsFirst(order));
        folderRows.set(folder.id, rows);
        return (
          <section key={folder.id} data-folder-id={folder.id} aria-label={folder.name} style={{ paddingInlineStart: depth * 12 }}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes(PROJECT_DRAG_KIND)) event.preventDefault();
            }}
            onDrop={(event) => {
              const projectId = event.dataTransfer.getData(PROJECT_DRAG_KIND);
              if (!projectId) return;
              event.preventDefault();
              assignProject(projectId, folder.id);
            }}>
            <div data-folder-heading={folder.id} className={cn("rounded-md", zone === 'inside' && 'ring-1 ring-inset ring-primary',
              zone === 'before' && 'shadow-[inset_0_2px_var(--primary)]', zone === 'after' && 'shadow-[inset_0_-2px_var(--primary)]')}
              onDragOver={(event) => {
                if (!draggedFolder || draggedBranch?.has(folder.id) || !event.dataTransfer.types.includes(FOLDER_DRAG_KIND)) return;
                const next = folderZone(event);
                if (next === 'inside' && draggedFolder.parentId === folder.id) return setHover(null);
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (zone !== next) setHover({ id: folder.id, zone: next });
              }}
              onDragLeave={(event) => {
                if (leftDropTarget(event)) setHover(null);
              }}
              onDrop={(event) => {
                if (draggedFolder && !draggedBranch?.has(folder.id) && event.dataTransfer.getData(FOLDER_DRAG_KIND) === draggedFolder.id) {
                  event.preventDefault();
                  event.stopPropagation();
                  endDrag();
                  const side = folderZone(event);
                  if (side === 'inside') reparent(draggedFolder.id, folder.id);
                  else reparent(draggedFolder.id, folder.parentId, { anchorId: folder.id, side });
                  return;
                }
              }}>
              <FolderHeader
                folder={folder}
                hasDraft={filters.newDrafts.some(draft => draft?.id === folder.id)}
                collapsed={isCollapsed}
                counts={counts.get(folder.id)!}
                editing={editingId === folder.id}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData(FOLDER_DRAG_KIND, folder.id);
                  setDraggedFolder(folder);
                }}
                onToggle={() => toggle(folder.id)}
                onNewThread={() => newThreadIn(folder.id)}
                onOpenMenu={(anchor) => setMenu({ folderId: folder.id, anchor })}
                onArchive={() => {
                  const ids = folder.threadIds.filter(id => byId.has(id));
                  setArchiveTarget({ name: folder.name, ids });
                  archiveDialog.current?.showModal();
                }}
                onDistribute={distributing || status !== "ready" ? undefined : distribute}
                onRename={(name) => {
                  setEditingId(null);
                  rpc.call("folder_rename", { id: folder.id, name }).catch(report);
                }}
                onCancelRename={() => setEditingId(null)}
              />
            </div>
            {!isCollapsed && (
              <div className="pl-3">
                {rows.map(thread => byId.has(thread.id) &&
                  row(thread, !thread.isPinned, folder.id)
                )}
                {folder.projectIds.map((projectId) => {
                  const project = byProject.get(projectId);
                  if (!project) return null;
                  return (
                    <div key={projectId} className={cn('group flex items-center rounded-md px-1 hover:bg-state-hover',
                      hover?.id === projectId && (hover.zone === 'before' ? 'shadow-[inset_0_2px_var(--primary)]' : 'shadow-[inset_0_-2px_var(--primary)]'))}
                      onDragOver={event => {
                        if (!event.dataTransfer.types.includes(PROJECT_DRAG_KIND)) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'move';
                        const side = dropSide(event);
                        if (hover?.id !== projectId || hover.zone !== side) setHover({ id: projectId, zone: side });
                      }}
                      onDragLeave={event => { if (leftDropTarget(event)) setHover(null); }}
                      onDrop={event => {
                        const source = event.dataTransfer.getData(PROJECT_DRAG_KIND);
                        if (!source) return;
                        event.preventDefault();
                        event.stopPropagation();
                        endDrag();
                        if (source !== projectId) assignProject(source, folder.id, { anchorId: projectId, side: dropSide(event) });
                      }}
                      draggable onDragStart={(event) => {
                        event.dataTransfer.setData(PROJECT_DRAG_KIND, projectId);
                        event.dataTransfer.effectAllowed = "move";
                      }}>
                      <a href={project.href} draggable={false} title={`New thread in project ${project.name}`}
                        className="flex min-w-0 flex-1 items-center gap-1 truncate py-1 text-xs text-subtle-foreground"
                        onClick={(event) => {
                          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
                          event.preventDefault();
                          navigate.toCompose({ projectId, focusPrompt: true });
                          onNavigate();
                        }}>
                        <Icon name="FolderGit" className="size-3 shrink-0" aria-hidden="true" />
                        <span className="truncate">{project.name}</span>
                      </a>
                      <button type="button" aria-label={`Remove project ${project.name} from folder`}
                        className="shrink-0 px-1 text-subtle-foreground opacity-0 group-hover:opacity-100 focus:opacity-100 pointer-coarse:opacity-100"
                        onClick={() => assignProject(projectId, null)}>×</button>
                    </div>
                  );
                })}
              </div>
            )}
            {namingParent === folder.id && (
              <div className="flex h-7 items-center pl-4">
                <NameInput initial="" placeholder="Subfolder name"
                  onSubmit={(name) => { setNamingParent(null); createFolder(name, folder.id); }}
                  onCancel={() => setNamingParent(null)} />
              </div>
            )}
          </section>
        );
      })}
      {unfiled.length > 0 && (
        <ThreadGroup title="Unfiled" folded={collapsed.has(UNFILED_GROUP)} onToggle={() => toggle(UNFILED_GROUP)}>
          {unfiled.sort(order).map((thread) => row(thread, true))}
        </ThreadGroup>
      )}
      <NewFolderRow onCreate={createFolder} />
      <dialog ref={archiveDialog} aria-label="Archive folder threads" onClose={() => setArchiveTarget(null)}
        className="fixed inset-0 m-auto w-11/12 max-w-sm rounded-lg border border-border bg-popover p-4 text-sm text-popover-foreground shadow-lg backdrop:bg-black/40">
        {archiveTarget && <form method="dialog">
          <p>{archiveTarget.ids.length ? `Archive ${archiveTarget.ids.length} threads in “${archiveTarget.name}”?` : `No matching threads in “${archiveTarget.name}”.`}</p>
          <p className="my-2 text-xs text-subtle-foreground">Only threads matching the current filters are included. The folder and subfolders stay in place.</p>
          <div className="flex justify-end gap-2">
            <button className="rounded-md px-3 py-1.5 hover:bg-state-hover">Cancel</button>
            {archiveTarget.ids.length > 0 && <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground"
              onClick={() => { archiveDialog.current?.close(); void requestArchive(archiveTarget.ids); }}>Archive</button>}
          </div>
        </form>}
      </dialog>
      {(distributing || distribution) && <p role="status" className="px-1 text-xs text-subtle-foreground">
        {distributing ? "Organizing…" : distribution}
      </p>}
      {menu !== null && (
        <FolderMenu
          menu={menu}
          folders={folders}
          onClose={closeMenu}
          onRename={() => setEditingId(menu.folderId)}
          onNewFolder={() => { expand(menu.folderId); setNamingParent(menu.folderId); }}
          onNewThread={() => newThreadIn(menu.folderId)}
          threadChoices={activeThreads}
          projectChoices={projects}
          onFileProject={(id) => assignProject(id, menu.folderId)}
          collapsed={collapsed}
          onSetFolded={setFolded}
          onFileThread={(threadId) => {
            expand(menu.folderId);
            rpc.call("thread_assign", { threadId, folderId: menu.folderId }).catch(report);
          }}
          onReparent={(parentId) => reparent(menu.folderId, parentId)}
          onMove={(direction) => rpc.call("folder_move", { id: menu.folderId, direction }).catch(report)}
          onDelete={() => rpc.call("folder_delete", { id: menu.folderId }).catch(report)}
        />
      )}
      </ThreadSearch>
    </div>
  );
}

function useThreadToolbar(view: 'folders' | 'recent', lifecycle: 'active' | 'archived' | 'all', sidebar: readonly PluginSidebarThread[]) {
  const sideKey = 'nested-status:show-side-chats';
  const [showSides, setShowSides] = useState(() => {
    try { return localStorage.getItem(sideKey) === 'true'; } catch { return false; }
  });
  const rpc = useRpc<typeof rpcContract>();
  const key = `nested-status:sort:${view}`;
  const options = Object.keys(threadOrders).filter(name => view === 'folders' || name !== 'Manual');
  const [sort, setSort] = useState(() => {
    const fallback = view === 'folders' ? 'Attention first' : 'Last activity';
    try {
      const saved = window.localStorage.getItem(key);
      return saved && options.includes(saved) ? saved : fallback;
    } catch { return fallback; }
  });
  function chooseSort(value: string) {
    setSort(value);
    try { window.localStorage.setItem(key, value); } catch { /* Session only. */ }
  }
  const toolbar = (
    <div className="flex items-center text-subtle-foreground">
      <button type="button" aria-label="Folders" aria-pressed={view === 'folders'}
        title={view === 'folders' ? 'Switch to flat list' : 'Switch to folders'}
        className="inline-flex size-6 items-center justify-center rounded hover:bg-state-hover aria-pressed:bg-state-hover aria-pressed:text-primary"
        onClick={() => rpc.call('view_set', { view: view === 'folders' ? 'recent' : 'folders' }).catch(report)}>
        <Icon name="Folder" className="size-3.5" aria-hidden="true" />
      </button>
      <button type="button" aria-label="Side chats" aria-pressed={showSides}
        title={showSides ? 'Hide side chats' : 'Show side chats'}
        className="inline-flex size-6 items-center justify-center rounded hover:bg-state-hover aria-pressed:bg-state-hover aria-pressed:text-primary"
        onClick={() => {
          setShowSides(!showSides);
          try { localStorage.setItem(sideKey, String(!showSides)); } catch { /* Session only. */ }
        }}>
        <BbIcon name="SideChat" className="size-3.5" aria-hidden="true" />
      </button>
      <label className="relative inline-flex size-6 items-center justify-center rounded hover:bg-state-hover focus-within:ring-1 focus-within:ring-primary">
        <Icon name="ArrowUpDown" className="size-3.5" aria-hidden="true" />
        <select aria-label="Sort threads" title={`Sort threads: ${sort}`} value={sort}
          className="absolute inset-0 size-full cursor-pointer opacity-0"
          onChange={event => chooseSort(event.currentTarget.value)}>
          {options.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
    </div>
  );
  const order = threadOrders[sort];
  // BB's sidebar bootstrap omits hidden forks. Request only Side Chat's own threads.
  const needSides = showSides || sidebar.some(t => t.originPluginId === 'swarm');
  const sdk = useSdk();
  const [threads, setThreads] = useState<PluginSidebarThread[]>([]);
  const [titleRevision, setTitleRevision] = useState(0);
  useRealtime('side-title-changed', () => {
    if (needSides) setTitleRevision(n => n + 1);
  });
  useEffect(() => { setThreads([]); }, [needSides, lifecycle]);
  useEffect(() => {
    if (!needSides) return;
    const controller = new AbortController();
    const { signal } = controller;
    const refresh = async () => {
      const rows: PluginSidebarThread[] = [];
      const limit = 100;
      for (let offset = 0; !signal.aborted; offset += limit) {
        const page = await sdk.threads.list({ originPluginId: 'side-chat', includeHidden: true,
          archived: lifecycle === 'all' ? undefined : lifecycle === 'archived', limit, offset, signal });
        for (const t of page) {
          if (t.visibility !== 'hidden' || t.originPluginId !== 'side-chat' || t.deletedAt != null) continue;
          if (lifecycle !== 'all' && (t.archivedAt !== null) !== (lifecycle === 'archived')) continue;
          const isUnread = t.latestAttentionAt > (t.lastReadAt ?? 0);
          const environments = 'workEnvironmentIds' in t && Array.isArray(t.workEnvironmentIds) ? t.workEnvironmentIds : [];
          rows.push({ ...t, ...{ experimental_workEnvironmentIds: environments },
            isHidden: true, isArchived: t.archivedAt !== null, isPinned: false,
            displayTitle: t.title?.trim() || t.titleFallback?.trim() || `Side chat · ${t.id.slice(-6)}`, href: `/projects/${t.projectId}/threads/${t.id}`,
            runtimeStatus: t.runtime?.displayStatus ?? t.status, experimental_statusChangedAt: t.statusChangedAt ?? t.createdAt,
            isUnread, indicator: t.hasPendingInteraction ? 'waiting-for-input' : t.queuedWork === 'failed' ? 'queued-failed' : 'none', indicatorLabel: null,
            environment: null, host: null, activity: { workflows: t.activity?.activeWorkflowCount ?? 0,
              backgroundAgents: t.activity?.activeBackgroundAgentCount ?? 0, backgroundCommands: t.activity?.activeBackgroundCommandCount ?? 0,
              planMode: t.activity?.activePlanModeCount ?? 0 } });
        }
        if (page.length < limit) break;
      }
      if (!signal.aborted) setThreads(rows);
    };
    let timer: number;
    async function load() {
      try { await refresh(); }
      catch (error) {
        if (signal.aborted) return;
        report(error);
      }
      if (!signal.aborted) timer = window.setTimeout(load, 15000);
    }
    if (typeof sdk.threads.list === 'function') void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [needSides, lifecycle, sdk, titleRevision]);
  const sides = useMemo(() => {
    const rows = new Map(threads.map(t => [t.id, t]));
    for (const t of sidebar) {
      if (!t.isHidden || t.originPluginId !== 'side-chat' || (lifecycle !== 'all' && t.isArchived !== (lifecycle === 'archived'))) continue;
      const loaded = rows.get(t.id);
      if (!loaded || t.updatedAt > loaded.updatedAt) rows.set(t.id, t);
    }
    return [...rows.values()];
  }, [threads, sidebar, lifecycle]);
  const sideChats = useMemo(() => showSides ? sideChatsBySource(sides, order) : undefined, [sides, showSides, order]);
  return { order, toolbar, chooseSort, sideChats, sides };
}

function RecentActivity({ activeThreadId, onNavigate }: PluginThreadListProps) {
  const rpc = useRpc<typeof rpcContract>();
  const folders = useFolders(rpc);
  const [filter, setFilter] = useState<"active" | "archived" | "all">("active");
  const { threads, status, experimental_archived: archive } = experimental_useSidebarThreads({
    experimental_lifecycles: filter === "all" ? ["active", "archived"] : [filter],
  });
  const { order, toolbar, sideChats, sides } = useThreadToolbar('recent', filter, threads);
  const filters = useStatusFilter(folders, activeThreadId, sideChats);
  const statusFilter = filters.value;
  const showDrafts = filter !== 'archived' && statusFilter === 'Drafts' && filters.newDrafts.length > 0;
  const { providers } = experimental_useProviders();
  const providersById = new Map(providers.map((provider) => [provider.id, provider]));
  const visible = threads.filter(t => !t.isHidden && (filter === 'all' || t.isArchived === (filter === 'archived')));
  const matches = (t: PluginSidebarThread) => matchesStatus(t, statusFilter, activeThreadId, filters.hidden, filters.drafts);
  const { roots, children, ancestors } = groupSwarm(visible, sides, matches, order);
  const ordered = roots.filter(t => matches(t) || ancestors.has(t.id));
  if (statusFilter === 'Drafts') ordered.push(...filters.sideDrafts);
  ordered.sort(pinsFirst(order));
  const pins = new Map<string, PluginSidebarThread>();
  for (const thread of threads) if (thread.isPinned && !thread.isHidden) pins.set(thread.id, thread);
  const { hover, startPointer } = useThreadDrag(pins);
  const rows = ordered.map(thread => (
    <ThreadRow key={thread.id} thread={thread} providersById={providersById} sideChats={statusFilter === 'Drafts' ? undefined : sideChats}
      swarms={children}
      activeThreadId={activeThreadId} drafts={filters.drafts} shortcut={!thread.isHidden} onNavigate={onNavigate}
      drag={thread.isPinned ? { start: startPointer, side: hover?.id === thread.id && hover.zone !== 'inside' ? hover.zone : undefined } : undefined} />
  ));

  return (
    <section data-folder-list="" aria-label="Recent Activity" className="min-w-0 px-2 pb-3">
      <EditDraftObserver activeThreadId={activeThreadId} />
      <ThreadSearch activeThreadId={activeThreadId} drafts={filters.drafts} folders={folders} onNavigate={onNavigate}
        filters={filter !== "archived" && <StatusFilter threads={threads} activeThreadId={activeThreadId} {...filters} />} toolbar={<>
        {filters.newDrafts.includes(null) && <NewThreadPencil />}
        <select aria-label="Filter threads" value={filter}
          onChange={(event) => {
            const value = event.target.value;
            if (value === "active" || value === "archived" || value === "all") setFilter(value);
            if (value === "archived") filters.onChange("");
          }}
          className="mr-0.5 shrink-0 cursor-pointer rounded bg-background px-0.5 py-1 text-xs hover:bg-state-hover">
          <option value="active">Active</option>
          <option value="archived">Archived</option>
          <option value="all">All</option>
        </select>
        {toolbar}
      </>}>
      {showDrafts && <NewDraftRows drafts={filters.newDrafts} onNavigate={onNavigate} />}
      {rows}
      {(status === "error" || archive?.status === "error") && (
        <p role="status" className="px-1 text-xs">Could not load threads.</p>
      )}
      {status === "ready" && !showDrafts && ordered.length === 0 && !archive?.hasNextPage && (
        <p className="px-1 py-1 text-xs text-subtle-foreground">No threads to show.</p>
      )}
      {archive?.hasNextPage && (
        <button type="button" className="rounded px-1 py-1 text-xs hover:bg-state-hover"
          disabled={archive.isFetchingNextPage} onClick={() => archive.fetchNextPage().catch(report)}>
          {archive.isFetchingNextPage ? "Loading…" : "Show more archived"}
        </button>
      )}
      </ThreadSearch>
    </section>
  );
}

function OrganizerSettings() {
  return useSettings().values?.currentModel === false ? <CustomAgentPicker /> : null;
}

function CustomAgentPicker() {
  const rpc = useRpc<typeof rpcContract>();
  const { providers } = experimental_useProviders();
  const [model, setModel] = useState<Model | null>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => { rpc.call('modelGet').then(setModel, () => setError(true)); }, [rpc]);
  async function change(next: Model) {
    setSaving(true);
    try {
      setModel(await rpc.call('modelSet', next));
      setError(false);
    } catch { setError(true); }
    finally { setSaving(false); }
  }
  const first = providers.find(p => p.available);
  const value = model ?? (first && { providerId: first.id, model: '', reasoningLevel: '' });
  return <>
    <div className="flex flex-wrap items-center gap-2 py-2">
      <span>Custom agent and model</span>
      {model === undefined ? !error && 'Loading…' : value ?
        <Picker value={value} onChange={change} allowProviderChange align="start" disabled={saving} />
        : 'No agent available in BB.'}
    </div>
    {error && <p role="alert">Settings could not be loaded or saved.</p>}
  </>;
}

export default definePluginApp((app) => {
  app.composer?.customize?.({ id: 'new-draft', scopes: ['new-thread'],
    banners: [{ id: 'track', chrome: 'bare', component: NewDraftObserver }] });
  app.composer?.customize?.({ id: 'title-draft', scopes: ['thread'],
    banners: [{ id: 'track', chrome: 'bare', component: ThreadDraftObserver }] });
  app.slots.settingsSection({ id: 'organizer', component: OrganizerSettings });
  app.slots.navPanel({
    id: FOLDER_COMPOSER_PATH,
    path: FOLDER_COMPOSER_PATH,
    title: "New thread",
    icon: "Folder",
    component: FolderComposerPage,
    experimental_hideFromNavigation: true,
  });
  app.slots.experimental_appOverlay({ id: "folder-picker", component: FolderPickerOverlay });
  app.slots.experimental_threadAction({
    id: "move-to-folder",
    title: "Move to folder",
    icon: "Folder",
    group: experimental_THREAD_ACTION_GROUPS.organize,
    order: 200,
    useData: useFolderActionData,
    item: ({ thread, data }) => {
      if (thread.isHidden) return null;
      const projectFolder = data.folders.find(folder => thread.projectId && folder.projectIds.includes(thread.projectId));
      const current = data.threadFolders.get(thread.id) ?? "unfiled";
      return {
        label: "Move to folder",
        icon: "Folder",
        detail: data.paths.get(current) ?? (projectFolder ? data.paths.get(projectFolder.id) : "Unfiled"),
        choices: {
          items: [
            { id: NEW_FOLDER_CHOICE, label: "New folder…", icon: "FolderPlus" },
            ...data.choices.map((choice) => ({ ...choice, selected: choice.id === current })),
            { id: "unfiled", label: projectFolder ? `By project: ${projectFolder.name}` : "Unfiled", selected: current === "unfiled" },
          ],
        },
        run: async ({ value }) => {
          if (!value || value === current) return;
          if (value === NEW_FOLDER_CHOICE) {
            folderPickerEvents.dispatchEvent(new CustomEvent<CreateFolderRequest>(NEW_FOLDER_CHOICE, {
              detail: { threadId: thread.id, parentId: current === "unfiled" ? "" : current, choices: data.choices },
            }));
            return;
          }
          try {
            const result = await data.rpc.call("thread_assign", {
              threadId: thread.id,
              folderId: value === "unfiled" ? null : value,
            });
            if (!result.ok) throw new Error("That folder no longer exists.");
          } catch (error) {
            report(error);
          }
        },
      };
    },
  });
  app.slots.experimental_threadList({
    id: "folders",
    title: "Thread Organizer",
    description: "File threads in a custom folder tree.",
    component: SidebarFolders,
  });
  app.slots.experimental_threadList({
    id: "recent",
    title: "Recent Activity",
    description: "See the latest thread activity across projects.",
    component: RecentActivity,
  });
  app.experimental_sidebarFooter?.register({
    kind: "disclosure",
    id: "views",
    label: "Sidebar views",
    icon: "Folder",
    component: ViewPicker,
  });
});
