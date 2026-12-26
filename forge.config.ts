import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { WebpackPlugin } from '@electron-forge/plugin-webpack';
import { FuseV1Options, FuseVersion, getCurrentFuseWire } from '@electron/fuses';
import path from 'path';
import fs from 'fs';

import { stageNativeFileSaveArtifact } from './scripts/native-file-save-artifact';
import { generateMainCodeCache, stageMainCodeCache } from './scripts/package-v8-code-cache';
import { prepareNativeModules } from './scripts/package-native-modules';
import { mainConfig } from './webpack.main.config';
import { rules } from './webpack.rules';
import { rendererConfig, rendererAssetPlugins } from './webpack.renderer.config';
import { createTypecheckPlugins } from './webpack.plugins';
import webpack, { type Configuration } from 'webpack';
import { buildDevCsp } from './src/main/csp-nonce';

/**
 * The RPM spec template (#2549). electron-installer-redhat 3.4.0 has no
 * template option and its `%install` copies a path relative to the build
 * directory, which rpm 4.20 moved. Point its spec step at the repo's copy,
 * which copies from the staged tree's absolute path. The installer is only
 * there where the RPM maker can run, so elsewhere this does nothing.
 */
function useRpmSpecTemplate(): void {
  type RedhatInstaller = { createTemplatedFile(src: string, dest: string): Promise<void>; specPath: string };
  let installer: { Installer?: { prototype: { createSpec(this: RedhatInstaller): Promise<void> } } };
  try {
    installer = require('electron-installer-redhat');
  } catch {
    return;
  }
  const proto = installer.Installer?.prototype;
  if (!proto) return;
  const template = path.resolve(__dirname, 'build', 'rpm.spec.ejs');
  proto.createSpec = function createSpec(this: RedhatInstaller) {
    return this.createTemplatedFile(template, this.specPath);
  };
}
useRpmSpecTemplate();

// Squirrel does NOT sign anything at build time (see .github/workflows/release.yml,
// which signs the produced Setup.exe directly with signtool afterward). Every prior
// attempt at wiring signing through MakerSquirrel's own signing options — a
// windowsSign.hookFunction (#1836), then signWithParams+vendorDirectory pointed at a
// real signtool.exe (#1838) — failed identically: Squirrel.Update.exe's own
// invocation of signtool.exe on the packaged app exe reliably fails with a generic
// "Failed to sign" / exit 0xFFFFFFFF and no captured output, even though signing that
// exact same file directly with the exact same signtool.exe/args/credentials outside
// Squirrel succeeds in a few seconds every time (confirmed via a real end-to-end
// electron-forge make run against the 228MB packaged Clubhouse.exe). The bug is
// inside Squirrel.Update.exe's own signing invocation, not anything under our
// control here — so Squirrel is no longer asked to sign at all.
export const hardenedFuseValues = {
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
} as const;

export function findPackagedElectronBinary(outputPath: string): string | undefined {
  const queue = [outputPath];
  while (queue.length > 0) {
    const currentPath = queue.pop();
    if (!currentPath || !fs.existsSync(currentPath)) continue;

    const entries = fs.readdirSync(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);

      if (entry.isDirectory()) {
        const bundledAppBinary = path.join(fullPath, 'Contents', 'MacOS', 'Clubhouse');
        if (fs.existsSync(bundledAppBinary)) {
          return bundledAppBinary;
        }
        queue.push(fullPath);
        continue;
      }

      if (entry.name === 'Clubhouse' || entry.name === 'clubhouse' || entry.name === 'Clubhouse.exe') {
        return fullPath;
      }
    }
  }

  return undefined;
}

export async function assertHardenedFuseWire(appPath: string): Promise<void> {
  const currentWire = await getCurrentFuseWire(appPath);
  const mismatches: string[] = [];

  for (const [fuseKey, expectedValue] of Object.entries(hardenedFuseValues)) {
    const optionIndex = Number(fuseKey);
    const currentValue = currentWire[optionIndex];

    if (currentValue === undefined) {
      mismatches.push(`${FuseV1Options[optionIndex]} is unset`);
      continue;
    }

    const actualValue = currentValue === 49 ? true : currentValue === 48 ? false : undefined;
    if (actualValue === undefined) {
      mismatches.push(`${FuseV1Options[optionIndex]} has unexpected state ${currentValue}`);
      continue;
    }

    if (actualValue !== expectedValue) {
      mismatches.push(`${FuseV1Options[optionIndex]} expected ${expectedValue} but found ${actualValue}`);
    }
  }

  if (mismatches.length > 0) {
    throw new Error(`Electron fuse assertion failed for ${appPath}: ${mismatches.join('; ')}`);
  }
}

/**
 * Linux `.deb`/`.rpm` packaging requires a lowercase binary name, so the
 * packager is told to emit `clubhouse` there.
 *
 * On macOS `executableName` also becomes `CFBundleDisplayName`, and it wins
 * over the explicit `extendInfo.CFBundleDisplayName` below — which made Finder,
 * Get Info and the Dock show a lowercase "clubhouse" while the menu bar (fed by
 * `CFBundleName`) showed "Clubhouse" (#1833). Scoping the override to Linux
 * keeps the bundle branded "Clubhouse" on every macOS surface.
 */
export function packagerExecutableName(
  platform: NodeJS.Platform = process.platform,
): { executableName?: string } {
  return platform === 'linux' ? { executableName: 'clubhouse' } : {};
}

// Forge leaves `events` external for sandboxed preloads, expecting Electron to
// provide it, but Electron 45's sandboxed preload `require` no longer does. In
// dev, webpack-dev-server's hot client (webpack/hot/emitter.js) imports
// `events`, so the whole preload failed to load ("module not found: events")
// and `window.clubhouse` was undefined. Swap that emitter for one that bundles
// the npm polyfill by path. Production preloads have no hot client.
const preloadConfig: Configuration = {
  ...rendererConfig,
  module: { rules },
  plugins: [
    ...createTypecheckPlugins(),
    ...rendererAssetPlugins,
    new webpack.NormalModuleReplacementPlugin(/webpack[\\/]hot[\\/]emitter\.js$/, path.join(__dirname, 'webpack.preload-hot-emitter.js')),
  ],
};

const config: ForgeConfig = {
  packagerConfig: {
    name: 'Clubhouse',
    ...packagerExecutableName(),
    appBundleId: 'com.mason-allen.clubhouse',
    icon: path.resolve(__dirname, 'assets', 'icon'),
    extendInfo: {
      CFBundleDisplayName: 'Clubhouse',
      NSUserNotificationAlertStyle: 'alert',
      NSLocalNetworkUsageDescription:
        'Clubhouse uses your local network to discover and connect to Annex companion devices.',
      NSBonjourServices: ['_clubhouse-annex._tcp.'],
      // Experimental voice: macOS shows this when Clubhouse first asks for the microphone.
      NSMicrophoneUsageDescription:
        'Clubhouse uses your microphone only when you start talking to the Dispatcher.',
      // Register the clubhouse:// custom URL scheme so the app can be invoked
      // via protocol links (open-file / open-folder). Windows/Linux register
      // the scheme at runtime via app.setAsDefaultProtocolClient.
      CFBundleURLTypes: [
        {
          CFBundleURLName: 'com.mason-allen.clubhouse',
          CFBundleURLSchemes: ['clubhouse'],
        },
      ],
    },
    osxSign: {
      identity: process.env.APPLE_SIGNING_IDENTITY || '-',
      optionsForFile: () => ({
        entitlements: path.resolve(__dirname, 'entitlements.plist'),
      }),
    },
    ...(process.env.APPLE_ID && process.env.APPLE_ID_PASSWORD && process.env.APPLE_TEAM_ID
      ? {
          osxNotarize: {
            appleId: process.env.APPLE_ID,
            appleIdPassword: process.env.APPLE_ID_PASSWORD,
            teamId: process.env.APPLE_TEAM_ID,
          },
        }
      : {}),
    asar: {
      unpack: '{**/node_modules/node-pty/**/*.node,**/node_modules/clubhouse-file-save-native/**/*.node,**/node_modules/node-pty/**/spawn-helper,**/.webpack/main/bridge/clubhouse-mcp-bridge.js}',
    },
    afterCopy: [
      (buildPath: string, _electronVersion: string, platform: string, arch: string, callback: (err?: Error) => void) => {
        try {
          const projectRoot = path.resolve(__dirname);
          prepareNativeModules(projectRoot, buildPath, platform, arch);
          // WebpackPlugin has now restored .webpack/main and written package.json.
          stageMainCodeCache(buildPath, platform, arch);
          callback();
        } catch (err) {
          callback(err as Error);
        }
      },
    ],
  },
  rebuildConfig: {
    // Node-API is ABI-stable, but package this module against the actual Electron headers.
    // macOS retains its existing backend and never builds the owned Linux/Windows module.
    onlyModules: process.platform === 'darwin' ? [] : ['clubhouse-file-save-native'],
    force: true,
  },
  makers: [
    new MakerZIP({}, ['darwin']),
    new MakerDMG({
      icon: path.resolve(__dirname, 'assets', 'icon.icns'),
    }, ['darwin']),
    new MakerSquirrel({
      // The name is used to derive the AppUserModelID for the Start Menu shortcut.
      // It must align with the ID set by app.setAppUserModelId() in the main process
      // so Windows can route toast notifications to the correct app.
      name: 'com.mason-allen.clubhouse',
      iconUrl: 'https://raw.githubusercontent.com/Agent-Clubhouse/Clubhouse/main/assets/icon.ico',
      ...(fs.existsSync(path.resolve(__dirname, 'assets', 'icon.ico'))
        ? { setupIcon: path.resolve(__dirname, 'assets', 'icon.ico') }
        : {}),
    }),
    new MakerDeb({
      options: {
        icon: path.resolve(__dirname, 'assets', 'icon.png'),
        maintainer: 'Agent Clubhouse',
        homepage: 'https://github.com/Agent-Clubhouse/Clubhouse',
        description: 'A place to hangout with your agent BFFs',
        categories: ['Utility', 'Development'],
        genericName: 'AI Chat Application',
      },
    }),
    new MakerRpm({
      options: {
        icon: path.resolve(__dirname, 'assets', 'icon.png'),
        homepage: 'https://github.com/Agent-Clubhouse/Clubhouse',
        description: 'A place to hangout with your agent BFFs',
        categories: ['Utility', 'Development'],
      },
    }),
  ],
  hooks: {
    // Forge runs this before plugin hooks. The target Electron can still
    // run as Node, and WebpackPlugin has staged .webpack/<arch>/main.
    packageAfterCopy: async (_config, buildPath, version, platform, arch) => {
      generateMainCodeCache(buildPath, version, platform, arch);
    },
    postPackage: async (_forgeConfig, packageResult) => {
      for (const outputPath of packageResult.outputPaths) {
        const packagedAppPath = findPackagedElectronBinary(outputPath);
        if (!packagedAppPath) {
          console.warn(`Could not locate the packaged Clubhouse app under ${outputPath} for fuse verification (this is expected for some platforms)`);
          continue;
        }

        await assertHardenedFuseWire(packagedAppPath);
        stageNativeFileSaveArtifact(path.resolve(__dirname), outputPath, packageResult.platform, packageResult.arch);
      }
    },
  },
  plugins: [
    new AutoUnpackNativesPlugin({}),
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
    new WebpackPlugin({
      port: 3456,
      mainConfig,
      // Dev-only CSP (webpack dev server, http://localhost). Includes the
      // webpack-HMR relaxations plus the custom `clubhouse-plugin:` scheme so
      // the dev renderer can import plugin modules over it. Production CSP is
      // set separately via an HTTP header in src/main/index.ts. Kept in sync
      // with buildProductionCsp by csp-nonce tests.
      devContentSecurityPolicy: buildDevCsp(),
      renderer: {
        config: rendererConfig,
        entryPoints: [
          {
            html: './src/renderer/index.html',
            js: './src/renderer/index.ts',
            name: 'main_window',
            preload: {
              js: './src/preload/index.ts',
              config: preloadConfig,
            },
          },
        ],
      },
    }),
  ],
};

export default config;
