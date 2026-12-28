import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, Notification, powerMonitor, protocol, safeStorage, screen, session, shell, WebContentsView, type MenuItemConstructorOptions, type Session } from 'electron';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { Engine, Offline, wipe, type Account, type Fetch, type Status } from './engine.ts';
import { cleanServer, parsePairing, PairingError, signIn, verify } from './pairing.ts';
import { LocalApi } from './local.ts';
import { Store } from './store.ts';
import { Screens } from './ui.ts';

const SCHEME = 'orca-app';
const NOTE = `${SCHEME}://note`;
const PANEL = `${SCHEME}://panel`;
const RELEASES = 'https://api.github.com/repos/adminphmedia/ORCA-NOTE/releases?per_page=30';
const STRIP = 34;
/** Only documents and media open directly; anything that could run is saved instead. */
const OPENABLE = /^\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|txt|csv|md|png|jpe?g|gif|webp|bmp|heic|tiff?|mp3|m4a|wav|ogg|flac|mp4|mov|webm|avi|mkv|epub|pages|numbers|key)$/i;

protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } }]);
app.setName('ORCA NOTE');
// The app talks only to the user's server (and asks GitHub for a new version).
app.commandLine.appendSwitch('disable-component-update');
if (process.env.ORCA_NOTE_DATA) app.setPath('userData', process.env.ORCA_NOTE_DATA);
if (process.platform === 'win32') app.setAppUserModelId('cz.orcanote.desktop');
if (!app.requestSingleInstanceLock()) app.exit();
if (app.isPackaged || process.platform !== 'linux') app.setAsDefaultProtocolClient('orcanote');

const data = () => join(app.getPath('userData'), 'data');
const settingsFile = () => join(app.getPath('userData'), 'okno.json');
const accountFile = () => join(app.getPath('userData'), 'ucet.bin');
interface Settings { bounds?: Electron.Rectangle; maximized?: boolean; zoom?: number }
let settings: Settings = {};
const saveSettings = (change: Settings) => { settings = { ...settings, ...change }; writeFileSync(settingsFile(), JSON.stringify(settings)); };

let win: BrowserWindow | undefined;
let web: WebContentsView | undefined;
let panel: BrowserWindow | undefined;
let engine: Engine | undefined;
let screens: Screens;
let web_session: Session;
let link: Session;
let status: Status | undefined;
let account: Account | undefined;
let pairing: { server: string; login: string; password_ok: boolean; name: string; email: string } | undefined;
let offered: { server?: string; code?: string } = {};
let notice = '';
let release: { version: string; url: string } | undefined;
let quitting = false;

const serverFetch: Fetch = (url, init) => link.fetch(url, init as RequestInit);

// ---------------------------------------------------------------- account
async function readAccount(): Promise<Account | undefined> {
  if (!existsSync(accountFile())) return undefined;
  const raw = readFileSync(accountFile());
  if (process.env.ORCA_NOTE_PLAIN) return JSON.parse(raw.toString()) as Account;
  return JSON.parse((await safeStorage.decryptStringAsync(raw)).result) as Account;
}
async function saveAccount(a: Account): Promise<void> {
  const text = JSON.stringify(a);
  // The key never lands on the disk readable. The variable exists only for tests without a keychain.
  if (process.env.ORCA_NOTE_PLAIN) return writeFileSync(accountFile(), text, { mode: 0o600 });
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new PairingError('Systémová klíčenka není dostupná, přihlášení nejde bezpečně uložit.');
  writeFileSync(accountFile(), await safeStorage.encryptStringAsync(text), { mode: 0o600 });
}

function startEngine(a: Account): void {
  account = a;
  mkdirSync(data(), { recursive: true });
  engine = new Engine({
    dir: data(), account: a, fetch: serverFetch,
    hooks: {
      status: (s) => { const before = status; status = s; showStatus(); if (s.state === 'online' && before?.state !== 'online') void refreshScreens(); },
      signedOut: (reason) => void signedOut(reason),
      conflict: (title) => notify('Poznámka má dvě verze', `„${title || 'Bez názvu'}“ mezitím upravil někdo jiný. Tvoje verze je uložená vedle jako samostatná poznámka.`),
      notification: (n) => notify(String(n.title), String(n.body ?? ''), n.object_id ? `/polozka/${n.object_id}` : '/oznameni'),
    },
  });
  status = engine.status();
  engine.start();
}
async function stopEngine(): Promise<void> {
  const e = engine;
  engine = undefined;
  status = undefined;
  await e?.close();
}
/** `revoked` erases the data as the server asked, `expired` keeps unsent changes for a new pairing. */
async function signedOut(reason: 'revoked' | 'expired' | 'left'): Promise<void> {
  await stopEngine();
  panel?.close();
  notice = reason === 'revoked' ? 'Tento počítač byl na webu odpojen. Data ORCA NOTE se z něj smazala.' : reason === 'expired' ? 'Přihlášení tohoto počítače už neplatí. Spáruj ho znovu, uložená data i neodeslané změny zůstaly.' : '';
  if (reason !== 'expired') await forget();
  rmSync(accountFile(), { force: true });
  account = undefined;
  closeWeb();
  showMain();
}
async function forget(): Promise<void> {
  wipe(data());
  await web_session.clearStorageData();
}

let refreshing = false;
/** Takes over new screens after the server was updated. They show at the next start or reload. */
async function refreshScreens(): Promise<void> {
  if (refreshing || !account) return;
  refreshing = true;
  try {
    const first = !screens.ready;
    if (await screens.update(account.server, serverFetch) && first) showMain();
  } catch (err) {
    console.error('Obrazovky:', (err as Error).message);
  } finally {
    refreshing = false;
  }
}

// ---------------------------------------------------------------- windows
function showMain(): void {
  if (!win) createWindow();
  const paired = !!engine && screens.ready;
  if (!paired) { void win!.loadURL(`${PANEL}/index.html?${engine ? 'stahovani' : 'sparovani'}`); return; }
  if (web) return;
  void win!.loadURL(`${PANEL}/index.html?pruh`);
  web = new WebContentsView({ webPreferences: { session: web_session, sandbox: true, contextIsolation: true, nodeIntegration: false, plugins: true, spellcheck: process.platform === 'darwin' } });
  const page = web.webContents;
  guard(page, NOTE);
  page.on('context-menu', (_e, p) => contextMenu(page, p));
  page.on('did-finish-load', () => { if (settings.zoom) page.setZoomLevel(settings.zoom); });
  page.on('zoom-changed', (_e, direction) => zoom(direction === 'in' ? 0.5 : -0.5));
  page.on('render-process-gone', () => page.reload());
  win!.contentView.addChildView(web);
  layout();
  void page.loadURL(`${NOTE}/`);
  page.focus();
}
function closeWeb(): void {
  if (!web) return;
  win?.contentView.removeChildView(web);
  web.webContents.close();
  web = undefined;
}

/** Closing first lets the open note save its last words. */
function leaveWeb(then: () => void): void {
  const page = web?.webContents;
  if (!page) return then();
  let tries = 0;
  page.on('will-prevent-unload', (e) => {
    if (++tries < 3) { setTimeout(() => page.close({ waitForBeforeUnload: true }), 1200); return; }
    const answer = dialog.showMessageBoxSync(win!, { type: 'warning', buttons: ['Zůstat', 'Zavřít bez uložení'], defaultId: 0, cancelId: 0, message: 'Poslední změny v poznámce se nepodařilo uložit.', detail: 'Zkus to v poznámce tlačítkem Uložit znovu.' });
    if (answer === 1) e.preventDefault();
    else { page.removeAllListeners('will-prevent-unload'); page.removeAllListeners('destroyed'); leaving = false; quitting = false; }
  });
  page.once('destroyed', () => { web = undefined; then(); });
  page.close({ waitForBeforeUnload: true });
}
let leaving = false;

function createWindow(): void {
  const area = settings.bounds && screen.getDisplayMatching(settings.bounds).workArea;
  const visible = area && settings.bounds!.x < area.x + area.width - 100 && settings.bounds!.y < area.y + area.height - 100 && settings.bounds!.x + settings.bounds!.width > area.x + 100;
  win = new BrowserWindow({ width: 1320, height: 860, ...(visible ? settings.bounds : {}), minWidth: 480, minHeight: 480, title: 'ORCA NOTE', show: false, backgroundColor: '#ffffff', webPreferences: panelPreferences() });
  if (settings.maximized) win.maximize();
  const w = win;
  guard(w.webContents, PANEL);
  w.once('ready-to-show', () => w.show());
  w.on('page-title-updated', (e) => e.preventDefault());
  w.on('resize', layout);
  w.on('focus', () => { engine?.kick(); web?.webContents.focus(); });
  w.on('close', (e) => {
    saveSettings({ bounds: w.getNormalBounds(), maximized: w.isMaximized() });
    if (!web) return;
    e.preventDefault();
    if (leaving) return;
    leaving = true;
    leaveWeb(() => { leaving = false; w.destroy(); if (quitting || process.platform !== 'darwin') app.quit(); });
  });
  w.on('closed', () => { win = undefined; web = undefined; });
}
const panelPreferences = () => ({ spellcheck: false, preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false });

function layout(): void {
  if (!win || !web) return;
  const { width, height } = win.getContentBounds();
  web.setBounds({ x: 0, y: 0, width, height: height - (stripText() ? STRIP : 0) });
}
const plural = (n: number, one: string, few: string, many: string) => `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;
/** One line under the screens, shown only when there is something to know. */
function stripText(): { text: string; tone: string; action?: string } | undefined {
  if (!status) return undefined;
  const waiting = status.waiting ? `${plural(status.waiting, 'změna čeká', 'změny čekají', 'změn čeká')} na odeslání` : '';
  if (status.failed) return { text: `${plural(status.failed, 'změnu', 'změny', 'změn')} server nepřijal.`, tone: 'chyba', action: 'Vyřešit' };
  if (status.state === 'offline') return { text: `Bez připojení k serveru. Můžeš pracovat dál${waiting ? `, ${waiting}` : ''}.`, tone: 'offline', action: 'Zkusit znovu' };
  if (status.progress !== null) return { text: `Stahuji data pro práci bez internetu: ${plural(status.progress, 'položka', 'položky', 'položek')}`, tone: 'info' };
  if (status.state === 'syncing') return { text: `Odesílám změny${waiting ? `, ${waiting}` : ''}.`, tone: 'info' };
  if (release) return { text: `Je připravená nová verze aplikace ${release.version}.`, tone: 'info', action: 'Stáhnout' };
  return undefined;
}
function showStatus(): void {
  layout();
  for (const w of [win, panel]) if (w && !w.isDestroyed()) w.webContents.send('stav', view());
}
const view = () => ({
  strip: stripText() ?? null, status: status ?? null, notice, offered, name: hostname().replace(/\.(local|lan)$/i, ''), version: app.getVersion(),
  account: account && { server: account.server, email: account.email, device_name: account.device_name },
  problems: engine?.problems() ?? [], file_limit: engine?.fileLimit ?? null, files_size: engine?.filesSize() ?? 0,
});

function openPanel(): void {
  if (panel) { panel.focus(); return; }
  panel = new BrowserWindow({ width: 620, height: 680, title: 'ORCA NOTE v tomto počítači', ...(win ? { parent: win } : {}), minimizable: false, maximizable: false, fullscreenable: false, webPreferences: panelPreferences() });
  panel.setMenuBarVisibility(false);
  guard(panel.webContents, PANEL);
  panel.on('page-title-updated', (e) => e.preventDefault());
  panel.on('closed', () => { panel = undefined; });
  void panel.loadURL(`${PANEL}/index.html?nastaveni`);
}

/** A window never leaves its own address; web links open in the user's browser. */
function guard(page: Electron.WebContents, home: string): void {
  const outside = (url: string) => { if (/^(https?|mailto|tel):/i.test(url)) void shell.openExternal(url); };
  page.setWindowOpenHandler(({ url }) => {
    if (home === NOTE && url.startsWith(`${NOTE}/`)) { const id = fileId(url); if (id) void openFile(id); else go(url.slice(NOTE.length)); }
    else outside(url);
    return { action: 'deny' };
  });
  page.on('will-navigate', (e) => { if (!e.url.startsWith(`${home}/`)) { e.preventDefault(); outside(e.url); } });
  page.on('will-attach-webview', (e) => e.preventDefault());
}

function go(path: string): void {
  showMain();
  win?.show();
  const page = web?.webContents;
  // Moving inside the page keeps unsaved text; the router of the screens follows the address.
  if (page?.getURL().startsWith(`${NOTE}/`) && !page.isLoadingMainFrame()) void page.executeJavaScript(`history.pushState(null, '', ${JSON.stringify(path)})`);
  else void page?.loadURL(NOTE + path);
}
function notify(title: string, body: string, path?: string): void {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body });
  if (path) n.on('click', () => go(path));
  n.show();
}

// ---------------------------------------------------------------- files
const fileId = (url: string) => new RegExp(`^${NOTE}/api/v1/files/([\\w-]+)/content`).exec(url)?.[1];
const safeName = (name: string) => name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+|[. ]+$/g, '').slice(-150) || 'soubor';
async function openFile(id: string): Promise<void> {
  try {
    const f = await engine!.fetchFile(id);
    if (!OPENABLE.test(extname(f.filename))) return await saveFile(id);
    const dir = join(app.getPath('temp'), 'orca-note', id);
    mkdirSync(dir, { recursive: true });
    const copy = join(dir, safeName(f.filename));
    copyFileSync(f.path, copy);
    const failed = await shell.openPath(copy);
    if (failed) throw new Error(failed);
  } catch (err) { fileError(err); }
}
async function saveFile(id: string): Promise<void> {
  try {
    const f = await engine!.fetchFile(id);
    const { filePath } = await dialog.showSaveDialog(win!, { defaultPath: join(app.getPath('downloads'), safeName(f.filename)) });
    if (filePath) copyFileSync(f.path, filePath);
  } catch (err) { fileError(err); }
}
const fileError = (err: unknown) => void dialog.showMessageBox(win!, { type: 'error', message: 'Soubor se nepodařilo otevřít.', detail: err instanceof Offline ? 'V tomto počítači zatím není a server není dostupný.' : (err as Error).message });

function contextMenu(page: Electron.WebContents, p: Electron.ContextMenuParams): void {
  const items: MenuItemConstructorOptions[] = [];
  const file = fileId(p.linkURL) ?? fileId(p.srcURL) ?? new RegExp(`^${NOTE}/soubory/([\\w-]+)$`).exec(p.linkURL)?.[1];
  if (file) items.push({ label: 'Otevřít v počítači', click: () => void openFile(file) }, { label: 'Uložit jako…', click: () => void saveFile(file) }, { type: 'separator' });
  if (/^(https?|mailto):/i.test(p.linkURL)) items.push({ label: 'Otevřít odkaz v prohlížeči', click: () => void shell.openExternal(p.linkURL) }, { label: 'Kopírovat adresu odkazu', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
  if (p.mediaType === 'image') items.push({ label: 'Kopírovat obrázek', click: () => page.copyImageAt(p.x, p.y) });
  for (const word of p.dictionarySuggestions.slice(0, 5)) items.push({ label: word, click: () => page.replaceMisspelling(word) });
  if (p.isEditable) items.push({ role: 'cut', label: 'Vyjmout', enabled: p.editFlags.canCut });
  if (p.isEditable || p.selectionText) items.push({ role: 'copy', label: 'Kopírovat', enabled: p.editFlags.canCopy });
  if (p.isEditable) items.push({ role: 'paste', label: 'Vložit', enabled: p.editFlags.canPaste }, { role: 'pasteAndMatchStyle', label: 'Vložit jako prostý text', enabled: p.editFlags.canPaste });
  if (items.length) Menu.buildFromTemplate(items).popup();
}

// ---------------------------------------------------------------- menu
function zoom(step: number): void {
  const page = web?.webContents;
  if (!page) return;
  const level = step ? Math.max(-3, Math.min(5, page.getZoomLevel() + step)) : 0;
  page.setZoomLevel(level);
  saveSettings({ zoom: level });
}
async function newNote(): Promise<void> {
  if (!engine) return;
  const res = await engine.handle('POST', '/notes', { 'content-type': 'application/json' }, new TextEncoder().encode('{}')).catch(() => undefined);
  if (res?.ok) go(`/poznamky/${((await res.json()) as { id: string }).id}`);
  else void dialog.showMessageBox({ type: 'error', message: 'Poznámku se nepodařilo založit.' });
}
async function disconnect(): Promise<void> {
  if (!engine || !account) return;
  const { waiting, failed } = engine.status();
  const lost = waiting + failed;
  const options = { type: 'warning' as const, buttons: ['Zrušit', 'Odpojit a smazat'], defaultId: 0, cancelId: 0, message: 'Odpojit tento počítač od ORCA NOTE?',
    detail: `Z počítače se smažou všechny stažené poznámky a soubory. Na serveru zůstanou.${lost ? `\n\nPozor: ${plural(lost, 'změna ještě nebyla odeslaná', 'změny ještě nebyly odeslané', 'změn ještě nebylo odeslaných')} a ztratí se.` : ''}` };
  const parent = panel ?? win;
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  if (response !== 1 || !account) return;
  await serverFetch(`${account.server}/api/v1/me/devices/${account.device_id}`, { method: 'DELETE', headers: { authorization: `Bearer ${account.token}` }, signal: AbortSignal.timeout(5000) }).catch(() => {});
  await signedOut('left');
}
function buildMenu(): void {
  const mac = process.platform === 'darwin';
  const page = () => web?.webContents;
  const about: MenuItemConstructorOptions[] = [
    { label: 'Nastavení v tomto počítači…', accelerator: 'CmdOrCtrl+,', click: () => { if (engine) openPanel(); } },
  ];
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ label: 'ORCA NOTE', submenu: [{ role: 'about', label: 'O aplikaci ORCA NOTE' }, { type: 'separator' }, ...about, { type: 'separator' }, { role: 'hide', label: 'Skrýt ORCA NOTE' }, { role: 'hideOthers', label: 'Skrýt ostatní' }, { role: 'unhide', label: 'Zobrazit vše' }, { type: 'separator' }, { role: 'quit', label: 'Ukončit ORCA NOTE' }] as MenuItemConstructorOptions[] }] : []),
    { label: 'Soubor', submenu: [
      { label: 'Nová poznámka', accelerator: 'CmdOrCtrl+N', click: () => void newNote() },
      { type: 'separator' },
      { label: 'Tisk…', accelerator: 'CmdOrCtrl+P', click: () => page()?.print() },
      { type: 'separator' },
      ...(mac ? [] : [...about, { type: 'separator' } as MenuItemConstructorOptions]),
      mac ? { role: 'close', label: 'Zavřít okno' } : { role: 'quit', label: 'Konec' },
    ] },
    { label: 'Úpravy', submenu: [{ role: 'undo', label: 'Zpět' }, { role: 'redo', label: 'Znovu' }, { type: 'separator' }, { role: 'cut', label: 'Vyjmout' }, { role: 'copy', label: 'Kopírovat' }, { role: 'paste', label: 'Vložit' }, { role: 'pasteAndMatchStyle', label: 'Vložit jako prostý text' }, { role: 'selectAll', label: 'Vybrat vše' }] },
    { label: 'Zobrazení', submenu: [
      { label: 'Domů', accelerator: 'CmdOrCtrl+1', click: () => go('/') }, { label: 'Poznámky', accelerator: 'CmdOrCtrl+2', click: () => go('/poznamky') }, { label: 'Úkoly', accelerator: 'CmdOrCtrl+3', click: () => go('/ukoly') }, { label: 'Hledat', accelerator: 'CmdOrCtrl+Shift+F', click: () => go('/hledat') },
      { type: 'separator' },
      { label: 'O krok zpět', accelerator: mac ? 'Cmd+[' : 'Alt+Left', click: () => page()?.navigationHistory.goBack() }, { label: 'O krok vpřed', accelerator: mac ? 'Cmd+]' : 'Alt+Right', click: () => page()?.navigationHistory.goForward() },
      { label: 'Načíst znovu', accelerator: 'CmdOrCtrl+R', click: () => { engine?.kick(); page()?.reload(); } },
      { type: 'separator' },
      { label: 'Zvětšit', accelerator: 'CmdOrCtrl+Plus', click: () => zoom(0.5) }, { label: 'Zmenšit', accelerator: 'CmdOrCtrl+-', click: () => zoom(-0.5) }, { label: 'Původní velikost', accelerator: 'CmdOrCtrl+0', click: () => zoom(0) },
      { role: 'togglefullscreen', label: 'Celá obrazovka' },
    ] },
    { label: 'Okno', submenu: [{ role: 'minimize', label: 'Minimalizovat' }, ...(mac ? [{ role: 'front', label: 'Přenést vše dopředu' } as MenuItemConstructorOptions] : [])] },
    { label: 'Nápověda', submenu: [{ label: 'Návody a nové verze', click: () => void shell.openExternal('https://github.com/adminphmedia/ORCA-NOTE') }, ...(mac ? [] : [{ role: 'about', label: 'O aplikaci' } as MenuItemConstructorOptions])] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Tells about a newer installer. The question carries nothing about the user or the server. */
async function checkRelease(): Promise<void> {
  try {
    const res = await net.fetch(RELEASES, { headers: { accept: 'application/vnd.github+json' }, credentials: 'omit' });
    if (!res.ok) return;
    const parts = (v: string) => v.split('.').map(Number);
    const newer = (a: number[], b: number[]) => { const i = a.findIndex((n, k) => n !== b[k]); return i >= 0 && a[i]! > (b[i] ?? 0); };
    for (const r of (await res.json()) as { tag_name: string; html_url: string; draft: boolean; prerelease: boolean }[]) {
      const v = /^desktop-v(\d+\.\d+\.\d+)$/.exec(r.tag_name)?.[1];
      if (v && !r.draft && !r.prerelease && newer(parts(v), parts(release?.version ?? app.getVersion()))) release = { version: v, url: r.html_url };
    }
    if (release) showStatus();
  } catch { /* Without internet there is nothing to report. */ }
}

// ---------------------------------------------------------------- start
function handleLink(url: string): void {
  const p = parsePairing(url);
  if (p) {
    if (engine) void dialog.showMessageBox({ type: 'info', message: 'Tento počítač už je spárovaný.', detail: 'Nejdřív ho odpoj v nabídce Nastavení v tomto počítači.' });
    else { offered = p; showMain(); showStatus(); }
  }
  win?.show();
  win?.focus();
}
const linkIn = (argv: string[]) => argv.find((a) => a.startsWith('orcanote://'));
app.on('second-instance', (_e, argv) => { const url = linkIn(argv); if (url) handleLink(url); else { showMain(); if (win?.isMinimized()) win.restore(); win?.focus(); } });
let early: string | undefined;
app.on('open-url', (e, url) => { e.preventDefault(); if (app.isReady()) handleLink(url); else early = url; });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (app.isReady()) showMain(); });
app.on('before-quit', () => { quitting = true; });
let closed = false;
app.on('will-quit', (e) => {
  rmSync(join(app.getPath('temp'), 'orca-note'), { recursive: true, force: true });
  if (closed || !engine) return;
  e.preventDefault();
  void stopEngine().finally(() => { closed = true; app.quit(); });
});

const PANEL_FILES: Record<string, string> = { '/index.html': 'text/html; charset=utf-8', '/panel.css': 'text/css; charset=utf-8', '/panel.js': 'text/javascript; charset=utf-8', '/logo.svg': 'image/svg+xml' };
function servePanel(req: Request): Response {
  const { host, pathname } = new URL(req.url);
  const type = PANEL_FILES[pathname];
  if (host !== 'panel' || !type) return new Response('', { status: 404 });
  return new Response(readFileSync(resolve(__dirname, '../panel', pathname.slice(1))) as BodyInit, { headers: { 'content-type': type, 'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'none'; base-uri 'none'" } });
}
async function serveNote(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.host !== 'note') return new Response('', { status: 404 });
  if (/^\/[^.]*$/.test(url.pathname) && !url.pathname.startsWith('/api/')) engine?.pageOpened();
  if (!url.pathname.startsWith('/api/')) return screens.serve(url.pathname);
  const path = url.pathname.replace(/^\/api\/v1/, '');
  if (!engine) return Response.error();
  // Signing out in the screens means disconnecting this computer, which must be confirmed.
  if (path === '/auth/logout') { setImmediate(() => void disconnect()); return Response.error(); }
  const body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
  try {
    return await engine.handle(req.method, path + url.search, Object.fromEntries(req.headers), body);
  } catch (err) {
    if (!(err instanceof Offline)) console.error(req.method, path, err);
    return Response.error();
  }
}

/** Only our own panel pages may call these. */
const handle = (name: string, fn: (...args: any[]) => unknown) => ipcMain.handle(name, async (e, ...args) => {
  if (!e.senderFrame?.url.startsWith(`${PANEL}/`)) throw new Error('Nepovolené volání.');
  try { return { ok: true, value: await fn(...args) }; } catch (err) {
    if (!(err instanceof PairingError)) console.error(name, err);
    return { ok: false, message: err instanceof PairingError ? err.message : 'Něco se nepovedlo. Zkus to znovu.' };
  }
});
handle('stav', view);
handle('prihlasit', async (f: { server: string; code: string; email: string; password: string; name: string }) => {
  const server = cleanServer(f.server);
  const name = f.name.trim().slice(0, 100) || 'Počítač';
  const login = await signIn(serverFetch, server, { email: f.email.trim(), password: f.password, code: f.code, name, platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux', version: app.getVersion() });
  pairing = { server, login, password_ok: true, name, email: f.email.trim().toLowerCase() };
});
handle('overit', async (code: string) => {
  if (!pairing) throw new PairingError('Začni znovu od adresy serveru.');
  const done = await verify(serverFetch, pairing.server, pairing.login, code);
  const a: Account = { server: pairing.server, token: done.token, device_id: done.device_id, device_name: pairing.name, email: pairing.email };
  const owner = `${done.instance_id}/${done.user_id}`;
  const ownerFile = join(app.getPath('userData'), 'vlastnik.txt');
  // Data left after an expired sign-in may be used again only by the same account on the same server.
  if (existsSync(join(data(), 'orca-note.db')) && (!existsSync(ownerFile) || readFileSync(ownerFile, 'utf8') !== owner)) await forget();
  await saveAccount(a);
  writeFileSync(ownerFile, owner);
  pairing = undefined;
  notice = '';
  offered = {};
  startEngine(a);
  showMain();
  void refreshScreens();
});
handle('znovu', () => { if (status?.failed) openPanel(); else if (status?.state === 'offline') engine?.kick(); else if (release) void shell.openExternal(release.url); });
handle('obrazovky', () => refreshScreens());
handle('vyresit', async (seq: number, how: 'retry' | 'copy' | 'discard') => {
  if (how === 'discard') {
    const { response } = await dialog.showMessageBox(panel ?? win!, { type: 'warning', buttons: ['Zrušit', 'Zahodit'], defaultId: 0, cancelId: 0, message: 'Zahodit tuto změnu?', detail: 'Zůstane verze ze serveru. Změnu nepůjde vrátit.' });
    if (response !== 1) return;
  }
  await engine?.resolve(seq, how);
});
handle('soubory', (limit: number | null) => { if (engine) engine.fileLimit = limit === null ? null : Math.max(0, Math.min(Number(limit), 1e13)); showStatus(); });
handle('odpojit', disconnect);

/** `--zkouska=<folder>` proves on GitHub that the installed application really starts, then quits. */
async function selfTest(dir: string): Promise<void> {
  const result: Record<string, unknown> = { version: app.getVersion(), platform: `${process.platform} ${process.arch}`, protocol: app.isDefaultProtocolClient('orcanote') };
  try {
    protocol.handle(SCHEME, servePanel);
    createWindow();
    await win!.loadURL(`${PANEL}/index.html?sparovani`);
    await new Promise((r) => setTimeout(r, 1500));
    result.heading = await win!.webContents.executeJavaScript('document.querySelector("#sparovani h1").textContent');
    result.name = await win!.webContents.executeJavaScript('document.querySelector("[name=name]").value');
    writeFileSync(join(dir, 'okno.png'), (await win!.webContents.capturePage()).toPNG());
    const store = new Store(join(dir, 'zkouska.db'));
    store.accept({ id: 'x', object_type: 'note', workspace_id: 'w', title: 'Žluťoučký kůň', state: 'active', updated_at: '', created_at: '', revision: 1, tag_ids: [], project_ids: [], plaintext: 'zkouška' });
    result.search = (new LocalApi(store).handle('GET', '/search', new URLSearchParams('q=zlutoucky'), {})!.body as { items: unknown[] }).items.length;
    store.close();
    result.keychain = await Promise.race([safeStorage.encryptStringAsync('tajné').then((b) => safeStorage.decryptStringAsync(b)).then((r) => r.result === 'tajné'), new Promise((r) => setTimeout(() => r('bez odpovědi'), 15_000))]).catch((e: Error) => e.message);
    result.ok = result.search === 1 && result.heading === 'Připojit k ORCA NOTE';
  } catch (err) {
    result.error = String((err as Error).stack);
  }
  writeFileSync(join(dir, 'vysledek.json'), JSON.stringify(result, null, 1));
  app.exit(result.ok ? 0 : 1);
}

void app.whenReady().then(async () => {
  const trial = process.argv.find((a) => a.startsWith('--zkouska='))?.slice(10);
  if (trial) return selfTest(trial);
  if (existsSync(settingsFile())) try { settings = JSON.parse(readFileSync(settingsFile(), 'utf8')) as Settings; } catch { /* Default window. */ }
  mkdirSync(data(), { recursive: true });
  screens = new Screens(data());
  link = session.fromPartition('server', { cache: false });
  web_session = session.fromPartition('persist:orca-note');
  for (const s of [web_session, session.defaultSession, link]) {
    // Outside macOS the spell checker would download dictionaries from Google.
    if (process.platform !== 'darwin') { s.setSpellCheckerLanguages([]); s.setSpellCheckerEnabled(false); }
    s.setPermissionRequestHandler((_w, permission, cb) => cb(s === web_session && ['clipboard-sanitized-write', 'fullscreen'].includes(permission)));
    s.setPermissionCheckHandler((_w, permission) => s === web_session && ['clipboard-sanitized-write', 'fullscreen'].includes(permission));
  }
  protocol.handle(SCHEME, servePanel);
  web_session.protocol.handle(SCHEME, serveNote);
  buildMenu();
  try {
    const a = await readAccount();
    if (a) startEngine(a);
  } catch (err) {
    // The keychain may be locked or belong to another user account; the data stay until a new pairing.
    console.error('Účet:', err);
    notice = 'Uložené přihlášení se nepodařilo přečíst. Spáruj počítač znovu.';
  }
  const url = early ?? linkIn(process.argv);
  if (url && !engine) offered = parsePairing(url) ?? {};
  showMain();
  powerMonitor.on('resume', () => engine?.kick());
  setInterval(() => void engine?.checkNotifications(), 60_000);
  setInterval(() => void refreshScreens(), 3600_000);
  if (app.isPackaged) { setTimeout(() => void checkRelease(), 15_000); setInterval(() => void checkRelease(), 24 * 3600_000); }
});
