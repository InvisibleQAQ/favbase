/**
 * A page's `runtime.connect` reaches both Offscreen and the SW bridge, and the bridge then opens
 * its own port to Offscreen. The shared name is how the handler sees those two as one connection.
 */
export function createConnectionPortName(channelName: string): string {
  return `${channelName}:${crypto.randomUUID()}`;
}

export function isConnectionPortName(name: string, channelName: string): boolean {
  return name.startsWith(`${channelName}:`);
}
