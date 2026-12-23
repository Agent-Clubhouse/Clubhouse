import { BrowserWindow, dialog } from 'electron';
import * as fsp from 'fs/promises';
import * as path from 'path';

const MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};

/** Ask for an image file, over the focused window. Null when nothing was chosen. */
export async function pickImageFile(title: string, extensions = Object.keys(MIME).map((ext) => ext.slice(1))): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow();
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, { properties: ['openFile'], title, filters: [{ name: 'Images', extensions }] });
  return result.canceled ? null : result.filePaths[0] ?? null;
}

/** The chosen image as a data URL, for the crop preview. */
export async function pickImageDataUrl(title: string): Promise<string | null> {
  const file = await pickImageFile(title);
  if (!file) return null;
  const mime = MIME[path.extname(file).toLowerCase()] || 'image/png';
  return `data:${mime};base64,${(await fsp.readFile(file)).toString('base64')}`;
}
