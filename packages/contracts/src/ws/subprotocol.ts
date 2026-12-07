/** `soul.ws.v2` subprotocol constants and pure negotiation. */

export const WS_V1_SUBPROTOCOL = 'soul.ws.v1' as const;
export const WS_V2_SUBPROTOCOL = 'soul.ws.v2' as const;

export type WsSubprotocol = typeof WS_V1_SUBPROTOCOL | typeof WS_V2_SUBPROTOCOL;

/**
 * Select the highest supported subprotocol offered by a client.
 *
 * `null` is the reject signal: no supported protocol was offered. v2 wins when
 * both are present; v1-only clients keep their existing status-only behavior.
 * This function is pure and does not read headers or sockets.
 */
export function selectWsSubprotocol(header: string | null | undefined): WsSubprotocol | null {
  if (typeof header !== 'string' || header.length === 0) {
    return null;
  }
  const offered = header.split(',').map((part) => part.trim());
  if (offered.includes(WS_V2_SUBPROTOCOL)) {
    return WS_V2_SUBPROTOCOL;
  }
  if (offered.includes(WS_V1_SUBPROTOCOL)) {
    return WS_V1_SUBPROTOCOL;
  }
  return null;
}
