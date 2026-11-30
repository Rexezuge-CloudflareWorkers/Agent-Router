import { gatewayKeysApi } from '../lib/api';
import type { CreatedGatewayKey, GatewayKey, PeakPreference, PeakPreferenceStatus } from '../types';

export async function listGatewayKeys(): Promise<GatewayKey[]> {
  const data = await gatewayKeysApi.listGatewayKeys({});
  return data.keys;
}

export function createGatewayKey(name: string, expiresInDays?: number): Promise<CreatedGatewayKey> {
  return gatewayKeysApi.createGatewayKey({ body: { name, expiresInDays } });
}

export async function revokeGatewayKey(keyId: string): Promise<void> {
  await gatewayKeysApi.revokeGatewayKey({ params: { id: keyId } });
}

export function loadGatewayKeyPeakStatus(keyId: string): Promise<PeakPreferenceStatus> {
  return gatewayKeysApi.getGatewayKeyPeak({ params: { id: keyId } });
}

export function saveGatewayKeyPeakPreference(keyId: string, input: PeakPreference): Promise<PeakPreference> {
  return gatewayKeysApi.setGatewayKeyPeak({ params: { id: keyId }, body: input });
}
