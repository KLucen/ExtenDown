import { invoke, isTauri } from '@tauri-apps/api/core';
import type { ExportArtifact } from './contracts.ts';

export async function saveExportArtifact(artifact: ExportArtifact): Promise<string | null> {
  if (isTauri()) {
    const metadata = new TextEncoder().encode(`${JSON.stringify({
      format: artifact.format,
      suggestedName: artifact.suggestedName,
      archive: artifact.mimeType === 'application/zip',
    })}\n`);
    const packet = new Uint8Array(metadata.length + artifact.bytes.length);
    packet.set(metadata);
    packet.set(artifact.bytes, metadata.length);
    return invoke<string | null>('save_export', packet);
  }
  const url = URL.createObjectURL(new Blob([new Uint8Array(artifact.bytes)], { type: artifact.mimeType }));
  const link = document.createElement('a');
  link.href = url;
  link.download = artifact.suggestedName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return artifact.suggestedName;
}
