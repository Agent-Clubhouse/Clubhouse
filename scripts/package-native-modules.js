const fs = require('node:fs');
const path = require('node:path');

/** What a source build leaves in node-pty's build/Release that is loaded or run. */
const NODE_PTY_BUILT = /^build\/Release\/(?:[^/]+\.node|spawn-helper|winpty-agent\.exe|winpty\.dll|conpty\/[^/]+\.(?:dll|exe))$/;

/**
 * Whether one file of the installed node-pty belongs in the package for a
 * target (#4454). The install carries every platform's prebuild, Windows debug
 * symbols and the sources; the app loads its JavaScript and one platform's
 * binaries. `built` says the install compiled them (Linux has no prebuild), in
 * build/Release, where node-pty's loader looks before the prebuilds.
 */
function isPackagedNodePtyFile(file, platform, arch, built) {
  return file === 'package.json' || file === 'LICENSE'
    || (file.startsWith('lib/') && file.endsWith('.js') && !file.endsWith('.test.js'))
    // All of the target's prebuild: Windows also needs its conpty and winpty programs.
    || (file.startsWith(`prebuilds/${platform}-${arch}/`) && !file.endsWith('.pdb'))
    // Without a compiled module, build/Release only holds what node-pty's install copied there for the host.
    || (built && NODE_PTY_BUILT.test(file))
    // winpty's license goes with its Windows binaries.
    || (platform === 'win32' && file === 'deps/winpty/LICENSE');
}

/** Every file under a directory, relative to it, with forward slashes. */
function filesUnder(root, relative = '') {
  return fs.readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap((entry) => {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesUnder(root, child) : [child];
  });
}

/** Stages node-pty for one target. Its one dependency, node-addon-api, is headers for compiling it and stays out. */
function copyNodePty(srcRoot, destRoot, platform, arch) {
  const src = path.join(srcRoot, 'node_modules', 'node-pty');
  const dest = path.join(destRoot, 'node_modules', 'node-pty');
  if (!fs.existsSync(src)) return;
  const files = filesUnder(src);
  const built = files.some((file) => /^build\/Release\/[^/]+\.node$/.test(file));
  const kept = files.filter((file) => isPackagedNodePtyFile(file, platform, arch, built));
  const binary = platform === 'win32' ? 'conpty.node' : 'pty.node';
  if (!kept.includes(`build/Release/${binary}`) && !kept.includes(`prebuilds/${platform}-${arch}/${binary}`)) {
    throw new Error(`node-pty has no ${binary} for ${platform}-${arch}, so the packaged app couldn't start a terminal. Looked in build/Release and prebuilds/${platform}-${arch}.`);
  }
  for (const file of kept) {
    fs.mkdirSync(path.dirname(path.join(dest, file)), { recursive: true });
    // Keeps the mode, which spawn-helper needs to run.
    fs.cpSync(path.join(src, file), path.join(dest, file), { dereference: true });
  }
}

/** SDK code lives in lazy webpack chunks; no runtime, FFI or test SDK may ship as a package. */
function assertNoCopilotPackages(buildPath) {
  const modules = path.join(buildPath, 'node_modules');
  if (!fs.existsSync(modules)) return;
  for (const entry of fs.readdirSync(modules, { recursive: true })) {
    const normalized = String(entry).replace(/\\/g, '/');
    if (/(?:^|\/)(?:copilot-sdk-v3-fixture|koffi)(?:\/|$)|(?:^|\/)@koromix(?:\/|$)|(?:^|\/)@(?:github|microsoft)\/copilot-sdk(?:[-/]|$)/.test(normalized)) {
      throw new Error(`Packaged node_modules contains forbidden Copilot SDK/runtime/FFI package: ${normalized}`);
    }
  }
}

/**
 * The exact native-package staging step used by Forge afterCopy, for the target being packaged.
 * @param {string} projectRoot
 * @param {string} buildPath
 * @param {string} [platform] Forge types both as plain strings.
 * @param {string} [arch]
 */
function prepareNativeModules(projectRoot, buildPath, platform = process.platform, arch = process.arch) {
  copyNodePty(projectRoot, buildPath, platform, arch);
  // Local file dependencies are symlinks in development; ship an owned regular tree.
  const owned = path.join(projectRoot, 'node_modules', 'clubhouse-file-save-native');
  if (fs.existsSync(owned)) {
    const source = fs.realpathSync(owned), destination = path.join(buildPath, 'node_modules', 'clubhouse-file-save-native');
    // Keep compiler caches/configuration/logs out of the application. Sources are needed by Forge's Electron rebuild.
    for (const relative of ['package.json', 'index.js', 'binding.gyp', 'addon.cc', 'src', 'build/Release/clubhouse_file_save.node']) {
      if (!fs.existsSync(path.join(source, relative))) continue;
      fs.mkdirSync(path.dirname(path.join(destination, relative)), { recursive: true });
      fs.cpSync(path.join(source, relative), path.join(destination, relative), { recursive: true, dereference: true });
    }
  }
  assertNoCopilotPackages(buildPath);
}

module.exports = { prepareNativeModules, assertNoCopilotPackages };
