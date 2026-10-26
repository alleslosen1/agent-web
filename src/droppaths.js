import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';

// Browsers never reveal where a dropped file lives, only its name, size and
// date. On Windows the files being dragged are the ones selected in a File
// Explorer window, so ask Explorer for its selections and open folders (plus
// the Desktop and Downloads, which are common drag sources) and match on those.
const EXPLORER_SCRIPT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$selected = @(); $folders = @()
try {
  foreach ($w in (New-Object -ComObject Shell.Application).Windows()) {
    try {
      $doc = $w.Document
      $folders += $doc.Folder.Self.Path
      foreach ($item in $doc.SelectedItems()) { $selected += $item.Path }
    } catch {}
  }
} catch {}
$folders += [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'), (Join-Path $env:USERPROFILE 'Downloads')
ConvertTo-Json -Compress -InputObject @{ selected = $selected; folders = $folders }
`;

function explorerState() {
  if (process.platform !== 'win32') return Promise.resolve({ selected: [], folders: [] });
  const encoded = Buffer.from(EXPLORER_SCRIPT, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 10000 },
      (err, stdout) => {
        try {
          const data = JSON.parse(stdout);
          resolve({ selected: [].concat(data.selected || []), folders: [].concat(data.folders || []) });
        } catch {
          resolve({ selected: [], folders: [] });
        }
      },
    );
  });
}

function matches(info, item) {
  if (item.dir) return info.isDirectory();
  // Allow a little slack on the timestamp; some filesystems store it coarsely.
  return info.isFile() && info.size === item.size && Math.abs(info.mtimeMs - item.lastModified) < 2000;
}

// items: [{ name, size, lastModified, dir }] -> [{ name, path | null }]
export async function resolveDroppedPaths(items) {
  const { selected, folders } = await explorerState();
  return Promise.all(
    items.map(async (item) => {
      const name = String(item.name || '');
      const lower = name.toLowerCase();
      const fromSelection = selected.filter((p) => path.basename(p).toLowerCase() === lower);
      const candidates = [...new Set([...fromSelection, ...folders.map((dir) => path.join(dir, name))])];
      for (const candidate of candidates) {
        const info = await stat(candidate).catch(() => null);
        if (info && matches(info, item)) return { name, path: candidate };
      }
      // A same-named item selected in Explorer is still a strong match even if
      // the browser reported a slightly different size or date.
      for (const candidate of fromSelection) {
        if (await stat(candidate).catch(() => null)) return { name, path: candidate };
      }
      return { name, path: null };
    }),
  );
}
