export type ToolKind = 'npm' | 'official' | 'native';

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
  assetsDir: string;
  appsDir: string;
  configDir: string;
  credsDir: string;
  stateFile: string;
  logsDir: string;
  stagingDir: string;
  backupsDir: string;
  lockDir: string;
  managedBin: (toolName: string) => string;
  managedBinVariants: (toolName: string) => string[];
  appDir: (toolName: string) => string;
  credentialFile: (providerId?: string) => string;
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
  legacyNpm?: boolean;
  source: string;
  managedEntry: string;
}

export interface ToolActionResult {
  migrationPending?: boolean;
  tool: string;
  ok: boolean;
  action: string;
  program?: string;
  version?: string | null;
  detail?: string;
}

export interface CredentialStatus {
  available: boolean;
  backend: string | null;
  detail: string;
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
  capabilities: { manage: boolean; credentials: boolean; schedule: boolean; nativeBash: boolean };
  credentials: {
    status: () => CredentialStatus;
    displayLocation: (providerId?: string) => string;
    read: (providerId?: string) => { key: string; backend: string } | null;
    save: (key: string, providerId?: string) => { backend: string };
    remove: (providerId?: string) => boolean;
  };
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

export interface ManagedRelease {
  version: string;
  sha256: string;
}

export interface ToolStateRecord {
  management?: 'managed' | 'disabled' | 'removing';
  boundTarget?: string;
  pendingCleanup?: ManagedRelease[];
  version?: string | null;
  managedVersion?: string | null;
  managedSha256?: string | null;
  /** The entry is managed, but its version file predated this installation. */
  reusedRelease?: boolean;
  /** agx created the entry even though the version file already existed. */
  createdEntry?: boolean;
  source?: string;
  pkg?: string | null;
  lastResult?: string;
  lastError?: string | null;
  lastUpdateAt?: string;
  installedAt?: string;
  verification?: {
    provider?: string;
    configuredModel?: string;
    configuredEffort?: string;
    status: 'passed' | 'failed';
    model: string | null;
    effort: string | null;
    detail: string;
    at: string;
  };
}

export interface AppState {
  schemaVersion: number;
  provider: string;
  defaultModel: string;
  reasoningEffort: string;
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
  keyValidation: {
    at: string;
    ok: boolean;
    provider?: string;
    model?: string | null;
    effort?: string | null;
    reasoning?: boolean;
    responseModel?: string | null;
  } | null;
  createdAt?: string;
}

export type AnyConfigArgFn = (
  args: string[],
  predicate: (key: string, value: string) => boolean,
) => { key: string; value: string } | null;

export interface ProviderProfile {
  id: string;
  title: string;
  envKey: string | null;
  baseUrl?: string;
  anthropicBaseUrl?: string;
  defaultModel: string | null;
  defaultEffort: string | null;
  requiresCredential: boolean;
  detectUnsafeOverride: (params: {
    toolName: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    layout: AppLayout;
    cwd?: string;
    anyConfigArg?: AnyConfigArgFn;
  }) => string | null;
  validateCredential: (
    key: string,
    opts?: { model?: string; effort?: string },
  ) => Promise<{
    ok: boolean;
    skipped?: boolean;
    kind?: 'network' | 'auth' | 'model' | 'http';
    status?: number;
    message?: string;
    model?: string;
    effort?: string;
    reasoning?: boolean;
    responseModel?: string | null;
  }>;
}

export interface VerifyParsedOutput {
  ok: boolean;
  detail?: string;
  model?: string | null;
  text?: string;
  effort?: string | null;
}

export interface ToolAdapter {
  name: string;
  title: string;
  kind: ToolKind;
  pkg: string | null;
  legacyPkg?: string;
  binName: string;
  installerUrl?: string;
  installerUrlWin32?: string;
  versionArgs: string[];
  loginNote?: string;
  resolveBin: (layout: AppLayout) => string | null;
  boundTarget?: (layout: AppLayout, record?: ToolStateRecord) => string | undefined;
  findVendorEntry?: (layout: AppLayout, boundTarget?: string) => string | null;
  findLegacyNpmBin?: (layout: AppLayout) => string | null;
  fallbackProgram?: (layout: AppLayout) => string | null;
  installDir: (layout: AppLayout) => string | null;
  inspect: (
    layout: AppLayout,
    opts?: { inspectOnly?: boolean; boundTarget?: string; fallbackVersion?: string | null; timeout?: number },
  ) => ToolStatus;
  describePaths: (layout: AppLayout, cwd?: string) => PathEntry[];
  notes: (layout: AppLayout) => string[];
  isManagementCommand: (args: string[]) => boolean;
  redirectUpdateCommand?: (args: string[]) => string[] | null;
  hasExistingVendorCredentials?: (env: NodeJS.ProcessEnv) => boolean;
  applyAntiAutoUpdateEnv: (env: NodeJS.ProcessEnv) => void;
  prepareProviderLaunch:
    | ((input: {
        args: string[];
        env: NodeJS.ProcessEnv;
        layout: AppLayout;
        provider: ProviderProfile;
        key: string;
      }) => { args: string[]; env: NodeJS.ProcessEnv })
    | null;
  createVerifyPlan: ((layout: AppLayout) => { args: string[]; cleanup: () => void }) | null;
  parseVerifyOutput: ((stdout: string) => VerifyParsedOutput) | null;
}

export type Progress = (message: string, received?: number, total?: number) => void;

export interface InstallOptions {
  migrate?: boolean;
  progress?: Progress;
  dryRun?: boolean;
  scheduled?: boolean;
  noSchedule?: boolean;
  scriptPath?: string;
}
