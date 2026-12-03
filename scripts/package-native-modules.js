const fs = require('node:fs');
const path = require('node:path');

function copyNativeModule(srcRoot, destRoot, moduleName) {
  const src = path.join(srcRoot, 'node_modules', moduleName);
  const dest = path.join(destRoot, 'node_modules', moduleName);
  if (!fs.existsSync(src)) return;
  fs.cpSync(src, dest, { recursive: true });

  // Also copy transitive native dependencies listed in the module's package.json
  const pkgPath = path.join(src, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    const deps = { ...pkg.dependencies, ...pkg.optionalDependencies };
    for (const dep of Object.keys(deps)) {
      const depSrc = path.join(srcRoot, 'node_modules', dep);
      const depDest = path.join(destRoot, 'node_modules', dep);
      if (fs.existsSync(depSrc) && !fs.existsSync(depDest)) {
        fs.cpSync(depSrc, depDest, { recursive: true });
      }
    }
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

/** The exact native-package staging step used by Forge afterCopy. */
function prepareNativeModules(projectRoot, buildPath) {
  copyNativeModule(projectRoot, buildPath, 'node-pty');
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
