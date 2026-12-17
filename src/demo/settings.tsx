import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  PluginRegistry, builtinExporterModules, builtinExtraLanguagesModule,
  createThemeModule, themeStyle, validateThemePlugin, type ThemePlugin,
} from '../core/plugins';
import type { PluginModule, ThemeContribution } from '../core/plugins';
import { loadAdditionalLanguages } from '../core/plugins/reading-extensions';
import type { ExportFormat } from '../core/export';
import { errorMessage, type RecoveryDraft } from './document-session';
import { MAX_PLUGIN_PACKAGE_BYTES, readPluginPackage } from '../core/plugins/plugin-package.ts';
import { deleteMascotAtlas, getMascotAtlas, putMascotAtlas } from '../core/plugins/mascot-store.ts';
import type { ThemeCompanionMode } from './theme-companion';
import {
  getScriptPlugin, installScriptPlugin, removeInvalidScriptPlugin, rollbackScriptPlugin, setScriptPluginEnabled, uninstallScriptPlugin,
  type ScriptPluginRecord,
} from '../core/plugins/script-store.ts';
import { permissionDescriptions, type useScriptPlugins } from './script-commands';
import { ShortcutSettings, type useShortcuts } from './commands';
import { useConfirmation } from './confirmation-dialog';
import { UpdateSettings } from './update-settings';
import type { EditorCommand } from '../core/editor-commands';
import { COMPONENT_CATEGORIES, EXTENSION_STATE_LABELS, OFFICIAL_COMPONENTS, matchesComponent,
  type ComponentId, type ComponentCategory, type ExtensionState } from '../core/plugins/component-catalog.ts';
import './draft-settings.css';

const STORE_KEY = 'extendown.extensions.v1';
const FORMATS = ['html', 'pdf', 'png', 'jpg'] as const;
const DOCUMENT_FONT_SIZES = [80, 90, 100, 110, 120, 130, 140, 150, 160] as const;
type DocumentFontSize = (typeof DOCUMENT_FONT_SIZES)[number];
export type DefaultViewMode = 'source' | 'split' | 'preview';
const DEFAULT_VIEW_MODES: Record<DefaultViewMode, string> = { source: '源码', split: '并排', preview: '预览' };
const COMPONENTS = OFFICIAL_COMPONENTS.map(item => item.id);
type Component = ComponentId;
const FULL_COMPONENTS = new Set<Component>(COMPONENTS);
const NO_COMPONENTS = new Set<Component>();
const OFFICIAL_THEME_ID = 'org.extendown.theme.midnight';
interface OfficialComponentSnapshot {
  readonly version: string;
  readonly revision: number;
  readonly installed: string[];
  readonly pending: string[];
  readonly operations: ComponentRecord<OfficialOperation>;
  readonly errors: ComponentRecord<string>;
}

type ComponentRecord<T> = Readonly<Partial<Record<Component, T>>>;
type OfficialAction = 'install' | 'uninstall' | 'cancel';
interface OfficialOperation { action: Exclude<OfficialAction, 'cancel'>; running: boolean }
const OFFICIAL_COMMANDS: Record<OfficialAction, string> = {
  install: 'install_official_component',
  uninstall: 'uninstall_official_component',
  cancel: 'cancel_official_component_installation',
};

interface RepositoryPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly kind: 'command' | 'theme';
}

const LOADERS = {
  languages: () => loadAdditionalLanguages().then(() => builtinExtraLanguagesModule),
  'raw-html': () => import('../core/plugins/raw-html.ts').then(module => module.builtinRawHtmlModule),
  focus: () => import('../core/plugins/focus-view.ts').then(module => module.builtinFocusModule),
  theme: () => import('../core/plugins/official-theme.ts').then(module => module.builtinSampleThemeModule),
};
type LazyComponent = keyof typeof LOADERS;
const DARK_THEME: ThemeContribution = {
  id: 'core.dark', name: '深色',
  tokens: {
    surface: '#1b211f', text: '#e5ece8', mutedText: '#a8b7ae', accent: '#86ceae',
    border: '#3a4942', codeSurface: '#26322d', fontFamily: 'system-ui, sans-serif', readingWidth: '70ch',
  },
};
type ThemePackage = ThemePlugin;
const COMPANION_MODES = { dynamic: '动态', static: '静态', off: '关闭' } as const;

function companionMode(value: unknown): ThemeCompanionMode {
  return value === 'static' || value === 'off' ? value : 'dynamic';
}

interface Preferences {
  languages: boolean;
  rawHtml: boolean;
  presentation: boolean;
  formats: ExportFormat[];
  theme: string;
  companionMode: ThemeCompanionMode;
  documentFontSize: DocumentFontSize;
  defaultViewMode: DefaultViewMode;
  outlineExpanded: boolean;
  packages: ThemePackage[];
  disabledThemes: string[];
}

const DEFAULTS: Preferences = {
  languages: true, rawHtml: false, presentation: true,
  formats: [...FORMATS], theme: 'core.light', companionMode: 'dynamic', documentFontSize: 100,
  defaultViewMode: 'split', outlineExpanded: true, packages: [], disabledThemes: [],
};

function documentFontSize(value: unknown): DocumentFontSize {
  return DOCUMENT_FONT_SIZES.find(size => size === value) ?? DEFAULTS.documentFontSize;
}

function defaultViewMode(value: unknown): DefaultViewMode {
  return value === 'source' || value === 'preview' ? value : DEFAULTS.defaultViewMode;
}

function readPreferences(): Preferences {
  try {
    const stored = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') as Partial<Preferences> | null;
    if (!stored || typeof stored !== 'object') return DEFAULTS;
    const packages: ThemePackage[] = [];
    if (Array.isArray(stored.packages)) {
      for (const candidate of stored.packages.slice(0, 40)) {
        try { packages.push(validateThemePlugin(candidate)); } catch { /* Corrupt entries stay disabled. */ }
      }
    }
    return {
      languages: stored.languages !== false,
      rawHtml: stored.rawHtml === true,
      presentation: stored.presentation !== false,
      formats: Array.isArray(stored.formats) ? FORMATS.filter(format => stored.formats?.includes(format)) : [...FORMATS],
      theme: typeof stored.theme === 'string' ? stored.theme : DEFAULTS.theme,
      companionMode: companionMode(stored.companionMode),
      documentFontSize: documentFontSize(stored.documentFontSize),
      defaultViewMode: defaultViewMode(stored.defaultViewMode),
      outlineExpanded: stored.outlineExpanded !== false,
      packages,
      disabledThemes: Array.isArray(stored.disabledThemes) ? stored.disabledThemes.filter(value => typeof value === 'string') : [],
    };
  } catch {
    return DEFAULTS;
  }
}

function isNewerVersion(candidate: string, installed: string): boolean {
  const [major, minor, patch] = candidate.split('.').map(Number);
  const [oldMajor, oldMinor, oldPatch] = installed.split('.').map(Number);
  return major > oldMajor || major === oldMajor && (minor > oldMinor || minor === oldMinor && patch > oldPatch);
}

// Theme preferences live in localStorage while the atlas is stored in IndexedDB.
// Serialize multiple application windows across the asynchronous asset write.
async function changeThemePackage<T>(change: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return change();
  return await navigator.locks.request('extendown-theme-packages', change);
}

export function useExtensions() {
  const [preferences, setPreferences] = useState(readPreferences);
  const [componentSnapshot, setComponentSnapshot] = useState<OfficialComponentSnapshot | null | undefined>(
    () => isTauri() ? undefined : null,
  );
  const [loaded, setLoaded] = useState<Partial<Record<LazyComponent, PluginModule>>>({});
  const [extensionError, setExtensionError] = useState('');
  const components = useMemo<Set<Component>>(() => {
    if (componentSnapshot === null) return new Set(FULL_COMPONENTS);
    if (!componentSnapshot) return new Set(NO_COMPONENTS);
    const installed = componentSnapshot.installed.filter((id): id is Component =>
      COMPONENTS.some(component => component === id));
    return new Set(installed);
  }, [componentSnapshot]);
  const pendingComponents = useMemo(() => new Set(componentSnapshot?.pending), [componentSnapshot]);
  const officialThemeEnabled = !preferences.disabledThemes.includes(OFFICIAL_THEME_ID);
  function acceptComponentSnapshot(snapshot: OfficialComponentSnapshot | null) {
    setComponentSnapshot(previous => previous && (!snapshot || previous.revision >= snapshot.revision) ? previous : snapshot);
  }

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const subscription = listen<OfficialComponentSnapshot>('official-components-changed', ({ payload }) => {
      if (active) acceptComponentSnapshot(payload);
    }).catch(() => undefined);
    void subscription.then(async () => {
      const result = await invoke<OfficialComponentSnapshot | null>('installed_components');
      if (!active) return;
      acceptComponentSnapshot(result);
    }).catch(() => {
      if (active) setExtensionError('无法读取桌面版已安装组件。');
    });
    return () => {
      active = false;
      void subscription.then(unlisten => unlisten?.());
    };
  }, []);

  async function changeComponent(id: Component, action: OfficialAction) {
    acceptComponentSnapshot(await invoke<OfficialComponentSnapshot>(OFFICIAL_COMMANDS[action], { componentId: id }));
    setExtensionError('');
  }

  useEffect(() => {
    let active = true;
    const desired: Readonly<Record<LazyComponent, boolean>> = {
      languages: preferences.languages,
      'raw-html': preferences.rawHtml,
      focus: preferences.presentation,
      theme: officialThemeEnabled,
    };
    for (const key of Object.keys(LOADERS) as LazyComponent[]) {
      if (!components.has(key) || !desired[key] || loaded[key]) continue;
      void LOADERS[key]().then(module => {
        if (active) setLoaded(previous => ({ ...previous, [key]: module }));
      }, () => {
        if (active) setExtensionError('无法加载部分扩展。请重新安装对应组件。');
      });
    }
    return () => { active = false; };
  }, [components, preferences.languages, preferences.rawHtml, preferences.presentation, officialThemeEnabled, loaded]);
  useEffect(() => {
    function refresh(event: StorageEvent) {
      if (event.key === STORE_KEY) setPreferences(readPreferences());
    }
    window.addEventListener('storage', refresh);
    return () => window.removeEventListener('storage', refresh);
  }, []);

  function update(change: (current: Preferences) => Preferences) {
    const next = change(readPreferences());
    localStorage.setItem(STORE_KEY, JSON.stringify(next));
    setPreferences(next);
  }

  const registry = useMemo(() => {
    const registry = new PluginRegistry();
    if (components.has('languages') && preferences.languages && loaded.languages) registry.activate(loaded.languages);
    if (components.has('raw-html') && preferences.rawHtml && loaded['raw-html']) registry.activate(loaded['raw-html']);
    if (components.has('focus') && preferences.presentation && loaded.focus) registry.activate(loaded.focus);
    for (const format of preferences.formats) {
      if (components.has(componentForFormat(format))) registry.activate(builtinExporterModules[format]);
    }
    if (components.has('theme') && officialThemeEnabled && loaded.theme) registry.activate(loaded.theme);
    for (const item of preferences.packages) {
      if (!preferences.disabledThemes.includes(item.manifest.id)) registry.activate(createThemeModule(item));
    }
    return registry;
  }, [preferences, components, loaded, officialThemeEnabled]);

  const { themes, markdown, formats, focusAvailable } = useMemo(() => {
    const exporters = new Set(registry.list('exporter').map(item => item.format));
    return {
      themes: registry.list('theme'),
      markdown: registry.list('markdown'),
      formats: FORMATS.filter(format => exporters.has(format)),
      focusAvailable: registry.list('render-mode').some(item => item.id === 'org.extendown.view.focus'),
    };
  }, [registry]);
  const selectedTheme = preferences.theme === DARK_THEME.id ? DARK_THEME : themes.find(theme => theme.id === preferences.theme);
  const selectedPackage = selectedTheme && preferences.packages.find(item => item.theme.id === selectedTheme.id);
  const mascot = selectedPackage?.mascot;
  const mascotId = selectedPackage?.manifest.id;
  const mascotVersion = selectedPackage?.manifest.version;
  const companionOff = preferences.companionMode === 'off';
  const [atlas, setAtlas] = useState<{ id: string; version: string; url: string }>();
  useEffect(() => {
    if (!mascot || !mascotId || !mascotVersion || companionOff) return;
    let active = true;
    let url: string | undefined;
    void getMascotAtlas(mascotId, mascotVersion, mascot).then(bytes => {
      if (!active || !bytes) return;
      url = URL.createObjectURL(new Blob([bytes], { type: 'image/webp' }));
      setAtlas({ id: mascotId, version: mascotVersion, url });
    }).catch(() => {});
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
      setAtlas(undefined);
    };
  }, [mascotId, mascotVersion, companionOff]);
  const mascotUrl = atlas && atlas.id === mascotId && atlas.version === mascotVersion ? atlas.url : undefined;
  const style = {
    ...(selectedTheme && themeStyle(selectedTheme.tokens)),
    '--document-font-scale': preferences.documentFontSize / 100,
  };

  async function install(item: ThemePackage) {
    if (!item.manifest.id.startsWith('org.') && !item.manifest.id.includes('.')) throw new Error('插件 ID 必须使用命名空间。');
    if (item.manifest.id.startsWith('org.extendown.') || item.theme.id.startsWith('core.')) throw new Error('此插件 ID 由 ExtenDown 保留。');
    const { id, version } = item.manifest;
    const { mascotAtlas, ...metadata } = item;
    await changeThemePackage(async () => {
      const { packages } = readPreferences();
      const existing = packages.find(plugin => plugin.manifest.id === id);
      if (existing && !isNewerVersion(version, existing.manifest.version)) throw new Error('请选择版本更新的主题包。');
      if (!existing && packages.length >= 40) throw new Error('主题包数量已达上限。');
      const probe = new PluginRegistry();
      for (const other of packages) {
        if (other.manifest.id !== id) probe.activate(createThemeModule(other));
      }
      if (!probe.activate(createThemeModule(metadata))) throw new Error(probe.diagnosticsSnapshot().at(-1)?.message ?? '主题无法启用。');
      if (metadata.mascot) {
        if (!mascotAtlas) throw new Error('主题角色缺少图集。');
        const bitmap = await createImageBitmap(new Blob([mascotAtlas], { type: 'image/webp' })).catch(() => null);
        const valid = bitmap?.width === metadata.mascot.atlasWidth && bitmap.height === metadata.mascot.atlasHeight;
        bitmap?.close();
        if (!valid) throw new Error('无法读取主题角色图集。');
        await putMascotAtlas(id, version, mascotAtlas);
      }
      try {
        update(current => ({
          ...current, theme: item.theme.id,
          packages: [...current.packages.filter(plugin => plugin.manifest.id !== id), metadata],
          disabledThemes: current.disabledThemes.filter(disabled => disabled !== id),
        }));
      } catch (error) {
        if (mascotAtlas) await deleteMascotAtlas(id, version).catch(() => {});
        throw error;
      }
      if (existing?.mascot) await deleteMascotAtlas(id, existing.manifest.version).catch(() => {});
    });
  }

  async function removeTheme(id: string) {
    await changeThemePackage(async () => {
      const item = readPreferences().packages.find(plugin => plugin.manifest.id === id);
      update(state => ({
        ...state, theme: state.theme === id ? DEFAULTS.theme : state.theme,
        packages: state.packages.filter(plugin => plugin.manifest.id !== id),
        disabledThemes: state.disabledThemes.filter(disabled => disabled !== id),
      }));
      if (item?.mascot) await deleteMascotAtlas(id, item.manifest.version).catch(() => {});
    });
  }

  return {
    preferences, update, registry, themes, style, dark: selectedTheme?.id === DARK_THEME.id || selectedTheme?.id === 'org.extendown.theme.midnight',
    markdown, formats, focusAvailable, components, pendingComponents, extensionError, componentSnapshot,
    componentsReady: componentSnapshot !== undefined, canManageComponents: componentSnapshot != null,
    install, removeTheme, changeComponent, mascot, mascotUrl,
  };
}

function componentForFormat(format: ExportFormat): Component {
  return format === 'png' || format === 'jpg' ? 'images' : format;
}

type Extensions = ReturnType<typeof useExtensions>;

function officialEnabled(prefs: Preferences, id: Component): boolean {
  if (id === 'focus') return prefs.presentation;
  if (id === 'theme') return !prefs.disabledThemes.includes(OFFICIAL_THEME_ID);
    if (id === 'languages') return prefs.languages;
    if (id === 'raw-html') return prefs.rawHtml;
  return id === 'images' ? prefs.formats.includes('png') || prefs.formats.includes('jpg') : prefs.formats.includes(id);
}

function toggleOfficial(prefs: Preferences, id: Component, enabled: boolean, format?: ExportFormat): Preferences {
  if (id === 'focus') return { ...prefs, presentation: enabled };
  if (id === 'theme') return { ...prefs, disabledThemes: enabled
    ? prefs.disabledThemes.filter(item => item !== OFFICIAL_THEME_ID)
    : [...new Set([...prefs.disabledThemes, OFFICIAL_THEME_ID])] };
  if (id === 'languages') return { ...prefs, languages: enabled };
  if (id === 'raw-html') return { ...prefs, rawHtml: enabled };
  return { ...prefs, formats: FORMATS.filter(item => (format ? item === format : componentForFormat(item) === id)
    ? enabled : prefs.formats.includes(item)) };
}

interface PluginFilter {
  query: string;
  category: 'all' | ComponentCategory;
  state: 'all' | Exclude<ExtensionState, 'loading'>;
}

function Components({ plugins, filter, onChange }: {
  plugins: Extensions;
  filter: PluginFilter;
  onChange: (id: Component, action: OfficialAction) => void;
}) {
  const choices = OFFICIAL_COMPONENTS.map(item => {
    const installed = plugins.components.has(item.id);
    const enabled = officialEnabled(plugins.preferences, item.id);
    const state: ExtensionState = !plugins.componentsReady ? 'loading' : !installed ? 'missing' : enabled ? 'enabled' : 'disabled';
    const pending = plugins.pendingComponents.has(item.id);
    const operation = plugins.componentSnapshot?.operations[item.id];
    const error = plugins.componentSnapshot?.errors[item.id];
    let status: string = EXTENSION_STATE_LABELS[state];
    if (operation?.action === 'install') status = operation.running ? '正在下载' : '等待下载';
    else if (operation?.action === 'uninstall') status = operation.running ? '正在卸载' : '等待卸载';
    else if (installed) status = '已安装 · ' + status;
    else if (pending) status = '需重新下载';
    return { ...item, installed, enabled, state, pending, status, operation, error };
  }).filter(item => (filter.category === 'all' || item.category === filter.category) &&
    (filter.state === 'all' || filter.state === item.state) &&
    matchesComponent(filter.query, item.name, item.aliases, item.id, item.description));

  return <>
    {Object.entries(COMPONENT_CATEGORIES).map(([category, name]) => {
      const items = choices.filter(item => item.category === category);
      return items.length > 0 && <fieldset className="component-options" key={category}>
        <legend>{name}</legend>
        {items.map(item => <div className="component-choice" key={item.id}>
          <div className="component-details">
            <strong>{item.name}</strong>
            <small role="status">{item.status}{item.installed && plugins.componentSnapshot
              ? ' · v' + plugins.componentSnapshot.version : ''}</small>
            <small>{item.description}</small>
            {item.error && <small className="error" role="alert">{item.error}</small>}
            {item.installed && <div className="component-toggles">
              {item.id === 'images' ? (['png', 'jpg'] as const).map(format =>
                <label key={format}><input type="checkbox" checked={plugins.preferences.formats.includes(format)}
                  onChange={event => {
                    const enabled = event.target.checked;
                    plugins.update(state => toggleOfficial(state, item.id, enabled, format));
                  }} /> {format.toUpperCase()}</label>)
                : <label><input type="checkbox" checked={item.enabled} aria-label={'启用 ' + item.name}
                  onChange={event => {
                    const enabled = event.target.checked;
                    plugins.update(state => toggleOfficial(state, item.id, enabled));
                  }} /> 启用</label>}
            </div>}
          </div>
          {plugins.canManageComponents && <div className="component-actions">
            {!item.installed && !item.operation && <button type="button" className="setting-action"
              aria-label={(item.pending || item.error ? '重试安装 ' : '下载并安装 ') + item.name}
              onClick={() => onChange(item.id, 'install')}>
              {item.pending || item.error ? '重试安装' : '下载并安装'}
            </button>}
            {!item.installed && item.operation?.action === 'install' &&
              <button type="button" className="setting-action" aria-label={'取消安装 ' + item.name}
                onClick={() => onChange(item.id, 'cancel')}>取消安装</button>}
            {item.installed && <button type="button" className="setting-action" disabled={!!item.operation}
              aria-label={'卸载 ' + item.name} onClick={() => onChange(item.id, 'uninstall')}>卸载</button>}
          </div>}
        </div>)}
      </fieldset>;
    })}
    {plugins.extensionError && <p className="error" role="alert">{plugins.extensionError}</p>}
  </>;
}

const SETTINGS_TABS = {
  general: '常规', plugins: '插件', shortcuts: '快捷键', drafts: '草稿',
} as const;
export type SettingsTab = keyof typeof SETTINGS_TABS;

export function Settings({ desktop, plugins, scripts, drafts, draftBusy = false, draftError, onRestoreDraft, onDiscardDraft,
  onClose, launchDefaults, shortcuts, commands, onRunPluginCommand, initialTab = 'general', pluginQuery = '' }: {
  desktop: boolean;
  plugins: Extensions;
  scripts: ReturnType<typeof useScriptPlugins>;
  drafts: RecoveryDraft[];
  draftBusy?: boolean;
  draftError?: string;
  onRestoreDraft: (id: string) => Promise<unknown>;
  onDiscardDraft: (id: string) => Promise<void>;
  onClose: () => void;
  launchDefaults: () => Promise<{ supported: boolean; requested: boolean; message: string }>;
  shortcuts: ReturnType<typeof useShortcuts>;
  commands: readonly EditorCommand[];
  onRunPluginCommand: (id: string) => void;
  initialTab?: SettingsTab;
  pluginQuery?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [packageBusy, setPackageBusy] = useState(false);
  const [repositoryPlugins, setRepositoryPlugins] = useState<RepositoryPlugin[]>();
  const [repositoryLoading, setRepositoryLoading] = useState(false);
  const [repositoryError, setRepositoryError] = useState('');
  const [componentError, setComponentError] = useState('');
  const [tab, setTab] = useState(initialTab);
  const [filter, setFilter] = useState<PluginFilter>({ query: pluginQuery, category: 'all', state: 'all' });
  const confirmation = useConfirmation();
  useEffect(() => { dialog.current?.showModal(); }, []);

  async function changeOfficial(id: Component, action: OfficialAction) {
    const name = OFFICIAL_COMPONENTS.find(component => component.id === id)?.name ?? id;
    if (action === 'uninstall' && !await confirmation.confirm({
      title: '卸载组件',
      description: `卸载「${name}」。之后可从插件页重新安装。`,
      confirmLabel: '卸载',
      variant: 'danger',
    })) return;
    const label = action === 'cancel' ? '取消安装' : action === 'install' ? '安装' : '卸载';
    setComponentError('');
    try {
      await plugins.changeComponent(id, action);
    } catch (reason) {
      setComponentError(errorMessage(reason, `无法${label} ${name}。`));
    }
  }

  async function install(buffer: ArrayBuffer | Uint8Array, expected?: RepositoryPlugin) {
    setStatus('');
    setError('');
    try {
      const item = readPluginPackage(buffer);
      if (expected && (item.manifest.id !== expected.id || item.manifest.version !== expected.version ||
        item.manifest.kind !== expected.kind)) throw new Error('插件包与 GitHub 目录中的信息不一致。');
      if ('source' in item) {
        const previous = await getScriptPlugin(item.manifest.id);
        if (previous && !await confirmation.confirm({
          title: '更新插件',
          description: `将「${item.manifest.name}」更新到 ${item.manifest.version}。更新后需重新启用，可从插件列表回滚。`,
          confirmLabel: '更新',
        })) return;
        await installScriptPlugin(item, previous?.current.manifest.version ?? null, previous?.generation);
        setStatus(`已安装 ${item.manifest.name} ${item.manifest.version}。请在列表中启用此版本。`);
      } else {
        await plugins.install(item);
        setStatus('已安装 ' + item.manifest.name);
      }
    } catch (reason) {
      setError(errorMessage(reason, '无法安装插件包。'));
    }
  }

  async function listRepositoryPlugins() {
    setRepositoryLoading(true);
    setRepositoryError('');
    try {
      setRepositoryPlugins(await invoke<RepositoryPlugin[]>('list_repository_plugins'));
    } catch (reason) {
      setRepositoryError(errorMessage(reason, '无法读取 GitHub 插件目录。'));
    } finally {
      setRepositoryLoading(false);
    }
  }

  async function installRepositoryPlugin(item: RepositoryPlugin) {
    setPackageBusy(true);
    setRepositoryError('');
    setError('');
    setStatus('');
    try {
      const bytes = await invoke<number[]>('download_repository_plugin', { id: item.id, version: item.version });
      await install(new Uint8Array(bytes), item);
    } catch (reason) {
      setRepositoryError(errorMessage(reason, '无法从 GitHub 下载插件。'));
    } finally {
      setPackageBusy(false);
    }
  }

  async function choosePlugin() {
    if (!desktop) {
      fileInput.current?.click();
      return;
    }
    setPackageBusy(true);
    try {
      const bytes = await invoke<number[] | null>('open_plugin_package');
      if (bytes) await install(new Uint8Array(bytes).buffer);
    } catch (reason) {
      setError(errorMessage(reason, '无法打开插件文件。'));
    } finally {
      setPackageBusy(false);
    }
  }

  async function changeScript(record: ScriptPluginRecord, action: 'toggle' | 'rollback' | 'remove') {
    const { id, name, version } = record.current.manifest;
    if (action === 'toggle' && !record.enabled) {
      const permissions = permissionDescriptions(record.current);
      if (!await confirmation.confirm({
        title: '启用插件',
        description: <>
          <p>启用「{name}」{version}。</p>
          {permissions.length ? <ul>{permissions.map(permission => <li key={permission}>{permission}</li>)}</ul>
            : <p>此插件不请求文档权限。</p>}
        </>,
        confirmLabel: '启用',
      })) return;
    }
    if (action === 'rollback' && (!record.previous || !await confirmation.confirm({
      title: '回滚插件',
      description: `将「${name}」回滚到 ${record.previous.manifest.version}。回滚后需重新启用。`,
      confirmLabel: '回滚',
    }))) return;
    if (action === 'remove' && !await confirmation.confirm({
      title: '卸载插件',
      description: `卸载「${name}」及其回滚版本。`,
      confirmLabel: '卸载',
      variant: 'danger',
    })) return;
    setPackageBusy(true);
    setError('');
    setStatus('');
    try {
      if (action === 'toggle') {
        await setScriptPluginEnabled(id, version, !record.enabled, record.generation);
        setStatus(record.enabled ? `已停用 ${name}。` : record.current.manifest.contributes.length > 0
          ? `已启用 ${name}。可在下方点击命令名称运行。`
          : `已启用 ${name}。选中文字时会显示正文格式工具栏。`);
      } else if (action === 'rollback' && record.previous) {
        await rollbackScriptPlugin(id, version, record.previous.manifest.version, record.generation);
        setStatus(`已回滚 ${name}。请在列表中启用该版本。`);
      } else if (action === 'remove') {
        await uninstallScriptPlugin(id, version, record.generation);
        setStatus(`已卸载 ${name}。`);
      }
    } catch (reason) {
      setError(errorMessage(reason, '无法更新插件状态。'));
    } finally {
      setPackageBusy(false);
    }
  }

  async function removeCorruptScript(key: IDBValidKey) {
    const name = typeof key === 'string' ? key : '未知插件';
    if (!await confirmation.confirm({
      title: '移除损坏的插件记录',
      description: `移除「${name}」的本地记录。之后可安装插件包来恢复使用。`,
      confirmLabel: '移除记录',
      variant: 'danger',
    })) return;
    setPackageBusy(true);
    setError('');
    setStatus('');
    try {
      await removeInvalidScriptPlugin(key);
      setStatus(`已移除损坏的插件记录「${name}」。`);
    } catch (reason) {
      setError(errorMessage(reason, '无法移除损坏的插件记录。'));
    } finally {
      setPackageBusy(false);
    }
  }

  async function defaults() {
    setError('');
    try { setStatus((await launchDefaults()).message); }
    catch (reason) { setError(errorMessage(reason, '无法打开系统默认应用设置。')); }
  }

  function toggleTheme(id: string, enabled: boolean) {
    plugins.update(state => ({
      ...state,
      disabledThemes: enabled ? state.disabledThemes.filter(item => item !== id) : [...state.disabledThemes, id],
    }));
  }

  async function removeTheme(id: string) {
    setPackageBusy(true);
    try { await plugins.removeTheme(id); }
    catch (reason) { setError(errorMessage(reason, '无法卸载主题。')); }
    finally { setPackageBusy(false); }
  }

  async function discardDraft(draft: RecoveryDraft) {
    if (draftBusy || !await confirmation.confirm({
      title: '移除恢复草稿',
      description: `移除「${draft.name}」的恢复草稿。草稿里的未保存更改会丢失。`,
      confirmLabel: '移除草稿',
      variant: 'danger',
    })) return;
    await onDiscardDraft(draft.id);
  }

  const selectedTheme = [DARK_THEME, ...plugins.themes].some(theme => theme.id === plugins.preferences.theme)
    ? plugins.preferences.theme : 'core.light';
  const catalogThemes = new Map(repositoryPlugins?.filter(item => item.kind === 'theme').map(item => [item.id, item]));
  const catalogCommands = new Map(repositoryPlugins?.filter(item => item.kind === 'command').map(item => [item.id, item]));
  const visibleThemes = plugins.preferences.packages.filter(item =>
    (filter.category === 'all' || filter.category === 'appearance') &&
    (filter.state === 'all' || filter.state === (plugins.preferences.disabledThemes.includes(item.manifest.id) ? 'disabled' : 'enabled')) &&
    matchesComponent(filter.query, item.manifest.name, item.manifest.id,
      catalogThemes.get(item.manifest.id)?.description ?? '', '主题 theme'));
  const visibleScripts = scripts.records.filter(record =>
    (filter.category === 'all' || filter.category === 'command') &&
    (filter.state === 'all' || filter.state === (record.enabled ? 'enabled' : 'disabled')) &&
    matchesComponent(filter.query, record.current.manifest.name, record.current.manifest.id,
      catalogCommands.get(record.current.manifest.id)?.description ?? '', ...record.current.manifest.contributes));
  const visibleRepositoryPlugins = repositoryPlugins?.filter(item => {
    const installed = item.kind === 'command'
      ? scripts.records.some(record => record.current.manifest.id === item.id)
      : plugins.preferences.packages.some(pkg => pkg.manifest.id === item.id);
    return !installed &&
      (filter.category === 'all' || filter.category === (item.kind === 'command' ? 'command' : 'appearance')) &&
      (filter.state === 'all' || filter.state === 'missing') &&
      matchesComponent(filter.query, item.name, item.description, item.id);
  });

  function updateRepositoryPlugin(candidate: RepositoryPlugin | undefined, localVersion: string) {
    return candidate && isNewerVersion(candidate.version, localVersion) &&
      <button type="button" className="setting-action" disabled={packageBusy || repositoryLoading}
        aria-label={`下载并更新 ${candidate.name}`} onClick={() => void installRepositoryPlugin(candidate)}>
        下载并更新
      </button>;
  }

  return <>
  <dialog className="settings-modal" ref={dialog} aria-labelledby="settings-title" onClose={onClose}>
    <div className="modal-head"><h2 id="settings-title">设置</h2>
      <button type="button" aria-label="关闭设置" onClick={() => dialog.current?.close()}>×</button>
    </div>
    <div className="settings-tabs" role="group" aria-label="设置类别">
      {(Object.entries(SETTINGS_TABS) as [SettingsTab, string][]).map(([value, label]) =>
        <button key={value} type="button" aria-pressed={tab === value} onClick={() => setTab(value)}>{label}</button>)}
    </div>
    {tab === 'general' ? <>
      <section className="settings-section">
        <label className="setting-field">外观<select value={selectedTheme} onChange={event => {
          const theme = event.target.value;
          plugins.update(state => ({ ...state, theme }));
        }}>
          <option value="core.light">浅色</option>
          {[DARK_THEME, ...plugins.themes].map(theme => <option key={theme.id} value={theme.id}>{theme.name}</option>)}
        </select></label>
        {plugins.mascot && <label className="setting-field">主题角色<select value={plugins.preferences.companionMode} onChange={event => {
          const mode = companionMode(event.target.value);
          plugins.update(state => ({ ...state, companionMode: mode }));
        }}>
          {Object.entries(COMPANION_MODES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>}
        <label className="setting-field">文档字号<select value={plugins.preferences.documentFontSize} onChange={event => {
          const size = documentFontSize(Number(event.target.value));
          plugins.update(state => ({ ...state, documentFontSize: size }));
        }}>
          {DOCUMENT_FONT_SIZES.map(size => <option key={size} value={size}>{size}%</option>)}
        </select></label>
      </section>
      <section className="settings-section">
        <h3>启动时显示</h3>
        <label className="setting-field">默认显示模式<select value={plugins.preferences.defaultViewMode} onChange={event => {
          const mode = defaultViewMode(event.target.value);
          plugins.update(state => ({ ...state, defaultViewMode: mode }));
        }}>
          {Object.entries(DEFAULT_VIEW_MODES).map(([value, label]) =>
            <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label className="setting-field">默认文档目录<select value={plugins.preferences.outlineExpanded ? 'expanded' : 'collapsed'}
          onChange={event => plugins.update(state => ({ ...state, outlineExpanded: event.target.value === 'expanded' }))}>
          <option value="expanded">展开</option>
          <option value="collapsed">收起</option>
        </select></label>
        <p>设置将在新窗口启动时生效，不会改变当前窗口的显示状态。</p>
      </section>
      <section className="settings-section">
        <h3>默认应用</h3>
        <p>安装 ExtenDown 后，可在 Windows“默认应用”中搜索 .md 或 .markdown，并选择要使用的程序。</p>
        {desktop && <button className="setting-action" type="button" onClick={defaults}>选择 .md 默认应用</button>}
      </section>
      <UpdateSettings desktop={desktop} />
    </> : tab === 'drafts' ? <section className="settings-section draft-settings" aria-labelledby="draft-settings-title"
      aria-busy={draftBusy || undefined}>
      <h3 id="draft-settings-title">恢复草稿</h3>
      {draftError && <p role="alert" className="draft-settings-error">{draftError}</p>}
      {drafts.length > 0 ? <ul className="draft-list">
        {drafts.map(draft => <li key={draft.id} className="draft-row">
          <div className="draft-file">
            <strong title={draft.name}>{draft.name}</strong>
            <small title={draft.path ?? undefined}>{draft.path ?? '未关联文件'}</small>
          </div>
          <div className="draft-actions">
            <button type="button" className="setting-action" disabled={draftBusy}
              aria-label={`恢复 ${draft.name}`} onClick={() => void onRestoreDraft(draft.id)}>恢复</button>
            <button type="button" className="setting-action draft-remove" disabled={draftBusy}
              aria-label={`移除 ${draft.name}`} onClick={() => void discardDraft(draft)}>移除</button>
          </div>
        </li>)}
      </ul> : <p>{desktop ? '暂无可恢复的草稿。' : '桌面版支持恢复草稿。'}</p>}
    </section> : tab === 'shortcuts' ? <section className="settings-section">
      <ShortcutSettings shortcuts={shortcuts} commands={commands} />
    </section> : <section className="settings-section">
      <div className="plugin-filters">
        <input aria-label="搜索插件" placeholder="搜索插件，如「流程图」" value={filter.query}
          onChange={event => setFilter({ ...filter, query: event.target.value })} />
        <select aria-label="插件分类" value={filter.category}
          onChange={event => setFilter({ ...filter, category: event.target.value as PluginFilter['category'] })}>
          <option value="all">全部分类</option>
          {Object.entries(COMPONENT_CATEGORIES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <select aria-label="插件状态" value={filter.state}
          onChange={event => setFilter({ ...filter, state: event.target.value as PluginFilter['state'] })}>
          <option value="all">全部状态</option>
          {(['enabled', 'disabled', 'missing'] as const).map(state => <option key={state} value={state}>{EXTENSION_STATE_LABELS[state]}</option>)}
        </select>
      </div>
      {componentError && <p role="alert" className="error">{componentError}</p>}
      <Components plugins={plugins} filter={filter}
        onChange={(id, action) => void changeOfficial(id, action)} />
      {desktop && <div className="repository-plugins">
        <div className="setting-field">
          <h3>GitHub 插件目录</h3>
          <button type="button" className="setting-action" disabled={repositoryLoading || packageBusy}
            onClick={() => void listRepositoryPlugins()}>
            {repositoryLoading ? '正在读取…' : repositoryPlugins ? '刷新目录' : '查看插件'}
          </button>
        </div>
        {repositoryError && <div className="error" role="alert">{repositoryError}</div>}
        {visibleRepositoryPlugins?.length === 0 && visibleThemes.length === 0 && visibleScripts.length === 0 &&
          !repositoryLoading && !repositoryError &&
          <p role="status">没有符合筛选条件的插件。</p>}
        {visibleRepositoryPlugins?.map(item => <div className="script-plugin" key={item.id}>
          <strong>{item.name}</strong>
          <small>{item.kind === 'command' ? '命令' : '主题'} · 未安装 · GitHub v{item.version}</small>
          <small>{item.description}</small>
          <div className="component-actions">
            <button type="button" className="setting-action" disabled={packageBusy || repositoryLoading}
              aria-label={`下载并安装 ${item.name}`} onClick={() => void installRepositoryPlugin(item)}>下载并安装</button>
          </div>
        </div>)}
      </div>}
      {visibleThemes.map(item => {
        const { id, name, version } = item.manifest;
        const candidate = catalogThemes.get(id);
        const enabled = !plugins.preferences.disabledThemes.includes(id);
        return <div className="script-plugin" key={id}>
          <strong>{name}</strong>
          <small>主题 · 已安装 v{version} · {enabled ? '已启用' : '已停用'}
            {candidate ? ' · GitHub v' + candidate.version : ''}</small>
          {candidate && <small>{candidate.description}</small>}
          <div className="dialog-actions">
            <label><input type="checkbox" checked={enabled} aria-label={'启用 ' + name}
              onChange={event => toggleTheme(id, event.target.checked)} /> 启用</label>
            {updateRepositoryPlugin(candidate, version)}
            <button type="button" className="setting-action" disabled={packageBusy} onClick={() => removeTheme(id)}>卸载</button>
          </div>
        </div>;
      })}
      {scripts.error && <p role="alert" className="error">{scripts.error}</p>}
      {scripts.invalidKeys.map((key, index) => {
        const name = typeof key === 'string' ? key : '未知插件';
        return <div className="script-plugin" key={`invalid-plugin-${index}`}>
          <strong>{name}</strong>
          <small role="status">命令插件 · 记录损坏</small>
          <button type="button" className="setting-action" disabled={packageBusy}
            aria-label={`移除损坏记录 ${name}`} onClick={() => void removeCorruptScript(key)}>移除损坏记录</button>
        </div>;
      })}
      {visibleScripts.map(record => {
        const { id, name, version } = record.current.manifest;
        const candidate = catalogCommands.get(id);
        const permissions = permissionDescriptions(record.current);
        return <div className="script-plugin" key={id}>
          <strong>{name}</strong>
          <small>命令 · 已安装 v{version} · {record.enabled ? '已启用' : '已停用'}
            {candidate ? ' · GitHub v' + candidate.version : ''}</small>
          {candidate && <small>{candidate.description}</small>}
          <small>{permissions.length ? permissions.join('、') : '无文档权限'}</small>
          {record.current.manifest.contributes.length > 0
            ? <small>点击命令可直接运行。文档变更会先列出建议供你审阅。</small>
            : <small>启用后，选中文字时会显示正文格式工具栏。</small>}
          {record.current.manifest.contributes.length > 0 && <div className="plugin-command-actions" aria-label={name + ' 命令'}>
            {record.current.manifest.contributes.map(commandId => {
              const label = record.current.manifest.commandLabels?.[commandId] ?? commandId;
              return <button key={commandId} type="button" className="setting-action"
                disabled={!record.enabled || packageBusy} onClick={() => onRunPluginCommand(commandId)}>
                {label}
              </button>;
            })}
          </div>}
          <div className="dialog-actions">
            {updateRepositoryPlugin(candidate, version)}
            <button type="button" className="setting-action" disabled={packageBusy} onClick={() => void changeScript(record, 'toggle')}>
              {record.enabled ? '停用' : '启用'}
            </button>
            {record.previous && <button type="button" className="setting-action" disabled={packageBusy}
              onClick={() => void changeScript(record, 'rollback')}>回滚</button>}
            <button type="button" className="setting-action" disabled={packageBusy}
              onClick={() => void changeScript(record, 'remove')}>卸载</button>
          </div>
        </div>;
      })}
      <button type="button" className="setting-action" disabled={packageBusy} onClick={choosePlugin}>安装插件文件</button>
      <input ref={fileInput} type="file" accept=".edplugin" hidden onChange={async event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) return;
        if (file.size > MAX_PLUGIN_PACKAGE_BYTES) {
          setError('插件包不能超过 512 KiB。');
          return;
        }
        setPackageBusy(true);
        try { await install(await file.arrayBuffer()); }
        catch (reason) { setError(errorMessage(reason, '无法读取插件文件。')); }
        finally { setPackageBusy(false); }
      }} />
    </section>}
    {tab !== 'drafts' && (status || error) && <div className="settings-section">
      {status && <p role="status">{status}</p>}
      {error && <p role="alert" className="error">{error}</p>}
    </div>}
  </dialog>
  {confirmation.dialog}
  </>;
}
