import {create} from "zustand";
import {Socket} from "socket.io-client";
import type {JSONPath} from "jsonc-parser";
import {PadSearchResult} from "../utils/PadSearch.ts";
import {AuthorSearchResult} from "../utils/AuthorSearch.ts";
import {InstalledPlugin} from "../pages/Plugin.ts";
import {resolveByPath} from "../utils/resolveByPath.ts";

export type Execution =
  | {status: 'idle'}
  | {status: 'scheduled'; targetTag: string; scheduledFor: string; startedAt: string}
  | {status: 'preflight'; targetTag: string; startedAt: string}
  | {status: 'preflight-failed'; targetTag: string; reason: string; at: string}
  | {status: 'draining'; targetTag: string; drainEndsAt: string; startedAt: string}
  | {status: 'executing'; targetTag: string; fromSha: string; startedAt: string}
  | {status: 'pending-verification'; targetTag: string; fromSha: string; deadlineAt: string}
  | {status: 'verified'; targetTag: string; verifiedAt: string}
  | {status: 'rolling-back'; reason: string; targetTag: string; fromSha: string; at: string}
  | {status: 'rolled-back'; reason: string; targetTag: string; restoredSha: string; at: string}
  | {status: 'rollback-failed'; reason: string; targetTag: string; fromSha: string; at: string};

export type LastResult = null | {
  targetTag: string;
  fromSha: string;
  outcome: 'verified' | 'rolled-back' | 'rollback-failed' | 'preflight-failed' | 'cancelled';
  reason: string | null;
  at: string;
};

export interface MaintenanceWindow {
  start: string;
  end: string;
  tz: 'local' | 'utc';
}

export interface UpdateStatusPayload {
  currentVersion: string;
  latest: null | {
    version: string;
    tag: string;
    body: string;
    publishedAt: string;
    prerelease: boolean;
    htmlUrl: string;
  };
  lastCheckAt: string | null;
  installMethod: string;
  tier: string;
  policy: null | {canNotify: boolean; canManual: boolean; canAuto: boolean; canAutonomous: boolean; reason: string};
  // Tier 2 additions:
  execution: Execution;
  lastResult: LastResult;
  lockHeld: boolean;
  // Tier 4 additions:
  maintenanceWindow: MaintenanceWindow | null;
  nextWindowOpensAt: string | null;
}

type ToastState = {
  description?:string,
  title: string,
  open: boolean,
  success: boolean
}


type StoreState = {
  settings: string|undefined,
  setSettings: (settings: string) => void,
  // Resolved runtime values for the /admin/settings page. The server
  // emits this alongside the raw `settings` string so the SPA can show
  // env-substituted values; secrets are redacted to "[REDACTED]".
  resolved: unknown | null,
  setResolved: (resolved: unknown | null) => void,
  settingsSocket: Socket|undefined,
  setSettingsSocket: (socket: Socket) => void,
  showLoading: boolean,
  setShowLoading: (show: boolean) => void,
  setPluginsSocket: (socket: Socket) => void
  pluginsSocket: Socket|undefined,
  toastState: ToastState,
  setToastState: (val: ToastState)=>void,
  pads: PadSearchResult|undefined,
  setPads: (pads: PadSearchResult)=>void,
  installedPlugins: InstalledPlugin[],
  setInstalledPlugins: (plugins: InstalledPlugin[])=>void,
  updateStatus: UpdateStatusPayload | null,
  setUpdateStatus: (s: UpdateStatusPayload) => void,
  updateLog: string,
  setUpdateLog: (log: string) => void,
  authors: AuthorSearchResult|undefined,
  setAuthors: (authors: AuthorSearchResult)=>void,
  gdprAuthorErasureEnabled: boolean,
  setGdprAuthorErasureEnabled: (enabled: boolean)=>void,
  // updates.tier as reported by the /settings socket. null until the first
  // `settings` payload arrives; the update UI waits for it so it never
  // requests /admin/update/status when the tier is "off".
  updatesTier: string | null,
  setUpdatesTier: (tier: string | null) => void,
  // Whether the server has a securityContact configured (i.e. whether
  // /.well-known/security.txt is served). null until the first `settings`
  // payload arrives; only the boolean is sent, never the contact itself.
  securityContactConfigured: boolean | null,
  setSecurityContactConfigured: (configured: boolean | null) => void,
  // Whether adminEmail / outbound mail (mail.host + mail.from) are
  // configured, for the admin-email prompt (issue #8791). null until the
  // first `settings` payload arrives; only booleans are sent, never the
  // address or SMTP details.
  adminEmailConfigured: boolean | null,
  setAdminEmailConfigured: (configured: boolean | null) => void,
  mailConfigured: boolean | null,
  setMailConfigured: (configured: boolean | null) => void,
  // Reason codes for securityContact entries the server rejected (empty when
  // nothing was rejected). Codes only — the values stay in settings.json.
  securityContactRejected: string[],
  setSecurityContactRejected: (rejected: string[]) => void,
}


export const useStore = create<StoreState>()((set) => ({
  settings: undefined,
  setSettings: (settings: string) => set({settings}),
  resolved: null,
  setResolved: (resolved) => set({resolved}),
  settingsSocket: undefined,
  setSettingsSocket: (socket: Socket) => set({settingsSocket: socket}),
  showLoading: false,
  setShowLoading: (show: boolean) => set({showLoading: show}),
  pluginsSocket: undefined,
  setPluginsSocket: (socket: Socket) => set({pluginsSocket: socket}),
  setToastState: (val )=>set({toastState: val}),
  toastState: {
    open: false,
    title: '',
    description:'',
    success: false
  },
  pads: undefined,
  setPads: (pads)=>set({pads}),
  installedPlugins: [],
  setInstalledPlugins: (plugins)=>set({installedPlugins: plugins}),
  updateStatus: null,
  setUpdateStatus: (s) => set({updateStatus: s}),
  updateLog: '',
  setUpdateLog: (log) => set({updateLog: log}),
  authors: undefined,
  setAuthors: (authors)=>set({authors}),
  gdprAuthorErasureEnabled: false,
  setGdprAuthorErasureEnabled: (gdprAuthorErasureEnabled)=>set({gdprAuthorErasureEnabled}),
  updatesTier: null,
  setUpdatesTier: (updatesTier) => set({updatesTier}),
  securityContactConfigured: null,
  setSecurityContactConfigured: (securityContactConfigured) => set({securityContactConfigured}),
  adminEmailConfigured: null,
  setAdminEmailConfigured: (adminEmailConfigured) => set({adminEmailConfigured}),
  mailConfigured: null,
  setMailConfigured: (mailConfigured) => set({mailConfigured}),
  securityContactRejected: [],
  setSecurityContactRejected: (securityContactRejected) => set({securityContactRejected}),
}));

export const useResolvedAt = (path: JSONPath): unknown =>
  useStore(s => resolveByPath(s.resolved, path));
