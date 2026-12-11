// The native CLI address is limited to 512 characters by PairingCreateOfferParamsSchema.
// Daytona's port credential is transport authentication, not Orca pairing identity.
export function nativePreviewAddress(preview) {
  const address = new URL(preview)
  if (address.protocol !== 'wss:' || address.username || address.password || address.hash) throw new Error('Invalid native preview address')
  address.searchParams.delete('daytona_token')
  if (address.href.length > 512) throw new Error('Native preview address exceeds Orca limit')
  return address
}

export function attachPreviewCredential(pairingUrl, authenticatedAddress) {
  const code = pairingUrl.startsWith('orca://') ? new URL(pairingUrl).searchParams.get('code') : pairingUrl
  if (!code || code.length > 128 * 1024) throw new Error('Native pairing unavailable')
  const offer = JSON.parse(Buffer.from(code, 'base64url').toString('utf8'))
  const address = new URL(authenticatedAddress)
  if (offer.v !== 2 || offer.scope !== 'runtime' || !offer.deviceToken || !offer.publicKeyB64 ||
      new URL(offer.endpoint).href !== nativePreviewAddress(address).href ||
      !address.searchParams.get('daytona_token')) throw new Error('Native pairing endpoint mismatch')
  return Buffer.from(JSON.stringify({ ...offer, endpoint: address.href })).toString('base64url')
}

export function summarizeNativeStatus(status) {
  const runtime = status?.result?.runtime
  const graph = status?.result?.graph
  if (status?.ok !== true || typeof runtime?.reachable !== 'boolean' ||
      typeof runtime?.state !== 'string' || typeof graph?.state !== 'string') throw new Error('Invalid native CLI status envelope')
  return { reachable: runtime.reachable, state: runtime.state, graph: graph.state,
    running: status.result.app?.running === true, hasRuntimeId: typeof runtime.runtimeId === 'string' && runtime.runtimeId.length > 0 }
}
