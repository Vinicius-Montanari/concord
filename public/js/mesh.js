/**
 * O mesh: uma conexão para cada pessoa da sala.
 *
 * Não conhece DOM nem detalhes de SDP. Guarda as trilhas locais e garante que
 * toda conexão — inclusive as que nascem depois — receba exatamente o mesmo
 * que as outras. Sem essa centralização, quem entra atrasado não veria a
 * transmissão que já estava rolando.
 */

import { createPeer } from './peer.js';

export function createMesh({ iceServers, send, onPeerAdded, onPeerRemoved, onConnectionState }) {
  const peers = new Map();

  let selfId = null;
  let screenStream = null;
  let cameraStream = null;
  let quality = null;

  async function applyLocalTo(peer) {
    await peer.setScreen(screenStream);
    await peer.setCamera(cameraStream);
    if (quality && screenStream) await peer.applyQuality(quality);
  }

  function forEachPeer(action) {
    return Promise.all([...peers.values()].map(action));
  }

  return {
    setSelfId(id) {
      selfId = id;
    },

    async add(peerId, nick) {
      if (peers.has(peerId) || peerId === selfId) return null;

      const peer = createPeer({
        peerId,
        selfId,
        iceServers,
        sendSignal: (data) => send({ t: 'signal', to: peerId, data }),
        onConnectionState: (state) => onConnectionState?.(peerId, state),
      });

      peer.nick = nick;
      peers.set(peerId, peer);
      onPeerAdded?.(peer);

      await applyLocalTo(peer);
      return peer;
    },

    remove(peerId) {
      const peer = peers.get(peerId);
      if (!peer) return;

      peer.close();
      peers.delete(peerId);
      onPeerRemoved?.(peerId);
    },

    handleSignal(from, data) {
      peers.get(from)?.handleSignal(data);
    },

    async setScreen(stream) {
      screenStream = stream ?? null;
      await forEachPeer(async (peer) => {
        await peer.setScreen(screenStream);
        if (quality && screenStream) await peer.applyQuality(quality);
      });
    },

    async setCamera(stream) {
      cameraStream = stream ?? null;
      await forEachPeer((peer) => peer.setCamera(cameraStream));
    },

    async setQuality(next) {
      quality = next;
      if (!screenStream) return;
      await forEachPeer((peer) => peer.applyQuality(quality));
    },

    /** Usado quando a sinalização cai: os ids do servidor não sobrevivem à queda. */
    reset() {
      for (const peerId of [...peers.keys()]) {
        peers.get(peerId).close();
        peers.delete(peerId);
        onPeerRemoved?.(peerId);
      }
      selfId = null;
    },

    get(peerId) {
      return peers.get(peerId) ?? null;
    },

    list() {
      return [...peers.values()];
    },

    get size() {
      return peers.size;
    },
  };
}
