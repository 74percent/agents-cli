export type ToolKind = 'npm' | 'native';

export interface ShellProfile {
  file: string;
  kind: 'posix' | 'fish';
}

export interface AppLayout {
  home: string;
  env: NodeJS.ProcessEnv;
  platform: string;
  managedRoot: string;
  binDir: string;
  libDir: string;
  appsDir: string;
  stateFile: string;
  logsDir: string;
  stagingDir: string;
  backupsDir: string;
  lockDir: string;
  managedBin: (toolName: string) => string;
  managedBinVariants: (toolName: string) => string[];
  appDir: (toolName: string) => string;
  piAgentDir: () => string;
  opencodeConfigDir: () => string;
  opencodeDataDir: () => string;
  opencodeCacheDir: () => string;
  opencodeStateDir: () => string;
  codexHome: () => string;
  claudeHome: () => string;
  claudeVendorEntry: () => string;
  claudeVersionsDir: () => string;
  claudeCacheDir: () => string;
  claudeStateDir: () => string;
  agyHome: () => string;
  geminiHome: () => string;
  vendorAgyCandidates: () => string[];
  systemdUserDir: () => string;
  launchAgentsDir: () => string;
  shellProfiles: () => ShellProfile[];
}

export interface PathEntry {
  category: string;
  label: string;
  path: string | null;
  source: string;
  note: string;
  exists: boolean;
  symlink: string | null;
  broken: boolean;
  type: 'directory' | 'file' | 'link' | 'other' | null;
  unknown: boolean;
}

export interface ConflictEntry {
  path: string;
  realPath: string;
  isSymlink: boolean;
}

export interface ToolStatus {
  tool: string;
  installed: boolean;
  healthy: boolean;
  bound: boolean;
  version: string | null;
  program: string | null;
  source: string;
  managedEntry: string;
}

export interface RuntimeCheck {
  tool: string;
  version: string | null;
  runtime: 'OK' | 'Missing' | 'Failed' | 'Mismatch' | 'Skipped';
  path: 'OK' | 'Restart required' | 'Missing' | 'Conflict';
  conflict?: string | null;
}
export interface ToolActionResult {
  outcome: 'installed' | 'reused' | 'retained' | 'preview' | 'deferred' | 'skipped' | 'failed';
  migrationPending?: boolean;
  runtime?: RuntimeCheck;
  tool: string;
  ok: boolean;
  action: string;
  program?: string;
  version?: string | null;
  detail?: string;
}

export interface SchedulerResult {
  ok: boolean;
  type: string;
  unit?: string | null;
  service?: string | null;
  action: string;
  detail: string;
  updatedAt?: string;
}

export interface PlatformDriver {
  name: string;
  capabilities: { manage: boolean; schedule: boolean; nativeBash: boolean };
  processes: {
    findUsingPath: (dir: string) => Array<{ pid: number; exe: string }>;
  };
  shims: {
    writeCoreLaunchers: () => void;
    writeToolLauncher: (tool: { name: string }) => boolean;
    bindNative: (name: string, target: string, previous: string | undefined, commit: () => void) => void;
  };
  profile: {
    ensurePath: () => boolean;
    backupShellProfiles: () => void;
  };
  scheduler: {
    register: (intervalHours?: number) => SchedulerResult;
  };
}

export interface AppContext {
  layout: AppLayout;
  platform: PlatformDriver;
}

export interface ToolStateRecord {
  management?: 'managed' | 'disabled' | 'removing';
  boundTarget?: string;
  version?: string | null;
  managedSha256?: string | null;
  lastResult?: string;
  lastUpdateAt?: string;
}

export interface AppState {
  updateIntervalHours: number;
  tools: Record<string, ToolStateRecord>;
  updateTask: {
    type: string;
    unit?: string | null;
    service?: string | null;
    action?: string;
    detail?: string;
    updatedAt?: string;
  } | null;
  createdAt?: string;
}

export interface ToolAdapter {
  name: string;
  title: string;
  kind: ToolKind;
  pkg: string | null;
  binName: string;
  installerUrl?: string;
  installerUrlWin32?: string;
  versionArgs: string[];
  loginNote?: string;
  resolveBin: (layout: AppLayout) => string | null;
  boundTarget?: (layout: AppLayout, record?: ToolStateRecord) => string | undefined;
  findVendorEntry?: (layout: AppLayout, boundTarget?: string) => string | null;
  fallbackProgram?: (layout: AppLayout) => string | null;
  installDir: (layout: AppLayout) => string | null;
  inspect: (
    layout: AppLayout,
    opts?: { inspectOnly?: boolean; boundTarget?: string; fallbackVersion?: string | null; timeout?: number },
  ) => ToolStatus;
  describePaths: (layout: AppLayout, cwd?: string) => PathEntry[];
  notes: (layout: AppLayout) => string[];
  redirectUpdateCommand?: (args: string[]) => string[] | null;
  applyAntiAutoUpdateEnv: (env: NodeJS.ProcessEnv, layout: AppLayout) => void;
  prepareProbeHome?: (home: string) => void;
}

export type Progress = (message: string, received?: number, total?: number) => void;

export interface InstallOptions {
  operation?: 'init' | 'install' | 'update';
  progress?: Progress;
  dryRun?: boolean;
  noSchedule?: boolean;
  scriptPath?: string;
}
