import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';

const release = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';

async function getAsset(name) {
  const response = await fetch(release + name, { signal: AbortSignal.timeout(45_000) });
  if (!response.ok) throw new Error(`Cannot download yt-dlp release asset ${name} (HTTP ${response.status})`);
  return response;
}

export async function installYtDlp(directory = new URL('../.runtime/', import.meta.url)) {
  const assetName = { x64: 'yt-dlp_linux', arm64: 'yt-dlp_linux_aarch64' }[process.arch] ?? 'yt-dlp';
  const [manifest, asset] = await Promise.all([getAsset('SHA2-256SUMS'), getAsset(assetName)]);
  const checksum = (await manifest.text()).match(new RegExp(`^([a-f0-9]{64}) +\\*?${assetName}\\r?$`, 'm'))?.[1];
  const bytes = Buffer.from(await asset.arrayBuffer());
  if (!checksum || createHash('sha256').update(bytes).digest('hex') !== checksum) {
    throw new Error('The yt-dlp download did not match its release checksum');
  }

  await mkdir(directory, { recursive: true });
  const partial = new URL(`yt-dlp-${randomUUID()}.part`, directory);
  try {
    await writeFile(partial, bytes, { mode: 0o755, flag: 'wx' });
    await rename(partial, new URL('yt-dlp', directory));
  } finally {
    await rm(partial, { force: true });
  }
  console.log('Installed yt-dlp with bundled EJS');
}

const customPath = process.env.YTDLP_PATH?.trim();
if (process.platform === 'linux' && process.env.RENDER === 'true' && (!customPath || customPath === 'yt-dlp')) {
  await installYtDlp();
}
