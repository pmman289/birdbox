/**
 * Resolve an already validated iBGP endpoint from the dialing router.
 * The fe80::/10 zone belongs to the local router, never to its peer.
 * Keep validation of address syntax and interface names on the controller.
 */
export function ibgpNeighborAddress(remote: string, local: string, localInterface?: string | null): string {
  if (!/^fe[89ab][0-9a-f]:/i.test(remote)) return remote;
  const base = remote.split("%", 1)[0]!;
  const localScope = local.indexOf("%");
  const zone = localScope >= 0 ? local.slice(localScope + 1) : localInterface;
  return zone ? `${base}%${zone}` : base;
}
