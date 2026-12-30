/** Opt-in signed updates for the NSIS installation and Linux AppImage. */
const {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} = require('node:fs');
const { basename, dirname, isAbsolute, join, relative, sep } = require('node:path');
const { readTextFile } = require('./read-text.cjs');
const { loadPolicy, SignedProvider, confineDownloads, verifyArtifact } = require('./update-feed.cjs');

const product = require('./product.cjs');

const RELEASES_URL = product.base ? 'https://github.com/rtmhjx/tina-self-evolution/releases/latest' : undefined;
const CHECK_EVERY_MS = 6 * 3600_000;

// An installed deb can inherit APPIMAGE from another app. Only the mounted executable can update its image.
function mountedImage({ APPDIR, APPIMAGE }, executable) {
  try {
    if (!APPDIR || !APPIMAGE || !isAbsolute(APPDIR) || !isAbsolute(APPIMAGE)) return null;
    const location = relative(realpathSync(APPDIR), realpathSync(executable));
    if (!location || isAbsolute(location) || location.startsWith('..' + sep)) return null;
    const stat = lstatSync(APPIMAGE);
    if (!stat.isFile()) return null;
    return { path: APPIMAGE, dev: stat.dev, ino: stat.ino };
  } catch { return null; }
}
const runningImage = process.platform === 'linux' ? mountedImage(process.env, process.execPath) : null;

/** Portable directories and unpacked build output have no matching uninstaller.
 * They cannot safely take part in an NSIS update transaction. */
function installedWindows(dir) {
  const manifest = join(dir, 'resources', 'app', 'tina-product');
  try {
    return [manifest, join(dir, 'Uninstall ' + product.label + '.exe'), join(dir, 'resources', 'app-update.yml')]
      .every(file => lstatSync(file).isFile()) && readFileSync(manifest, 'utf8') === product.appId + '\n';
  } catch { return false; }
}

function canUpdate() {
  const { app } = require('electron');
  return app.isPackaged && (
    (process.platform === 'win32' && ['x64', 'arm64'].includes(process.arch) && installedWindows(dirname(process.execPath)))
    || (process.platform === 'linux' && process.arch === 'x64' && !!runningImage)
  );
}

/** Repair an older login entry if its versioned AppImage no longer exists. */
function relinkAutostart(entry, appImage) {
  if (!existsSync(entry)) return;
  const text = readTextFile(entry);
  const next = text.replace(/^Exec="([^"]+)"/m, (line, named) => (existsSync(named) ? line : `Exec="${appImage}"`));
  if (next !== text) writeFileSync(entry, next);
}

function copyExecutable(from, to) {
  copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  chmodSync(to, 0o755);
  const fd = openSync(to, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Keep the launch path stable. Stage on the same volume so a failed rename leaves the old image runnable. */
function replaceAppImage(current, file, release, recovery) {
  if (!lstatSync(current).isFile() || current === file) throw new Error('OTA_APPIMAGE');
  mkdirSync(recovery, { recursive: true });
  const stage = mkdtempSync(join(dirname(current), '.tina-ota-'));
  try {
    const next = join(stage, 'next');
    copyExecutable(file, next);
    verifyArtifact(next, release);
    const backup = mkdtempSync(join(recovery, '.backup-'));
    try {
      const prior = join(backup, 'prior');
      copyExecutable(current, prior);
      renameSync(prior, join(recovery, 'previous.AppImage'));
    } finally { rmSync(backup, { recursive: true, force: true }); }
    renameSync(next, current);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** Only fixed status codes go to the desktop log. Metadata and native errors can contain remote text. */
function failureCode(error) {
  return /^OTA_[A-Z_]+$/.test(error?.message) ? error.message : 'OTA_DOWNLOAD';
}

function startUpdater({ logDir, tell, enabled, policy }) {
  const { app } = require('electron');
  const { autoUpdater } = require('electron-updater');
  const log = (event) => {
    try {
      mkdirSync(logDir, { recursive: true });
      writeFileSync(join(logDir, 'updater.log'), `${new Date().toISOString()} ${event}\n`, { flag: 'a' });
    } catch { /* A read-only log cannot block a quit. */ }
  };
  autoUpdater.logger = null;
  autoUpdater.on('error', (error) => log(failureCode(error)));
  if (process.platform === 'win32') autoUpdater.installDirectory = dirname(process.execPath);
  return manageUpdates(autoUpdater, {
    enabled, policy, webRequest: autoUpdater.netSession.webRequest,
    tell: (step) => {
      if (step) log(`${step.phase} ${step.version}`);
      tell(step);
    },
    install(file, release, runAfter) {
      if (process.platform === 'win32') {
        // installer/update.nsh owns the transaction and recovery of the installed files.
        autoUpdater.quitAndInstall(true, runAfter);
      } else {
        const image = mountedImage(process.env, process.execPath);
        if (!image || !runningImage || image.dev !== runningImage.dev || image.ino !== runningImage.ino
          || image.path !== runningImage.path) throw new Error('OTA_APPIMAGE');
        const current = image.path;
        replaceAppImage(current, file, release, join(app.getPath('userData'), 'ota'));
        if (runAfter) app.relaunch({ execPath: current });
        setImmediate(() => app.quit());
      }
    },
  });
}

/** One active check per process. Withdrawal cancels both phases and invalidates all earlier promises. */
function manageUpdates(autoUpdater, {
  tell, enabled: initial = false, policy, install, webRequest,
  platform = process.platform, arch = process.arch, fetchImpl = fetch, now = Date.now,
}) {
  const source = { policy, platform, arch, fetchImpl, now, verified: new WeakMap(), active: null };
  confineDownloads(webRequest, source);
  autoUpdater.setFeedURL({ provider: 'custom', updateProvider: SignedProvider, source });
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.disableDifferentialDownload = true;
  let grant = null;
  let running = false;
  let requested = false;
  let timer = null;
  let cancellation = null;
  let ready = null;

  function confirm({ file, release }) {
    policy.check();
    if (release.expires <= now() || file !== autoUpdater.installerPath || basename(file) !== release.file) {
      throw new Error('OTA_STALE');
    }
    verifyArtifact(file, release);
  }

  const check = async () => {
    if (!grant) return;
    requested = true;
    if (running) return;
    running = true;
    try {
      while (requested && grant) {
        requested = false;
        const current = grant;
        let downloading = null;
        try {
          source.signal = current.signal;
          const result = await autoUpdater.checkForUpdates();
          if (current !== grant) continue;
          if (!result?.isUpdateAvailable) {
            if (ready) { ready = null; tell(null); }
            continue;
          }
          const release = source.verified.get(result.updateInfo);
          if (!release) throw new Error('OTA_UNVERIFIED');
          if (release.version.includes('-') && !autoUpdater.allowPrerelease) continue;
          if (ready?.release.version === release.version && ready.release.sha512 === release.sha512) {
            ready.release = release;
            continue;
          }
          ready = null;
          cancellation = result.cancellationToken;
          downloading = release.version;
          tell({ phase: 'downloading', version: downloading });
          if (current !== grant) continue;
          source.active = release;
          const files = await autoUpdater.downloadUpdate(cancellation);
          if (current !== grant) continue;
          if (files.length !== 1) throw new Error('OTA_FILE');
          const candidate = { file: files[0], release };
          confirm(candidate);
          ready = candidate;
          tell({ phase: 'ready', version: downloading });
        } catch (error) {
          if (current !== grant) continue;
          if (ready && ready.release.expires <= now()) { ready = null; tell(null); }
          if (downloading) tell({ phase: 'failed', version: downloading, reason: failureCode(error) });
        } finally {
          cancellation = null;
          source.active = null;
        }
      }
    } finally { running = false; }
  };

  const setEnabled = (enabled) => {
    if ((enabled === true) === !!grant) return;
    if (enabled === true) {
      grant = new AbortController();
      timer = setInterval(check, CHECK_EVERY_MS);
      timer.unref();
      void check();
    } else {
      clearInterval(timer);
      requested = false;
      const previous = grant;
      grant = null;
      source.active = null;
      previous.abort();
      cancellation?.cancel();
      ready = null;
      tell(null);
    }
  };
  setEnabled(initial);

  return {
    setEnabled,
    hasUpdate: () => !!ready && ready.release.expires > now(),
    installOnQuit(runAfter = false) {
      if (!grant || !ready) return false;
      const candidate = ready;
      ready = null;
      try {
        // A cached installer or its trust policy may have changed since the download completed.
        confirm(candidate);
        install(candidate.file, candidate.release, runAfter);
        return true;
      } catch (error) {
        tell({ phase: 'failed', version: candidate.release.version, reason: failureCode(error) });
        return false;
      }
    },
  };
}

module.exports = {
  canUpdate, installedWindows, mountedImage, imagePath: runningImage?.path, loadPolicy, startUpdater, manageUpdates,
  relinkAutostart, replaceAppImage, CHECK_EVERY_MS, RELEASES_URL,
};
